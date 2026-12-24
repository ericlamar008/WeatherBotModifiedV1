import type { DistributionBucket } from './calibrationEngine';

export interface NwpModelSpec {
  key: string;
  apiModel: string;
}

export type ClimateClass =
  | 'marine_layer_coast'
  | 'red_sea_desert'
  | 'po_valley_inversion'
  | 'high_plateau'
  | 'front_range_chinook'
  | 'equatorial_convective'
  | 'pacific_maritime'
  | 'subtropical_humid'
  | 'continental_lake'
  | 'continental_plains'
  | 'iberian_plateau'
  | 'anatolian_plateau'
  | 'bosphorus_strait'
  | 'levant_sea_breeze'
  | 'urban_coastal_hill'
  | 'east_asia_coastal'
  | 'southern_cape_wind'
  | 'pampas_coastal'
  | 'alpine_foehn'
  | 'temperate_basin';

export interface CityClimateDna {
  slug: string;
  climateClass: ClimateClass;
  climateLabelFa: string;
  hemisphere: 'N' | 'S';
  /** Typical local hour of daily maximum temperature (shifts intraday METAR ramp/tightening) */
  peakHourLocal: number;
  /** Single batched Open-Meteo model list for this city (zero extra HTTP calls) */
  nwpModels: NwpModelSpec[];
  /** Models collected for shadow tracking (0% weight until promoted by clean Walk-Forward gate) */
  shadowModels: string[];
  /** Climate-calibrated prior weights for MAX markets */
  maxPrior: Record<string, number>;
  /** Climate-calibrated prior weights for MIN markets */
  minPrior: Record<string, number>;
  /** Maximum per-model shrunk bias correction magnitude (in city unit: °C or °F) */
  biasCap: number;
  /** Optional override for MIN markets when winter inversions exceed MAX biasCap */
  minBiasCap?: number;
  /** Shrinkage denominator k in n/(n+k): smaller = faster seasonal shift response */
  shrinkK: number;
  /** Minimum fraction of recent clean days sharing the same residual sign before debiasing */
  sameSignMin: number;
  /** True for volatile microclimates where 2-bucket coverage is frequently preferred */
  microclimateVolatile: boolean;
}

const M_ECMWF: NwpModelSpec = { key: 'ecmwf', apiModel: 'ecmwf_ifs025' };
const M_ICON: NwpModelSpec = { key: 'icon', apiModel: 'icon_seamless' };
const M_GFS: NwpModelSpec = { key: 'gfs', apiModel: 'gfs_seamless' };
const M_GEM: NwpModelSpec = { key: 'gem', apiModel: 'gem_seamless' };
const M_HRRR: NwpModelSpec = { key: 'hrrr', apiModel: 'ncep_hrrr_conus' };
const M_AIFS: NwpModelSpec = { key: 'aifs', apiModel: 'ecmwf_aifs025' };

/**
 * Dedicated per-city station & climate DNA profiles for all 28 Polymarket cities.
 * Every city fetches only its physically suited models inside ONE batched Open-Meteo request
 * (zero added scan latency; eliminates JMA & MeteoFrance contamination).
 */
export const CITY_CLIMATE_DNA: Record<string, CityClimateDna> = {
  // === United States (2°F buckets; HRRR 3km CONUS included in same Open-Meteo batch) ===
  nyc: {
    slug: 'nyc',
    climateClass: 'east_asia_coastal',
    climateLabelFa: 'ساحلی اقیانوس اطلس (KLGA)',
    hemisphere: 'N',
    peakHourLocal: 14.5,
    nwpModels: [M_ECMWF, M_ICON, M_GFS, M_HRRR],
    shadowModels: ['hrrr'],
    maxPrior: { ecmwf: 0.48, icon: 0.47, gfs: 0.05 },
    minPrior: { ecmwf: 0.5, icon: 0.5 },
    biasCap: 1.5,
    shrinkK: 7,
    sameSignMin: 0.6,
    microclimateVolatile: false,
  },
  chicago: {
    slug: 'chicago',
    climateClass: 'continental_lake',
    climateLabelFa: 'قاره‌ای دریاچه میشیگان (KORD)',
    hemisphere: 'N',
    peakHourLocal: 14.5,
    nwpModels: [M_ECMWF, M_ICON, M_GEM, M_GFS, M_HRRR],
    shadowModels: ['hrrr'],
    maxPrior: { ecmwf: 0.45, icon: 0.4, gem: 0.1, gfs: 0.05 },
    minPrior: { ecmwf: 0.5, icon: 0.5 },
    biasCap: 1.8,
    shrinkK: 6,
    sameSignMin: 0.58,
    microclimateVolatile: false,
  },
  dallas: {
    slug: 'dallas',
    climateClass: 'continental_plains',
    climateLabelFa: 'دشت تگزاس شهری (KDAL)',
    hemisphere: 'N',
    peakHourLocal: 15.0,
    nwpModels: [M_ECMWF, M_ICON, M_GFS, M_HRRR],
    shadowModels: ['hrrr'],
    maxPrior: { ecmwf: 0.4, icon: 0.45, gfs: 0.15 },
    minPrior: { ecmwf: 0.5, icon: 0.5 },
    biasCap: 1.7,
    shrinkK: 6,
    sameSignMin: 0.58,
    microclimateVolatile: false,
  },
  atlanta: {
    slug: 'atlanta',
    climateClass: 'subtropical_humid',
    climateLabelFa: 'کوهپایه جنوب‌شرق آمریکا (KATL)',
    hemisphere: 'N',
    peakHourLocal: 14.8,
    nwpModels: [M_ECMWF, M_ICON, M_GFS, M_HRRR],
    shadowModels: ['hrrr'],
    maxPrior: { ecmwf: 0.45, icon: 0.35, gfs: 0.2 },
    minPrior: { ecmwf: 0.5, icon: 0.5 },
    biasCap: 1.6,
    shrinkK: 7,
    sameSignMin: 0.6,
    microclimateVolatile: false,
  },
  austin: {
    slug: 'austin',
    climateClass: 'continental_plains',
    climateLabelFa: 'جبهه‌های سریع تگزاس مرکزی (KAUS)',
    hemisphere: 'N',
    peakHourLocal: 15.2,
    nwpModels: [M_ECMWF, M_ICON, M_GFS, M_HRRR],
    shadowModels: ['hrrr'],
    maxPrior: { ecmwf: 0.45, gfs: 0.3, icon: 0.25 },
    minPrior: { ecmwf: 0.5, icon: 0.5 },
    biasCap: 1.8,
    shrinkK: 7,
    sameSignMin: 0.6,
    microclimateVolatile: true,
  },
  houston: {
    slug: 'houston',
    climateClass: 'subtropical_humid',
    climateLabelFa: 'ساحلی خلیج مکزیک مرطوب (KHOU)',
    hemisphere: 'N',
    peakHourLocal: 14.5,
    nwpModels: [M_ECMWF, M_ICON, M_GFS, M_HRRR],
    shadowModels: ['hrrr'],
    maxPrior: { icon: 0.4, ecmwf: 0.3, gfs: 0.3 },
    minPrior: { ecmwf: 0.5, icon: 0.5 },
    biasCap: 1.5,
    shrinkK: 8,
    sameSignMin: 0.62,
    microclimateVolatile: false,
  },
  miami: {
    slug: 'miami',
    climateClass: 'subtropical_humid',
    climateLabelFa: 'نیمه‌گرمسیری ساحل اطلس (KMIA)',
    hemisphere: 'N',
    peakHourLocal: 14.0,
    nwpModels: [M_ECMWF, M_ICON, M_GFS, M_HRRR],
    shadowModels: ['hrrr'],
    maxPrior: { ecmwf: 0.35, gfs: 0.35, icon: 0.3 },
    minPrior: { ecmwf: 0.5, icon: 0.5 },
    biasCap: 1.5,
    shrinkK: 8,
    sameSignMin: 0.62,
    microclimateVolatile: false,
  },
  seattle: {
    slug: 'seattle',
    climateClass: 'pacific_maritime',
    climateLabelFa: 'اقیانوسی شمال‌غرب آمریکا (KSEA)',
    hemisphere: 'N',
    peakHourLocal: 14.2,
    nwpModels: [M_ECMWF, M_GEM, M_ICON, M_HRRR],
    shadowModels: ['hrrr'],
    maxPrior: { ecmwf: 0.42, gem: 0.42, icon: 0.16 },
    minPrior: { ecmwf: 0.45, gem: 0.35, icon: 0.2 },
    biasCap: 1.6,
    shrinkK: 6,
    sameSignMin: 0.58,
    microclimateVolatile: false,
  },
  'los-angeles': {
    slug: 'los-angeles',
    climateClass: 'marine_layer_coast',
    climateLabelFa: 'لایه دریایی ساحل آرام (KLAX)',
    hemisphere: 'N',
    peakHourLocal: 13.5,
    // Drop inland-warm GFS/ICON from KLAX active blend; promote HRRR (3km) active for D0/D1 (graceful fallback on D2)
    // Exclude GEM from KLAX MIN due to catastrophic winter cold bias (~+12.9°F at KLAX); allow larger MIN marine-layer bias cap
    nwpModels: [M_ECMWF, M_GEM, M_HRRR, M_AIFS],
    shadowModels: ['aifs'],
    maxPrior: { hrrr: 0.45, ecmwf: 0.35, gem: 0.2 },
    minPrior: { hrrr: 0.65, ecmwf: 0.35 },
    biasCap: 2.2,
    minBiasCap: 4.5,
    shrinkK: 6,
    sameSignMin: 0.58,
    microclimateVolatile: true,
  },
  denver: {
    slug: 'denver',
    climateClass: 'front_range_chinook',
    climateLabelFa: 'کوهپایه راکی و باد شینوک (KBKF)',
    hemisphere: 'N',
    peakHourLocal: 15.0,
    nwpModels: [M_ECMWF, M_GFS, M_GEM, M_HRRR, M_AIFS],
    shadowModels: ['hrrr', 'aifs'],
    maxPrior: { ecmwf: 0.45, gfs: 0.3, gem: 0.25 },
    // Reduce GEM weight on MIN while retaining cold-pool signal; balance GFS/ECMWF
    minPrior: { ecmwf: 0.4, gfs: 0.5, gem: 0.1 },
    biasCap: 2.0,
    shrinkK: 7,
    sameSignMin: 0.58,
    microclimateVolatile: true,
  },

  // === Europe & Mediterranean (1°C buckets; MeteoFrance removed where toxic) ===
  paris: {
    slug: 'paris',
    climateClass: 'temperate_basin',
    climateLabelFa: 'حوضه معتدل پاریس (LFPB)',
    hemisphere: 'N',
    peakHourLocal: 14.8,
    nwpModels: [M_ECMWF, M_ICON, M_GEM],
    shadowModels: [],
    maxPrior: { icon: 0.52, ecmwf: 0.48 },
    minPrior: { ecmwf: 0.5, icon: 0.5 },
    biasCap: 0.9,
    shrinkK: 8,
    sameSignMin: 0.62,
    microclimateVolatile: false,
  },
  madrid: {
    slug: 'madrid',
    climateClass: 'iberian_plateau',
    climateLabelFa: 'فلات خشک ایبری ۶۱۰m (LEMD)',
    hemisphere: 'N',
    peakHourLocal: 15.5,
    nwpModels: [M_ECMWF, M_ICON],
    shadowModels: [],
    maxPrior: { ecmwf: 0.5, icon: 0.5 },
    minPrior: { ecmwf: 0.5, icon: 0.5 },
    biasCap: 0.9,
    shrinkK: 8,
    sameSignMin: 0.62,
    microclimateVolatile: false,
  },
  milan: {
    slug: 'milan',
    climateClass: 'po_valley_inversion',
    climateLabelFa: 'دره پو — وارونگی و مه (LIMC)',
    hemisphere: 'N',
    peakHourLocal: 14.5,
    nwpModels: [M_ECMWF, M_ICON, M_AIFS],
    shadowModels: ['aifs'],
    maxPrior: { ecmwf: 0.8, icon: 0.2 },
    minPrior: { ecmwf: 0.55, icon: 0.45 },
    biasCap: 1.1,
    shrinkK: 7,
    sameSignMin: 0.6,
    microclimateVolatile: true,
  },
  munich: {
    slug: 'munich',
    climateClass: 'alpine_foehn',
    climateLabelFa: 'فلات آلپ شمالی و باد فوهن (EDDM)',
    hemisphere: 'N',
    peakHourLocal: 14.5,
    nwpModels: [M_ECMWF, M_ICON, M_GEM],
    shadowModels: [],
    maxPrior: { ecmwf: 0.4, icon: 0.4, gem: 0.2 },
    minPrior: { ecmwf: 0.5, icon: 0.5 },
    biasCap: 0.9,
    shrinkK: 8,
    sameSignMin: 0.62,
    microclimateVolatile: false,
  },
  istanbul: {
    slug: 'istanbul',
    climateClass: 'bosphorus_strait',
    climateLabelFa: 'تنگه بسفر و باد دریای سیاه (LTFM)',
    hemisphere: 'N',
    peakHourLocal: 14.2,
    nwpModels: [M_ECMWF, M_ICON],
    shadowModels: [],
    maxPrior: { icon: 0.65, ecmwf: 0.35 },
    minPrior: { icon: 0.6, ecmwf: 0.4 },
    biasCap: 0.8,
    shrinkK: 8,
    sameSignMin: 0.62,
    microclimateVolatile: false,
  },
  ankara: {
    slug: 'ankara',
    climateClass: 'anatolian_plateau',
    climateLabelFa: 'فلات ۹۵۳m آناتولی قاره‌ای (LTAC)',
    hemisphere: 'N',
    peakHourLocal: 15.2,
    nwpModels: [M_ECMWF, M_ICON, M_GEM],
    shadowModels: [],
    maxPrior: { icon: 0.45, ecmwf: 0.4, gem: 0.15 },
    minPrior: { icon: 0.55, ecmwf: 0.45 },
    biasCap: 0.9,
    shrinkK: 7,
    sameSignMin: 0.6,
    microclimateVolatile: false,
  },
  'tel-aviv': {
    slug: 'tel-aviv',
    climateClass: 'levant_sea_breeze',
    climateLabelFa: 'دشت ساحلی لوانت — نسیم دریا/شراو (LLBG)',
    hemisphere: 'N',
    peakHourLocal: 13.8,
    nwpModels: [M_ECMWF, M_ICON, M_GFS],
    shadowModels: [],
    maxPrior: { ecmwf: 0.45, icon: 0.4, gfs: 0.15 },
    minPrior: { ecmwf: 0.5, icon: 0.5 },
    biasCap: 1.0,
    shrinkK: 6,
    sameSignMin: 0.58,
    microclimateVolatile: false,
  },

  // === Middle East / Africa / Americas (1°C buckets) ===
  jeddah: {
    slug: 'jeddah',
    climateClass: 'red_sea_desert',
    climateLabelFa: 'بیابانی ساحل دریای سرخ (OEJN)',
    hemisphere: 'N',
    peakHourLocal: 13.8,
    nwpModels: [M_ECMWF, M_GFS, M_ICON, M_AIFS],
    shadowModels: ['aifs'],
    maxPrior: { ecmwf: 0.78, gfs: 0.12, icon: 0.1 },
    minPrior: { ecmwf: 0.65, icon: 0.35 },
    biasCap: 1.5,
    shrinkK: 6,
    sameSignMin: 0.55,
    microclimateVolatile: false,
  },
  'cape-town': {
    slug: 'cape-town',
    climateClass: 'southern_cape_wind',
    climateLabelFa: 'کوه Table و باد جنوب‌شرقی — نیمکره جنوبی (FACT)',
    hemisphere: 'S',
    peakHourLocal: 14.5,
    nwpModels: [M_ECMWF, M_ICON, M_GFS],
    shadowModels: [],
    maxPrior: { icon: 0.45, ecmwf: 0.35, gfs: 0.2 },
    minPrior: { ecmwf: 0.5, icon: 0.5 },
    biasCap: 1.0,
    shrinkK: 7,
    sameSignMin: 0.6,
    microclimateVolatile: false,
  },
  'buenos-aires': {
    slug: 'buenos-aires',
    climateClass: 'pampas_coastal',
    climateLabelFa: 'دشت پامپاس — نیمکره جنوبی (SAEZ)',
    hemisphere: 'S',
    peakHourLocal: 15.2,
    nwpModels: [M_ECMWF, M_ICON, M_GEM],
    shadowModels: [],
    maxPrior: { ecmwf: 0.45, icon: 0.35, gem: 0.2 },
    minPrior: { ecmwf: 0.5, icon: 0.5 },
    biasCap: 1.1,
    shrinkK: 7,
    sameSignMin: 0.6,
    microclimateVolatile: true,
  },
  'mexico-city': {
    slug: 'mexico-city',
    climateClass: 'high_plateau',
    climateLabelFa: 'دره مرتفع ۲۲۳۰ متری (MMMX)',
    hemisphere: 'N',
    peakHourLocal: 15.2,
    nwpModels: [M_GEM, M_ECMWF, M_GFS, M_AIFS],
    shadowModels: ['aifs'],
    maxPrior: { gem: 0.65, ecmwf: 0.25, gfs: 0.1 },
    minPrior: { ecmwf: 0.5, gem: 0.5 },
    biasCap: 1.2,
    shrinkK: 7,
    sameSignMin: 0.58,
    microclimateVolatile: true,
  },
  toronto: {
    slug: 'toronto',
    climateClass: 'continental_lake',
    climateLabelFa: 'قاره‌ای دریاچه انتاریو (CYYZ)',
    hemisphere: 'N',
    peakHourLocal: 14.5,
    nwpModels: [M_ECMWF, M_ICON],
    shadowModels: [],
    maxPrior: { icon: 0.52, ecmwf: 0.48 },
    minPrior: { ecmwf: 0.5, icon: 0.5 },
    biasCap: 1.0,
    shrinkK: 7,
    sameSignMin: 0.6,
    microclimateVolatile: false,
  },

  // === East & SE Asia (1°C buckets; JMA completely removed!) ===
  seoul: {
    slug: 'seoul',
    climateClass: 'east_asia_coastal',
    climateLabelFa: 'جزیره اینچئون روی دریای زرد (RKSI)',
    hemisphere: 'N',
    peakHourLocal: 14.5,
    nwpModels: [M_ECMWF, M_ICON],
    shadowModels: [],
    maxPrior: { ecmwf: 0.55, icon: 0.45 },
    minPrior: { ecmwf: 0.5, icon: 0.5 },
    biasCap: 0.9,
    shrinkK: 7,
    sameSignMin: 0.6,
    microclimateVolatile: false,
  },
  tokyo: {
    slug: 'tokyo',
    climateClass: 'east_asia_coastal',
    climateLabelFa: 'خلیج هاندا و نسیم دریایی (RJTT)',
    hemisphere: 'N',
    peakHourLocal: 14.0,
    nwpModels: [M_ECMWF, M_ICON, M_GFS],
    shadowModels: [],
    maxPrior: { icon: 0.5, ecmwf: 0.35, gfs: 0.15 },
    minPrior: { ecmwf: 0.5, icon: 0.5 },
    biasCap: 0.9,
    shrinkK: 7,
    sameSignMin: 0.6,
    microclimateVolatile: false,
  },
  shanghai: {
    slug: 'shanghai',
    climateClass: 'east_asia_coastal',
    climateLabelFa: 'ساحل پودونگ دریای چین شرقی (ZSPD)',
    hemisphere: 'N',
    peakHourLocal: 14.2,
    nwpModels: [M_ECMWF, M_ICON, M_GFS, M_AIFS],
    shadowModels: ['aifs'],
    maxPrior: { ecmwf: 0.5, icon: 0.35, gfs: 0.15 },
    minPrior: { ecmwf: 0.5, icon: 0.5 },
    biasCap: 1.3,
    shrinkK: 6,
    sameSignMin: 0.55,
    microclimateVolatile: true,
  },
  'hong-kong': {
    slug: 'hong-kong',
    climateClass: 'urban_coastal_hill',
    climateLabelFa: 'تپه شهری رصدخانه رسمی (HKO)',
    hemisphere: 'N',
    peakHourLocal: 14.0,
    nwpModels: [M_ECMWF, M_GEM, M_ICON],
    shadowModels: [],
    maxPrior: { ecmwf: 0.72, gem: 0.18, icon: 0.1 },
    minPrior: { ecmwf: 0.65, icon: 0.35 },
    biasCap: 0.9,
    shrinkK: 7,
    sameSignMin: 0.6,
    microclimateVolatile: false,
  },
  singapore: {
    slug: 'singapore',
    climateClass: 'equatorial_convective',
    climateLabelFa: 'استوایی همرفتی چانگی (WSSS)',
    hemisphere: 'N',
    peakHourLocal: 13.5,
    nwpModels: [M_ICON, M_ECMWF],
    shadowModels: [],
    maxPrior: { icon: 0.78, ecmwf: 0.22 },
    minPrior: { icon: 0.6, ecmwf: 0.4 },
    biasCap: 0.8,
    shrinkK: 8,
    sameSignMin: 0.62,
    microclimateVolatile: false,
  },
  'kuala-lumpur': {
    slug: 'kuala-lumpur',
    climateClass: 'equatorial_convective',
    climateLabelFa: 'استوایی حوضه سپانگ (WMKK)',
    hemisphere: 'N',
    peakHourLocal: 13.8,
    nwpModels: [M_ICON, M_ECMWF],
    shadowModels: [],
    maxPrior: { icon: 0.68, ecmwf: 0.32 },
    minPrior: { icon: 0.6, ecmwf: 0.4 },
    biasCap: 0.9,
    shrinkK: 8,
    sameSignMin: 0.62,
    microclimateVolatile: false,
  },
};

const DEFAULT_DNA: CityClimateDna = {
  slug: 'default',
  climateClass: 'temperate_basin',
  climateLabelFa: 'اقلیم استاندارد',
  hemisphere: 'N',
  peakHourLocal: 14.5,
  nwpModels: [M_ECMWF, M_ICON, M_GFS, M_GEM],
  shadowModels: [],
  maxPrior: { ecmwf: 0.5, icon: 0.5 },
  minPrior: { ecmwf: 0.5, icon: 0.5 },
  biasCap: 1.0,
  shrinkK: 8,
  sameSignMin: 0.6,
  microclimateVolatile: false,
};

export function getCityClimateDna(citySlug: string): CityClimateDna {
  return CITY_CLIMATE_DNA[citySlug] || { ...DEFAULT_DNA, slug: citySlug };
}

export interface SettlementIntegrityCheck {
  city: string;
  date: string;
  isMin: boolean;
  actual_temp?: number | null;
  observed_intraday_temp?: number | null;
  resolution_actual_source?: string | null;
}

/**
 * Detects records contaminated by Open-Meteo ERA5 Archive grid decimals instead of
 * official Polymarket / Wunderground / NOAA / HKO station settlements.
 * These records MUST be excluded from calibration and submodel skill training.
 */
export function isArchiveTaintedRecord(rec: SettlementIntegrityCheck): boolean {
  const src = String(rec.resolution_actual_source || '').trim().toLowerCase();
  if (src === 'open_meteo_archive_fallback') return true;

  const actual = rec.actual_temp != null ? Number(rec.actual_temp) : null;
  if (actual == null || !Number.isFinite(actual)) return false;

  const obs = rec.observed_intraday_temp != null ? Number(rec.observed_intraday_temp) : null;
  // Physically impossible for a daily maximum: airport already recorded > 0.5° higher than recorded actual
  if (!rec.isMin && obs != null && Number.isFinite(obs) && obs > actual + 0.5) {
    return true;
  }

  // Legacy Nov 28 – Dec 10 ERA5 Archive contamination wrote arbitrary tenths (e.g. 10.3, 15.4)
  // whereas official Polymarket/Wunderground settled actuals are whole degrees or 0.5° US bucket midpoints
  // (Hong Kong HKO official daily records genuinely publish 0.1°C precision).
  if (
    rec.date >= '2026-11-28' &&
    rec.date <= '2026-12-10' &&
    rec.city !== 'hong-kong' &&
    src !== 'noaa_metar_official' &&
    src !== 'polymarket_settled_bucket' &&
    src !== 'hko_official_daily' &&
    Math.abs(actual * 2 - Math.round(actual * 2)) > 0.01
  ) {
    return true;
  }

  return false;
}

export interface HistoricalSubmodelDay {
  date: string;
  actual: number;
  modelsRaw: Record<string, number | null | undefined>;
}

export interface CityDnaForecastResult {
  /** Final debiased, season-adapted forecast mean */
  forecastMean: number | null;
  /** Raw climate-prior weighted shadow mean (zero bias applied) */
  shadowMean: number | null;
  /** Net effective bias (forecastMean - shadowMean) */
  appliedBias: number;
  /** Spread across active models (half-range) */
  spread: number;
  /** Normalized weights used for each active model */
  weights: Record<string, number>;
  /** Per-submodel shrunk seasonal biases applied */
  biases: Record<string, number>;
  /** Raw values of active models used in the blend */
  usedModels: Record<string, number>;
  /** True when the 5-day vs prior seasonal regime-shift reset fired for any active model */
  regimeResetDetected: boolean;
  /** Shadow models (e.g. hrrr/aifs) that passed walk-forward promotion */
  promotedShadowModels: string[];
  /** Human-readable concise Persian explanation */
  reason: string;
}

/**
 * Core Per-City Climate DNA + Seasonal Regime-Shift Adaptive Blending Engine.
 * - Uses each city's physically vetted model suite and MAX/MIN climate priors
 * - Performs per-submodel shrunk fast-EWMA debiasing on clean non-archive history
 * - Automatically resets stale lookback windows on seasonal sign-flip / regime shifts
 * - Promotes shadow models (HRRR, ECMWF AIFS) ONLY after >= 7 clean samples prove lower MAE
 * - Rejects extreme single-model outliers (> 1.5°C / 2.7°F from median)
 * - Strictly pure & deterministic (<1ms per city, zero network I/O)
 */
export function computeCityDnaAdaptiveModel(params: {
  citySlug: string;
  unit: 'C' | 'F';
  isMin: boolean;
  modelMeansRaw: Record<string, number | null | undefined>;
  /** Clean, strictly-past resolved days sorted chronologically (oldest -> newest) */
  cleanHistory: HistoricalSubmodelDay[];
}): CityDnaForecastResult {
  const { citySlug, unit, isMin, modelMeansRaw, cleanHistory } = params;
  const dna = getCityClimateDna(citySlug);
  const isF = unit === 'F';
  const priorMap = isMin ? dna.minPrior : dna.maxPrior;
  const shadowSet = new Set(dna.shadowModels);
  const allowedKeys = new Set(dna.nwpModels.map((m) => m.key));

  // Take recent 16 clean days max
  const recentHist = (cleanHistory || []).slice(-16);

  // Check if any shadow model (e.g. HRRR on US cities, AIFS on hard cities) earned promotion
  // Gate: >= 7 clean samples AND its debiased MAE <= best active model's MAE * 1.02
  const promotedShadowModels: string[] = [];
  if (recentHist.length >= 7 && shadowSet.size > 0) {
    let bestActiveMae = Infinity;
    for (const activeKey of Object.keys(priorMap)) {
      const pts = recentHist.filter((d) => Number.isFinite(Number(d.modelsRaw?.[activeKey])));
      if (pts.length < 5) continue;
      const mae = pts.reduce((s, d) => s + Math.abs(d.actual - Number(d.modelsRaw[activeKey])), 0) / pts.length;
      if (mae < bestActiveMae) bestActiveMae = mae;
    }

    if (Number.isFinite(bestActiveMae)) {
      for (const sKey of shadowSet) {
        const pts = recentHist.filter((d) => Number.isFinite(Number(d.modelsRaw?.[sKey])));
        if (pts.length < 7) continue;
        const rawMae = pts.reduce((s, d) => s + Math.abs(d.actual - Number(d.modelsRaw[sKey])), 0) / pts.length;
        if (rawMae <= bestActiveMae * 1.02) {
          promotedShadowModels.push(sKey);
        }
      }
    }
  }

  // Gather candidate active models available today
  const candidates: Record<string, number> = {};
  for (const [mk, mv] of Object.entries(modelMeansRaw || {})) {
    if (mv == null || !Number.isFinite(Number(mv))) continue;
    const isPrior = mk in priorMap;
    const isPromotedShadow = promotedShadowModels.includes(mk);
    if (!isPrior && !isPromotedShadow) continue;
    // If allowedKeys is defined, keep only DNA-vetted models
    if (!allowedKeys.has(mk) && !isPrior) continue;
    candidates[mk] = Number(mv);
  }

  // Graceful fallback: if none of the city's preferred models returned (provider outage),
  // fall back to any non-poisoned core model present in modelMeansRaw (never JMA!)
  if (Object.keys(candidates).length === 0) {
    for (const fallbackKey of ['ecmwf', 'icon', 'gfs', 'gem', 'hrrr']) {
      const v = modelMeansRaw?.[fallbackKey];
      if (v != null && Number.isFinite(Number(v))) {
        candidates[fallbackKey] = Number(v);
      }
    }
  }

  const candKeys = Object.keys(candidates);
  if (candKeys.length === 0) {
    return {
      forecastMean: null,
      shadowMean: null,
      appliedBias: 0,
      spread: 0,
      weights: {},
      biases: {},
      usedModels: {},
      regimeResetDetected: false,
      promotedShadowModels,
      reason: 'دادهٔ زیرمدل هواشناسی در دسترس نیست',
    };
  }

  // Order-independent median-anchored outlier pruning when >= 3 active models exist:
  // iteratively prune the model farthest from the group median (never drop below 2 models).
  const usedModels: Record<string, number> = { ...candidates };
  if (candKeys.length >= 3) {
    const outlierThresh = isF ? 2.7 : 1.5;
    while (Object.keys(usedModels).length > 2) {
      const vals = Object.values(usedModels).sort((a, b) => a - b);
      const mid = Math.floor(vals.length / 2);
      const groupMed = vals.length % 2 === 1 ? vals[mid] : 0.5 * (vals[mid - 1] + vals[mid]);
      let worstKey: string | null = null;
      let worstDist = -1;
      for (const [k, v] of Object.entries(usedModels)) {
        const dist = Math.abs(v - groupMed);
        if (dist > worstDist) {
          worstDist = dist;
          worstKey = k;
        }
      }
      if (worstKey && worstDist > outlierThresh) {
        delete usedModels[worstKey];
      } else {
        break;
      }
    }
  }

  // Compute raw prior shadow mean (0 bias)
  let shadowNum = 0;
  let shadowDen = 0;
  for (const [mk, mv] of Object.entries(usedModels)) {
    const pw = priorMap[mk] ?? 0.2;
    shadowNum += pw * mv;
    shadowDen += pw;
  }
  const shadowMean = Number((shadowNum / (shadowDen || 1)).toFixed(2));

  // Per-submodel seasonal regime-shift debiasing + adaptive skill blending
  const varFloor = isF ? 0.7 : 0.22;
  const deadband = isF ? 0.42 : 0.22;
  const rawWeights: Record<string, number> = {};
  const biases: Record<string, number> = {};
  let regimeResetDetected = false;

  for (const mk of Object.keys(usedModels)) {
    const basePriorW = priorMap[mk] ?? 0.22; // Promoted shadow model gets ~0.22 prior weight
    const mpAll = recentHist.filter((x) => x.modelsRaw?.[mk] != null && Number.isFinite(Number(x.modelsRaw[mk])));
    let shrunkBias = 0;
    let skillWeight = basePriorW;

    if (mpAll.length >= 5) {
      let mp = mpAll;
      // Seasonal Regime-Shift Detector: compare last 5d residual mean vs earlier window
      if (mpAll.length >= 10) {
        const oldPart = mpAll.slice(0, -5);
        const newPart = mpAll.slice(-5);
        const oldMean = oldPart.reduce((s, x) => s + (x.actual - Number(x.modelsRaw[mk])), 0) / oldPart.length;
        const newMean = newPart.reduce((s, x) => s + (x.actual - Number(x.modelsRaw[mk])), 0) / newPart.length;
        const signFlipped = oldMean * newMean < 0 && Math.abs(oldMean - newMean) > (isF ? 1.0 : 0.55);
        const collapsedBias = Math.abs(oldMean) >= (isF ? 0.8 : 0.45) && Math.abs(newMean) < Math.abs(oldMean) * 0.35;
        if (signFlipped || collapsedBias) {
          mp = newPart;
          regimeResetDetected = true;
        }
      }

      let bNum = 0;
      let wTot = 0;
      for (let k = 0; k < mp.length; k++) {
        const w = Math.exp(-0.15 * (mp.length - 1 - k));
        bNum += w * (mp[k].actual - Number(mp[k].modelsRaw[mk]));
        wTot += w;
      }
      const rawBias = wTot > 0 ? bNum / wTot : 0;
      const sameSignFrac =
        mp.filter((x) => (rawBias >= 0 ? x.actual - Number(x.modelsRaw[mk]) > 0 : x.actual - Number(x.modelsRaw[mk]) < 0))
          .length / mp.length;

      const effectiveBiasCap = isMin && dna.minBiasCap != null ? dna.minBiasCap : dna.biasCap;
      const shrunk = rawBias * (mp.length / (mp.length + dna.shrinkK));
      if (sameSignFrac >= dna.sameSignMin && Math.abs(shrunk) >= deadband) {
        shrunkBias = Number(Math.max(-effectiveBiasCap, Math.min(effectiveBiasCap, shrunk)).toFixed(3));
      }

      let mseNum = 0;
      for (let k = 0; k < mp.length; k++) {
        const w = Math.exp(-0.15 * (mp.length - 1 - k));
        const e = mp[k].actual - (Number(mp[k].modelsRaw[mk]) + shrunkBias);
        mseNum += w * e * e;
      }
      const mse = wTot > 0 ? mseNum / wTot : varFloor;
      const empWeight = 1.0 / (mse + varFloor);
      // Blend 58-65% Climate DNA Prior with 35-42% Recent Seasonal Skill
      const alpha = Math.min(0.42, (mp.length / (mp.length + 12)) * 0.55);
      skillWeight = (1 - alpha) * basePriorW + alpha * (empWeight * (isF ? 1.4 : 0.45));
    }

    biases[mk] = shrunkBias;
    rawWeights[mk] = Math.max(0.01, skillWeight);
  }

  const wSum = Object.values(rawWeights).reduce((a, b) => a + b, 0) || 1;
  const weights: Record<string, number> = {};
  let predNum = 0;
  const debiasedVals: number[] = [];

  for (const [mk, mv] of Object.entries(usedModels)) {
    const nw = rawWeights[mk] / wSum;
    weights[mk] = Number(nw.toFixed(3));
    const adj = mv + (biases[mk] || 0);
    predNum += nw * adj;
    debiasedVals.push(adj);
  }

  const forecastMean = Number(predNum.toFixed(2));
  const appliedBias = Number((forecastMean - shadowMean).toFixed(3));
  const spread =
    debiasedVals.length >= 2
      ? Number(((Math.max(...debiasedVals) - Math.min(...debiasedVals)) / 2).toFixed(2))
      : 0;

  const topModelsStr = Object.entries(weights)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([k, w]) => `${k.toUpperCase()} ${Math.round(w * 100)}%`)
    .join(' + ');

  const reasonParts = [`مدل اختصاصی ${dna.climateLabelFa}: ${topModelsStr}`];
  if (regimeResetDetected) {
    reasonParts.push('چرخش فصلی شناسایی و حافظهٔ قدیمی ریست شد');
  }
  if (promotedShadowModels.length > 0) {
    reasonParts.push(`ارتقای خودکار ${promotedShadowModels.map((m) => m.toUpperCase()).join('/')}`);
  }

  return {
    forecastMean,
    shadowMean,
    appliedBias,
    spread,
    weights,
    biases,
    usedModels,
    regimeResetDetected,
    promotedShadowModels,
    reason: reasonParts.join(' • '),
  };
}

export interface TwoBucketCoverageSuggestion {
  primaryMarketId: string;
  secondaryMarketId: string;
  primaryLabel: string;
  secondaryLabel: string;
  combinedAskCents: number;
  combinedModelProbPct: number;
  expectedEdgeCents: number;
  isNearCertain?: boolean;
  historicalWithin1Pct?: number | null;
  reason: string;
}

export interface SignalTieringAssessment {
  tier: 'GOLDEN' | 'TWO_BUCKET' | 'STANDARD';
  badgeLabel: string | null;
  goldenReasons: string[];
  twoBucketSuggestion: TwoBucketCoverageSuggestion | null;
  /** Always populated when the top 2 adjacent buckets have near-certain combined coverage (~80-100%) */
  highCertaintyTwoBucket: TwoBucketCoverageSuggestion | null;
  marketImpliedTemp: number | null;
  marketDivergenceGap: number | null;
  marketDivergenceWarning: string | null;
}

/**
 * Computes non-destructive Signal Tiering (Phase 4):
 * - 🏆 GOLDEN: D0 + tight inter-model agreement + safe distance from .5° knife-edge + (optional METAR confirmation)
 * - 🛡️ TWO_BUCKET: Boundary-fragile (.5° edge) or volatile microclimate where top 2 adjacent buckets have combined cost <= 86¢ and positive edge
 * - 🛡️ highCertaintyTwoBucket: ALWAYS identifies the exact 2 adjacent buckets when combined model probability >= 80%
 *   (or >= 72% in cities with historical +-1 bucket accuracy >= 85%) so the dashboard can visually highlight them.
 * - ⚠️ MARKET_DIVERGENCE: Flags when Polymarket's implied temperature diverges >= 1.5°C / 2.7°F from model mean, cross-checked with live METAR
 */
export function evaluateSignalTiering(params: {
  citySlug: string;
  unit: 'C' | 'F';
  isMin: boolean;
  horizonDays: number;
  forecastMean: number | null;
  modelSpread: number | null;
  observedIntradayTemp: number | null;
  isProxyObs: boolean;
  historicalWithin1Pct?: number | null;
  buckets: DistributionBucket[];
  labelForBucket: (b: DistributionBucket) => string;
}): SignalTieringAssessment {
  const {
    citySlug,
    unit,
    isMin,
    horizonDays,
    forecastMean,
    modelSpread,
    observedIntradayTemp,
    isProxyObs,
    historicalWithin1Pct,
    buckets,
    labelForBucket,
  } = params;

  const isF = unit === 'F';
  const unitSym = isF ? '°F' : '°C';
  const dna = getCityClimateDna(citySlug);
  const validBuckets = (buckets || []).filter((b) => !b.intraday_eliminated && b.range && b.range.length >= 2);

  if (forecastMean == null || !Number.isFinite(forecastMean) || validBuckets.length === 0) {
    return {
      tier: 'STANDARD',
      badgeLabel: null,
      goldenReasons: [],
      twoBucketSuggestion: null,
      highCertaintyTwoBucket: null,
      marketImpliedTemp: null,
      marketDivergenceGap: null,
      marketDivergenceWarning: null,
    };
  }

  // 1. Market-implied mean temperature from Polymarket YES prices
  let mktTempNum = 0;
  let mktTempDen = 0;
  for (const b of validBuckets) {
    const p = Number(b.yes_price ?? 0);
    if (!Number.isFinite(p) || p < 0.01) continue;
    const [lo, hi] = b.range!;
    let mid: number;
    if (lo <= -998) mid = hi - (isF ? 1.0 : 0.5);
    else if (hi >= 998) mid = lo + (isF ? 1.0 : 0.5);
    else mid = (lo + hi) / 2;
    mktTempNum += p * mid;
    mktTempDen += p;
  }
  const marketImpliedTemp = mktTempDen >= 0.5 ? Number((mktTempNum / mktTempDen).toFixed(2)) : null;
  const marketDivergenceGap =
    marketImpliedTemp != null ? Number((marketImpliedTemp - forecastMean).toFixed(2)) : null;

  let marketDivergenceWarning: string | null = null;
  const divThresh = isF ? 2.7 : 1.5;
  if (marketDivergenceGap != null && Math.abs(marketDivergenceGap) >= divThresh) {
    const sign = marketDivergenceGap > 0 ? '+' : '';
    let metarNote = '';
    if (!isProxyObs && observedIntradayTemp != null && Number.isFinite(observedIntradayTemp)) {
      const mktCloserToObs =
        Math.abs(observedIntradayTemp - marketImpliedTemp!) < Math.abs(observedIntradayTemp - forecastMean);
      metarNote = mktCloserToObs
        ? ` — احتیاط: METAR زنده (${observedIntradayTemp.toFixed(1)}${unitSym}) به بازار نزدیک‌تر است`
        : ` — METAR زنده (${observedIntradayTemp.toFixed(1)}${unitSym}) همچنان با مدل هم‌جهت است`;
    }
    marketDivergenceWarning = `واگرایی شدید بازار و مدل (${sign}${marketDivergenceGap.toFixed(1)}${unitSym} | ضمنی بازار ${marketImpliedTemp!.toFixed(1)}${unitSym})${metarNote}`;
  }

  // 2. Check distance to nearest bucket boundary
  const sortedByProb = [...validBuckets].sort(
    (a, b) => Number(b.smart_model_prob ?? b.model_prob ?? 0) - Number(a.smart_model_prob ?? a.model_prob ?? 0),
  );
  const top1 = sortedByProb[0];
  let distToBoundary = Infinity;
  if (top1?.range) {
    const [lo, hi] = top1.range;
    const dLo = lo > -998 ? Math.abs(forecastMean - (lo - 0.5)) : Infinity;
    const dHi = hi < 998 ? Math.abs(hi + 0.5 - forecastMean) : Infinity;
    distToBoundary = Math.min(dLo, dHi);
  }
  const safeBoundaryMargin = isF ? 0.45 : 0.22; // >= 0.22°C from .5 boundary means |pred - round| <= 0.28°C
  const isNearBoundary = Number.isFinite(distToBoundary) && distToBoundary < safeBoundaryMargin;

  // 3. Evaluate 2-Bucket Adjacent Coverage (both tactical suggestion and near-certain highlight pair)
  let twoBucketSuggestion: TwoBucketCoverageSuggestion | null = null;
  let highCertaintyTwoBucket: TwoBucketCoverageSuggestion | null = null;
  if (sortedByProb.length >= 2) {
    const top2 = sortedByProb[1];
    const r1 = top1.range!;
    const r2 = top2.range!;
    const areAdjacent =
      Math.abs((r1[0] <= -998 ? r1[1] : r1[0]) - (r2[1] >= 998 ? r2[0] : r2[1])) <= (isF ? 3 : 2) ||
      Math.abs((r2[0] <= -998 ? r2[1] : r2[0]) - (r1[1] >= 998 ? r1[0] : r1[1])) <= (isF ? 3 : 2);

    if (areAdjacent) {
      const p1 = Number(top1.smart_model_prob ?? top1.model_prob ?? 0);
      const p2 = Number(top2.smart_model_prob ?? top2.model_prob ?? 0);
      const ask1 = Number(top1.effective_ask ?? top1.best_ask ?? top1.yes_price ?? 0);
      const ask2 = Number(top2.effective_ask ?? top2.best_ask ?? top2.yes_price ?? 0);
      const combinedProb = p1 + p2;
      const combinedCost = ask1 + ask2;
      const edgeCents = Number(((combinedProb - combinedCost) * 100).toFixed(1));
      const histW1 =
        historicalWithin1Pct != null && Number.isFinite(Number(historicalWithin1Pct))
          ? Number(historicalWithin1Pct)
          : null;

      // Always highlight the exact 2 adjacent buckets when combined 2-bucket hit probability is near 100%
      // (live model coverage >= 80%, or >= 72% backed by >= 85% historical +-1 bucket accuracy)
      const isNearCertainPair =
        combinedProb >= 0.8 || (histW1 != null && histW1 >= 85 && combinedProb >= 0.72);

      if (isNearCertainPair) {
        const histNote = histW1 != null && histW1 >= 80 ? ` | سابقه ±۱ باکت شهر: ${histW1.toFixed(0)}٪` : '';
        highCertaintyTwoBucket = {
          primaryMarketId: String(top1.market_id),
          secondaryMarketId: String(top2.market_id),
          primaryLabel: labelForBucket(top1),
          secondaryLabel: labelForBucket(top2),
          combinedAskCents: Math.round(combinedCost * 100),
          combinedModelProbPct: Math.round(combinedProb * 100),
          expectedEdgeCents: edgeCents,
          isNearCertain: true,
          historicalWithin1Pct: histW1,
          reason: `زوج ۲-باکتی با پوشش بالا (${labelForBucket(top1)} + ${labelForBucket(top2)}): شانس مدل ${Math.round(combinedProb * 100)}٪ • جمع هزینه ${Math.round(combinedCost * 100)}¢${histNote}`,
        };
      }

      if (
        (isNearBoundary || dna.microclimateVolatile || (histW1 != null && histW1 >= 85)) &&
        combinedProb >= 0.72 &&
        combinedCost > 0.15 &&
        combinedCost <= 0.86 &&
        edgeCents >= 3.0
      ) {
        const why = isNearBoundary
          ? 'پیش‌بینی لبِ مرز باکت است'
          : histW1 != null && histW1 >= 85
            ? `سابقهٔ ۲-باکتی شهر بسیار بالا (${histW1.toFixed(0)}٪)`
            : `اقلیم پرنوسان (${dna.climateLabelFa})`;
        twoBucketSuggestion = {
          primaryMarketId: String(top1.market_id),
          secondaryMarketId: String(top2.market_id),
          primaryLabel: labelForBucket(top1),
          secondaryLabel: labelForBucket(top2),
          combinedAskCents: Math.round(combinedCost * 100),
          combinedModelProbPct: Math.round(combinedProb * 100),
          expectedEdgeCents: edgeCents,
          isNearCertain: isNearCertainPair,
          historicalWithin1Pct: histW1,
          reason: `${why} — پوشش ۲ باکت (${labelForBucket(top1)} + ${labelForBucket(top2)}) با شانس ${Math.round(combinedProb * 100)}٪ و جمع هزینه ${Math.round(combinedCost * 100)}¢`,
        };
      }
    }
  }

  // 4. Evaluate Golden Signal (target 70-85% accuracy window)
  const tightSpreadThresh = isF ? 0.85 : 0.48; // half-range spread <= 0.48°C (~0.95°C full span)
  const tightAgreement = modelSpread != null && modelSpread <= tightSpreadThresh;
  const metarConfirmed =
    !isProxyObs &&
    horizonDays === 0 &&
    observedIntradayTemp != null &&
    Number.isFinite(observedIntradayTemp) &&
    (!isMin
      ? observedIntradayTemp >= forecastMean - (isF ? 1.2 : 0.6)
      : observedIntradayTemp <= forecastMean + (isF ? 1.2 : 0.6));

  const goldenReasons: string[] = [];
  if (horizonDays === 0) goldenReasons.push('روز اصلی (D0)');
  if (tightAgreement) goldenReasons.push('توافق بالای مدل‌ها');
  if (!isNearBoundary) goldenReasons.push('فاصله امن از مرز .5°');
  if (metarConfirmed) goldenReasons.push('تأیید METAR زنده');

  const isGolden =
    horizonDays === 0 &&
    !isNearBoundary &&
    !marketDivergenceWarning &&
    (tightAgreement || metarConfirmed) &&
    Number(top1.smart_model_prob ?? top1.model_prob ?? 0) >= 0.36;

  if (isGolden) {
    return {
      tier: 'GOLDEN',
      badgeLabel: metarConfirmed ? '🏆 سیگنال طلایی + تأیید METAR' : '🏆 سیگنال طلایی (هم‌گرایی بالا)',
      goldenReasons,
      twoBucketSuggestion,
      highCertaintyTwoBucket,
      marketImpliedTemp,
      marketDivergenceGap,
      marketDivergenceWarning,
    };
  }

  if (twoBucketSuggestion) {
    return {
      tier: 'TWO_BUCKET',
      badgeLabel: `🛡️ پوشش ۲-باکت پیشنهادی: ${twoBucketSuggestion.primaryLabel} + ${twoBucketSuggestion.secondaryLabel} (${twoBucketSuggestion.combinedAskCents}¢)`,
      goldenReasons,
      twoBucketSuggestion,
      highCertaintyTwoBucket,
      marketImpliedTemp,
      marketDivergenceGap,
      marketDivergenceWarning,
    };
  }

  return {
    tier: 'STANDARD',
    badgeLabel: null,
    goldenReasons,
    twoBucketSuggestion: null,
    highCertaintyTwoBucket,
    marketImpliedTemp,
    marketDivergenceGap,
    marketDivergenceWarning,
  };
}
