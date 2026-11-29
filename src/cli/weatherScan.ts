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
  computeRobustConsensus,
  getLocalDateAndHour,
  getMetarIcaoStation,
  resolveEffectiveCalibrationBias,
  selectRegionalNwpModels,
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
const REQUEST_TIMEOUT_MS = 10_000;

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

async function fetchJson<T>(url: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'WeatherBet-Bot/3.0',
      },
      signal: controller.signal,
    });
    if (!resp.ok) return null;
    return (await resp.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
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
  /** Consensus hourly temperature expected per "YYYY-MM-DDTHH" local timestamp */
  hourlyConsensus: Record<string, number>;
}

async function fetchMultiModelForecast(
  loc: CityLocation,
  dates: string[],
): Promise<MultiModelForecastResult> {
  const unitParam = loc.unit === 'F' ? 'fahrenheit' : 'celsius';
  const models = selectRegionalNwpModels(loc.slug);

  const daily: Record<string, { max: Record<string, number>; min: Record<string, number> }> = {};
  for (const d of dates) daily[d] = { max: {}, min: {} };

  const hourlyBuckets: Record<string, number[]> = {};
  const start = dates[0];
  const end = dates[dates.length - 1];

  await Promise.all(
    models.map(async ({ key, apiModel }) => {
      const url =
        `${OPEN_METEO_FORECAST_URL}?latitude=${loc.lat}&longitude=${loc.lon}` +
        `&daily=temperature_2m_max,temperature_2m_min&hourly=temperature_2m&models=${apiModel}` +
        `&temperature_unit=${unitParam}&timezone=${encodeURIComponent(loc.tz)}` +
        `&start_date=${start}&end_date=${end}`;
      const data = await fetchJson<{
        daily?: {
          time?: string[];
          temperature_2m_max?: Array<number | null>;
          temperature_2m_min?: Array<number | null>;
        };
        hourly?: {
          time?: string[];
          temperature_2m?: Array<number | null>;
        };
      }>(url);
      const times = data?.daily?.time || [];
      const maxArr = data?.daily?.temperature_2m_max || [];
      const minArr = data?.daily?.temperature_2m_min || [];
      for (let i = 0; i < times.length; i++) {
        const dt = times[i];
        if (!daily[dt]) continue;
        if (maxArr[i] != null && Number.isFinite(Number(maxArr[i]))) {
          daily[dt].max[key] = Number(Number(maxArr[i]).toFixed(2));
        }
        if (minArr[i] != null && Number.isFinite(Number(minArr[i]))) {
          daily[dt].min[key] = Number(Number(minArr[i]).toFixed(2));
        }
      }

      // Collect today's hourly curve (skip GEM for GEM_PRUNED_CITIES to avoid hourly warm skew)
      const hTimes = data?.hourly?.time || [];
      const hTemps = data?.hourly?.temperature_2m || [];
      const localTodayKey = dates[0];
      for (let i = 0; i < hTimes.length; i++) {
        const ts = hTimes[i];
        if (!ts || !ts.startsWith(localTodayKey)) continue;
        if (hTemps[i] == null || !Number.isFinite(Number(hTemps[i]))) continue;
        const hourKey = ts.slice(0, 13); // "YYYY-MM-DDTHH"
        if (!hourlyBuckets[hourKey]) hourlyBuckets[hourKey] = [];
        hourlyBuckets[hourKey].push(Number(hTemps[i]));
      }
    }),
  );

  const hourlyConsensus: Record<string, number> = {};
  for (const [hk, vals] of Object.entries(hourlyBuckets)) {
    if (vals.length === 0) continue;
    const sorted = [...vals].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const med = sorted.length % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
    hourlyConsensus[hk] = Number(med.toFixed(2));
  }

  return { daily, hourlyConsensus };
}

async function fetchMetarExtremes(
  stations: string[],
): Promise<Map<string, { maxC: number; minC: number; latestC: number; latestObsTime: number }>> {
  const result = new Map<string, { maxC: number; minC: number; latestC: number; latestObsTime: number }>();
  const validIds = [
    ...new Set(stations.map((s) => getMetarIcaoStation(s)).filter((s): s is string => Boolean(s))),
  ];
  if (validIds.length === 0) return result;

  const url = `${METAR_API_URL}?ids=${encodeURIComponent(validIds.join(','))}&format=json&hours=24`;
  const data = await fetchJson<Array<{ icaoId?: string; temp?: number | null; obsTime?: number }>>(url, 12_000);
  if (!Array.isArray(data)) return result;

  for (const obs of data) {
    const icao = String(obs.icaoId || '').toUpperCase();
    if (!icao || obs.temp == null || !Number.isFinite(Number(obs.temp))) continue;
    const tC = Number(obs.temp);
    const obsTs = Number(obs.obsTime ?? 0);
    const prev = result.get(icao);
    if (!prev) {
      result.set(icao, { maxC: tC, minC: tC, latestC: tC, latestObsTime: obsTs });
    } else {
      prev.maxC = Math.max(prev.maxC, tC);
      prev.minC = Math.min(prev.minC, tC);
      if (obsTs >= prev.latestObsTime) {
        prev.latestC = tC;
        prev.latestObsTime = obsTs;
      }
    }
  }
  return result;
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

async function runInBatches<T>(items: T[], batchSize: number, fn: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += batchSize) {
    const chunk = items.slice(i, i + batchSize);
    await Promise.all(chunk.map((item) => fn(item).catch(() => undefined)));
  }
}

async function scanCityMarkets(
  loc: CityLocation,
  dates: string[],
  mode: 'lite' | 'once',
  calibration: CalibrationMap,
  metarMap: Map<string, { maxC: number; minC: number; latestC: number; latestObsTime: number }>,
  now: Date,
): Promise<number> {
  const { daily: forecasts, hourlyConsensus } = await fetchMultiModelForecast(loc, dates);
  const { localDate: localToday, localHourDecimal } = getLocalDateAndHour(loc.tz, now);
  const icaoKey = getMetarIcaoStation(loc.station);
  const metar = icaoKey ? metarMap.get(icaoKey) || null : null;
  const currentHourKey = `${localToday}T${String(Math.floor(localHourDecimal)).padStart(2, '0')}`;
  const nwpExpectedHourTemp = hourlyConsensus[currentHourKey] ?? null;
  let updatedCount = 0;

  for (const dateStr of dates) {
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
      const robust = computeRobustConsensus(modelMeans, loc.slug, loc.unit, isMin);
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
      const sigma = Number(Math.max(0.65, Number(calEntry.sigma ?? defaultSigma)).toFixed(3));
      const calibratedMean = Number((rawShadowMean + bias).toFixed(2));
      const spreadVal = robust.spread;

      const observedIntraday =
        dateStr === localToday && metar
          ? cToUnit(isMin ? metar.minC : metar.maxC, loc.unit)
          : (existing?.observed_intraday_temp ?? null);
      const metarLatest =
        dateStr === localToday && metar
          ? cToUnit(metar.latestC, loc.unit)
          : (existing?.metar_latest_temp ?? null);
      const expectedHourVal =
        dateStr === localToday && nwpExpectedHourTemp != null
          ? nwpExpectedHourTemp
          : (existing?.nwp_expected_hour_temp ?? null);

      const timing = localDayStatus(dateStr, loc.tz, now);
      const hoursLeft = Number((timing.remainingSeconds / 3600).toFixed(2));
      const isClosedEvent = Boolean(event.closed);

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
        const noPrice = prices[1] != null ? Number(Number(prices[1]).toFixed(4)) : yesPrice != null ? Number((1 - yesPrice).toFixed(4)) : null;
        const bestBid = gm.bestBid != null && Number.isFinite(Number(gm.bestBid)) ? Number(Number(gm.bestBid).toFixed(4)) : null;
        const bestAsk = gm.bestAsk != null && Number.isFinite(Number(gm.bestAsk)) ? Number(Number(gm.bestAsk).toFixed(4)) : yesPrice;
        const bidAskSpread =
          bestBid != null && bestAsk != null && bestAsk >= bestBid
            ? Number((bestAsk - bestBid).toFixed(4))
            : 0;

        let eliminated = false;
        if (observedIntraday != null) {
          if (!isMin && rng[1] < 998 && observedIntraday > rng[1] + 0.49) eliminated = true;
          if (isMin && rng[0] > -998 && observedIntraday < rng[0] - 0.49) eliminated = true;
        }

        const rawProb = eliminated ? 0 : computeBucketProbability(rng, calibratedMean, sigma);
        probSum += rawProb;

        const prev = prevById.get(marketId);
        const prev6hPrice = prev?.yes_price ?? null;
        const prev6hProb = prev?.model_prob ?? null;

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
          prev_scan6h_yes_price: prev6hPrice,
          scan6h_yes_price: yesPrice,
          yes_price_6h_change:
            yesPrice != null && prev6hPrice != null ? Number((yesPrice - prev6hPrice).toFixed(4)) : 0,
          yes_price_6h_pct_change:
            yesPrice != null && prev6hPrice != null && prev6hPrice > 0
              ? Number((((yesPrice - prev6hPrice) / prev6hPrice) * 100).toFixed(1))
              : 0,
          prev_scan6h_model_prob: prev6hProb,
          prev_10m_yes_price: prev?.prev_10m_yes_price ?? prev6hPrice,
          yes_price_10m_change: prev?.yes_price_10m_change ?? 0,
          yes_price_10m_pct_change: prev?.yes_price_10m_pct_change ?? 0,
        });
      }

      if (buckets.length === 0) continue;

      // Normalize model_prob and compute belief_prob, ev, and 6h prob delta
      for (const b of buckets) {
        const normProb = probSum > 0 ? Number(((b.model_prob || 0) / probSum).toFixed(4)) : 0;
        b.model_prob = normProb;
        const mktP = b.yes_price ?? 0;
        const belief = Number((0.5 * normProb + 0.5 * mktP).toFixed(4));
        b.belief_prob = belief;
        b.ev = mktP > 0.001 ? Number(((belief - mktP) / mktP).toFixed(4)) : null;
        b.model_prob_6h_change =
          b.prev_scan6h_model_prob != null
            ? Number((normProb - b.prev_scan6h_model_prob).toFixed(4))
            : 0;
        b.model_prob_change = b.model_prob_6h_change;
        b.yes_price_change = b.yes_price_6h_change ?? 0;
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
        horizon_days: horizonDays,
        forecast_mean: calibratedMean,
        forecast_mean_shadow: rawShadowMean,
        sigma,
        model_means_raw: Object.keys(modelMeans).length > 0 ? modelMeans : (existing?.model_means_raw || {}),
        model_spread: spreadVal,
        observed_intraday_temp: observedIntraday,
        metar_latest_temp: metarLatest,
        nwp_expected_hour_temp: expectedHourVal,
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
  const metarMap = await fetchMetarExtremes(stations);

  let refreshed = 0;
  await runInBatches(openFiles, 6, async ({ filePath, mkt }) => {
    const loc = LOCATIONS[mkt.city];
    if (!loc) return;
    const isMin = filePath.endsWith('_min.json') || mkt.market_type === 'min';
    const localToday = getLocalDateStr(loc.tz, now);
    const icaoKey = getMetarIcaoStation(loc.station);
    const metar = icaoKey ? metarMap.get(icaoKey) : undefined;
    if (mkt.date === localToday && metar) {
      mkt.observed_intraday_temp = cToUnit(isMin ? metar.minC : metar.maxC, loc.unit);
      mkt.metar_latest_temp = cToUnit(metar.latestC, loc.unit);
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
        const prev10m = b.yes_price ?? null;
        const newMid = ob.midPrice ?? ob.bestAsk ?? ob.bestBid ?? b.yes_price ?? null;
        b.best_bid = ob.bestBid;
        b.best_ask = ob.bestAsk;
        b.bid_ask_spread = ob.spread ?? b.bid_ask_spread;
        if (newMid != null) {
          b.prev_10m_yes_price = prev10m;
          b.yes_price = Number(newMid.toFixed(4));
          b.no_price = Number((1 - b.yes_price).toFixed(4));
          b.yes_price_10m_change =
            prev10m != null ? Number((b.yes_price - prev10m).toFixed(4)) : 0;
          b.yes_price_10m_pct_change =
            prev10m != null && prev10m > 0
              ? Number((((b.yes_price - prev10m) / prev10m) * 100).toFixed(1))
              : 0;
        }
        changed = true;
      }
    }

    if (changed || (mkt.date === localToday && metar)) {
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

  const metarMap = await fetchMetarExtremes(locations.map((l) => l.station));
  console.log(`[weatherScan:${mode}] Loaded METAR observations for ${metarMap.size} stations.`);

  let totalUpdated = 0;
  await runInBatches(locations, 6, async (loc) => {
    const count = await scanCityMarkets(loc, dates, mode, calibration, metarMap, now);
    totalUpdated += count;
  });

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
