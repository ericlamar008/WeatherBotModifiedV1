import {
  DEFAULT_BELIEF_MODEL_WEIGHT,
  computeEffectiveEntryPrice,
  computeIntradayMetarNowcast,
  extractSettledTempFromFullDistribution,
  getLocalDateAndHour,
  lookupInterpolatedHourlyTemp,
} from './intradayNowcast';
import {
  computeCityDnaAdaptiveModel,
  evaluateSignalTiering,
  getCityClimateDna,
  isArchiveTaintedRecord,
  type HistoricalSubmodelDay,
  type SignalTieringAssessment,
} from './cityClimateDna';
import {
  GEM_PRUNED_CITIES,
  GEO_UPGRADED_CITIES,
  LOCATIONS,
  US_CITIES,
  getCityName,
  getCitySlugFromName,
} from './locations';
import type { SignalHealthAssessment } from './signalQualityEngine';

export const RESOLVED_LIKE_STATUSES = new Set(['resolved', 'resolved_no_signal', 'expired_no_signal']);
export const CLOSED_LOCK_STATUSES = new Set([
  'closed_manual',
  'closed_resolved',
  'closed_auto_tp',
  'closed_auto_sl',
  'closed_auto_metar',
  'closed_auto_trailing',
  'closed_auto_ratchet',
]);
export const BUCKET_PLAUSIBILITY_MIN = 0.05;
export const EV_GATE_THRESHOLD = 0.1;

export interface AccuracyRecord {
  city: string;
  city_name: string;
  date: string;
  market_type: 'max' | 'min';
  forecast_mean: number;
  actual_temp: number;
  abs_error: number;
  signed_bias: number;
}

export interface CityFormProfile {
  city: string;
  city_name: string;
  market_type: 'max' | 'min';
  unit: 'C' | 'F';
  is_us: boolean;
  recent_n: number;
  recent_hit_pct: number;
  recent_within1_pct: number;
  recent_mae: number;
  recent_bias: number;
  old_n: number;
  old_hit_pct: number | null;
  old_mae: number | null;
  old_bias: number | null;
  hit_delta_pct: number | null;
  form_status: 'hot' | 'stable' | 'cold_drop' | 'weak';
  form_label: string;
  raw_shadow_mae: number | null;
  calibrated_mae: number | null;
  raw_shadow_hit_pct: number | null;
  calibrated_hit_pct: number | null;
  gate_decision: 'use_calibrated' | 'revert_to_shadow' | 'sign_flip_damped' | 'smart_submodel_blend';
  gate_reason: string;
  sign_flip_detected: boolean;
  best_submodel: string | null;
  worst_submodel: string | null;
  submodel_maes: Record<string, number>;
  submodel_weights: Record<string, number>;
  submodel_biases: Record<string, number>;
  bma_rescue_active: boolean;
  bma_val_mae: number | null;
  cal_val_mae: number | null;
  climate_label?: string;
  clean_history_count?: number;
  clean_history?: HistoricalSubmodelDay[];
}

export interface DistributionBucket {
  question?: string;
  market_id: string | number;
  range?: [number, number];
  yes_price?: number | null;
  no_price?: number | null;
  best_bid?: number | null;
  best_ask?: number | null;
  bid_ask_spread?: number | null;
  ask?: number | null;
  effective_ask?: number | null;
  yes_token_id?: string | null;
  no_token_id?: string | null;
  model_prob?: number | null;
  belief_prob?: number | null;
  ev?: number | null;
  intraday_eliminated?: boolean;
  prev_scan6h_model_prob?: number | null;
  scan6h_model_prob?: number | null;
  model_prob_6h_change?: number | null;
  model_prob_10m_change?: number | null;
  model_prob_change?: number | null;
  prev_10m_yes_price?: number | null;
  yes_price_10m_change?: number | null;
  yes_price_10m_pct_change?: number | null;
  prev_scan6h_yes_price?: number | null;
  scan6h_yes_price?: number | null;
  yes_price_6h_change?: number | null;
  yes_price_6h_pct_change?: number | null;
  yes_price_change?: number | null;
  smart_model_prob?: number;
  smart_belief_prob?: number;
  smart_ev?: number | null;
  swing_edge?: number;
  swing_upside_pct?: number;
  is_smart_main?: boolean;
  signal_health?: SignalHealthAssessment;
}

export interface MarketRecord {
  city: string;
  city_name?: string;
  date: string;
  unit?: string;
  status?: string;
  market_type?: 'max' | 'min';
  hours_left?: number | null;
  time_status?: string;
  forecast_mean?: number | null;
  forecast_mean_shadow?: number | null;
  sigma?: number | null;
  sigma_spread_applied?: boolean;
  actual_temp?: number | null;
  model_means_raw?: Record<string, number | null>;
  model_spread?: number | null;
  observed_intraday_temp?: number | null;
  observed_intraday_date?: string | null;
  observed_intraday_source?: 'metar' | 'hko_official' | 'proxy_metar' | null;
  metar_latest_temp?: number | null;
  metar_obs_time?: string | null;
  nwp_expected_hour_temp?: number | null;
  nwp_hourly_consensus?: Record<string, number> | null;
  applied_calibration_bias?: number | null;
  last_3h_baseline_at?: string | null;
  intraday_nowcast_shift?: number | null;
  intraday_sigma_factor?: number | null;
  intraday_nowcast_reason?: string | null;
  resolve_source_info?: Record<string, unknown>;
  full_distribution?: DistributionBucket[];
  committed_allocation?: Array<{ role?: string; market_id?: string | number }> | null;
  live_allocation?: Array<{ role?: string; market_id?: string | number }> | null;
  horizon_days?: number | null;
  resolution_actual_source?: string | null;
  dna_applied?: boolean;
  dna_regime_reset?: boolean;
  dna_reason?: string | null;
  dna_weights?: Record<string, number> | null;
  signal_tiering?: SignalTieringAssessment | null;
  city_form?: CityFormProfile | null;
  smart_forecast_mean?: number | null;
  smart_sigma?: number;
  smart_main_market_id?: string | null;
  diurnal_warning?: string | null;
}

/**
 * Pure helper: computes a per-model debiased inverse-variance BMA forecast from
 * raw submodel means + per-submodel EWMA biases + inverse-variance weights.
 */
export function computeDebiasedBmaForecast(
  modelMeansRaw: Record<string, number | null | undefined>,
  submodelBiases: Record<string, number>,
  submodelWeights: Record<string, number>,
  citySlug: string,
  unit: 'C' | 'F',
  isMin: boolean,
): number | null {
  const validModels: Record<string, number> = {};
  for (const [mk, mv] of Object.entries(modelMeansRaw || {})) {
    if (mv == null || !Number.isFinite(Number(mv))) continue;
    if (!isMin && mk === 'gem' && GEM_PRUNED_CITIES.has(citySlug)) continue;
    validModels[mk] = Number(mv);
  }

  const keys = Object.keys(validModels);
  if (keys.length === 0) return null;

  // Prune wild single-model outliers (> 1.5C / > 2.7F from median of others)
  if (keys.length >= 3) {
    const outlierThresh = unit === 'F' ? 2.7 : 1.5;
    for (const k of keys) {
      const others = keys
        .filter((o) => o !== k)
        .map((o) => validModels[o])
        .sort((a, b) => a - b);
      const mid = Math.floor(others.length / 2);
      const medOther = others.length % 2 === 1 ? others[mid] : 0.5 * (others[mid - 1] + others[mid]);
      if (Math.abs(validModels[k] - medOther) > outlierThresh && Object.keys(validModels).length > 2) {
        delete validModels[k];
      }
    }
  }

  let num = 0;
  let den = 0;
  const maxBiasCap = unit === 'F' ? 3.5 : 2.0;
  for (const [mk, mv] of Object.entries(validModels)) {
    const w = Number(submodelWeights[mk] ?? 0);
    if (!Number.isFinite(w) || w <= 0) continue;
    const rawBias = Number(submodelBiases[mk] ?? 0);
    const clampedBias = Math.max(-maxBiasCap, Math.min(maxBiasCap, Number.isFinite(rawBias) ? rawBias : 0));
    num += w * (mv + clampedBias);
    den += w;
  }
  return den > 0 ? Number((num / den).toFixed(2)) : null;
}

export function roundHalfUp(val: number): number {
  if (val >= 0) return Math.floor(val + 0.5);
  return -Math.floor(Math.abs(val) + 0.5);
}

export function toCents(priceVal: number | null | undefined): number | null {
  if (priceVal == null || Number.isNaN(priceVal)) return null;
  return roundHalfUp(Number(priceVal) * 100.0);
}

export function calcCentConsistentPct(
  entryPrice: number | null | undefined,
  exitPrice: number | null | undefined,
): { entryCents: number | null; exitCents: number | null; pct: number | null; pctInt: number | null } {
  const entryCents = toCents(entryPrice);
  const exitCents = toCents(exitPrice);
  if (entryCents == null || exitCents == null || entryCents <= 0) {
    return { entryCents, exitCents, pct: null, pctInt: null };
  }
  const diffC = exitCents - entryCents;
  if (diffC === 0) {
    return { entryCents, exitCents, pct: 0.0, pctInt: 0 };
  }
  const pctExact = (diffC / entryCents) * 100.0;
  return {
    entryCents,
    exitCents,
    pct: Number(pctExact.toFixed(1)),
    pctInt: roundHalfUp(pctExact),
  };
}

export function labelForRange(rng: [number, number] | undefined | null, unitSym: string): string {
  if (!rng || rng.length < 2) return '?';
  const [low, high] = rng;
  if (low <= -998 && high >= 998) return `?${unitSym}`;
  if (low <= -998) return `≤${high}${unitSym}`;
  if (high >= 998) return `≥${low}${unitSym}`;
  if (low === high) return `${low}${unitSym}`;
  return `${low}-${high}${unitSym}`;
}

export function isExactBucketHit(forecast: number, actual: number, isFahrenheit: boolean): boolean {
  if (isFahrenheit) return Math.abs(forecast - actual) <= 1.0;
  return Math.round(forecast) === Math.round(actual);
}

export function isWithinOneBucketHit(forecast: number, actual: number, isFahrenheit: boolean): boolean {
  if (isFahrenheit) return Math.abs(forecast - actual) <= 2.5;
  return Math.abs(forecast - actual) <= 1.25;
}

export function studentTCdf5(t: number): number {
  const s5 = Math.sqrt(5.0);
  const z = t / s5;
  const denom = 1.0 + z * z;
  const exact = 0.5 + (1.0 / Math.PI) * (Math.atan(z) + (z / denom) * (1.0 + 2.0 / (3.0 * denom)));
  return Math.max(0.0001, Math.min(0.9999, exact));
}

export function parseCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      result.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current);
  return result;
}

export function buildCityFormProfiles(
  allMarkets: MarketRecord[],
  accuracyCsvRows: string[][],
  calibrationData: Record<string, Record<string, unknown>>,
): Map<string, CityFormProfile> {
  const accRecords: AccuracyRecord[] = [];
  const seenKeys = new Set<string>();
  const marketByKey = new Map<string, MarketRecord>();

  for (const m of allMarkets) {
    const mtype: 'max' | 'min' = m.market_type === 'min' ? 'min' : 'max';
    marketByKey.set(`${m.city}|${m.date}|${mtype}`, m);
  }

  const resolveAuthoritativeActual = (m: MarketRecord | undefined, fallbackActual: number): { actual: number; source: string | null } => {
    if (!m) return { actual: fallbackActual, source: null };
    const isResolvedLike = Boolean(
      (m.status && RESOLVED_LIKE_STATUSES.has(m.status)) ||
        m.hours_left === 0 ||
        m.time_status === 'awaiting_settlement',
    );
    if (isResolvedLike) {
      const settledFromDist = extractSettledTempFromFullDistribution(m.full_distribution);
      if (settledFromDist != null) {
        return { actual: settledFromDist, source: 'polymarket_settled_bucket' };
      }
    }
    const src = String(m.resolution_actual_source || '').trim().toLowerCase();
    if (
      m.actual_temp != null &&
      Number.isFinite(Number(m.actual_temp)) &&
      (src === 'polymarket_settled_bucket' || src === 'hko_official_daily')
    ) {
      return { actual: Number(m.actual_temp), source: src };
    }
    return { actual: fallbackActual, source: m.resolution_actual_source ?? null };
  };

  const isProvisionalResolution = (dateStr: string, source: string | null | undefined): boolean => {
    if (dateStr < '2026-11-28') return false;
    const s = String(source || '').trim().toLowerCase();
    return (
      s === 'noaa_metar_official' ||
      s === 'hko_official_recorded' ||
      s === 'open_meteo_archive_fallback'
    );
  };

  for (const cols of accuracyCsvRows) {
    if (cols.length >= 9 && cols[4] !== '' && cols[6] !== '') {
      const cityName = cols[0].trim();
      const slug = getCitySlugFromName(cityName);
      const mtype: 'max' | 'min' = cols[2].trim() === 'کمینه' ? 'min' : 'max';
      const fVal = Number(cols[4]);
      const rawAVal = Number(cols[6]);
      if (Number.isNaN(fVal) || Number.isNaN(rawAVal)) continue;
      // Skip legacy missing-data placeholder rows (e.g. 0.00 / 0.0, 9.1 / 0.0, or 0.0 / 8.0)
      if (
        (fVal === 0 && rawAVal === 0) ||
        (rawAVal === 0 && Math.abs(fVal) >= 6) ||
        (fVal === 0 && Math.abs(rawAVal) >= 6)
      ) {
        continue;
      }
      const dateStr = cols[1].trim();
      const key = `${slug}|${dateStr}|${mtype}`;
      const mkt = marketByKey.get(key);
      const resolved = resolveAuthoritativeActual(mkt, rawAVal);
      const aVal = resolved.actual;

      // Never allow provisional (unsettled METAR/HKO-recorded) or archive-tainted records to distort displayed city accuracy stats
      if (
        isProvisionalResolution(dateStr, resolved.source) ||
        isArchiveTaintedRecord({
          city: slug,
          date: dateStr,
          isMin: mtype === 'min',
          actual_temp: aVal,
          observed_intraday_temp: mkt?.observed_intraday_temp ?? null,
          resolution_actual_source: resolved.source,
        })
      ) {
        seenKeys.add(key);
        continue;
      }

      const absErr = Math.abs(fVal - aVal);
      accRecords.push({
        city: slug,
        city_name: getCityName(slug, cityName),
        date: dateStr,
        market_type: mtype,
        forecast_mean: fVal,
        actual_temp: aVal,
        abs_error: absErr,
        signed_bias: aVal - fVal,
      });
      seenKeys.add(key);
    }
  }

  for (const m of allMarkets) {
    const mtype: 'max' | 'min' = m.market_type === 'min' ? 'min' : 'max';
    const key = `${m.city}|${m.date}|${mtype}`;
    if (
      m.status &&
      RESOLVED_LIKE_STATUSES.has(m.status) &&
      m.forecast_mean != null &&
      m.actual_temp != null &&
      !seenKeys.has(key)
    ) {
      const fVal = Number(m.forecast_mean);
      const resolved = resolveAuthoritativeActual(m, Number(m.actual_temp));
      const aVal = resolved.actual;
      if (
        !Number.isFinite(fVal) ||
        !Number.isFinite(aVal) ||
        (fVal === 0 && aVal === 0) ||
        (aVal === 0 && Math.abs(fVal) >= 6) ||
        (fVal === 0 && Math.abs(aVal) >= 6) ||
        isProvisionalResolution(m.date, resolved.source) ||
        isArchiveTaintedRecord({
          city: m.city,
          date: m.date,
          isMin: mtype === 'min',
          actual_temp: aVal,
          observed_intraday_temp: m.observed_intraday_temp ?? null,
          resolution_actual_source: resolved.source,
        })
      ) {
        seenKeys.add(key);
        continue;
      }
      accRecords.push({
        city: m.city,
        city_name: getCityName(m.city, m.city_name),
        date: m.date,
        market_type: mtype,
        forecast_mean: fVal,
        actual_temp: aVal,
        abs_error: Math.abs(fVal - aVal),
        signed_bias: aVal - fVal,
      });
      seenKeys.add(key);
    }
  }

  const grouped = new Map<string, AccuracyRecord[]>();
  for (const r of accRecords) {
    const gk = `${r.city}|${r.market_type}`;
    const list = grouped.get(gk);
    if (list) list.push(r);
    else grouped.set(gk, [r]);
  }

  for (const cSlug of Object.keys(LOCATIONS)) {
    const gk = `${cSlug}|max`;
    if (!grouped.has(gk) && `${cSlug}_D0` in calibrationData) {
      grouped.set(gk, []);
    }
  }

  const profiles = new Map<string, CityFormProfile>();
  for (const [gk, records] of grouped.entries()) {
    const [slug, mtypeRaw] = gk.split('|');
    const mtype: 'max' | 'min' = mtypeRaw === 'min' ? 'min' : 'max';
    records.sort((a, b) => a.date.localeCompare(b.date));

    const isUs = US_CITIES.has(slug);
    const unit: 'C' | 'F' = isUs ? 'F' : 'C';
    // Dynamic rolling 14-day recent window vs prior history (never frozen at a hardcoded date)
    const activeRecent = records.slice(-14);
    const older = records.length >= 17 ? records.slice(0, -14) : [];

    const rHits = activeRecent.filter((r) => isExactBucketHit(r.forecast_mean, r.actual_temp, isUs)).length;
    const rW1 = activeRecent.filter((r) => isWithinOneBucketHit(r.forecast_mean, r.actual_temp, isUs)).length;
    let rMae =
      activeRecent.length > 0
        ? activeRecent.reduce((s, r) => s + r.abs_error, 0) / activeRecent.length
        : isUs
          ? 1.2
          : 0.65;
    let rBias =
      activeRecent.length > 0 ? activeRecent.reduce((s, r) => s + r.signed_bias, 0) / activeRecent.length : 0.0;

    let recentNEff = activeRecent.length;
    let recentHitPct = activeRecent.length > 0 ? Number(((rHits / activeRecent.length) * 100).toFixed(1)) : 0.0;
    let recentW1Pct = activeRecent.length > 0 ? Number(((rW1 / activeRecent.length) * 100).toFixed(1)) : 0.0;

    let oldNEff = older.length;
    let oldHitPct: number | null = null;
    let oldMae: number | null = null;
    let oldBias: number | null = null;
    if (older.length >= 3) {
      const oHits = older.filter((r) => isExactBucketHit(r.forecast_mean, r.actual_temp, isUs)).length;
      oldHitPct = Number(((oHits / older.length) * 100).toFixed(1));
      oldMae = Number((older.reduce((s, r) => s + r.abs_error, 0) / older.length).toFixed(2));
      oldBias = Number((older.reduce((s, r) => s + r.signed_bias, 0) / older.length).toFixed(2));
    }

    const calKey = mtype === 'min' ? `${slug}_min_D0` : `${slug}_D0`;
    const calEntry = calibrationData[calKey];
    const minDirectRecords = mtype === 'max' && GEO_UPGRADED_CITIES.has(slug) ? 5 : 10;

    if (calEntry && activeRecent.length < minDirectRecords) {
      const calMae = Number(calEntry.live_mae ?? calEntry.base_mae ?? rMae);
      const calNTotal = Math.floor(Number(calEntry.n_live ?? calEntry.n_samples ?? 30));
      const calNRec = Math.max(Math.floor(Number(calEntry.recent_14d_n ?? 14)), 10);
      const sEff = Math.max(0.28, calMae / 0.9488);
      const w0 = isUs ? 1.0 : 0.52;
      const w1 = isUs ? 3.0 : 1.52;
      const calHitProb = Math.max(0.15, Math.min(0.92, 2.0 * studentTCdf5(w0 / sEff) - 1.0));
      const calW1Prob = Math.max(calHitProb, Math.min(0.99, 2.0 * studentTCdf5(w1 / sEff) - 1.0));

      const priorRecN = Math.max(0, calNRec - activeRecent.length);
      recentNEff = activeRecent.length + priorRecN;
      if (recentNEff > 0) {
        const sumErr = activeRecent.reduce((s, r) => s + r.abs_error, 0);
        const sumBias = activeRecent.reduce((s, r) => s + r.signed_bias, 0);
        rMae = (sumErr + priorRecN * calMae) / recentNEff;
        const calRecBias = -Number(calEntry.recent_14d_bias ?? calEntry.live_bias_raw ?? 0);
        rBias = (sumBias + priorRecN * calRecBias) / recentNEff;
        recentHitPct = Number((((rHits + priorRecN * calHitProb) / recentNEff) * 100).toFixed(1));
        recentW1Pct = Number((((rW1 + priorRecN * calW1Prob) / recentNEff) * 100).toFixed(1));
      }

      if (oldHitPct == null && calNTotal > recentNEff) {
        oldNEff = calNTotal - activeRecent.length;
        oldMae = Number(Number(calEntry.base_mae ?? calMae).toFixed(2));
        const sOld = Math.max(0.28, oldMae / 0.9488);
        oldHitPct = Number((Math.max(0.15, Math.min(0.92, 2.0 * studentTCdf5(w0 / sOld) - 1.0)) * 100).toFixed(1));
        oldBias = Number((-Number(calEntry.live_bias_raw ?? calEntry.base_bias_raw ?? 0)).toFixed(2));
      }
    } else if (calEntry && oldHitPct == null) {
      const calMae = Number(calEntry.base_mae ?? calEntry.live_mae ?? rMae);
      const calNTotal = Math.floor(Number(calEntry.n_live ?? calEntry.n_samples ?? 30));
      oldNEff = Math.max(10, calNTotal - activeRecent.length);
      oldMae = Number(calMae.toFixed(2));
      const w0 = isUs ? 1.0 : 0.52;
      const sOld = Math.max(0.28, oldMae / 0.9488);
      oldHitPct = Number((Math.max(0.15, Math.min(0.92, 2.0 * studentTCdf5(w0 / sOld) - 1.0)) * 100).toFixed(1));
      oldBias = Number((-Number(calEntry.base_bias_raw ?? 0)).toFixed(2));
    }

    const hitDelta = oldHitPct != null ? Number((recentHitPct - oldHitPct).toFixed(1)) : null;

    // Shadow & Sub-models (also build chronological submodel history for walk-forward Do-No-Harm BMA validation)
    const shadowErrs: number[] = [];
    const calErrs: number[] = [];
    let shadowHits = 0;
    let calHits = 0;
    const submodelErrs: Record<string, number[]> = {};
    const submodelSignedErrs: Record<string, number[]> = {};
    const resolvedWithModels: Array<{
      date: string;
      actual: number;
      forecastCal: number;
      modelsRaw: Record<string, number | null>;
    }> = [];
    const cleanHistory: HistoricalSubmodelDay[] = [];
    const cityDna = getCityClimateDna(slug);
    const dnaAllowedModels = new Set(cityDna.nwpModels.map((nm) => nm.key));

    for (const r of records) {
      if (r.date < '2026-09-25') continue;
      const mkt = marketByKey.get(`${slug}|${r.date}|${mtype}`);
      if (!mkt) continue;
      const actual = r.actual_temp;
      // Exclude Open-Meteo Archive-contaminated settlements from submodel & calibration training!
      if (
        isArchiveTaintedRecord({
          city: slug,
          date: r.date,
          isMin: mtype === 'min',
          actual_temp: actual,
          observed_intraday_temp: mkt.observed_intraday_temp ?? null,
          resolution_actual_source: mkt.resolution_actual_source ?? null,
        })
      ) {
        continue;
      }
      const fCal = mkt.forecast_mean;
      const fSh = mkt.forecast_mean_shadow;
      if (fCal != null && fSh != null) {
        calErrs.push(Math.abs(Number(fCal) - actual));
        shadowErrs.push(Math.abs(Number(fSh) - actual));
        if (isExactBucketHit(Number(fCal), actual, isUs)) calHits++;
        if (isExactBucketHit(Number(fSh), actual, isUs)) shadowHits++;
      }
      const modelsRaw = mkt.model_means_raw || {};
      let validModelCount = 0;
      for (const [mname, mval] of Object.entries(modelsRaw)) {
        if (mval != null && Number.isFinite(Number(mval))) {
          validModelCount++;
          if (!submodelErrs[mname]) submodelErrs[mname] = [];
          if (!submodelSignedErrs[mname]) submodelSignedErrs[mname] = [];
          submodelErrs[mname].push(Math.abs(Number(mval) - actual));
          submodelSignedErrs[mname].push(actual - Number(mval));
        }
      }
      if (validModelCount >= 1) {
        cleanHistory.push({ date: r.date, actual, modelsRaw });
      }
      if (fCal != null && validModelCount >= 2) {
        resolvedWithModels.push({
          date: r.date,
          actual,
          forecastCal: Number(fCal),
          modelsRaw,
        });
      }
    }

    const rawShadowMae =
      shadowErrs.length >= 2 ? Number((shadowErrs.reduce((a, b) => a + b, 0) / shadowErrs.length).toFixed(2)) : null;
    const calibratedMae =
      calErrs.length >= 2 ? Number((calErrs.reduce((a, b) => a + b, 0) / calErrs.length).toFixed(2)) : null;
    const rawShadowHitPct =
      shadowErrs.length >= 2 ? Number(((shadowHits / shadowErrs.length) * 100).toFixed(1)) : null;
    const calibratedHitPct =
      calErrs.length >= 2 ? Number(((calHits / calErrs.length) * 100).toFixed(1)) : null;

    const submodelMaes: Record<string, number> = {};
    const submodelRmses: Record<string, number> = {};
    const submodelBiases: Record<string, number> = {};
    const submodelDebiasedMses: Record<string, number> = {};
    const submodelWeights: Record<string, number> = {};
    let bestSubmodel: string | null = null;
    let worstSubmodel: string | null = null;
    let bestMae = 999.0;
    let worstMae = -1.0;

    for (const [mname, errs] of Object.entries(submodelErrs)) {
      if (errs.length >= 2) {
        const recentErrs = errs.slice(-21);
        const recentSigned = (submodelSignedErrs[mname] || []).slice(-21);
        const nE = recentErrs.length;
        const ewW = recentErrs.map((_, idx) => Math.exp(-0.1 * (nE - 1 - idx)));
        const wTot = ewW.reduce((a, b) => a + b, 0) || 1.0;
        const mMae = Number((recentErrs.reduce((s, e, i) => s + e * ewW[i], 0) / wTot).toFixed(2));
        const mRmse = Number(Math.sqrt(recentErrs.reduce((s, e, i) => s + e * e * ewW[i], 0) / wTot).toFixed(2));
        const mBias =
          recentSigned.length === nE
            ? Number((recentSigned.reduce((s, e, i) => s + e * ewW[i], 0) / wTot).toFixed(3))
            : 0;
        const mDebiasedMse =
          recentSigned.length === nE
            ? recentSigned.reduce((s, e, i) => s + (e - mBias) * (e - mBias) * ewW[i], 0) / wTot
            : mRmse * mRmse;

        submodelMaes[mname] = mMae;
        submodelRmses[mname] = mRmse;
        submodelBiases[mname] = mBias;
        submodelDebiasedMses[mname] = mDebiasedMse;
        const isActiveDnaModel = dnaAllowedModels.has(mname) && !cityDna.shadowModels.includes(mname);
        if (isActiveDnaModel && mMae < bestMae) {
          bestMae = mMae;
          bestSubmodel = mname;
        }
        if (mMae > worstMae) {
          worstMae = mMae;
          worstSubmodel = mname;
        }
      }
    }

    const mseVals = Object.values(submodelDebiasedMses);
    if (mseVals.length > 0) {
      const minRmse = Math.max(0.25, Math.sqrt(Math.min(...mseVals)));
      const varFloor = isUs ? 0.25 : 0.1;
      const rawW: Record<string, number> = {};
      const dnaPrior = mtype === 'min' ? cityDna.minPrior : cityDna.maxPrior;
      for (const [mname, mseVal] of Object.entries(submodelDebiasedMses)) {
        // Respect each city's Climate DNA: never give weight to banned models (e.g. JMA, toxic MF)
        // and only prune GEM when DNA excludes it (allowing GEM for Mexico City & Seattle!).
        if (!dnaAllowedModels.has(mname) && !(mname in dnaPrior)) {
          rawW[mname] = 0;
          continue;
        }
        if (cityDna.shadowModels.includes(mname)) {
          rawW[mname] = 0;
          continue;
        }
        const rmsVal = Math.sqrt(Math.max(0.01, mseVal));
        const ratio = rmsVal / minRmse;
        const penalty = ratio > 1.65 ? 0.04 : ratio > 1.35 ? 0.2 : ratio > 1.18 ? 0.55 : 1.0;
        rawW[mname] = (1.0 / (mseVal + varFloor)) * penalty;
      }
      const invSum = Object.values(rawW).reduce((a, b) => a + b, 0) || 1.0;
      for (const [mname, rw] of Object.entries(rawW)) {
        submodelWeights[mname] = Number((rw / invSum).toFixed(3));
      }
    }

    // Strict Zero-Lookahead Walk-Forward Champion-Challenger Validation for Do-No-Harm BMA Rescue
    let bmaRescueActive = false;
    let bmaValMae: number | null = null;
    let calValMae: number | null = null;
    if (resolvedWithModels.length >= 12) {
      let valCalAbs = 0;
      let valBmaAbs = 0;
      let valCalHits = 0;
      let valBmaHits = 0;
      let valN = 0;
      const valStart = Math.max(6, resolvedWithModels.length - 14);
      const varFloor = isUs ? 0.25 : 0.1;

      for (let j = valStart; j < resolvedWithModels.length; j++) {
        const cur = resolvedWithModels[j];
        const past = resolvedWithModels.slice(Math.max(0, j - 21), j);
        let pNum = 0;
        let pDen = 0;
        for (const [mk, mv] of Object.entries(cur.modelsRaw)) {
          if (mv == null || !Number.isFinite(Number(mv))) continue;
          if (mtype === 'max' && mk === 'gem' && GEM_PRUNED_CITIES.has(slug)) continue;
          const mp = past.filter((x) => x.modelsRaw[mk] != null && Number.isFinite(Number(x.modelsRaw[mk])));
          if (mp.length < 5) continue;
          let bn = 0;
          let wt = 0;
          for (let k = 0; k < mp.length; k++) {
            const w = Math.exp(-0.1 * (mp.length - 1 - k));
            bn += w * (mp[k].actual - Number(mp[k].modelsRaw[mk]));
            wt += w;
          }
          const mb = bn / wt;
          let ms = 0;
          for (let k = 0; k < mp.length; k++) {
            const w = Math.exp(-0.1 * (mp.length - 1 - k));
            const e = mp[k].actual - (Number(mp[k].modelsRaw[mk]) + mb);
            ms += w * e * e;
          }
          const iv = 1.0 / (ms / wt + varFloor);
          pNum += iv * (Number(mv) + mb);
          pDen += iv;
        }
        if (pDen > 0) {
          const bmaPred = pNum / pDen;
          valCalAbs += Math.abs(cur.actual - cur.forecastCal);
          valBmaAbs += Math.abs(cur.actual - bmaPred);
          if (isExactBucketHit(cur.forecastCal, cur.actual, isUs)) valCalHits++;
          if (isExactBucketHit(bmaPred, cur.actual, isUs)) valBmaHits++;
          valN++;
        }
      }

      if (valN >= 7) {
        calValMae = Number((valCalAbs / valN).toFixed(2));
        bmaValMae = Number((valBmaAbs / valN).toFixed(2));
        const champHitRate = valCalHits / valN;
        // DO-NO-HARM GATE: only rescue when Champion exact hit < 50%, Challenger beats MAE by >= 10%, AND exact hits >= Champion
        if (champHitRate < 0.5 && bmaValMae <= calValMae * 0.9 && valBmaHits >= valCalHits) {
          bmaRescueActive = true;
        }
      }
    }

    const signFlip = Boolean(
      oldBias != null && Math.abs(oldBias) >= 0.45 && Math.abs(rBias) >= 0.45 && oldBias * rBias < 0,
    );

    let gateDecision: CityFormProfile['gate_decision'] = 'use_calibrated';
    let gateReason = 'کالیبراسیون فعلی دقیق و سودده است';
    if (bmaRescueActive) {
      gateDecision = 'smart_submodel_blend';
      gateReason = `نجات هوشمند BMA (اعتبارسنجی ۱۴ روزه: خطا از ${calValMae}° به ${bmaValMae}° کاهش یافت)`;
    } else if (
      recentHitPct < 50 &&
      rawShadowMae != null &&
      calibratedMae != null &&
      calibratedMae > rawShadowMae + 0.15 &&
      Math.abs(rBias) < 0.35
    ) {
      gateDecision = 'revert_to_shadow';
      gateReason = `گیت سود-محور: مدل خام (MAE=${rawShadowMae}°) دقیق‌تر از کالیبره (${calibratedMae}°) بود → بازگشت خودکار به خام`;
    } else if (signFlip && recentHitPct < 52) {
      gateDecision = 'sign_flip_damped';
      gateReason = `چرخش فصل شناسایی شد (بایاس قدیم ${oldBias! >= 0 ? '+' : ''}${oldBias!.toFixed(2)}° در برابر جدید ${rBias >= 0 ? '+' : ''}${rBias.toFixed(2)}°) → تعدیل بایاس قدیمی`;
    } else if (GEO_UPGRADED_CITIES.has(slug) && mtype === 'max') {
      gateDecision = 'use_calibrated';
      gateReason = 'کالیبراسیون ژئوفیزیکی ایستگاه و تک‌بودجه‌ای (Single-Budget EWMA) فعال است';
    } else if (bestSubmodel && bestMae + 0.2 < rMae && recentHitPct < 50) {
      gateDecision = 'smart_submodel_blend';
      gateReason = `وزن‌دهی هوشمند زیرمدل‌ها (برترین مدل اخیر: ${bestSubmodel.toUpperCase()} با خطای ${bestMae}°)`;
    }

    let formStatus: CityFormProfile['form_status'];
    let formLabel: string;
    if (recentHitPct >= 58 || (recentHitPct >= 48 && rMae <= (isUs ? 1.15 : 0.58))) {
      formStatus = 'hot';
      formLabel = `🔥 روی فرم (${recentHitPct}%)`;
    } else if (hitDelta != null && hitDelta <= -20) {
      formStatus = 'cold_drop';
      formLabel = `⚠️ افت اخیر (${recentHitPct}% vs ${oldHitPct}% قدیم)`;
    } else if (recentHitPct >= 42) {
      formStatus = 'stable';
      formLabel = `✅ باثبات (${recentHitPct}%)`;
    } else {
      formStatus = 'weak';
      formLabel = `❄️ ضعیف (${recentHitPct}%)`;
    }

    profiles.set(gk, {
      city: slug,
      city_name: getCityName(slug),
      market_type: mtype,
      unit,
      is_us: isUs,
      recent_n: recentNEff,
      recent_hit_pct: recentHitPct,
      recent_within1_pct: recentW1Pct,
      recent_mae: Number(rMae.toFixed(2)),
      recent_bias: Number(rBias.toFixed(2)),
      old_n: oldNEff,
      old_hit_pct: oldHitPct,
      old_mae: oldMae,
      old_bias: oldBias,
      hit_delta_pct: hitDelta,
      form_status: formStatus,
      form_label: formLabel,
      raw_shadow_mae: rawShadowMae,
      calibrated_mae: calibratedMae,
      raw_shadow_hit_pct: rawShadowHitPct,
      calibrated_hit_pct: calibratedHitPct,
      gate_decision: gateDecision,
      gate_reason: gateReason,
      sign_flip_detected: signFlip,
      best_submodel: bestSubmodel,
      worst_submodel: worstSubmodel,
      submodel_maes: submodelMaes,
      submodel_weights: submodelWeights,
      submodel_biases: submodelBiases,
      bma_rescue_active: bmaRescueActive,
      bma_val_mae: bmaValMae,
      cal_val_mae: calValMae,
      climate_label: cityDna.climateLabelFa,
      clean_history_count: cleanHistory.length,
      clean_history: cleanHistory.slice(-16),
    });
  }

  return profiles;
}

export function enrichMarketWithSmartGate(m: MarketRecord, profile: CityFormProfile | null): MarketRecord {
  const enriched: MarketRecord = {
    ...m,
    city_form: profile,
    full_distribution: (m.full_distribution || []).map((b) => ({ ...b })),
  };

  const fCal = enriched.forecast_mean;
  const fSh = enriched.forecast_mean_shadow;
  const modelsRaw = enriched.model_means_raw || {};
  const unitRaw = String(enriched.unit || (US_CITIES.has(enriched.city || '') ? 'F' : 'C'));
  const unitNorm: 'C' | 'F' = unitRaw.toUpperCase().includes('F') ? 'F' : 'C';
  const baseSigma = Number(enriched.sigma || (unitNorm === 'F' ? 1.8 : 1.2));
  const citySlug = enriched.city || '';
  const isMinMkt = enriched.market_type === 'min';
  const isTargetCity = (GEO_UPGRADED_CITIES.has(citySlug) && !isMinMkt) || isMinMkt;

  let smartMean: number | null = fCal != null ? Number(fCal) : null;

  const cityDna = getCityClimateDna(citySlug);
  const dnaAllowedSet = new Set(cityDna.nwpModels.map((nm) => nm.key));
  const dnaPriorMap = isMinMkt ? cityDna.minPrior : cityDna.maxPrior;
  const bmaWeights = enriched.dna_weights || profile?.submodel_weights || {};
  const validModels: Record<string, number> = {};
  for (const [mk, mv] of Object.entries(modelsRaw)) {
    if (mv == null || !Number.isFinite(Number(mv))) continue;
    if (cityDna.shadowModels.includes(mk)) continue;
    if (!dnaAllowedSet.has(mk) && !(mk in dnaPriorMap)) continue;
    validModels[mk] = Number(mv);
  }
  // Fallback if legacy market only contains models outside DNA prior
  if (Object.keys(validModels).length === 0) {
    for (const [mk, mv] of Object.entries(modelsRaw)) {
      if (mv != null && Number.isFinite(Number(mv)) && mk !== 'jma') {
        validModels[mk] = Number(mv);
      }
    }
  }

  let modelSpread = enriched.model_spread ?? null;
  const validEntries = Object.entries(validModels);
  if (validEntries.length > 0) {
    let wSum = 0;
    let vSum = 0;
    for (const [mk, mv] of validEntries) {
      const w = Number(bmaWeights[mk] ?? dnaPriorMap[mk] ?? 1.0 / validEntries.length);
      if (w <= 0) continue;
      vSum += mv * w;
      wSum += w;
    }
    if (wSum > 0) {
      const bmaMean = vSum / wSum;
      if (modelSpread == null && validEntries.length >= 2) {
        let varS = 0;
        for (const [mk, mv] of validEntries) {
          const w = Number(bmaWeights[mk] ?? dnaPriorMap[mk] ?? 0);
          if (w > 0) varS += (w / wSum) * (mv - bmaMean) * (mv - bmaMean);
        }
        modelSpread = Number(Math.sqrt(Math.max(0, varS)).toFixed(3));
      }
    }
  }
  enriched.model_spread = modelSpread;

  if (enriched.dna_applied && fCal != null) {
    // Unified path: weatherScan already ran Per-City Climate DNA + Seasonal Regime-Shift Engine
    smartMean = Number(Number(fCal).toFixed(2));
  } else if (profile && fCal != null) {
    const gd = profile.gate_decision;
    if (gd === 'smart_submodel_blend' && profile.bma_rescue_active) {
      const bmaVal = computeDebiasedBmaForecast(
        modelsRaw,
        profile.submodel_biases || {},
        bmaWeights,
        citySlug,
        unitNorm,
        isMinMkt,
      );
      if (bmaVal != null) {
        smartMean = Number((0.65 * bmaVal + 0.35 * Number(fCal)).toFixed(2));
      } else {
        smartMean = Number(Number(fCal).toFixed(2));
      }
    } else if (
      Object.keys(modelsRaw).length >= 2 &&
      (profile.recent_hit_pct < 55 || isMinMkt || Math.abs(Number(enriched.applied_calibration_bias ?? 0)) >= 0.5)
    ) {
      // Seamless bridge for legacy open markets not yet re-scanned by DNA engine
      const dnaRes = computeCityDnaAdaptiveModel({
        citySlug,
        unit: unitNorm,
        isMin: isMinMkt,
        modelMeansRaw: modelsRaw,
        cleanHistory: profile.clean_history || [],
      });
      if (dnaRes.forecastMean != null) {
        smartMean = dnaRes.forecastMean;
        enriched.dna_weights = dnaRes.weights;
        enriched.dna_reason = dnaRes.reason;
        enriched.dna_regime_reset = dnaRes.regimeResetDetected;
      } else {
        smartMean = Number(Number(fCal).toFixed(2));
      }
    } else if (gd === 'revert_to_shadow' && fSh != null) {
      smartMean = Number(Number(fSh).toFixed(2));
    } else if (gd === 'sign_flip_damped' && fSh != null) {
      smartMean = Number((0.5 * Number(fCal) + 0.5 * Number(fSh)).toFixed(2));
    } else if (isTargetCity) {
      smartMean = Number(Number(fCal).toFixed(2));
    } else {
      smartMean = Number(Number(fCal).toFixed(2));
    }
  }

  // Enforce physically realistic minimum sigma floor + spread-aware uncertainty inflation
  // ONLY when weatherScan has not already applied dynamic spread-skill sigma (avoids double-inflation).
  const minPreTightenSigma = unitNorm === 'F' ? 1.35 : 0.85;
  let sigma = Math.max(minPreTightenSigma, baseSigma);
  if (!enriched.sigma_spread_applied && modelSpread != null && modelSpread > 0) {
    sigma = Number(Math.hypot(sigma, 0.5 * modelSpread).toFixed(3));
  }

  const loc = LOCATIONS[citySlug];
  // Hong Kong resolves via downtown Hong Kong Observatory (HKO), NOT Chek Lap Kok airport (VHHH).
  // Treat legacy Hong Kong readings lacking `observed_intraday_source: 'hko_official'` as non-authoritative proxy readings.
  const isProxyStation = Boolean(
    enriched.observed_intraday_source === 'proxy_metar' ||
      (loc?.resolve_source === 'hko' && enriched.observed_intraday_source !== 'hko_official'),
  );
  const obsDateMatches =
    !enriched.observed_intraday_date || enriched.observed_intraday_date === enriched.date;

  // Physics-based Intraday METAR Diurnal Nowcast Assimilation (D0 only; strictly NO-OP on D1/D2)
  if (smartMean != null && enriched.status === 'open' && loc) {
    const now = new Date();
    const { localDate, localHourDecimal } = getLocalDateAndHour(loc.tz, now);
    const isLocalToday = enriched.date === localDate;
    if (
      isLocalToday &&
      obsDateMatches &&
      (enriched.observed_intraday_temp != null || enriched.metar_latest_temp != null)
    ) {
      let metarObsAgeMinutes: number | null = null;
      let expectedHourTemp: number | null = null;
      if (enriched.metar_obs_time) {
        const obsDate = new Date(enriched.metar_obs_time);
        if (!Number.isNaN(obsDate.getTime())) {
          metarObsAgeMinutes = (now.getTime() - obsDate.getTime()) / 60_000;
          const obsLocal = getLocalDateAndHour(loc.tz, obsDate);
          if (obsLocal.localDate === localDate && enriched.nwp_hourly_consensus) {
            expectedHourTemp = lookupInterpolatedHourlyTemp(
              enriched.nwp_hourly_consensus,
              localDate,
              obsLocal.localHourDecimal,
            );
          }
        }
      }
      if (expectedHourTemp == null && enriched.nwp_hourly_consensus) {
        expectedHourTemp = lookupInterpolatedHourlyTemp(
          enriched.nwp_hourly_consensus,
          localDate,
          localHourDecimal,
        );
      }
      // Only fall back to legacy scalar nwp_expected_hour_temp when metar_obs_time is fresh or hourly table is absent
      if (expectedHourTemp == null && (metarObsAgeMinutes == null || metarObsAgeMinutes <= 90)) {
        expectedHourTemp = enriched.nwp_expected_hour_temp ?? null;
      }

      const appliedBias =
        enriched.applied_calibration_bias != null && Number.isFinite(Number(enriched.applied_calibration_bias))
          ? Number(enriched.applied_calibration_bias)
          : fCal != null && fSh != null
            ? Number((Number(fCal) - Number(fSh)).toFixed(3))
            : 0;

      const nowcast = computeIntradayMetarNowcast({
        forecastMean: smartMean,
        baseSigma: sigma,
        unit: unitNorm,
        marketType: isMinMkt ? 'min' : 'max',
        isLocalToday: true,
        localHourDecimal,
        observedIntradayExtreme: enriched.observed_intraday_temp ?? null,
        observedLatestTemp: enriched.metar_latest_temp ?? null,
        nwpExpectedCurrentHourTemp: expectedHourTemp,
        appliedCalibrationBias: appliedBias,
        metarObsAgeMinutes,
        isProxyStation,
        peakHourLocal: cityDna.peakHourLocal,
      });
      smartMean = nowcast.adjustedMean;
      sigma = nowcast.adjustedSigma;
      enriched.intraday_nowcast_shift = nowcast.shift;
      enriched.intraday_sigma_factor = nowcast.sigmaFactor;
      enriched.intraday_nowcast_reason = nowcast.reason;
    }
  }

  enriched.smart_forecast_mean = smartMean;
  enriched.smart_sigma = sigma;

  const obsBound = !isProxyStation && obsDateMatches ? enriched.observed_intraday_temp : null;
  const compSigma = Math.max(unitNorm === 'C' ? 0.65 : 1.1, sigma * 0.78);
  const rawConsensus =
    validEntries.length > 0 ? validEntries.reduce((s, [, v]) => s + v, 0) / validEntries.length : null;
  const calShift = smartMean != null && rawConsensus != null ? smartMean - rawConsensus : 0;

  const fullDist = enriched.full_distribution || [];
  if (fullDist.length > 0 && smartMean != null) {
    const rawProbs: number[] = [];
    const eliminatedFlags: boolean[] = [];

    for (const b of fullDist) {
      const rng = b.range || [-999, 999];
      const [low, high] = rng;
      // Recompute intraday elimination strictly from authoritative same-day station observations
      // (never perpetuate stale/proxy elimination flags such as VHHH wiping out HKO's winning bucket!)
      let alreadyElim = false;
      if (obsBound != null) {
        const obVal = Number(obsBound);
        if (!Number.isNaN(obVal)) {
          // 0.2° safety buffer matching original Python strategy.py so a 0.1° METAR rounding quirk
          // never prematurely kills a live winning bucket.
          if (!isMinMkt && high < 998 && high < Math.floor(obVal - 0.2 + 0.5)) alreadyElim = true;
          else if (isMinMkt && low > -998 && low > Math.ceil(obVal + 0.2 - 0.5)) alreadyElim = true;
        }
      }

      if (alreadyElim) {
        eliminatedFlags.push(true);
        rawProbs.push(0);
        continue;
      }

      eliminatedFlags.push(false);
      const cHigh = high >= 998 ? 1.0 : studentTCdf5((high + 0.5 - smartMean) / sigma);
      const cLow = low <= -998 ? 0.0 : studentTCdf5((low - 0.5 - smartMean) / sigma);
      const pCons = Math.max(0.0005, cHigh - cLow);

      const bimodalThresh = unitNorm === 'F' ? 2.2 : 1.25;
      let pFinal = pCons;
      if (validEntries.length >= 2 && (modelSpread || 0) >= bimodalThresh) {
        let pMixSub = 0;
        let wTot = 0;
        for (const [mk, mv] of validEntries) {
          const w = Number(bmaWeights[mk] ?? 1.0 / validEntries.length);
          const mLoc = mv + calShift;
          const chM = high >= 998 ? 1.0 : studentTCdf5((high + 0.5 - mLoc) / compSigma);
          const clM = low <= -998 ? 0.0 : studentTCdf5((low - 0.5 - mLoc) / compSigma);
          pMixSub += w * Math.max(0.0005, chM - clM);
          wTot += w;
        }
        if (wTot > 0) {
          pMixSub /= wTot;
          pFinal = 0.78 * pCons + 0.22 * pMixSub;
        }
      }
      rawProbs.push(Math.max(0.0005, pFinal));
    }

    const pSum = rawProbs.reduce((a, b) => a + b, 0);
    let bestId: string | null = null;
    let bestBelief = -1;

    for (let idx = 0; idx < fullDist.length; idx++) {
      const b = fullDist[idx];
      const isElim = eliminatedFlags[idx];
      b.intraday_eliminated = isElim;
      const smp = isElim
        ? 0
        : pSum > 0
          ? Number((rawProbs[idx] / pSum).toFixed(4))
          : Number(Number(b.model_prob || 0).toFixed(4));

      const yp = Number(b.yes_price ?? b.ask ?? 0.001);
      const { effectivePrice: computedEffAsk, spread: computedSpread } = computeEffectiveEntryPrice(
        yp,
        b.best_bid,
        b.best_ask,
      );
      const spread = b.bid_ask_spread != null && b.bid_ask_spread > 0 ? b.bid_ask_spread : computedSpread;
      b.bid_ask_spread = spread || 0;

      let effAsk = Number(b.effective_ask ?? computedEffAsk ?? yp);
      if (b.effective_ask == null && spread > 0.03 && effAsk <= yp) {
        effAsk = Math.min(0.99, Number((yp + Math.min(0.08, (spread - 0.03) * 0.55)).toFixed(4)));
      }

      let sbp: number;
      let sev: number | null;
      let swingEdge: number;
      let swingUpsidePct: number;
      if (isElim) {
        sbp = 0;
        sev = -1;
        swingEdge = Number((-yp).toFixed(4));
        swingUpsidePct = -100;
      } else {
        sbp = Number((DEFAULT_BELIEF_MODEL_WEIGHT * smp + (1 - DEFAULT_BELIEF_MODEL_WEIGHT) * yp).toFixed(4));
        sev = effAsk > 0.001 ? Number(((sbp - effAsk) / effAsk).toFixed(4)) : (b.ev ?? null);
        swingEdge = Number((smp - yp).toFixed(4));
        swingUpsidePct = yp >= 0.01 ? Number(((swingEdge / yp) * 100).toFixed(1)) : 0;
      }

      b.smart_model_prob = smp;
      b.smart_belief_prob = sbp;
      b.smart_ev = sev;
      b.swing_edge = swingEdge;
      b.swing_upside_pct = swingUpsidePct;

      if (!isElim && sbp > bestBelief) {
        bestBelief = sbp;
        bestId = String(b.market_id);
      }
    }

    enriched.smart_main_market_id = bestId;
    for (const b of fullDist) {
      b.is_smart_main = String(b.market_id) === bestId;
    }

    const unitSym = unitNorm === 'F' ? '°F' : '°C';
    const inferredHorizon =
      enriched.horizon_days != null && Number.isFinite(Number(enriched.horizon_days))
        ? Number(enriched.horizon_days)
        : loc && enriched.date === getLocalDateAndHour(loc.tz).localDate
          ? 0
          : 1;
    enriched.signal_tiering = evaluateSignalTiering({
      citySlug,
      unit: unitNorm,
      isMin: isMinMkt,
      horizonDays: inferredHorizon,
      forecastMean: smartMean,
      modelSpread: modelSpread,
      observedIntradayTemp: obsBound != null ? Number(obsBound) : null,
      isProxyObs: isProxyStation,
      historicalWithin1Pct: profile?.recent_within1_pct ?? null,
      buckets: fullDist,
      labelForBucket: (b) => labelForRange(b.range, unitSym),
    });
  }

  return enriched;
}
