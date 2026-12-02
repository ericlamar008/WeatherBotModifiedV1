import fs from 'node:fs';
import path from 'node:path';
import {
  LOCATIONS,
  MONTHS,
  US_CITIES,
  getCitySlugFromName,
  localDayStatus,
  type CityLocation,
} from '../lib/locations';
import {
  isExactBucketHit,
  parseCsvLine,
  studentTCdf5,
  type DistributionBucket,
  type MarketRecord,
} from '../lib/calibrationEngine';
import {
  aggregateMetarForLocalDate,
  computeRobustConsensus,
  computeScanDeltas,
  getLocalDateAndHour,
  getMetarIcaoStation,
  lookupInterpolatedHourlyTemp,
  parseOpenMeteoMultiModelResponse,
  resolveEffectiveCalibrationBias,
  selectRegionalNwpModels,
  type RawMetarObservation,
} from '../lib/intradayNowcast';
import { fetchLiveOrderbookL2 } from '../lib/clobOrderbookService';

const ROOT_DIR = process.cwd();
const DATA_DIR = path.join(ROOT_DIR, 'data');
const MARKETS_DIR = path.join(DATA_DIR, 'markets');
const LAST_SCAN_FILE = path.join(DATA_DIR, 'last_scan.json');
const CALIBRATION_FILE = path.join(DATA_DIR, 'calibration.json');
const ACCURACY_CSV = path.join(DATA_DIR, 'accuracy_report.csv');

const GAMMA_EVENTS_URL = 'https://gamma-api.polymarket.com/events';
const OPEN_METEO_FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';
const OPEN_METEO_ARCHIVE_URL = 'https://archive-api.open-meteo.com/v1/archive';
const METAR_API_URL = 'https://aviationweather.gov/api/data/metar';
const HKO_RHRREAD_URL = 'https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=rhrread&lang=en';
const REQUEST_TIMEOUT_MS = 12_000;
const BASELINE_3H_MIN_ELAPSED_MS = 105 * 60 * 1000; // 1h45m guard so retries/back-to-back scans never wipe 3h deltas

interface GammaMarket {
  id?: string | number;
  question?: string;
  outcomePrices?: string | string[];
  clobTokenIds?: string | string[];
  volume?: string | number;
  volumeNum?: number;
  bestBid?: number | string | null;
  bestAsk?: number | string | null;
  closed?: boolean;
  active?: boolean;
}

interface GammaEvent {
  id?: string | number;
  slug?: string;
  title?: string;
  endDate?: string;
  closed?: boolean;
  active?: boolean;
  volume?: number | string;
  markets?: GammaMarket[];
}

type CalibrationMap = Record<
  string,
  {
    bias?: number;
    sigma?: number;
    n?: number;
    n_live?: number;
    recent_14d_n?: number;
    live_mae?: number;
    live_bias_raw?: number;
    base_mae?: number;
    base_bias_raw?: number;
    gate_status?: string;
    source?: string;
    updated_at?: string;
    [key: string]: unknown;
  }
>;

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJson<T>(url: string, timeoutMs = REQUEST_TIMEOUT_MS, maxRetries = 2): Promise<T | null> {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'WeatherBet-Bot/3.1',
        },
        signal: controller.signal,
      });
      if (resp.status === 429 || resp.status >= 500) {
        clearTimeout(timer);
        if (attempt < maxRetries) {
          await sleep(800 * Math.pow(2, attempt));
          continue;
        }
        return null;
      }
      if (!resp.ok) return null;
      return (await resp.json()) as T;
    } catch {
      if (attempt < maxRetries) {
        await sleep(500 * (attempt + 1));
        continue;
      }
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

function parseJsonStringArray(val: unknown): string[] {
  if (Array.isArray(val)) return val.map((x) => String(x));
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      if (Array.isArray(parsed)) return parsed.map((x) => String(x));
    } catch {
      return [];
    }
  }
  return [];
}

export function parseTempRangeFromQuestion(question: string): [number, number] | null {
  const q = String(question || '');
  // Match "X°F or below" / "X°C or below" / "below X" / "or less"
  const belowMatch = /(-?\d+(?:\.\d+)?)\s*°?\s*[CF]?\s*(?:or below|or lower|or less)/i.exec(q);
  if (belowMatch) return [-999, Number(belowMatch[1])];

  // Match "X°F or higher" / "X°C or above" / "or more"
  const aboveMatch = /(-?\d+(?:\.\d+)?)\s*°?\s*[CF]?\s*(?:or higher|or above|or more)/i.exec(q);
  if (aboveMatch) return [Number(aboveMatch[1]), 999];

  // Match range "between X-Y°F" or "X-Y°C" or "X to Y"
  const rangeMatch = /(?:between\s+)?(-?\d+)\s*(?:-|–|to)\s*(-?\d+)\s*°?\s*[CF]?/i.exec(q);
  if (rangeMatch) {
    const lo = Number(rangeMatch[1]);
    const hi = Number(rangeMatch[2]);
    return lo <= hi ? [lo, hi] : [hi, lo];
  }

  // Match exact single degree: "be 22°C on" or "be -3°C on"
  const exactMatch = /\bbe\s+(-?\d+)\s*°?\s*[CF]\b/i.exec(q);
  if (exactMatch) {
    const v = Number(exactMatch[1]);
    return [v, v];
  }

  return null;
}

function buildTargetDates(now: Date): string[] {
  const dates: string[] = [];
  for (let offset = 0; offset <= 2; offset++) {
    const d = new Date(now.getTime() + offset * 86_400_000);
    dates.push(d.toISOString().slice(0, 10));
  }
  return dates;
}

function buildEventSlug(citySlug: string, dateStr: string, isMin: boolean): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return null;
  const year = Number(m[1]);
  const month = MONTHS[Number(m[2]) - 1];
  const day = Number(m[3]);
  if (!month) return null;
  return `${isMin ? 'lowest' : 'highest'}-temperature-in-${citySlug}-on-${month}-${day}-${year}`;
}

function loadCalibration(): CalibrationMap {
  if (!fs.existsSync(CALIBRATION_FILE)) return {};
  try {
    return JSON.parse(fs.readFileSync(CALIBRATION_FILE, 'utf-8')) as CalibrationMap;
  } catch {
    return {};
  }
}

function computeBucketProbability(
  range: [number, number],
  mean: number,
  sigma: number,
): number {
  const s = Math.max(0.5, sigma);
  const [low, high] = range;
  let prob = 0;
  if (low <= -998) {
    prob = studentTCdf5((high + 0.5 - mean) / s);
  } else if (high >= 998) {
    prob = 1 - studentTCdf5((low - 0.5 - mean) / s);
  } else {
    prob = studentTCdf5((high + 0.5 - mean) / s) - studentTCdf5((low - 0.5 - mean) / s);
  }
  return Math.max(0.0001, Math.min(0.9999, prob));
}

interface MultiModelForecastResult {
  daily: Record<string, { max: Record<string, number>; min: Record<string, number> }>;
  /** Keyed by local date YYYY-MM-DD -> ("YYYY-MM-DDTHH" -> median NWP hourly temp) */
  hourlyByDate: Record<string, Record<string, number>>;
}

async function fetchMultiModelForecast(
  loc: CityLocation,
  dates: string[],
): Promise<MultiModelForecastResult> {
  const unitParam = loc.unit === 'F' ? 'fahrenheit' : 'celsius';
  const models = selectRegionalNwpModels(loc.slug);
  const start = dates[0];
  const end = dates[dates.length - 1];

  // Single batched Open-Meteo multi-model call per city (5x fewer requests -> avoids HTTP 429 dropouts)
  const modelList = models.map((m) => m.apiModel).join(',');
  const batchUrl =
    `${OPEN_METEO_FORECAST_URL}?latitude=${loc.lat}&longitude=${loc.lon}` +
    `&daily=temperature_2m_max,temperature_2m_min&hourly=temperature_2m&models=${encodeURIComponent(modelList)}` +
    `&temperature_unit=${unitParam}&timezone=${encodeURIComponent(loc.tz)}` +
    `&start_date=${start}&end_date=${end}`;

  const batchData = await fetchJson<{
    daily?: Record<string, unknown>;
    hourly?: Record<string, unknown>;
  }>(batchUrl, 14_000, 3);

  const parsed = parseOpenMeteoMultiModelResponse(batchData, models, dates, loc.slug);

  // Fallback: if batch call returned < 2 models for the first date (e.g., partial provider outage),
  // fetch missing models sequentially with polite spacing.
  const firstDateModels = Object.keys(parsed.daily[dates[0]]?.max || {});
  if (firstDateModels.length < Math.min(2, models.length)) {
    for (const spec of models) {
      if (firstDateModels.includes(spec.key)) continue;
      const singleUrl =
        `${OPEN_METEO_FORECAST_URL}?latitude=${loc.lat}&longitude=${loc.lon}` +
        `&daily=temperature_2m_max,temperature_2m_min&hourly=temperature_2m&models=${spec.apiModel}` +
        `&temperature_unit=${unitParam}&timezone=${encodeURIComponent(loc.tz)}` +
        `&start_date=${start}&end_date=${end}`;
      const singleData = await fetchJson<{
        daily?: Record<string, unknown>;
        hourly?: Record<string, unknown>;
      }>(singleUrl, 12_000, 2);
      const singleParsed = parseOpenMeteoMultiModelResponse(singleData, [spec], dates, loc.slug);
      for (const dt of dates) {
        Object.assign(parsed.daily[dt].max, singleParsed.daily[dt]?.max || {});
        Object.assign(parsed.daily[dt].min, singleParsed.daily[dt]?.min || {});
        if (singleParsed.hourlyByDate[dt] && Object.keys(parsed.hourlyByDate[dt] || {}).length === 0) {
          parsed.hourlyByDate[dt] = singleParsed.hourlyByDate[dt];
        }
      }
      await sleep(150);
    }
  }

  return parsed;
}

/**
 * Fetches raw METAR observations for the past 36 hours grouped by ICAO station.
 * Filtering by each city's local calendar date happens per-city via `aggregateMetarForLocalDate`
 * so yesterday's high/low NEVER leaks into today's `observed_intraday_temp`.
 */
async function fetchRawMetarByStation(stations: string[]): Promise<Map<string, RawMetarObservation[]>> {
  const result = new Map<string, RawMetarObservation[]>();
  const validIds = [
    ...new Set(stations.map((s) => getMetarIcaoStation(s)).filter((s): s is string => Boolean(s))),
  ];
  if (validIds.length === 0) return result;

  const url = `${METAR_API_URL}?ids=${encodeURIComponent(validIds.join(','))}&format=json&hours=36`;
  const data = await fetchJson<RawMetarObservation[]>(url, 14_000, 2);
  if (!Array.isArray(data)) return result;

  for (const obs of data) {
    const icao = String(obs.icaoId || '').toUpperCase();
    if (!icao) continue;
    const arr = result.get(icao);
    if (arr) arr.push(obs);
    else result.set(icao, [obs]);
  }
  return result;
}

interface HkoOfficialReading {
  tempC: number;
  obsIso: string;
  localDate: string;
}

/**
 * Fetches official real-time temperature at Hong Kong Observatory headquarters (the exact Polymarket
 * resolution station for Hong Kong, avoiding Chek Lap Kok airport VHHH's 1-2°C warm bias).
 */
async function fetchOfficialHkoReading(): Promise<HkoOfficialReading | null> {
  const data = await fetchJson<{
    temperature?: {
      recordTime?: string;
      data?: Array<{ place?: string; value?: number; unit?: string }>;
    };
  }>(HKO_RHRREAD_URL, 10_000, 2);

  const entry = data?.temperature?.data?.find(
    (x) => String(x.place || '').trim().toLowerCase() === 'hong kong observatory',
  );
  if (!entry || entry.value == null || !Number.isFinite(Number(entry.value))) return null;

  const recordTime = data?.temperature?.recordTime || new Date().toISOString();
  const parsedDate = new Date(recordTime);
  const obsDateObj = Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate;
  const { localDate } = getLocalDateAndHour('Asia/Hong_Kong', obsDateObj);

  return {
    tempC: Number(Number(entry.value).toFixed(1)),
    obsIso: obsDateObj.toISOString(),
    localDate,
  };
}

function cToUnit(tempC: number, unit: 'C' | 'F'): number {
  return unit === 'F' ? Number(((tempC * 9) / 5 + 32).toFixed(1)) : Number(tempC.toFixed(1));
}

function getLocalDateStr(tz: string, now: Date): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const get = (t: string) => parts.find((p) => p.type === t)?.value || '00';
    return `${get('year')}-${get('month')}-${get('day')}`;
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

async function runInBatches<T>(
  items: T[],
  batchSize: number,
  fn: (item: T) => Promise<void>,
  delayMs = 0,
): Promise<void> {
  for (let i = 0; i < items.length; i += batchSize) {
    const chunk = items.slice(i, i + batchSize);
    await Promise.all(chunk.map((item) => fn(item).catch(() => undefined)));
    if (delayMs > 0 && i + batchSize < items.length) {
      await sleep(delayMs);
    }
  }
}

function resolveStationIntradayObservation(params: {
  loc: CityLocation;
  dateStr: string;
  localToday: string;
  isMin: boolean;
  existing: MarketRecord | null;
  rawMetarMap: Map<string, RawMetarObservation[]>;
  hkoReading: HkoOfficialReading | null;
}): {
  observedIntraday: number | null;
  observedDate: string | null;
  observedSource: 'metar' | 'hko_official' | 'proxy_metar' | null;
  metarLatest: number | null;
  metarObsTime: string | null;
  canHardEliminate: boolean;
} {
  const { loc, dateStr, localToday, isMin, existing, rawMetarMap, hkoReading } = params;

  if (dateStr !== localToday) {
    // Only keep an existing intraday temp if it explicitly matches this market date and is not a proxy reading
    const prevValidDate = existing?.observed_intraday_date === dateStr;
    const prevSource = existing?.observed_intraday_source ?? null;
    const isProxy = loc.resolve_source === 'hko' && prevSource !== 'hko_official';
    return {
      observedIntraday: prevValidDate && !isProxy ? (existing?.observed_intraday_temp ?? null) : null,
      observedDate: prevValidDate ? dateStr : null,
      observedSource: prevValidDate ? prevSource : null,
      metarLatest: prevValidDate ? (existing?.metar_latest_temp ?? null) : null,
      metarObsTime: prevValidDate ? (existing?.metar_obs_time ?? null) : null,
      canHardEliminate: Boolean(prevValidDate && !isProxy && existing?.observed_intraday_temp != null),
    };
  }

  // Official Hong Kong Observatory headquarters reading (exact Polymarket resolution source)
  if (loc.resolve_source === 'hko') {
    const prevSameDayOfficial =
      existing?.observed_intraday_source === 'hko_official' &&
      existing?.observed_intraday_date === localToday &&
      existing?.observed_intraday_temp != null
        ? Number(existing.observed_intraday_temp)
        : null;

    if (hkoReading && hkoReading.localDate === localToday) {
      const hkoVal = cToUnit(hkoReading.tempC, loc.unit);
      const runningExtreme =
        prevSameDayOfficial != null
          ? isMin
            ? Math.min(prevSameDayOfficial, hkoVal)
            : Math.max(prevSameDayOfficial, hkoVal)
          : hkoVal;
      return {
        observedIntraday: runningExtreme,
        observedDate: localToday,
        observedSource: 'hko_official',
        metarLatest: hkoVal,
        metarObsTime: hkoReading.obsIso,
        canHardEliminate: true,
      };
    }

    if (prevSameDayOfficial != null) {
      return {
        observedIntraday: prevSameDayOfficial,
        observedDate: localToday,
        observedSource: 'hko_official',
        metarLatest: existing?.metar_latest_temp ?? prevSameDayOfficial,
        metarObsTime: existing?.metar_obs_time ?? null,
        canHardEliminate: true,
      };
    }

    // Never use VHHH airport METAR to hard-eliminate Hong Kong HKO buckets!
    return {
      observedIntraday: null,
      observedDate: null,
      observedSource: null,
      metarLatest: null,
      metarObsTime: null,
      canHardEliminate: false,
    };
  }

  // Standard airport METAR stations: strictly filter to `localToday` in `loc.tz` and exclude SPECI
  const icaoKey = getMetarIcaoStation(loc.station);
  const rawObs = icaoKey ? rawMetarMap.get(icaoKey) || [] : [];
  const summary = aggregateMetarForLocalDate(rawObs, loc.tz, localToday);
  if (summary) {
    const extreme = cToUnit(isMin ? summary.minC : summary.maxC, loc.unit);
    const latest = cToUnit(summary.latestC, loc.unit);
    return {
      observedIntraday: extreme,
      observedDate: localToday,
      observedSource: 'metar',
      metarLatest: latest,
      metarObsTime: summary.latestObsIso,
      canHardEliminate: true,
    };
  }

  const prevSameDay =
    existing?.observed_intraday_date === localToday && existing?.observed_intraday_temp != null;
  return {
    observedIntraday: prevSameDay ? Number(existing!.observed_intraday_temp) : null,
    observedDate: prevSameDay ? localToday : null,
    observedSource: prevSameDay ? (existing?.observed_intraday_source ?? 'metar') : null,
    metarLatest: prevSameDay ? (existing?.metar_latest_temp ?? null) : null,
    metarObsTime: prevSameDay ? (existing?.metar_obs_time ?? null) : null,
    canHardEliminate: Boolean(prevSameDay),
  };
}

async function scanCityMarkets(
  loc: CityLocation,
  dates: string[],
  mode: 'lite' | 'once',
  calibration: CalibrationMap,
  rawMetarMap: Map<string, RawMetarObservation[]>,
  hkoReading: HkoOfficialReading | null,
  now: Date,
): Promise<number> {
  const { localDate: localToday } = getLocalDateAndHour(loc.tz, now);
  // Ensure the city's localToday is included in Open-Meteo start/end dates (handles UTC vs local date boundaries!)
  const cityDatesSet = new Set<string>([localToday, ...dates]);
  const cityDates = [...cityDatesSet].sort();

  const { daily: forecasts, hourlyByDate } = await fetchMultiModelForecast(loc, cityDates);
  let updatedCount = 0;

  for (const dateStr of cityDates) {
    for (const isMin of [false, true]) {
      const slug = buildEventSlug(loc.slug, dateStr, isMin);
      if (!slug) continue;

      const events = await fetchJson<GammaEvent[]>(`${GAMMA_EVENTS_URL}?slug=${encodeURIComponent(slug)}`);
      const event = Array.isArray(events) && events.length > 0 ? events[0] : null;
      if (!event || !Array.isArray(event.markets) || event.markets.length === 0) continue;

      const fileName = `${loc.slug}_${dateStr}${isMin ? '_min' : ''}.json`;
      const filePath = path.join(MARKETS_DIR, fileName);

      let existing: MarketRecord | null = null;
      if (fs.existsSync(filePath)) {
        try {
          existing = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as MarketRecord;
        } catch {
          existing = null;
        }
      }

      const prevById = new Map<string, DistributionBucket>();
      for (const b of existing?.full_distribution || []) {
        prevById.set(String(b.market_id), b);
      }

      const modelMeans = isMin ? forecasts[dateStr]?.min || {} : forecasts[dateStr]?.max || {};
      // Preserve prior models only if Open-Meteo completely failed for this city/date
      const effectiveModelMeans =
        Object.keys(modelMeans).length > 0 ? modelMeans : (existing?.model_means_raw || {});
      const robust = computeRobustConsensus(effectiveModelMeans, loc.slug, loc.unit, isMin);
      if (robust.mean == null && existing?.forecast_mean == null) continue;

      const rawShadowMean =
        robust.mean != null
          ? robust.mean
          : Number(existing?.forecast_mean_shadow ?? existing?.forecast_mean ?? 0);

      const horizonDays = Math.max(
        0,
        Math.min(3, Math.round((Date.parse(`${dateStr}T00:00:00Z`) - Date.parse(`${localToday}T00:00:00Z`)) / 86_400_000)),
      );
      const calKey = `${loc.slug}${isMin ? '_min' : ''}_D${horizonDays}`;
      const calEntry = calibration[calKey] || calibration[`${loc.slug}_D${horizonDays}`] || {};
      const bias = resolveEffectiveCalibrationBias(calEntry);
      const defaultSigma = loc.unit === 'F' ? 2.1 : 1.25;
      const minSigmaFloor = loc.unit === 'F' ? 1.35 : 0.85;
      const spreadVal = robust.spread;
      const baseSigma = Math.max(minSigmaFloor, Number(calEntry.sigma ?? defaultSigma));
      const sigma = Number(
        (spreadVal > 0 ? Math.hypot(baseSigma, 0.5 * spreadVal) : baseSigma).toFixed(3),
      );
      const calibratedMean = Number((rawShadowMean + bias).toFixed(2));

      const obsInfo = resolveStationIntradayObservation({
        loc,
        dateStr,
        localToday,
        isMin,
        existing,
        rawMetarMap,
        hkoReading,
      });

      const dayHourlyCurve =
        hourlyByDate[dateStr] && Object.keys(hourlyByDate[dateStr]).length > 0
          ? hourlyByDate[dateStr]
          : (existing?.nwp_hourly_consensus ?? null);

      let expectedHourVal: number | null = null;
      if (dateStr === localToday && dayHourlyCurve) {
        const refDate = obsInfo.metarObsTime ? new Date(obsInfo.metarObsTime) : now;
        const obsLocal = getLocalDateAndHour(loc.tz, Number.isNaN(refDate.getTime()) ? now : refDate);
        if (obsLocal.localDate === localToday) {
          expectedHourVal = lookupInterpolatedHourlyTemp(dayHourlyCurve, localToday, obsLocal.localHourDecimal);
        }
      }

      const timing = localDayStatus(dateStr, loc.tz, now);
      const hoursLeft = Number((timing.remainingSeconds / 3600).toFixed(2));
      const isClosedEvent = Boolean(event.closed);

      // Decide whether to rotate the 3h delta baseline (>= 1h45m elapsed since last baseline rotation)
      const prevBaselineIso = existing?.last_3h_baseline_at || (existing as Record<string, unknown> | null)?.last_lite_refresh || null;
      const prevBaselineMs = typeof prevBaselineIso === 'string' ? Date.parse(prevBaselineIso) : NaN;
      const shouldRotateBaseline =
        !Number.isFinite(prevBaselineMs) || now.getTime() - prevBaselineMs >= BASELINE_3H_MIN_ELAPSED_MS;

      const buckets: DistributionBucket[] = [];
      let probSum = 0;

      for (const gm of event.markets) {
        const marketId = String(gm.id || '').trim();
        if (!marketId) continue;
        const rng = parseTempRangeFromQuestion(gm.question || '');
        if (!rng) continue;

        const prices = parseJsonStringArray(gm.outcomePrices);
        const tokenIds = parseJsonStringArray(gm.clobTokenIds);
        const yesPrice = prices[0] != null ? Number(Number(prices[0]).toFixed(4)) : null;
        const noPrice =
          prices[1] != null
            ? Number(Number(prices[1]).toFixed(4))
            : yesPrice != null
              ? Number((1 - yesPrice).toFixed(4))
              : null;
        const bestBid = gm.bestBid != null && Number.isFinite(Number(gm.bestBid)) ? Number(Number(gm.bestBid).toFixed(4)) : null;
        const bestAsk = gm.bestAsk != null && Number.isFinite(Number(gm.bestAsk)) ? Number(Number(gm.bestAsk).toFixed(4)) : yesPrice;
        const bidAskSpread =
          bestBid != null && bestAsk != null && bestAsk >= bestBid
            ? Number((bestAsk - bestBid).toFixed(4))
            : 0;

        let eliminated = false;
        if (obsInfo.canHardEliminate && obsInfo.observedIntraday != null) {
          if (!isMin && rng[1] < 998 && obsInfo.observedIntraday > rng[1] + 0.49) eliminated = true;
          if (isMin && rng[0] > -998 && obsInfo.observedIntraday < rng[0] - 0.49) eliminated = true;
        }

        const rawProb = eliminated ? 0 : computeBucketProbability(rng, calibratedMean, sigma);
        probSum += rawProb;

        const prev = prevById.get(marketId);

        buckets.push({
          question: gm.question || '',
          market_id: marketId,
          range: rng,
          yes_price: yesPrice,
          no_price: noPrice,
          best_bid: bestBid,
          best_ask: bestAsk,
          bid_ask_spread: bidAskSpread,
          ask: bestAsk,
          effective_ask: bestAsk,
          yes_token_id: tokenIds[0] || prev?.yes_token_id || null,
          no_token_id: tokenIds[1] || prev?.no_token_id || null,
          model_prob: rawProb,
          intraday_eliminated: eliminated,
        });
      }

      if (buckets.length === 0) continue;

      // Normalize model_prob and compute belief_prob, ev, and rock-solid 3h + 10m deltas
      for (const b of buckets) {
        const normProb = probSum > 0 ? Number(((b.model_prob || 0) / probSum).toFixed(4)) : 0;
        b.model_prob = normProb;
        const mktP = b.yes_price ?? 0;
        const belief = Number((0.5 * normProb + 0.5 * mktP).toFixed(4));
        b.belief_prob = belief;
        b.ev = mktP > 0.001 ? Number(((belief - mktP) / mktP).toFixed(4)) : null;

        const prev = prevById.get(String(b.market_id));
        const deltas = computeScanDeltas({
          scanKind: '3h',
          shouldRotateBaseline,
          newYesPrice: b.yes_price ?? null,
          newModelProb: normProb,
          prev,
        });
        Object.assign(b, deltas);
      }

      // Sort buckets by temperature range ascending
      buckets.sort((a, b) => (a.range?.[0] ?? 0) - (b.range?.[0] ?? 0));

      const nowIso = now.toISOString();
      const record: MarketRecord & Record<string, unknown> = {
        ...(existing || {}),
        city: loc.slug,
        city_name: loc.name,
        date: dateStr,
        unit: loc.unit,
        status: isClosedEvent ? 'resolved' : 'open',
        market_type: isMin ? 'min' : 'max',
        hours_left: hoursLeft,
        time_status: timing.kind,
        last_scan: mode === 'once' ? nowIso : (existing as Record<string, unknown> | null)?.last_scan || nowIso,
        last_lite_refresh: nowIso,
        last_3h_baseline_at: shouldRotateBaseline
          ? nowIso
          : (existing?.last_3h_baseline_at || nowIso),
        horizon_days: horizonDays,
        forecast_mean: calibratedMean,
        forecast_mean_shadow: rawShadowMean,
        applied_calibration_bias: bias,
        sigma,
        model_means_raw: effectiveModelMeans,
        model_spread: spreadVal,
        observed_intraday_temp: obsInfo.observedIntraday,
        observed_intraday_date: obsInfo.observedDate,
        observed_intraday_source: obsInfo.observedSource,
        metar_latest_temp: obsInfo.metarLatest,
        metar_obs_time: obsInfo.metarObsTime,
        nwp_expected_hour_temp: expectedHourVal,
        nwp_hourly_consensus: dayHourlyCurve,
        full_distribution: buckets,
      };

      fs.writeFileSync(filePath, JSON.stringify(record, null, 2), 'utf-8');
      updatedCount++;
    }
  }

  return updatedCount;
}

async function resolveEndedOpenMarkets(now: Date): Promise<number> {
  if (!fs.existsSync(MARKETS_DIR)) return 0;
  const files = fs.readdirSync(MARKETS_DIR).filter((f) => f.endsWith('.json'));
  const todayUtc = now.toISOString().slice(0, 10);
  let resolvedCount = 0;

  for (const file of files) {
    const filePath = path.join(MARKETS_DIR, file);
    let mkt: MarketRecord & Record<string, unknown>;
    try {
      mkt = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as MarketRecord & Record<string, unknown>;
    } catch {
      continue;
    }
    if (mkt.status !== 'open') continue;
    if (!mkt.date || mkt.date >= todayUtc) continue;

    const loc = LOCATIONS[mkt.city];
    if (!loc) continue;
    const isMin = file.endsWith('_min.json') || mkt.market_type === 'min';
    const slug = buildEventSlug(mkt.city, mkt.date, isMin);
    if (!slug) continue;

    const events = await fetchJson<GammaEvent[]>(`${GAMMA_EVENTS_URL}?slug=${encodeURIComponent(slug)}`);
    const event = Array.isArray(events) && events.length > 0 ? events[0] : null;

    // Fetch archive actual temp from Open-Meteo if ended >= 2 days ago or event closed
    let actualTemp: number | null = mkt.actual_temp ?? null;
    if (actualTemp == null && (event?.closed || mkt.date < todayUtc)) {
      const unitParam = loc.unit === 'F' ? 'fahrenheit' : 'celsius';
      const url =
        `${OPEN_METEO_ARCHIVE_URL}?latitude=${loc.lat}&longitude=${loc.lon}` +
        `&daily=temperature_2m_max,temperature_2m_min&temperature_unit=${unitParam}` +
        `&timezone=${encodeURIComponent(loc.tz)}&start_date=${mkt.date}&end_date=${mkt.date}`;
      const arch = await fetchJson<{
        daily?: {
          temperature_2m_max?: Array<number | null>;
          temperature_2m_min?: Array<number | null>;
        };
      }>(url);
      const val = isMin ? arch?.daily?.temperature_2m_min?.[0] : arch?.daily?.temperature_2m_max?.[0];
      if (val != null && Number.isFinite(Number(val))) {
        actualTemp = Number(Number(val).toFixed(1));
      }
    }

    if (event?.closed || actualTemp != null) {
      mkt.status = 'resolved';
      mkt.hours_left = 0;
      mkt.time_status = 'awaiting_settlement';
      if (actualTemp != null) {
        mkt.actual_temp = actualTemp;
        if (mkt.forecast_mean != null && fs.existsSync(ACCURACY_CSV)) {
          const fMean = Number(mkt.forecast_mean);
          const absErr = Math.abs(actualTemp - fMean);
          const bias = actualTemp - fMean;
          const mTypeStr = isMin ? 'کمینه' : 'بیشینه';
          const existingCsv = fs.readFileSync(ACCURACY_CSV, 'utf-8');
          const keyMarker = `${loc.name},${mkt.date},${mTypeStr},`;
          const horizonVal = Number((mkt as Record<string, unknown>).horizon_days ?? 0);
          if (!existingCsv.includes(keyMarker)) {
            const line = `${loc.name},${mkt.date},${mTypeStr},${horizonVal},${fMean.toFixed(2)},${Number(mkt.sigma ?? 1.5).toFixed(3)},${actualTemp.toFixed(1)},${absErr.toFixed(2)},${bias.toFixed(2)},بدون سیگنال,,,\n`;
            fs.appendFileSync(ACCURACY_CSV, line, 'utf-8');
          }
        }
      }
      fs.writeFileSync(filePath, JSON.stringify(mkt, null, 2), 'utf-8');
      resolvedCount++;
    }
  }
  return resolvedCount;
}

async function runPriceRefreshOnly(now: Date): Promise<number> {
  if (!fs.existsSync(MARKETS_DIR)) return 0;
  const files = fs.readdirSync(MARKETS_DIR).filter((f) => f.endsWith('.json'));
  const openFiles: Array<{ filePath: string; mkt: MarketRecord & Record<string, unknown> }> = [];

  for (const file of files) {
    const filePath = path.join(MARKETS_DIR, file);
    try {
      const mkt = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as MarketRecord & Record<string, unknown>;
      if (mkt.status === 'open' && Array.isArray(mkt.full_distribution) && mkt.full_distribution.length > 0) {
        openFiles.push({ filePath, mkt });
      }
    } catch {
      // ignore malformed
    }
  }

  const stations = openFiles
    .map((x) => LOCATIONS[x.mkt.city]?.station || '')
    .filter(Boolean);
  const [rawMetarMap, hkoReading] = await Promise.all([
    fetchRawMetarByStation(stations),
    fetchOfficialHkoReading(),
  ]);

  let refreshed = 0;
  await runInBatches(openFiles, 6, async ({ filePath, mkt }) => {
    const loc = LOCATIONS[mkt.city];
    if (!loc) return;
    const isMin = filePath.endsWith('_min.json') || mkt.market_type === 'min';
    const localToday = getLocalDateStr(loc.tz, now);

    const obsInfo = resolveStationIntradayObservation({
      loc,
      dateStr: mkt.date,
      localToday,
      isMin,
      existing: mkt,
      rawMetarMap,
      hkoReading,
    });

    if (mkt.date === localToday) {
      mkt.observed_intraday_temp = obsInfo.observedIntraday;
      mkt.observed_intraday_date = obsInfo.observedDate;
      mkt.observed_intraday_source = obsInfo.observedSource;
      mkt.metar_latest_temp = obsInfo.metarLatest;
      mkt.metar_obs_time = obsInfo.metarObsTime;

      if (mkt.nwp_hourly_consensus) {
        const refDate = obsInfo.metarObsTime ? new Date(obsInfo.metarObsTime) : now;
        const obsLocal = getLocalDateAndHour(loc.tz, Number.isNaN(refDate.getTime()) ? now : refDate);
        if (obsLocal.localDate === localToday) {
          mkt.nwp_expected_hour_temp = lookupInterpolatedHourlyTemp(
            mkt.nwp_hourly_consensus,
            localToday,
            obsLocal.localHourDecimal,
          );
        }
      }
    }

    const timing = localDayStatus(mkt.date, loc.tz, now);
    mkt.hours_left = Number((timing.remainingSeconds / 3600).toFixed(2));
    mkt.time_status = timing.kind;

    let changed = false;
    for (const b of mkt.full_distribution || []) {
      const tid = String(b.yes_token_id || '').trim();
      if (!tid) continue;
      // Only fetch live L2 book for plausible buckets to keep 10m refresh fast
      if ((b.yes_price ?? 0) < 0.015 && (b.model_prob ?? 0) < 0.03) continue;
      const ob = await fetchLiveOrderbookL2(tid, {
        bestBid: b.best_bid ?? null,
        bestAsk: b.best_ask ?? null,
        yesPrice: b.yes_price ?? null,
      });
      if (ob.source === 'live_clob_l2') {
        const newMid = ob.midPrice ?? ob.bestAsk ?? ob.bestBid ?? b.yes_price ?? null;
        b.best_bid = ob.bestBid;
        b.best_ask = ob.bestAsk;
        b.bid_ask_spread = ob.spread ?? b.bid_ask_spread;
        if (newMid != null) {
          const roundedMid = Number(newMid.toFixed(4));
          const deltas = computeScanDeltas({
            scanKind: '10m',
            shouldRotateBaseline: false,
            newYesPrice: roundedMid,
            newModelProb: b.model_prob ?? null,
            prev: b,
          });
          b.yes_price = roundedMid;
          b.no_price = Number((1 - roundedMid).toFixed(4));
          Object.assign(b, deltas);
        }
        changed = true;
      }
    }

    if (changed || mkt.date === localToday) {
      fs.writeFileSync(filePath, JSON.stringify(mkt, null, 2), 'utf-8');
      refreshed++;
    }
  });

  return refreshed;
}

function updateLastScanTimestamp(kind: 'lite' | 'full', now: Date): void {
  let current: Record<string, string> = {};
  if (fs.existsSync(LAST_SCAN_FILE)) {
    try {
      current = JSON.parse(fs.readFileSync(LAST_SCAN_FILE, 'utf-8')) as Record<string, string>;
    } catch {
      current = {};
    }
  }
  current[kind] = now.toISOString();
  fs.writeFileSync(LAST_SCAN_FILE, JSON.stringify(current, null, 2), 'utf-8');
}

async function main(): Promise<void> {
  const modeArg = (process.argv[2] || 'lite').toLowerCase();
  const now = new Date();
  fs.mkdirSync(MARKETS_DIR, { recursive: true });

  if (modeArg === 'price_refresh') {
    const refreshed = await runPriceRefreshOnly(now);
    console.log(`[weatherScan:price_refresh] Refreshed ${refreshed} open market files at ${now.toISOString()}`);
    return;
  }

  const mode: 'lite' | 'once' = modeArg === 'once' || modeArg === 'full' ? 'once' : 'lite';
  const calibration = loadCalibration();
  const locations = Object.values(LOCATIONS);
  const dates = buildTargetDates(now);

  console.log(`[weatherScan:${mode}] Starting scan for ${locations.length} cities across dates: ${dates.join(', ')}`);

  if (mode === 'once') {
    const resolved = await resolveEndedOpenMarkets(now);
    console.log(`[weatherScan:once] Resolved ${resolved} ended markets.`);
    const calUpdated = refreshFrozenCalibrationEntries(calibration, now);
    if (calUpdated > 0) {
      console.log(`[weatherScan:once] Safely refreshed ${calUpdated} stale/frozen calibration entries.`);
    }
  }

  const [rawMetarMap, hkoReading] = await Promise.all([
    fetchRawMetarByStation(locations.map((l) => l.station)),
    fetchOfficialHkoReading(),
  ]);
  console.log(
    `[weatherScan:${mode}] Loaded raw METAR history for ${rawMetarMap.size} stations` +
      (hkoReading ? ` + official HKO (${hkoReading.tempC}°C on ${hkoReading.localDate}).` : '.'),
  );

  let totalUpdated = 0;
  // Batch size 2 + 200ms pacing avoids Open-Meteo HTTP 429 model dropouts
  await runInBatches(
    locations,
    2,
    async (loc) => {
      const count = await scanCityMarkets(loc, dates, mode, calibration, rawMetarMap, hkoReading, now);
      totalUpdated += count;
    },
    200,
  );

  updateLastScanTimestamp(mode === 'once' ? 'full' : 'lite', now);
  console.log(`[weatherScan:${mode}] Completed successfully. Updated ${totalUpdated} market files at ${now.toISOString()}`);
}

/**
 * Safe Do-No-Harm online calibration updater:
 * Unfreezes zeroed/stale calibration entries (e.g., tel-aviv_D0, jeddah_D0, mexico-city_D0)
 * ONLY when recent 14-21 day residuals in accuracy_report.csv show a statistically consistent
 * directional bias (>= 60% same sign & >= deadband) AND the city's current exact-hit rate is < 50%.
 * Strong cities (>= 50% hit) are NEVER touched so there is zero risk of regression.
 */
function refreshFrozenCalibrationEntries(calibration: CalibrationMap, now: Date): number {
  if (!fs.existsSync(ACCURACY_CSV)) return 0;
  const lines = fs.readFileSync(ACCURACY_CSV, 'utf-8').trim().split(/\r?\n/).slice(1);
  const byCity = new Map<string, Array<{ date: string; f: number; a: number; err: number }>>();

  for (const l of lines) {
    const c = parseCsvLine(l);
    if (c.length < 9 || c[2].trim() === 'کمینه') continue;
    const slug = getCitySlugFromName(c[0].trim());
    const f = Number(c[4]);
    const a = Number(c[6]);
    if (!Number.isFinite(f) || !Number.isFinite(a)) continue;
    const arr = byCity.get(slug) || [];
    arr.push({ date: c[1].trim(), f, a, err: a - f });
    byCity.set(slug, arr);
  }

  let updated = 0;
  for (const [slug, arr] of byCity.entries()) {
    arr.sort((x, y) => x.date.localeCompare(y.date));
    const recent = arr.slice(-21);
    if (recent.length < 10) continue;

    const isUs = US_CITIES.has(slug);
    const hits = recent.filter((r) => isExactBucketHit(r.f, r.a, isUs)).length;
    const hitRate = hits / recent.length;
    // DO-NO-HARM: never mutate already strong cities
    if (hitRate >= 0.5) continue;

    const deadband = isUs ? 0.5 : 0.24;
    const maxCap = isUs ? 0.75 : 0.4;

    let ewma = 0;
    let wSum = 0;
    for (let k = 0; k < recent.length; k++) {
      const w = Math.exp(-0.12 * (recent.length - 1 - k));
      ewma += w * recent[k].err;
      wSum += w;
    }
    ewma /= wSum;
    const sameSignFrac =
      recent.filter((r) => (ewma >= 0 ? r.err > 0 : r.err < 0)).length / recent.length;

    if (Math.abs(ewma) < deadband || sameSignFrac < 0.6) continue;

    // Validate on the recent window that applying a damped correction strictly lowers MAE & doesn't lose hits
    const stepDelta = Number(Math.max(-maxCap, Math.min(maxCap, ewma * 0.6)).toFixed(3));
    let baseMae = 0;
    let newMae = 0;
    let newHits = 0;
    for (const r of recent) {
      baseMae += Math.abs(r.a - r.f);
      newMae += Math.abs(r.a - (r.f + stepDelta));
      if (isExactBucketHit(r.f + stepDelta, r.a, isUs)) newHits++;
    }
    if (newMae >= baseMae * 0.96 || newHits < hits) continue;

    for (const h of [0, 1]) {
      const key = `${slug}_D${h}`;
      const entry = calibration[key];
      if (!entry) continue;
      // STRICT DO-NO-HARM: ONLY unfreeze entries that were frozen at 0 (or previously auto-unfrozen),
      // and write non-cumulatively so calibrated cities (Chicago, Dallas, Ankara, etc.) are NEVER drifted.
      const curBias = Number(entry.bias ?? 0);
      const isFrozenOrAuto = Math.abs(curBias) < 0.05 || entry.source === 'smart_gated_14d_auto';
      if (!isFrozenOrAuto) continue;

      const nextBias = Number(
        Math.max(-maxCap, Math.min(maxCap, stepDelta * (h === 0 ? 1.0 : 0.75))).toFixed(3),
      );
      if (Math.abs(nextBias - curBias) >= 0.05) {
        entry.bias = nextBias;
        entry.live_bias_raw = nextBias;
        entry.source = 'smart_gated_14d_auto';
        entry.updated_at = now.toISOString();
        updated++;
      }
    }
  }

  if (updated > 0) {
    fs.writeFileSync(CALIBRATION_FILE, JSON.stringify(calibration, null, 2), 'utf-8');
  }
  return updated;
}

main().catch((err) => {
  console.error('[weatherScan] Fatal error:', err);
  process.exit(1);
});
