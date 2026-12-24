import { GEM_PRUNED_CITIES, GEO_UPGRADED_CITIES } from './locations';
import { getCityClimateDna, type NwpModelSpec } from './cityClimateDna';

export type { NwpModelSpec };

/**
 * Selects each city's dedicated Per-City Climate DNA NWP suite for Open-Meteo.
 * All models for a city are fetched inside ONE batched Open-Meteo HTTP call
 * (zero added scan latency; drops toxic JMA/MeteoFrance models and tracks shadow
 * HRRR / ECMWF AIFS models safely at 0% weight until walk-forward validated).
 */
export function selectRegionalNwpModels(citySlug: string): NwpModelSpec[] {
  return [...getCityClimateDna(citySlug).nwpModels];
}

/**
 * Maps station codes to valid 4-letter ICAO codes for aviationweather.gov METAR queries.
 * Hong Kong resolves via HKO, while live airport METAR uses VHHH.
 */
export function getMetarIcaoStation(station: string): string | null {
  const up = (station || '').trim().toUpperCase();
  if (up === 'HKO') return 'VHHH';
  if (/^[A-Z0-9]{4}$/.test(up)) return up;
  return null;
}

export interface RobustConsensusResult {
  mean: number | null;
  spread: number;
  usedModels: Record<string, number>;
  prunedModels: string[];
}

/**
 * Computes a clean multi-model consensus mean:
 * 1. Excludes GEM on max markets for GEM_PRUNED_CITIES (jeddah, seoul, tel-aviv)
 * 2. Prunes single-model outliers deviating from the median of the remaining models
 *    by > 1.5°C (> 2.7°F) when >= 3 models are available
 * 3. Uses optional inverse-variance BMA weights if provided, otherwise equal weight
 */
export function computeRobustConsensus(
  modelMeansRaw: Record<string, number | null | undefined>,
  citySlug: string,
  unit: 'C' | 'F',
  isMin: boolean,
  optionalWeights?: Record<string, number> | null,
): RobustConsensusResult {
  const candidates: Record<string, number> = {};
  const prunedModels: string[] = [];

  for (const [key, val] of Object.entries(modelMeansRaw || {})) {
    if (val == null || !Number.isFinite(Number(val))) continue;
    if (!isMin && key === 'gem' && GEM_PRUNED_CITIES.has(citySlug)) {
      prunedModels.push(`${key}:gem_pruned`);
      continue;
    }
    candidates[key] = Number(val);
  }

  const keys = Object.keys(candidates);
  if (keys.length === 0) {
    return { mean: null, spread: 0, usedModels: {}, prunedModels };
  }

  // Median-anchored outlier pruning when >= 3 models exist
  const outlierThreshold = unit === 'F' ? 2.7 : 1.5;
  const usedModels: Record<string, number> = { ...candidates };
  if (keys.length >= 3) {
    for (const k of keys) {
      const others = keys
        .filter((o) => o !== k)
        .map((o) => candidates[o])
        .sort((a, b) => a - b);
      const mid = Math.floor(others.length / 2);
      const medOther =
        others.length % 2 === 1 ? others[mid] : 0.5 * (others[mid - 1] + others[mid]);
      if (Math.abs(candidates[k] - medOther) > outlierThreshold && Object.keys(usedModels).length > 2) {
        delete usedModels[k];
        prunedModels.push(`${k}:outlier`);
      }
    }
  }

  const entries = Object.entries(usedModels);
  let wSum = 0;
  let vSum = 0;
  for (const [mk, mv] of entries) {
    const rawW = optionalWeights && mk in optionalWeights ? Number(optionalWeights[mk]) : 1.0;
    const w = Number.isFinite(rawW) && rawW > 0 ? rawW : 0;
    if (w <= 0) continue;
    vSum += mv * w;
    wSum += w;
  }

  // Fallback to equal weight if optionalWeights zeroed everything out
  if (wSum <= 0) {
    for (const [, mv] of entries) {
      vSum += mv;
      wSum += 1;
    }
  }

  const mean = Number((vSum / wSum).toFixed(2));
  const vals = entries.map(([, v]) => v);
  const spread =
    vals.length >= 2 ? Number(((Math.max(...vals) - Math.min(...vals)) / 2).toFixed(2)) : 0;

  return { mean, spread, usedModels, prunedModels };
}

export interface IntradayNowcastInput {
  forecastMean: number;
  baseSigma: number;
  unit: 'C' | 'F';
  marketType: 'max' | 'min';
  isLocalToday: boolean;
  localHourDecimal: number; // 0..24 in city's local timezone
  observedIntradayExtreme?: number | null; // today's max so far (for max) or min so far (for min)
  observedLatestTemp?: number | null; // most recent METAR thermometer reading
  nwpExpectedCurrentHourTemp?: number | null; // NWP hourly temperature expected at METAR observation hour
  /** Additive calibration bias already included in forecastMean (subtracted from raw anomaly to avoid double-counting) */
  appliedCalibrationBias?: number | null;
  /** Age of latest METAR reading in minutes; readings older than 90m are skipped for diurnal anomaly */
  metarObsAgeMinutes?: number | null;
  /** True when the live station is NOT the official Polymarket resolution station (e.g. VHHH proxy for HKO) */
  isProxyStation?: boolean;
  /** City-specific typical local afternoon peak hour (default 14.5; coastal ~13.5, dry plateau ~15.5) */
  peakHourLocal?: number;
}

export interface IntradayNowcastResult {
  adjustedMean: number;
  adjustedSigma: number;
  shift: number;
  sigmaFactor: number;
  active: boolean;
  reason: string | null;
}

/**
 * Physics-based Intraday METAR Diurnal Nowcast Assimilation + Afternoon Sigma Tightening.
 * - Strictly NO-OP for future days (D1/D2, i.e., isLocalToday === false)
 * - Gently assimilates live airport METAR vs bias-adjusted NWP hourly temperature anomaly
 *   matched to the exact METAR observation time (preventing time-drift & bias double-counting)
 * - Enforces physical monotonicity ONLY when the station is the actual resolution station
 * - Smoothly tightens sigma after solar peak with realistic lower floors
 */
export function computeIntradayMetarNowcast(input: IntradayNowcastInput): IntradayNowcastResult {
  const {
    forecastMean,
    baseSigma,
    unit,
    marketType,
    isLocalToday,
    localHourDecimal,
    observedIntradayExtreme,
    observedLatestTemp,
    nwpExpectedCurrentHourTemp,
    appliedCalibrationBias,
    metarObsAgeMinutes,
    isProxyStation,
    peakHourLocal,
  } = input;

  if (!isLocalToday) {
    return {
      adjustedMean: Number(forecastMean.toFixed(2)),
      adjustedSigma: Number(baseSigma.toFixed(3)),
      shift: 0,
      sigmaFactor: 1.0,
      active: false,
      reason: null,
    };
  }

  const maxShiftCap = unit === 'F' ? 1.8 : 1.0;
  const sigmaFloor = unit === 'F' ? 0.9 : 0.55;
  const postPeakCloseGap = unit === 'F' ? 2.2 : 1.2;
  const obsIsFresh = metarObsAgeMinutes == null || (Number.isFinite(metarObsAgeMinutes) && metarObsAgeMinutes <= 90);
  // Shift diurnal MAX ramp & post-peak anchoring smoothly to each city's physical peak hour
  const rawPeak = peakHourLocal != null && Number.isFinite(peakHourLocal) ? peakHourLocal : 14.5;
  const peakShift = Math.max(-1.2, Math.min(1.2, rawPeak - 14.5));

  let mean = forecastMean;
  let sigmaFactor = 1.0;
  const reasons: string[] = [];

  // 1. Live Diurnal Anomaly Assimilation (METAR latest vs bias-adjusted NWP expected at METAR hour)
  // Skip when observation is stale (> 90 min) or comes from a non-resolution proxy airport (e.g., VHHH vs HKO).
  if (
    !isProxyStation &&
    obsIsFresh &&
    observedLatestTemp != null &&
    Number.isFinite(observedLatestTemp) &&
    nwpExpectedCurrentHourTemp != null &&
    Number.isFinite(nwpExpectedCurrentHourTemp)
  ) {
    const biasOffset =
      appliedCalibrationBias != null && Number.isFinite(appliedCalibrationBias) ? appliedCalibrationBias : 0;
    const expectedAtStation = nwpExpectedCurrentHourTemp + biasOffset;
    const anomaly = observedLatestTemp - expectedAtStation;
    let weight = 0;

    if (marketType === 'max') {
      const rampStart = 9.0 + peakShift * 0.5;
      const peakStart = 12.0 + peakShift * 0.7;
      const peakEnd = 15.5 + peakShift;
      const fadeEnd = 17.5 + peakShift;
      if (localHourDecimal >= rampStart && localHourDecimal < peakStart) {
        // Morning heating ramp: 0.12 -> 0.30
        const span = Math.max(1.5, peakStart - rampStart);
        weight = 0.12 + ((localHourDecimal - rampStart) / span) * 0.18;
      } else if (localHourDecimal >= peakStart && localHourDecimal <= peakEnd) {
        // Peak solar heating window: 0.30 -> 0.42
        weight = 0.3 + Math.min(1, (localHourDecimal - peakStart) / 2.0) * 0.12;
      } else if (localHourDecimal > peakEnd && localHourDecimal <= fadeEnd) {
        // Late afternoon fade: 0.42 -> 0.15
        weight = 0.42 - ((localHourDecimal - peakEnd) / 2.0) * 0.27;
      }
    } else {
      // Min temperature occurs around pre-dawn / early morning (01:00 - 08:30 local)
      if (localHourDecimal >= 1.0 && localHourDecimal <= 7.5) {
        weight = 0.15 + Math.min(1, (localHourDecimal - 1.0) / 4.5) * 0.25;
      } else if (localHourDecimal > 7.5 && localHourDecimal <= 9.5) {
        weight = 0.4 - ((localHourDecimal - 7.5) / 2.0) * 0.25;
      }
    }

    if (weight > 0 && Math.abs(anomaly) >= (unit === 'F' ? 0.4 : 0.2)) {
      const rawShift = anomaly * weight;
      const clampedShift = Math.max(-maxShiftCap, Math.min(maxShiftCap, rawShift));
      mean += clampedShift;
      reasons.push(
        `انحراف زنده METAR (${anomaly >= 0 ? '+' : ''}${anomaly.toFixed(1)}°${unit} → اعمال ${clampedShift >= 0 ? '+' : ''}${clampedShift.toFixed(2)}°)`,
      );
    }
  }

  // 2. Post-Peak Anchoring & Dynamic Sigma Tightening (only from the official resolution station!)
  if (!isProxyStation && observedIntradayExtreme != null && Number.isFinite(observedIntradayExtreme)) {
    if (marketType === 'max') {
      // Physical lower bound: daily maximum cannot be below what already occurred today at the resolution station
      if (observedIntradayExtreme > mean) {
        mean = observedIntradayExtreme;
        reasons.push(`کف فیزیکی METAR (${observedIntradayExtreme.toFixed(1)}°${unit})`);
      }

      // Afternoon sigma tightening anchored to the city's physical peak hour
      const tightenStart = 13.5 + peakShift;
      const postPeakStart = 16.0 + peakShift;
      if (localHourDecimal >= tightenStart && localHourDecimal < postPeakStart) {
        const progress = (localHourDecimal - tightenStart) / 2.5;
        sigmaFactor = 1.0 - progress * 0.15; // 1.00 -> 0.85
      } else if (localHourDecimal >= postPeakStart) {
        const gapToForecast = Math.max(0, mean - observedIntradayExtreme);
        if (gapToForecast <= postPeakCloseGap) {
          const lateProgress = Math.min(1.0, (localHourDecimal - postPeakStart) / 3.5);
          const anchorWeight = 0.35 + lateProgress * 0.45; // 0.35 at postPeakStart -> 0.80 3.5h later
          mean = (1 - anchorWeight) * mean + anchorWeight * observedIntradayExtreme;
          sigmaFactor = Math.max(0.62, 0.85 - lateProgress * 0.23);
          reasons.push(`تثبیت پس از اوج گرمایش (σ×${sigmaFactor.toFixed(2)})`);
        } else {
          sigmaFactor = 0.88;
        }
      }
    } else {
      // Physical upper bound: daily minimum cannot be above what already occurred today
      if (observedIntradayExtreme < mean) {
        mean = observedIntradayExtreme;
        reasons.push(`سقف فیزیکی METAR (${observedIntradayExtreme.toFixed(1)}°${unit})`);
      }
      if (localHourDecimal >= 9.0) {
        const gapToForecast = Math.max(0, observedIntradayExtreme - mean);
        if (gapToForecast <= postPeakCloseGap) {
          const postDawnProg = Math.min(1.0, (localHourDecimal - 9.0) / 4.0);
          const anchorWeight = 0.35 + postDawnProg * 0.45;
          mean = (1 - anchorWeight) * mean + anchorWeight * observedIntradayExtreme;
          sigmaFactor = Math.max(0.62, 0.85 - postDawnProg * 0.23);
          reasons.push(`تثبیت پس از کمینهٔ صبحگاهی (σ×${sigmaFactor.toFixed(2)})`);
        }
      }
    }
  }

  const adjustedMean = Number(mean.toFixed(2));
  const adjustedSigma = Number(Math.max(sigmaFloor, baseSigma * sigmaFactor).toFixed(3));
  const shift = Number((adjustedMean - forecastMean).toFixed(2));
  const effectiveSigmaFactor = baseSigma > 0 ? Number((adjustedSigma / baseSigma).toFixed(2)) : 1.0;
  const active = Math.abs(shift) >= 0.05 || effectiveSigmaFactor < 0.96;

  return {
    adjustedMean,
    adjustedSigma,
    shift,
    sigmaFactor: effectiveSigmaFactor,
    active,
    reason: active && reasons.length > 0 ? reasons.join(' • ') : null,
  };
}

/**
 * Helper: get fractional local hour (e.g., 14.5 for 14:30) and local YYYY-MM-DD in a given IANA timezone.
 */
export function getLocalDateAndHour(
  tz: string,
  now: Date = new Date(),
): { localDate: string; localHourDecimal: number } {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(now);
    const get = (t: string) => parts.find((p) => p.type === t)?.value || '00';
    const hour = Number(get('hour')) % 24;
    const minute = Number(get('minute'));
    return {
      localDate: `${get('year')}-${get('month')}-${get('day')}`,
      localHourDecimal: Number((hour + minute / 60).toFixed(2)),
    };
  } catch {
    return {
      localDate: now.toISOString().slice(0, 10),
      localHourDecimal: now.getUTCHours() + now.getUTCMinutes() / 60,
    };
  }
}

export interface RawMetarObservation {
  icaoId?: string;
  temp?: number | null;
  obsTime?: number; // Unix epoch seconds
  reportTime?: string;
  rawOb?: string;
  metarType?: string;
}

export interface LocalDayMetarSummary {
  maxC: number;
  minC: number;
  latestC: number;
  latestObsTime: number; // Unix epoch seconds
  latestObsIso: string;
  count: number;
}

/**
 * Extracts exact tenth-degree Celsius temperature from the METAR remark T-group (e.g. `T02220111` => +22.2°C,
 * `T10150050` => -1.5°C) when present, matching Polymarket's official resolution rule.
 */
export function parseMetarTenthTempC(rawOb?: string | null): number | null {
  if (!rawOb) return null;
  const rmkIdx = rawOb.indexOf('RMK');
  const searchStr = rmkIdx >= 0 ? rawOb.slice(rmkIdx) : rawOb;
  const m = /\bT([01])(\d{3})([01]\d{3})?\b/.exec(searchStr);
  if (!m) return null;
  const sign = m[1] === '1' ? -1 : 1;
  const val = (Number(m[2]) / 10) * sign;
  return Number.isFinite(val) ? Number(val.toFixed(1)) : null;
}

/**
 * Aggregates METAR observations strictly for ONE local calendar date in `tz`.
 * - Prevents yesterday's high/low from leaking into today's `observed_intraday_temp` across the 24h METAR window.
 * - Excludes special `SPECI` reports per Polymarket resolution rules.
 * - Prefers RMK T-group tenth-degree temperatures when available.
 */
export function aggregateMetarForLocalDate(
  observations: RawMetarObservation[],
  tz: string,
  targetLocalDate: string,
): LocalDayMetarSummary | null {
  let maxC = -Infinity;
  let minC = Infinity;
  let latestC = 0;
  let latestObsTime = -1;
  let count = 0;

  for (const obs of observations || []) {
    const rawOb = String(obs.rawOb || '').trim();
    const metarType = String(obs.metarType || '').trim().toUpperCase();
    if (metarType === 'SPECI' || /^SPECI\b/i.test(rawOb)) {
      continue;
    }

    const obsTs = Number(obs.obsTime ?? 0);
    if (!Number.isFinite(obsTs) || obsTs <= 0) continue;

    const obsDateObj = new Date(obsTs * 1000);
    const { localDate } = getLocalDateAndHour(tz, obsDateObj);
    if (localDate !== targetLocalDate) continue;

    const preciseC = parseMetarTenthTempC(rawOb);
    const fallbackC = obs.temp != null && Number.isFinite(Number(obs.temp)) ? Number(obs.temp) : null;
    const tC = preciseC != null ? preciseC : fallbackC;
    if (tC == null) continue;

    count++;
    if (tC > maxC) maxC = tC;
    if (tC < minC) minC = tC;
    if (obsTs >= latestObsTime) {
      latestObsTime = obsTs;
      latestC = tC;
    }
  }

  if (count === 0) return null;
  return {
    maxC: Number(maxC.toFixed(1)),
    minC: Number(minC.toFixed(1)),
    latestC: Number(latestC.toFixed(1)),
    latestObsTime,
    latestObsIso: new Date(latestObsTime * 1000).toISOString(),
    count,
  };
}

/**
 * Looks up interpolated NWP expected temperature for a given local date + fractional local hour
 * from a city's hourly consensus table (`"YYYY-MM-DDTHH" -> temp`).
 */
export function lookupInterpolatedHourlyTemp(
  hourlyConsensus: Record<string, number> | null | undefined,
  localDate: string,
  localHourDecimal: number,
): number | null {
  if (!hourlyConsensus) return null;
  const h0 = Math.max(0, Math.min(23, Math.floor(localHourDecimal)));
  const frac = Math.max(0, Math.min(1, localHourDecimal - h0));
  const k0 = `${localDate}T${String(h0).padStart(2, '0')}`;
  const v0 = hourlyConsensus[k0];
  if (v0 == null || !Number.isFinite(Number(v0))) return null;

  if (h0 < 23 && frac > 0.05) {
    const k1 = `${localDate}T${String(h0 + 1).padStart(2, '0')}`;
    const v1 = hourlyConsensus[k1];
    if (v1 != null && Number.isFinite(Number(v1))) {
      return Number((Number(v0) * (1 - frac) + Number(v1) * frac).toFixed(2));
    }
  }
  return Number(Number(v0).toFixed(2));
}

export interface ParsedOpenMeteoBatch {
  daily: Record<string, { max: Record<string, number>; min: Record<string, number> }>;
  /** Keyed by local date YYYY-MM-DD -> ("YYYY-MM-DDTHH" -> median NWP hourly temp) */
  hourlyByDate: Record<string, Record<string, number>>;
}

/**
 * Parses a single batched Open-Meteo multi-model response (`&models=ecmwf_ifs025,gfs_seamless,...`)
 * into per-date daily max/min model maps and per-date hourly median consensus curves.
 * Also seamlessly handles single-model un-suffixed responses as a fallback.
 */
export function parseOpenMeteoMultiModelResponse(
  payload: {
    daily?: Record<string, unknown>;
    hourly?: Record<string, unknown>;
  } | null,
  models: NwpModelSpec[],
  dates: string[],
  citySlug: string,
): ParsedOpenMeteoBatch {
  const daily: Record<string, { max: Record<string, number>; min: Record<string, number> }> = {};
  const hourlyBucketsByDate: Record<string, Record<string, number[]>> = {};
  for (const d of dates) {
    daily[d] = { max: {}, min: {} };
    hourlyBucketsByDate[d] = {};
  }
  if (!payload) return { daily, hourlyByDate: {} };

  const dObj = payload.daily || {};
  const dTimes = Array.isArray(dObj.time) ? (dObj.time as string[]) : [];
  const hObj = payload.hourly || {};
  const hTimes = Array.isArray(hObj.time) ? (hObj.time as string[]) : [];

  for (const { key, apiModel } of models) {
    const maxArr =
      (Array.isArray(dObj[`temperature_2m_max_${apiModel}`])
        ? (dObj[`temperature_2m_max_${apiModel}`] as Array<number | null>)
        : models.length === 1 && Array.isArray(dObj.temperature_2m_max)
          ? (dObj.temperature_2m_max as Array<number | null>)
          : []) || [];
    const minArr =
      (Array.isArray(dObj[`temperature_2m_min_${apiModel}`])
        ? (dObj[`temperature_2m_min_${apiModel}`] as Array<number | null>)
        : models.length === 1 && Array.isArray(dObj.temperature_2m_min)
          ? (dObj.temperature_2m_min as Array<number | null>)
          : []) || [];

    for (let i = 0; i < dTimes.length; i++) {
      const dt = dTimes[i];
      if (!daily[dt]) continue;
      if (maxArr[i] != null && Number.isFinite(Number(maxArr[i]))) {
        daily[dt].max[key] = Number(Number(maxArr[i]).toFixed(2));
      }
      if (minArr[i] != null && Number.isFinite(Number(minArr[i]))) {
        daily[dt].min[key] = Number(Number(minArr[i]).toFixed(2));
      }
    }

    // Skip shadow-only models (e.g. aifs/hrrr) when building active diurnal hourly baseline
    const cityDna = getCityClimateDna(citySlug);
    if (cityDna.shadowModels.includes(key)) continue;

    const hTemps =
      (Array.isArray(hObj[`temperature_2m_${apiModel}`])
        ? (hObj[`temperature_2m_${apiModel}`] as Array<number | null>)
        : models.length === 1 && Array.isArray(hObj.temperature_2m)
          ? (hObj.temperature_2m as Array<number | null>)
          : []) || [];

    for (let i = 0; i < hTimes.length; i++) {
      const ts = hTimes[i];
      if (!ts || ts.length < 13) continue;
      const dt = ts.slice(0, 10);
      if (!hourlyBucketsByDate[dt]) continue;
      if (hTemps[i] == null || !Number.isFinite(Number(hTemps[i]))) continue;
      const hourKey = ts.slice(0, 13);
      if (!hourlyBucketsByDate[dt][hourKey]) hourlyBucketsByDate[dt][hourKey] = [];
      hourlyBucketsByDate[dt][hourKey].push(Number(hTemps[i]));
    }
  }

  const hourlyByDate: Record<string, Record<string, number>> = {};
  for (const [dt, buckets] of Object.entries(hourlyBucketsByDate)) {
    const curve: Record<string, number> = {};
    for (const [hk, vals] of Object.entries(buckets)) {
      if (vals.length === 0) continue;
      const sorted = [...vals].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      const med = sorted.length % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
      curve[hk] = Number(med.toFixed(2));
    }
    hourlyByDate[dt] = curve;
  }

  return { daily, hourlyByDate };
}

export interface ScanDeltaPreviousState {
  yes_price?: number | null;
  model_prob?: number | null;
  scan3h_yes_price?: number | null;
  prev_scan3h_yes_price?: number | null;
  scan6h_yes_price?: number | null;
  prev_scan6h_yes_price?: number | null;
  scan3h_model_prob?: number | null;
  prev_scan3h_model_prob?: number | null;
  scan6h_model_prob?: number | null;
  prev_scan6h_model_prob?: number | null;
  prev_10m_yes_price?: number | null;
  yes_price_10m_change?: number | null;
  yes_price_10m_pct_change?: number | null;
  model_prob_10m_change?: number | null;
  model_prob_6h_change?: number | null;
}

export interface ScanDeltaResult {
  prev_scan6h_yes_price: number | null;
  scan6h_yes_price: number | null;
  yes_price_6h_change: number;
  yes_price_6h_pct_change: number;
  prev_scan6h_model_prob: number | null;
  scan6h_model_prob: number | null;
  model_prob_6h_change: number;
  model_prob_10m_change: number;
  model_prob_change: number;
  prev_10m_yes_price: number | null;
  yes_price_10m_change: number;
  yes_price_10m_pct_change: number;
  yes_price_change: number;
}

/**
 * Pure 3-hour & 10-minute delta engine for both model probability and market YES price.
 * - On 3h/daily scans (`scanKind === '3h'`):
 *   - Rotates the 3h baseline ONLY when `shouldRotateBaseline` is true (>= 105 min elapsed since last 3h baseline)
 *     so back-to-back scans or retries never wipe real 3h deltas to 0.0%.
 *   - Measures 3h change against the previous 3h baseline (`old.scan6h_*` when rotating, `old.prev_scan6h_*` when not).
 *   - Measures 10m change against the immediate prior `old.yes_price` / `old.model_prob`.
 * - On 10m price refresh (`scanKind === '10m'`):
 *   - Updates 10m price change vs immediate prior `old.yes_price`
 *   - Recomputes live 3h price change vs `old.scan6h_yes_price` (never leaving it stuck at 0!)
 *   - Preserves model probability 3h deltas untouched.
 */
export function computeScanDeltas(params: {
  scanKind: '3h' | '10m';
  shouldRotateBaseline: boolean;
  newYesPrice: number | null;
  newModelProb: number | null;
  prev: ScanDeltaPreviousState | null | undefined;
}): ScanDeltaResult {
  const { scanKind, shouldRotateBaseline, newYesPrice, newModelProb, prev } = params;
  const oldYes = prev?.yes_price ?? null;
  const oldModel = prev?.model_prob ?? null;

  const existing3hPriceAnchor = prev?.scan3h_yes_price ?? prev?.scan6h_yes_price ?? oldYes;
  const existingPrev3hPrice = prev?.prev_scan3h_yes_price ?? prev?.prev_scan6h_yes_price ?? existing3hPriceAnchor;

  const existing3hModelAnchor = prev?.scan3h_model_prob ?? prev?.scan6h_model_prob ?? oldModel;
  const existingPrev3hModel = prev?.prev_scan3h_model_prob ?? prev?.prev_scan6h_model_prob ?? existing3hModelAnchor;

  const calcPct = (diff: number, base: number | null): number => {
    if (base == null || Math.abs(diff) < 0.0005) return 0;
    if (base > 0.001) return Number(((diff / base) * 100).toFixed(1));
    return Number((diff * 100).toFixed(1));
  };

  if (scanKind === '10m') {
    const p10Diff =
      newYesPrice != null && oldYes != null ? Number((newYesPrice - oldYes).toFixed(4)) : 0;
    const p10Pct = calcPct(p10Diff, oldYes);

    const ref3hPrice = existing3hPriceAnchor ?? existingPrev3hPrice;
    const p3hDiff =
      newYesPrice != null && ref3hPrice != null ? Number((newYesPrice - ref3hPrice).toFixed(4)) : 0;
    const p3hPct = calcPct(p3hDiff, ref3hPrice);

    const m3hDiff = Number((prev?.model_prob_6h_change ?? 0).toFixed(4));
    const m10Diff = Number((prev?.model_prob_10m_change ?? m3hDiff).toFixed(4));

    return {
      prev_scan6h_yes_price: existingPrev3hPrice,
      scan6h_yes_price: existing3hPriceAnchor,
      yes_price_6h_change: Math.abs(p3hDiff) >= 0.0005 ? p3hDiff : 0,
      yes_price_6h_pct_change: Math.abs(p3hDiff) >= 0.0005 ? p3hPct : 0,
      prev_scan6h_model_prob: existingPrev3hModel,
      scan6h_model_prob: existing3hModelAnchor,
      model_prob_6h_change: m3hDiff,
      model_prob_10m_change: m10Diff,
      model_prob_change: m3hDiff,
      prev_10m_yes_price: oldYes,
      yes_price_10m_change: Math.abs(p10Diff) >= 0.0005 ? p10Diff : 0,
      yes_price_10m_pct_change: Math.abs(p10Diff) >= 0.0005 ? p10Pct : 0,
      yes_price_change: Math.abs(p10Diff) >= 0.0005 ? p10Diff : 0,
    };
  }

  // scanKind === '3h' (full daily or 3-hourly lite scan)
  const ref3hPrice = shouldRotateBaseline ? existing3hPriceAnchor : existingPrev3hPrice;
  const ref3hModel = shouldRotateBaseline ? existing3hModelAnchor : existingPrev3hModel;

  const p3hDiff =
    newYesPrice != null && ref3hPrice != null ? Number((newYesPrice - ref3hPrice).toFixed(4)) : 0;
  const p3hPct = calcPct(p3hDiff, ref3hPrice);

  const m3hDiff =
    newModelProb != null && ref3hModel != null ? Number((newModelProb - ref3hModel).toFixed(4)) : 0;

  const p10Diff =
    newYesPrice != null && oldYes != null ? Number((newYesPrice - oldYes).toFixed(4)) : p3hDiff;
  const p10Pct =
    newYesPrice != null && oldYes != null ? calcPct(p10Diff, oldYes) : p3hPct;

  const m10Diff =
    newModelProb != null && oldModel != null && Math.abs(newModelProb - oldModel) >= 0.0005
      ? Number((newModelProb - oldModel).toFixed(4))
      : m3hDiff;

  return {
    prev_scan6h_yes_price: ref3hPrice,
    scan6h_yes_price: newYesPrice,
    yes_price_6h_change: Math.abs(p3hDiff) >= 0.0005 ? p3hDiff : 0,
    yes_price_6h_pct_change: Math.abs(p3hDiff) >= 0.0005 ? p3hPct : 0,
    prev_scan6h_model_prob: ref3hModel,
    scan6h_model_prob: newModelProb,
    model_prob_6h_change: Math.abs(m3hDiff) >= 0.0005 ? m3hDiff : 0,
    model_prob_10m_change: Math.abs(m10Diff) >= 0.0005 ? m10Diff : 0,
    model_prob_change: Math.abs(m3hDiff) >= 0.0005 ? m3hDiff : 0,
    prev_10m_yes_price: oldYes ?? ref3hPrice,
    yes_price_10m_change: Math.abs(p10Diff) >= 0.0005 ? p10Diff : 0,
    yes_price_10m_pct_change: Math.abs(p10Diff) >= 0.0005 ? p10Pct : 0,
    yes_price_change: Math.abs(p10Diff) >= 0.0005 ? p10Diff : 0,
  };
}

export interface CalibrationBiasEntry {
  bias?: number;
  base_bias_raw?: number;
  gate_status?: string;
  source?: string;
}

/**
 * Resolves the safe effective additive calibration bias for a city/horizon.
 * - Respects `gate_status === 'revert_to_shadow'` by falling back to `base_bias_raw`
 *   (preventing seasonal over-correction such as Chicago's +2.42°F live drift).
 * - Preserves `smart_gated_14d_auto` validated biases directly for unfrozen cities.
 * - Shrinks active `use_calibrated` entries toward `base_bias_raw` (50/50) when both exist,
 *   proven on n=513 historical markets to lift exact hit +2.92% and lower MAE 1.259 -> 1.189.
 */
export function resolveEffectiveCalibrationBias(entry?: CalibrationBiasEntry | null): number {
  if (!entry) return 0;
  const bias = Number(entry.bias ?? 0);
  const hasBase = entry.base_bias_raw != null && Number.isFinite(Number(entry.base_bias_raw));
  const baseBias = hasBase ? Number(entry.base_bias_raw) : 0;

  if (entry.gate_status === 'revert_to_shadow') {
    return Number(baseBias.toFixed(3));
  }
  if (entry.source === 'smart_gated_14d_auto') {
    return Number((Number.isFinite(bias) ? bias : 0).toFixed(3));
  }
  if (entry.gate_status === 'sign_flip_damped') {
    return Number(((hasBase ? 0.5 * baseBias : 0) + 0.25 * (Number.isFinite(bias) ? bias : 0)).toFixed(3));
  }
  if (hasBase && Math.abs(bias) >= 0.05) {
    return Number((0.5 * bias + 0.5 * baseBias).toFixed(3));
  }
  return Number((Number.isFinite(bias) ? bias : 0).toFixed(3));
}

export interface SettledBucketCandidate {
  range: [number, number] | null;
  yesPrice: number | null;
  closed?: boolean;
}

/**
 * Extracts the official Polymarket settled temperature from a closed event's winning bucket
 * (where outcomePrices[0] >= 0.99).
 * - Exact single-degree bucket [16, 16] => 16.0
 * - Narrow range bucket [68, 69] => 68.5
 * - Tail bucket [-999, 50] => 50.0, [80, 999] => 80.0
 */
export function extractPolymarketSettledTemp(buckets: SettledBucketCandidate[]): number | null {
  let winner: [number, number] | null = null;
  let bestPrice = 0;

  for (const b of buckets || []) {
    if (!b.range || b.yesPrice == null || !Number.isFinite(b.yesPrice)) continue;
    if (b.yesPrice >= 0.99 && b.yesPrice >= bestPrice) {
      bestPrice = b.yesPrice;
      winner = b.range;
    }
  }

  if (!winner) return null;
  const [lo, hi] = winner;
  if (lo <= -998) return Number(hi.toFixed(1));
  if (hi >= 998) return Number(lo.toFixed(1));
  return Number(((lo + hi) / 2).toFixed(1));
}

/**
 * Extracts the unambiguous official Polymarket settled temperature from a market's stored
 * `full_distribution` array (strictly requires exactly ONE bucket with yes_price >= 0.99).
 * Returns null if no clear winner exists or multiple buckets are >= 0.99 (ambiguous).
 */
export function extractSettledTempFromFullDistribution(
  fullDistribution: Array<{
    range?: [number, number] | null;
    yes_price?: number | null;
    market_prob?: number | null;
    price?: number | null;
  }> | null | undefined,
): number | null {
  if (!Array.isArray(fullDistribution) || fullDistribution.length === 0) return null;
  const candidates: SettledBucketCandidate[] = [];
  let winnerCount = 0;

  for (const b of fullDistribution) {
    const rawPrice = b.yes_price ?? b.market_prob ?? b.price;
    const yesPrice = rawPrice != null ? Number(rawPrice) : null;
    const rng =
      Array.isArray(b.range) && b.range.length >= 2 && Number.isFinite(Number(b.range[0])) && Number.isFinite(Number(b.range[1]))
        ? ([Number(b.range[0]), Number(b.range[1])] as [number, number])
        : null;
    if (rng && yesPrice != null && Number.isFinite(yesPrice) && yesPrice >= 0.99) {
      winnerCount++;
    }
    candidates.push({ range: rng, yesPrice });
  }

  if (winnerCount !== 1) return null;
  return extractPolymarketSettledTemp(candidates);
}

/**
 * Polymarket official rounding rule: round to nearest whole degree, with exact .5 rounded UP
 * toward +Infinity (e.g. 16.5 -> 17, -8.5 -> -8).
 */
export function pmRoundWholeDegree(val: number): number {
  return Math.floor(Number(val) + 0.5);
}

export interface GeoPhysicalBaseResult {
  mean: number | null;
  useSingleBudget: boolean;
  overrideBias: number | null;
}

/**
 * Restores the original Python Geo-Physical Station-Specific Sub-Model Blending & Single-Budget
 * bias guards for all 15 GEO_UPGRADED_CITIES (topography-aware weighting for coastal, mountain-basin,
 * high-plateau, lake-border, and frontal-corridor airports).
 */
export function computeGeoPhysicalBaseMean(
  modelMeansRaw: Record<string, number | null | undefined>,
  citySlug: string,
  unit: 'C' | 'F',
  isMin: boolean,
): GeoPhysicalBaseResult {
  if (isMin || !GEO_UPGRADED_CITIES.has(citySlug)) {
    return { mean: null, useSingleBudget: false, overrideBias: null };
  }

  const cleaned: Record<string, number> = {};
  for (const [k, v] of Object.entries(modelMeansRaw || {})) {
    if (v == null || !Number.isFinite(Number(v))) continue;
    if (k === 'gem' && GEM_PRUNED_CITIES.has(citySlug)) continue;
    cleaned[k] = Number(v);
  }

  const ec = cleaned.ecmwf ?? null;
  const gf = cleaned.gfs ?? null;
  const ic = cleaned.icon_eu ?? cleaned.icon ?? null;
  const gm = cleaned.gem ?? null;

  let mean: number | null = null;
  let overrideBias: number | null = null;

  if (citySlug === 'jeddah' && ec != null && gf != null) {
    mean = 0.5 * ec + 0.5 * gf;
    overrideBias = 0.0;
  } else if (citySlug === 'tel-aviv' && ec != null && gf != null) {
    mean = ec - gf >= 1.8 ? ec : 0.72 * ec + 0.28 * gf;
    overrideBias = 0.0;
  } else if (citySlug === 'seoul' && ec != null && gf != null) {
    mean = 0.5 * ec + 0.5 * gf;
    if (Math.abs(ec - gf) <= 0.25) overrideBias = 0.0;
  } else if (citySlug === 'mexico-city' && ec != null && gf != null) {
    mean = 0.52 * ec + 0.48 * gf;
    overrideBias = 0.0;
  } else if (citySlug === 'toronto' && (ec != null || gf != null)) {
    mean = 0.45 * (ec ?? gf!) + 0.55 * (gf ?? ec!);
  } else if (citySlug === 'madrid' && (ic != null || ec != null)) {
    mean = 0.55 * (ic ?? ec!) + 0.45 * (ec ?? ic!);
  } else if (citySlug === 'milan' && (ic != null || ec != null)) {
    const icV = ic ?? ec!;
    const ecV = ec ?? icV;
    const gfV = gf ?? ecV;
    mean = 0.4 * icV + 0.35 * ecV + 0.25 * gfV;
  } else if (citySlug === 'paris' && (gf != null || gm != null || ic != null)) {
    const gfV = gf ?? gm ?? ic!;
    const gmV = gm ?? gfV;
    const icV = ic ?? gfV;
    mean = 0.45 * gfV + 0.35 * gmV + 0.2 * icV;
  } else if (citySlug === 'houston' && gf != null) {
    mean = 0.8 * gf + 0.2 * (ec ?? gf);
  } else if (citySlug === 'miami' && ec != null && gf != null) {
    mean = 0.45 * ec + 0.55 * gf;
  } else if (citySlug === 'nyc' && ec != null && gf != null) {
    mean = 0.55 * ec + 0.45 * gf;
  } else if (citySlug === 'kuala-lumpur' && ec != null && gf != null) {
    mean = 0.65 * ec + 0.35 * gf;
  } else if (citySlug === 'shanghai' && ec != null && gf != null) {
    mean = 0.55 * ec + 0.45 * gf;
  } else if (citySlug === 'buenos-aires' && ec != null && gf != null) {
    if (ec - gf >= 2.0) {
      mean = 0.75 * gf + 0.25 * ec;
      overrideBias = 0.0;
    } else {
      mean = 0.65 * ec + 0.35 * gf;
    }
  } else if (citySlug === 'denver' && ec != null && gf != null) {
    if (gf - ec >= 1.2) {
      mean = ec;
      overrideBias = -0.5;
    } else {
      mean = 0.65 * ec + 0.35 * gf;
    }
  }

  if (mean == null || !Number.isFinite(mean)) {
    return { mean: null, useSingleBudget: false, overrideBias: null };
  }
  return {
    mean: Number(mean.toFixed(2)),
    useSingleBudget: true,
    overrideBias,
  };
}

/**
 * Restores the original Python Persistent Regime Drift Guard:
 * Activates ONLY when >= 6 settled residuals exist for the city and >= 4 of the last 5
 * have the same directional sign with magnitude > 0.35°. Applies 35% of the median
 * of the last 5 residuals (clamped to ±0.80°).
 */
export function computeRegimeDriftAdjustment(recentResiduals: number[]): number {
  if (!Array.isArray(recentResiduals) || recentResiduals.length < 6) return 0;
  const last5 = recentResiduals.slice(-5).filter((r) => Number.isFinite(r));
  if (last5.length < 5) return 0;
  const pos = last5.filter((r) => r > 0.35).length;
  const neg = last5.filter((r) => r < -0.35).length;
  if (pos >= 4 || neg >= 4) {
    const sorted = [...last5].sort((a, b) => a - b);
    const med = sorted[2];
    return Number(Math.max(-0.8, Math.min(0.8, med * 0.35)).toFixed(3));
  }
  return 0;
}

/**
 * Restores the original Python Dynamic Spread-Skill Sigma calibration:
 * - Tight agreement (spread <= 0.55°C / 1.0°F): sharpens sigma by ×0.93 (above realistic floor)
 * - Wide divergence (spread >= 1.10°C / 2.0°F): widens sigma via hypot(baseSigma, 0.55 * spread)
 * - Mid-range: preserves baseSigma (with modest spread contribution if spread > 0)
 */
export function computeDynamicSpreadSigma(baseSigma: number, modelSpread: number, unit: 'C' | 'F'): number {
  const sigmaFloor = unit === 'F' ? 1.35 : 0.85;
  const base = Math.max(sigmaFloor, baseSigma);
  if (!Number.isFinite(modelSpread) || modelSpread <= 0) {
    return Number(base.toFixed(3));
  }
  const tightThresh = unit === 'F' ? 1.0 : 0.55;
  const wideThresh = unit === 'F' ? 2.0 : 1.1;
  if (modelSpread <= tightThresh) {
    return Number(Math.max(sigmaFloor, base * 0.93).toFixed(3));
  }
  if (modelSpread >= wideThresh) {
    return Number(Math.hypot(base, 0.55 * modelSpread).toFixed(3));
  }
  return Number(Math.hypot(base, 0.35 * modelSpread).toFixed(3));
}

export const DEFAULT_BELIEF_MODEL_WEIGHT = 0.65;

/**
 * Restores the original strategy.py Bid-Ask Spread Penalty (`_effective_entry_price`):
 * When orderbook spread > 3¢, penalizes effective entry price by min(8¢, (spread - 3¢) * 0.55)
 * so illiquid thin buckets with wide spreads do not receive artificially inflated EV.
 */
export function computeEffectiveEntryPrice(
  displayPrice: number | null | undefined,
  bestBid: number | null | undefined,
  bestAsk: number | null | undefined,
): { effectivePrice: number | null; spread: number } {
  if (displayPrice == null || !Number.isFinite(displayPrice) || displayPrice <= 0 || displayPrice >= 1) {
    return { effectivePrice: displayPrice ?? null, spread: 0 };
  }
  if (
    bestBid != null &&
    bestAsk != null &&
    Number.isFinite(bestBid) &&
    Number.isFinite(bestAsk) &&
    bestBid >= 0 &&
    bestAsk >= bestBid &&
    bestAsk < 1
  ) {
    const spread = Number((bestAsk - bestBid).toFixed(4));
    if (spread > 0.03) {
      const penalty = Math.min(0.08, (spread - 0.03) * 0.55);
      const eff = Math.min(0.99, Math.max(displayPrice, displayPrice + penalty));
      return { effectivePrice: Number(eff.toFixed(4)), spread };
    }
    return { effectivePrice: Number(displayPrice.toFixed(4)), spread };
  }
  return { effectivePrice: Number(displayPrice.toFixed(4)), spread: 0 };
}




