import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildCityFormProfiles, type MarketRecord } from './calibrationEngine';
import { computeCityDnaAdaptiveModel, getCityClimateDna } from './cityClimateDna';
import { extractSettledTempFromFullDistribution } from './intradayNowcast';
import { parseTempRangeFromQuestion } from '../cli/weatherScan';

describe('accuracy integrity & settlement resolution', () => {
  it('parses both legacy and updated Polymarket US/global question formats', () => {
    assert.deepEqual(
      parseTempRangeFromQuestion('Will the highest temperature in Atlanta be between 48°F and 49°F on December 19?'),
      [48, 49],
    );
    assert.deepEqual(
      parseTempRangeFromQuestion('Will the highest temperature in Atlanta be between 58-59°F on December 15?'),
      [58, 59],
    );
    assert.deepEqual(
      parseTempRangeFromQuestion('Will the lowest temperature in Austin be between 34°F and 35°F on December 20?'),
      [34, 35],
    );
    assert.deepEqual(
      parseTempRangeFromQuestion('Will the highest temperature in Madrid be 13°C on December 14?'),
      [13, 13],
    );
    assert.deepEqual(
      parseTempRangeFromQuestion('Will the highest temperature in Atlanta be 39°F or below on December 19?'),
      [-999, 39],
    );
    assert.deepEqual(
      parseTempRangeFromQuestion('Will the highest temperature in Dallas be 80°F or higher on December 20?'),
      [80, 999],
    );
  });

  it('extracts unambiguous settled temperature from full_distribution and rejects ambiguous/unsettled arrays', () => {
    assert.equal(
      extractSettledTempFromFullDistribution([
        { range: [12, 12], yes_price: 0.001 },
        { range: [13, 13], yes_price: 0.999 },
      ]),
      13,
    );
    assert.equal(
      extractSettledTempFromFullDistribution([
        { range: [56, 57], market_prob: 0.0 },
        { range: [58, 59], market_prob: 1.0 },
      ]),
      58.5,
    );
    // Ambiguous (two winners >= 0.99) -> null
    assert.equal(
      extractSettledTempFromFullDistribution([
        { range: [56, 57], yes_price: 0.995 },
        { range: [58, 59], yes_price: 0.995 },
      ]),
      null,
    );
    // Unsettled -> null
    assert.equal(
      extractSettledTempFromFullDistribution([
        { range: [12, 12], yes_price: 0.42 },
        { range: [13, 13], yes_price: 0.55 },
      ]),
      null,
    );
  });

  it('prefers authoritative settled market JSON over stale corrupted CSV rows and excludes tainted rows', () => {
    const markets: MarketRecord[] = [
      {
        city: 'madrid',
        city_name: 'Madrid',
        date: '2026-12-14',
        market_type: 'max',
        unit: '°C',
        status: 'resolved',
        forecast_mean: 12.8,
        actual_temp: 13.0,
        resolution_actual_source: 'polymarket_settled_bucket',
        full_distribution: [
          { market_id: 'm1', range: [8, 8], yes_price: 0.001 },
          { market_id: 'm2', range: [13, 13], yes_price: 0.999 },
        ],
      },
      {
        city: 'madrid',
        city_name: 'Madrid',
        date: '2026-12-15',
        market_type: 'max',
        unit: '°C',
        status: 'resolved',
        forecast_mean: 11.2,
        actual_temp: 7.0,
        resolution_actual_source: 'open_meteo_archive_fallback',
        full_distribution: [],
      },
      {
        city: 'madrid',
        city_name: 'Madrid',
        date: '2026-12-23',
        market_type: 'max',
        unit: '°C',
        status: 'resolved',
        forecast_mean: 12.1,
        actual_temp: 6.0,
        resolution_actual_source: 'noaa_metar_official',
        full_distribution: [],
      },
    ];

    // Stale CSV claims actual was 8.0°C (old truncated METAR bug) on 2026-12-14, includes archive-fallback row on 2026-12-15,
    // provisional noaa_metar_official row on 2026-12-23, and contains legacy missing-data placeholder zero rows
    const staleCsvRows: string[][] = [
      ['Madrid', '2026-12-14', 'بیشینه', '0', '12.80', '0.80', '8.0', '4.80', '-4.80', 'بدون سیگنال', '', '', ''],
      ['Madrid', '2026-12-15', 'بیشینه', '0', '11.20', '0.80', '7.0', '4.20', '-4.20', 'بدون سیگنال', '', '', ''],
      ['Madrid', '2026-12-23', 'بیشینه', '0', '12.10', '0.80', '6.0', '6.10', '-6.10', 'بدون سیگنال', '', '', ''],
      ['Madrid', '2026-11-10', 'بیشینه', '0', '0.00', '0.80', '0.0', '0.00', '0.00', 'بدون سیگنال', '', '', ''],
      ['Madrid', '2026-11-11', 'بیشینه', '0', '15.20', '0.80', '0.0', '15.20', '-15.20', 'بدون سیگنال', '', '', ''],
    ];

    const profiles = buildCityFormProfiles(markets, staleCsvRows, {});
    const madrid = profiles.get('madrid|max');
    assert.ok(madrid, 'madrid|max profile should exist');
    // Only 1 clean verified day (2026-12-14 with settled 13.0°C), forecast 12.8°C -> exact hit = 100%, MAE = 0.2°C!
    assert.equal(madrid.recent_n, 1);
    assert.equal(madrid.recent_hit_pct, 100);
    assert.equal(madrid.recent_mae, 0.2);
  });

  it('prunes the true farthest outlier regardless of key order and applies LA/Denver DNA fixes safely', () => {
    // Regression: previously iterating candKeys in insertion order deleted ecmwf (51.1) and kept gem (41.0)!
    const forward = computeCityDnaAdaptiveModel({
      citySlug: 'denver',
      unit: 'F',
      isMin: true,
      modelMeansRaw: { ecmwf: 24.0, gem: 14.0, gfs: 23.0 },
      cleanHistory: [],
    });
    const reversed = computeCityDnaAdaptiveModel({
      citySlug: 'denver',
      unit: 'F',
      isMin: true,
      modelMeansRaw: { gfs: 23.0, ecmwf: 24.0, gem: 14.0 },
      cleanHistory: [],
    });
    assert.equal('gem' in forward.usedModels, false, 'gem outlier must be pruned');
    assert.equal('ecmwf' in forward.usedModels, true, 'ecmwf consensus model must be retained');
    assert.equal('gfs' in forward.usedModels, true, 'gfs consensus model must be retained');
    assert.equal(forward.forecastMean, reversed.forecastMean, 'pruning must be key-order independent');

    // Los Angeles DNA: HRRR active on MAX & MIN, GEM excluded from MIN, separate minBiasCap, graceful D2 fallback
    const laDna = getCityClimateDna('los-angeles');
    assert.ok(laDna.maxPrior.hrrr > 0, 'LA MAX must include HRRR');
    assert.ok(laDna.minPrior.hrrr > 0, 'LA MIN must include HRRR');
    assert.equal(laDna.minPrior.gem, undefined, 'LA MIN must exclude GEM winter cold poison');
    assert.equal(laDna.minBiasCap, 4.5);

    const laMinD2 = computeCityDnaAdaptiveModel({
      citySlug: 'los-angeles',
      unit: 'F',
      isMin: true,
      modelMeansRaw: { ecmwf: 39.0, gem: 31.2 }, // D2: HRRR unavailable
      cleanHistory: Array.from({ length: 8 }, (_, i) => ({
        date: `2026-12-${10 + i}`,
        actual: 45.0,
        modelsRaw: { ecmwf: 39.0, gem: 30.0 },
      })),
    });
    assert.equal(laMinD2.usedModels.ecmwf, 39.0);
    assert.equal('gem' in laMinD2.usedModels, false);
    assert.ok(laMinD2.appliedBias > 2.2, 'LA MIN must allow bias correction above MAX biasCap');

    // Denver MIN retains reduced GEM weight while keeping shadow AIFS intact
    const denverDna = getCityClimateDna('denver');
    assert.ok(denverDna.shadowModels.includes('aifs'));
    assert.equal(denverDna.minPrior.gem, 0.1);
  });
});
