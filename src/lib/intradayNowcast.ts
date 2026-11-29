import { GEM_PRUNED_CITIES } from './locations';

export interface NwpModelSpec {
  key: string;
  apiModel: string;
}

const EUROPE_MED_CITIES = new Set<string>([
  'ankara',
  'istanbul',
  'tel-aviv',
  'paris',
  'madrid',
  'milan',
  'munich',
]);

const EAST_SE_ASIA_CITIES = new Set<string>([
  'tokyo',
  'seoul',
  'shanghai',
  'hong-kong',
  'singapore',
  'kuala-lumpur',
]);

/**
 * Selects optimal multi-model NWP suite for a given city on Open-Meteo.
 * Combines global backbone models (ECMWF, GFS/HRRR, ICON, GEM) with regional
 * high-resolution models (Meteo-France AROME/ARPEGE for Europe/Med/Tel-Aviv,
 * JMA GSM/MSM for East & SE Asia).
 */
export function selectRegionalNwpModels(citySlug: string): NwpModelSpec[] {
  const models: NwpModelSpec[] = [
    { key: 'ecmwf', apiModel: 'ecmwf_ifs025' },
    { key: 'gfs', apiModel: 'gfs_seamless' },
    { key: 'icon', apiModel: 'icon_seamless' },
    { key: 'gem', apiModel: 'gem_seamless' },
  ];

  if (EUROPE_MED_CITIES.has(citySlug)) {
    models.push({ key: 'meteofrance', apiModel: 'meteofrance_seamless' });
  }
  if (EAST_SE_ASIA_CITIES.has(citySlug)) {
    models.push({ key: 'jma', apiModel: 'jma_seamless' });
  }
  return models;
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
  nwpExpectedCurrentHourTemp?: number | null; // NWP hourly temperature expected at this local hour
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
 * - Gently assimilates live airport METAR vs NWP current-hour temperature anomaly during
 *   the daytime heating window (08:30–17:00 local for max; 01:00–08:30 local for min)
 * - Enforces physical monotonicity (daily max >= observed intraday max; daily min <= observed min)
 * - Smoothly tightens sigma after solar peak (13:00+ local for max) with safe lower floors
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

  const maxShiftCap = unit === 'F' ? 2.7 : 1.5;
  const sigmaFloor = unit === 'F' ? 0.72 : 0.42;
  const postPeakCloseGap = unit === 'F' ? 2.2 : 1.2;

  let mean = forecastMean;
  let sigmaFactor = 1.0;
  const reasons: string[] = [];

  // 1. Live Diurnal Anomaly Assimilation (METAR latest vs NWP expected for current local hour)
  if (
    observedLatestTemp != null &&
    Number.isFinite(observedLatestTemp) &&
    nwpExpectedCurrentHourTemp != null &&
    Number.isFinite(nwpExpectedCurrentHourTemp)
  ) {
    const anomaly = observedLatestTemp - nwpExpectedCurrentHourTemp;
    let weight = 0;

    if (marketType === 'max') {
      if (localHourDecimal >= 8.5 && localHourDecimal < 12.0) {
        // Morning heating ramp: 0.15 -> 0.45
        weight = 0.15 + ((localHourDecimal - 8.5) / 3.5) * 0.3;
      } else if (localHourDecimal >= 12.0 && localHourDecimal <= 15.5) {
        // Peak solar heating window: 0.45 -> 0.58
        weight = 0.45 + Math.min(1, (localHourDecimal - 12.0) / 2.0) * 0.13;
      } else if (localHourDecimal > 15.5 && localHourDecimal <= 17.5) {
        // Late afternoon fade: 0.58 -> 0.20
        weight = 0.58 - ((localHourDecimal - 15.5) / 2.0) * 0.38;
      }
    } else {
      // Min temperature occurs around pre-dawn / early morning (01:00 - 08:30 local)
      if (localHourDecimal >= 1.0 && localHourDecimal <= 7.5) {
        weight = 0.2 + Math.min(1, (localHourDecimal - 1.0) / 4.5) * 0.35;
      } else if (localHourDecimal > 7.5 && localHourDecimal <= 9.5) {
        weight = 0.55 - ((localHourDecimal - 7.5) / 2.0) * 0.35;
      }
    }

    if (weight > 0 && Math.abs(anomaly) >= (unit === 'F' ? 0.3 : 0.15)) {
      const rawShift = anomaly * weight;
      const clampedShift = Math.max(-maxShiftCap, Math.min(maxShiftCap, rawShift));
      mean += clampedShift;
      reasons.push(
        `انحراف زنده METAR (${anomaly >= 0 ? '+' : ''}${anomaly.toFixed(1)}°${unit} → اعمال ${clampedShift >= 0 ? '+' : ''}${clampedShift.toFixed(2)}°)`,
      );
    }
  }

  // 2. Post-Peak Anchoring & Dynamic Sigma Tightening (only when observed intraday extreme is available)
  if (observedIntradayExtreme != null && Number.isFinite(observedIntradayExtreme)) {
    if (marketType === 'max') {
      // Physical lower bound: daily maximum cannot be below what already occurred today
      if (observedIntradayExtreme > mean) {
        mean = observedIntradayExtreme;
        reasons.push(`کف فیزیکی METAR (${observedIntradayExtreme.toFixed(1)}°${unit})`);
      }

      // Afternoon sigma tightening as peak heating passes
      if (localHourDecimal >= 13.0 && localHourDecimal < 16.0) {
        const progress = (localHourDecimal - 13.0) / 3.0;
        sigmaFactor = 1.0 - progress * 0.18; // 1.00 -> 0.82
      } else if (localHourDecimal >= 16.0) {
        const gapToForecast = Math.max(0, mean - observedIntradayExtreme);
        if (gapToForecast <= postPeakCloseGap) {
          // Solar peak is largely behind us; anchor mean smoothly toward observed max
          const lateProgress = Math.min(1.0, (localHourDecimal - 16.0) / 3.5);
          const anchorWeight = 0.35 + lateProgress * 0.45; // 0.35 at 16:00 -> 0.80 at 19:30
          mean = (1 - anchorWeight) * mean + anchorWeight * observedIntradayExtreme;
          sigmaFactor = Math.max(0.58, 0.82 - lateProgress * 0.24);
          reasons.push(`تثبیت پس از اوج گرمایش (σ×${sigmaFactor.toFixed(2)})`);
        } else {
          // Observed max still lags noticeably behind model -> keep moderate sigma tightening
          sigmaFactor = 0.85;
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
          sigmaFactor = Math.max(0.6, 0.85 - postDawnProg * 0.25);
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

