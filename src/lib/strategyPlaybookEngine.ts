import type { CityFormProfile, MarketRecord } from './calibrationEngine';
import { getCityClimateDna, type CityClimateDna } from './cityClimateDna';
import type { HistoryRow } from './dataStore';
import { LOCATIONS } from './locations';

export type StrategyMode = 'SINGLE_SNIPER' | 'TWO_BUCKET_SHIELD' | 'INTRADAY_METAR_HUNTER';

export interface CityTradeTelemetry {
  tradeCount: number;
  wins: number;
  losses: number;
  winRatePct: number | null;
  avgPnlPct: number | null;
  bestEntryZoneFa: string;
}

export interface CityLiveOpportunity {
  hasGolden: boolean;
  hasHighCertaintyTwoBucket: boolean;
  hasDivergence: boolean;
  date: string | null;
  summaryFa: string;
  twoBucketLabels: string | null;
  twoBucketProbPct: number | null;
  twoBucketCostCents: number | null;
}

export interface CityStrategyDossier {
  slug: string;
  cityName: string;
  isUs: boolean;
  unit: 'C' | 'F';
  station: string;
  resolveSourceLabel: string;
  climateLabelFa: string;
  peakHourLocal: number;
  peakWindowFa: string;
  strategyMode: StrategyMode;
  strategyModeLabelFa: string;
  strategyShortHintFa: string;
  exactHitPct: number;
  within1HitPct: number;
  recentMae: number;
  recentBias: number;
  oldHitPct: number | null;
  hitDelta: number | null;
  formStatus: string;
  formLabel: string;
  gateDecision: string;
  gateReason: string;
  cleanHistoryCount: number;
  calibrationProgressPct: number;
  minExactHitPct: number | null;
  minWithin1HitPct: number | null;
  activeWeights: Array<{ model: string; pct: number; mae: number | null }>;
  shadowModels: Array<{ model: string; cleanDays: number; targetDays: number }>;
  trades: CityTradeTelemetry;
  liveOpportunity: CityLiveOpportunity;
  playbook: {
    entryRuleFa: string;
    timingWindowFa: string;
    stationTrapFa: string;
    riskSizingFa: string;
  };
}

export interface StrategyLabSummary {
  totalCities: number;
  sniperCitiesCount: number;
  twoBucketEliteCount: number;
  metarHunterCount: number;
  liveOpportunityCount: number;
  avgExactHitPct: number;
  avgWithin1HitPct: number;
  dossiers: CityStrategyDossier[];
}

interface StationMicroclimateNote {
  trapFa: string;
  timingNoteFa: string;
}

/**
 * Station-exclusive meteorological intelligence for all 28 official Polymarket resolution stations.
 * Grounded in airport/observatory topography, marine/lake/foehn dynamics, and settlement rules.
 */
const CITY_STATION_NOTES: Record<string, StationMicroclimateNote> = {
  miami: {
    trapFa: 'نسیم دریای میامی (KMIA) معمولاً سقف دما را زود تثبیت می‌کند؛ خرید روی باکت‌های بیش از حد گرم پس از ساعت ۱۴ محلی تله است.',
    timingNoteFa: '۱۲:۰۰ تا ۱۴:۳۰ محلی پس از شکل‌گیری نسیم اقیانوس اطلس',
  },
  houston: {
    trapFa: 'رطوبت خلیج مکزیک در KHOU نوسان ناگهانی عصرگاهی ایجاد می‌کند؛ اگر ابرهای همرفتی بعدازظهر شکل بگیرند دما ۱ تا ۲°F پایین‌تر می‌ماند.',
    timingNoteFa: '۱۲:۳۰ تا ۱۵:۰۰ محلی همراه با بررسی روند صعودی METAR',
  },
  nyc: {
    trapFa: 'فرودگاه لاگواردیا (KLGA) لب آب است؛ تغییر جهت باد به سمت خلیج، دما را سریع‌تر از پیش‌بینی مدل‌های قاره‌ای افت می‌دهد.',
    timingNoteFa: '۱۳:۰۰ تا ۱۵:۳۰ محلی وقتی جهت باد و METAR تثبیت شده باشد',
  },
  chicago: {
    trapFa: 'نسیم دریاچه میشیگان در KORD می‌تواند در کمتر از ۲ ساعت دما را ۳°F جابه‌جا کند؛ در روزهای باد شرقی فقط با پوشش ۲-باکتی یا تأیید METAR وارد شوید.',
    timingNoteFa: '۱۳:۰۰ تا ۱۵:۳۰ محلی با کنترل METAR زنده فرودگاه O’Hare',
  },
  atlanta: {
    trapFa: 'در KATL جبهه‌های سرد عبوری سرعت تغییر دمای بالایی دارند؛ روی باکت‌های با اسپرد بالای ۵¢ وارد نشوید.',
    timingNoteFa: '۱۳:۳۰ تا ۱۶:۰۰ محلی در اوج گرمایش فلات پیدمونت',
  },
  dallas: {
    trapFa: 'خط خشک تگزاس در KDAL گاهی جهش ناگهانی دما در ساعات ۱۴ تا ۱۶ ایجاد می‌کند؛ بایاس مدل‌های قدیمی را ملاک نگیرید و به وزن ICON/ECMWF توجه کنید.',
    timingNoteFa: '۱۳:۳۰ تا ۱۶:۰۰ محلی هم‌زمان با اوج گرمای بعدازظهر',
  },
  austin: {
    trapFa: 'رطوبت صبحگاهی KAUS گاهی گرمایش را تا ظهر به تأخیر می‌اندازد و ناگهان بعدازظهر جهش می‌کند؛ تا ساعت ۱۳ محلی عجله نکنید.',
    timingNoteFa: '۱۳:۳۰ تا ۱۶:۰۰ محلی پس از باز شدن ابرهای صبحگاهی',
  },
  'los-angeles': {
    trapFa: 'لایه دریایی KLAX بسیار سردتر از داخل شهر است؛ GFS و ICON معمولاً ۳ تا ۵°F گرم‌تر از واقعیت می‌زنند و تلهٔ اصلی این شهرند (فقط به ECMWF و METAR اعتماد کنید).',
    timingNoteFa: '۱۱:۳۰ تا ۱۴:۰۰ محلی — اوج دمای ساحلی بسیار زود (حدود ۱۳:۳۰) رخ می‌دهد',
  },
  denver: {
    trapFa: 'ایستگاه رسمی پلی‌مارکت پایگاه فضایی Buckley (KBKF) است نه فرودگاه DEN؛ بادهای گرم شینوک کوهستانی می‌تواند در ۱ ساعت دما را ۵°F بالا ببرد. ورود روی D1/D2 پرریسک است.',
    timingNoteFa: '۱۳:۰۰ تا ۱۵:۳۰ محلی صرفاً در روز اصلی (D0) پس از تثبیت METAR',
  },
  seattle: {
    trapFa: 'پوشش ابر Puget Sound در KSEA باعث خطای ۲ تا ۳°F مدل‌های خام در روزهای نیمه‌ابری می‌شود؛ هنگام شکاف مدل‌ها حتماً ۲-باکتی بگیرید.',
    timingNoteFa: '۱۳:۰۰ تا ۱۵:۳۰ محلی پس از مشخص شدن وضعیت شکست ابرها',
  },
  singapore: {
    trapFa: 'رگبارهای ناگهانی استوایی اطراف فرودگاه چانگی (WSSS) اگر قبل از ساعت ۱۴ رخ دهد، سقف دما را ناگهان ۱°C پایین نگه می‌دارد.',
    timingNoteFa: '۱۲:۰۰ تا ۱۴:۳۰ محلی؛ در روزهای بدون بارش، سقف دما بسیار منظم است',
  },
  'kuala-lumpur': {
    trapFa: 'فرودگاه سپانگ (WMKK) در معرض همرفت استوایی است و مدل JMA در آن خطای شدید داشت (حذف شد)؛ تمرکز صرفاً روی هم‌گرایی ECMWF و ICON باشد.',
    timingNoteFa: '۱۲:۳۰ تا ۱۵:۰۰ محلی پیش از شکل‌گیری طوفان‌های عصرگاهی',
  },
  'hong-kong': {
    trapFa: 'معیار تسویه رسمی پلی‌مارکت رصدخانه مرکزی (HKO) است نه فرودگاه VHHH! دمای فرودگاه معمولاً ۱ تا ۲°C گرم‌تر است و هرگز نباید ملاک حذف باکت یا خرید قرار گیرد.',
    timingNoteFa: '۱۳:۰۰ تا ۱۵:۰۰ محلی با رصد مستقیم عدد رسمی HKO در کارت شهر',
  },
  seoul: {
    trapFa: 'فرودگاه اینچئون (RKSI) کنار دریاست و دقت ±۱ باکت آن نزدیک به ۱۰۰٪ است، اما نوسان نیم‌درجه‌ای مرز باکت‌ها تک‌باکت را حساس می‌کند؛ خرید زوج ۲-باکتی اینجا طلایی‌ترین تاکتیک است.',
    timingNoteFa: '۱۳:۰۰ تا ۱۵:۰۰ محلی پس از عبور از موج نسیم ساحلی',
  },
  tokyo: {
    trapFa: 'فرودگاه هاندا (RJTT) در خلیج توکیو قرار دارد و در زمستان هنگام چرخش باد از خشکی به دریا ناگهان ۱°C خنک می‌شود.',
    timingNoteFa: '۱۲:۳۰ تا ۱۴:۳۰ محلی — سقف دما در زمستان زودتر از ساعت ۱۵ ثبت می‌شود',
  },
  shanghai: {
    trapFa: 'فرودگاه پودونگ (ZSPD) در دهانه رود یانگ‌تسه بسیار بادخیز و متأثر از مه ساحلی است؛ در روزهای پراکندگی بالای مدل‌ها ورود تک‌باکت پرخطر است.',
    timingNoteFa: '۱۲:۳۰ تا ۱۴:۳۰ محلی فقط در روز D0 همراه با کنترل METAR',
  },
  istanbul: {
    trapFa: 'فرودگاه جدید استانبول (LTFM) در ساحل دریای سیاه است و معمولاً از مرکز شهر خنک‌تر و بادخیزتر است؛ به پیش‌بینی سایت‌های عمومی مرکز شهر اعتماد نکنید.',
    timingNoteFa: '۱۳:۰۰ تا ۱۵:۰۰ محلی با بررسی هم‌گرایی ICON و ECMWF',
  },
  ankara: {
    trapFa: 'فرودگاه اسنبوغا (LTAC) در ارتفاع ۹۵۳ متری فلات آناتولی، تغییرات فصلی تند و شب‌های سرد دارد؛ در تغییر فصل، وزن بایاس قدیمی نباید شما را فریب دهد.',
    timingNoteFa: '۱۳:۳۰ تا ۱۵:۳۰ محلی در اوج تابش خورشیدی فلات',
  },
  'tel-aviv': {
    trapFa: 'فرودگاه بن‌گوریون (LLBG) کمی داخلی‌تر از ساحل است؛ نسیم مدیترانه‌ای در ساعات ۱۳ تا ۱۵ سقف دما را قفل می‌کند. دقت ۲-باکتی بسیار بالاست.',
    timingNoteFa: '۱۲:۳۰ تا ۱۴:۳۰ محلی؛ وقتی مدل‌ها هم‌گرا باشند شانس ۲-باکتی بالای ۹۰٪ است',
  },
  jeddah: {
    trapFa: 'فرودگاه ملک عبدالعزیز (OEJN) در زمستان به دلیل گرمای دریای سرخ معمولاً گرم‌تر از مدل‌های خام ECMWF/ICON ثبت می‌شود؛ بدون تأیید METAR روی باکت سردتر قفل نکنید.',
    timingNoteFa: '۱۳:۰۰ تا ۱۵:۳۰ محلی — حتماً جهت اختلاف METAR زنده را بررسی کنید',
  },
  madrid: {
    trapFa: 'فرودگاه باراخاس (LEMD) در فلات خشک مرکزی قرار دارد و حداکثر دما دیرتر از سایر شهرهای اروپا (حدود ۱۵:۳۰ محلی) ثبت می‌شود؛ زودهنگام قضاوت نکنید.',
    timingNoteFa: '۱۴:۰۰ تا ۱۶:۳۰ محلی (پنجرهٔ دیرهنگام فلات ایبری)',
  },
  paris: {
    trapFa: 'فرودگاه شارل دوگل (LFPG) در حوضهٔ پاریس تحت تأثیر مه و وارونگی زمستانی است؛ در روزهای مه‌آلود سقف دما پایین‌تر از مدل‌های آفتابی می‌ماند.',
    timingNoteFa: '۱۳:۳۰ تا ۱۵:۳۰ محلی پس از کنار رفتن مه صبحگاهی',
  },
  munich: {
    trapFa: 'فرودگاه مونیخ (EDDM) زیر سایهٔ باد گرم آلپ (Foehn) است؛ در روزهای باد جنوبی دما ناگهان ۲ تا ۳°C بالاتر از انتظار می‌رود، ولی در هوای آرام ICON/ECMWF بسیار دقیق‌اند.',
    timingNoteFa: '۱۳:۰۰ تا ۱۵:۰۰ محلی با دقت به جهت باد و شکاف مدل‌ها',
  },
  milan: {
    trapFa: 'ایستگاه رسمی فرودگاه مالپنسا (LIMC) در دشت پو گرفتار وارونگی دمایی و مه شدید زمستانی است؛ تا ظهر که وضعیت باز شدن مه در METAR مشخص نشده، وارد تک‌باکت نشوید.',
    timingNoteFa: '۱۳:۰۰ تا ۱۵:۰۰ محلی صرفاً در D0 و ترجیحاً با پوشش ۲-باکتی',
  },
  toronto: {
    trapFa: 'فرودگاه پیرسون (CYYZ) تحت تأثیر توده‌های سرد کانادایی و دریاچه انتاریو است؛ گذر جبهه‌ها می‌تواند سقف دما را در نیمه‌شب یا صبح زود ثبت کند (مراقب هشدار دیورنال باشید).',
    timingNoteFa: '۱۳:۰۰ تا ۱۵:۳۰ محلی با بررسی هشدار جبههٔ سرد در کارت شهر',
  },
  'mexico-city': {
    trapFa: 'ارتفاع ۲۲۳۰ متری فرودگاه MMMX نوسان شبانه‌روزی شدید ایجاد می‌کند؛ اینجا برخلاف سایر شهرها مدل GEM هم عملکرد قابل‌قبولی دارد و چرخش فصلی باید سریع اعمال شود.',
    timingNoteFa: '۱۳:۳۰ تا ۱۶:۰۰ محلی پس از اوج گرمایش تابشی ارتفاع بالا',
  },
  'buenos-aires': {
    trapFa: 'فرودگاه ازئیزا (SAEZ) در نیمکرهٔ جنوبی است (فصل معکوس!) و نسیم ریودولاپلاتا می‌تواند رشد دما را در بعدازظهر متوقف کند.',
    timingNoteFa: '۱۳:۳۰ تا ۱۶:۰۰ محلی در تابستان نیمکرهٔ جنوبی',
  },
  'cape-town': {
    trapFa: 'باد مشهور جنوب‌شرقی (Cape Doctor) در فرودگاه FACT دمای واقعی را به شدت نسبت به پیش‌بینی خشک تغییر می‌دهد؛ در روزهای بادی حتماً ۲-باکتی یا با تأیید METAR معامله کنید.',
    timingNoteFa: '۱۲:۳۰ تا ۱۵:۰۰ محلی با کنترل لحظه‌ای METAR',
  },
  london: {
    trapFa: 'فرودگاه لندن سیتی (EGLC) در حاشیهٔ رود تیمز تحت تأثیر جریان‌های اقیانوسی سریع است؛ هم‌گرایی ICON و ECMWF اینجا بسیار قابل اتکاست.',
    timingNoteFa: '۱۳:۰۰ تا ۱۵:۰۰ محلی',
  },
};

function formatPeakHourWindow(peakHour: number): string {
  const start = Math.max(10, peakHour - 1.5);
  const end = Math.min(18, peakHour + 1.0);
  const fmt = (h: number) => {
    const hh = Math.floor(h);
    const mm = Math.round((h - hh) * 60);
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  };
  return `${fmt(start)} تا ${fmt(end)} محلی (اوج ~${fmt(peakHour)})`;
}

function resolveSourceHumanLabel(code?: string): string {
  if (code === 'hko') return 'رصدخانه رسمی HKO';
  if (code === 'noaa') return 'NOAA METAR';
  return 'Wunderground';
}

function computeCityTrades(rows: HistoryRow[], citySlug: string): CityTradeTelemetry {
  const matched = rows.filter((r) => r.city === citySlug && r.outcome_pct != null && Number.isFinite(Number(r.outcome_pct)));
  const tradeCount = matched.length;
  if (tradeCount === 0) {
    return {
      tradeCount: 0,
      wins: 0,
      losses: 0,
      winRatePct: null,
      avgPnlPct: null,
      bestEntryZoneFa: 'هنوز معاملهٔ بسته‌شده‌ای در این شهر ثبت نشده است',
    };
  }
  const wins = matched.filter((r) => Number(r.outcome_pct) > 0).length;
  const losses = matched.filter((r) => Number(r.outcome_pct) < 0).length;
  const winRatePct = Number(((wins / tradeCount) * 100).toFixed(1));
  const avgPnlPct = Number((matched.reduce((s, r) => s + Number(r.outcome_pct || 0), 0) / tradeCount).toFixed(1));

  // Bucket real trades into 3 entry price bands to see where the user actually makes money in this city
  const bands: Array<{ label: string; min: number; max: number; pnls: number[]; wins: number }> = [
    { label: 'ارزش‌محور (۱۵¢ تا ۴۵¢)', min: 1, max: 45, pnls: [], wins: 0 },
    { label: 'متعادل (۴۶¢ تا ۶۸¢)', min: 46, max: 68, pnls: [], wins: 0 },
    { label: 'احتمال بالا (۶۹¢ تا ۹۵¢)', min: 69, max: 99, pnls: [], wins: 0 },
  ];
  for (const r of matched) {
    const buy = Number(r.buy_cents);
    if (!Number.isFinite(buy)) continue;
    const b = bands.find((x) => buy >= x.min && buy <= x.max);
    if (!b) continue;
    const pnl = Number(r.outcome_pct || 0);
    b.pnls.push(pnl);
    if (pnl > 0) b.wins++;
  }

  const eligibleBands = bands
    .filter((b) => b.pnls.length >= 2)
    .map((b) => ({
      label: b.label,
      n: b.pnls.length,
      wr: Math.round((b.wins / b.pnls.length) * 100),
      avg: b.pnls.reduce((a, c) => a + c, 0) / b.pnls.length,
    }))
    .sort((a, b) => b.avg - a.avg);

  let bestEntryZoneFa: string;
  if (eligibleBands.length > 0) {
    const top = eligibleBands[0];
    const sign = top.avg >= 0 ? '+' : '';
    bestEntryZoneFa = `${top.label} — ${top.n} معامله، نرخ برد ${top.wr}٪، میانگین ${sign}${top.avg.toFixed(1)}٪`;
  } else {
    bestEntryZoneFa = `نمونهٔ فعلی (${tradeCount} معامله) برای تفکیک بازهٔ قیمتی کم است`;
  }

  return {
    tradeCount,
    wins,
    losses,
    winRatePct,
    avgPnlPct,
    bestEntryZoneFa,
  };
}

function computeLiveOpportunity(openMarkets: MarketRecord[], citySlug: string): CityLiveOpportunity {
  const cityOpen = openMarkets
    .filter((m) => m.city === citySlug && m.status === 'open')
    .sort((a, b) => a.date.localeCompare(b.date));

  if (cityOpen.length === 0) {
    return {
      hasGolden: false,
      hasHighCertaintyTwoBucket: false,
      hasDivergence: false,
      date: null,
      summaryFa: 'بازار باز فعالی ندارد',
      twoBucketLabels: null,
      twoBucketProbPct: null,
      twoBucketCostCents: null,
    };
  }

  const primary = cityOpen[0];
  const tiering = primary.signal_tiering;
  const hasGolden = tiering?.tier === 'GOLDEN';
  const pair = tiering?.highCertaintyTwoBucket || tiering?.twoBucketSuggestion || null;
  const hasHighCertaintyTwoBucket = Boolean(pair);
  const hasDivergence = Boolean(tiering?.marketDivergenceWarning);

  const parts: string[] = [];
  if (hasGolden) parts.push('سیگنال طلایی فعال');
  if (pair) {
    parts.push(
      `زوج ۲-باکتی ${pair.primaryLabel} + ${pair.secondaryLabel} (شانس ${pair.combinedModelProbPct}٪ · هزینه ${pair.combinedAskCents}¢)`,
    );
  }
  if (hasDivergence) parts.push('هشدار واگرایی بازار');

  return {
    hasGolden,
    hasHighCertaintyTwoBucket,
    hasDivergence,
    date: primary.date,
    summaryFa: parts.length > 0 ? parts.join(' · ') : 'شرایط عادی (نیاز به رصد قیمت و اسپرد)',
    twoBucketLabels: pair ? `${pair.primaryLabel} + ${pair.secondaryLabel}` : null,
    twoBucketProbPct: pair ? pair.combinedModelProbPct : null,
    twoBucketCostCents: pair ? pair.combinedAskCents : null,
  };
}

function classifyStrategyMode(
  prof: CityFormProfile,
  dna: CityClimateDna,
): { mode: StrategyMode; labelFa: string; shortHintFa: string } {
  if (prof.recent_hit_pct >= 50) {
    return {
      mode: 'SINGLE_SNIPER',
      labelFa: 'تک‌باکت تک‌تیرانداز',
      shortHintFa:
        prof.recent_within1_pct >= 90
          ? 'تک‌باکت اصلی دقیق است؛ در مرز ۰.۵° پوشش ۲-باکتی تقریباً قطعی است'
          : 'دقت باکت دقیق بالاست؛ ورود مستقیم روی باکت اصلی در صورت اسپرد کم',
    };
  }
  if (prof.recent_within1_pct >= 80 && !dna.microclimateVolatile) {
    return {
      mode: 'TWO_BUCKET_SHIELD',
      labelFa: 'سپر ۲-باکتی',
      shortHintFa: `پوشش ±۱ باکت ${prof.recent_within1_pct}٪ است؛ خرید زوج ۲-باکتی با جمع ≤ ۸۲¢ برندهٔ اصلی است`,
    };
  }
  if (prof.recent_within1_pct >= 85) {
    return {
      mode: 'TWO_BUCKET_SHIELD',
      labelFa: 'سپر ۲-باکتی + D0',
      shortHintFa: `با وجود حساسیت مرزی، پوشش ۲-باکتی ${prof.recent_within1_pct}٪ ثبت شده است`,
    };
  }
  return {
    mode: 'INTRADAY_METAR_HUNTER',
    labelFa: 'شکارچی METAR روزانه',
    shortHintFa: 'ورود فقط در روز اصلی (D0) پس از تأیید روند METAR و بدون عجله در D1/D2',
  };
}

function buildCityPlaybook(params: {
  slug: string;
  prof: CityFormProfile;
  dna: CityClimateDna;
  mode: StrategyMode;
  trades: CityTradeTelemetry;
}): CityStrategyDossier['playbook'] {
  const { slug, prof, dna, mode, trades } = params;
  const note = CITY_STATION_NOTES[slug];
  const unitSym = `°${prof.unit}`;
  const activeTop = Object.entries(prof.submodel_weights || {})
    .filter(([, w]) => w > 0.01)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([m, w]) => `${m.toUpperCase()} (${Math.round(w * 100)}٪)`)
    .join(' و ');

  let entryRuleFa: string;
  if (mode === 'SINGLE_SNIPER') {
    entryRuleFa =
      `با دقت باکت دقیق ${prof.recent_hit_pct}٪ و پوشش ±۱ باکت ${prof.recent_within1_pct}٪، ورود تک‌باکت روی باکت اصلی وقتی قیمت زیر ارزش منصفانه مدل و اسپرد ≤ ۴¢ باشد کاملاً توجیه دارد.` +
      (activeTop ? ` وزن غالب مدل روی ${activeTop} قرار دارد.` : '');
  } else if (mode === 'TWO_BUCKET_SHIELD') {
    entryRuleFa =
      `دقت ۲-باکتی این شهر ${prof.recent_within1_pct}٪ است (در برابر ${prof.recent_hit_pct}٪ تک‌باکت). به‌جای شرط‌بندی روی یک عدد مرزی، دو باکت مجاور مشخص‌شده با هالهٔ فیروزه‌ای را وقتی جمع قیمتشان ≤ ۸۲¢ است هم‌زمان پوشش دهید.`;
  } else {
    entryRuleFa =
      `به دلیل خطای اخیر ${prof.recent_mae}${unitSym} و اقلیم حساس (${dna.climateLabelFa})، از ورود زودهنگام روی D1/D2 خودداری کنید. فقط در روز اصلی (D0) پس از تطبیق METAR زنده با مدل یا در حالت سیگنال طلایی وارد شوید.`;
  }

  const peakHH = String(Math.floor(dna.peakHourLocal)).padStart(2, '0');
  const peakMM = String(Math.round((dna.peakHourLocal - Math.floor(dna.peakHourLocal)) * 60)).padStart(2, '0');
  const timingWindowFa = note
    ? `${note.timingNoteFa} (اوج معمول ایستگاه: ساعت ${peakHH}:${peakMM})`
    : formatPeakHourWindow(dna.peakHourLocal);

  const stationTrapFa =
    note?.trapFa ||
    `پراکندگی بین زیرمدل‌ها و اسپرد بالای ۵¢ در ساعات خلوت اوردربوک تلهٔ اصلی این بازار است.`;

  let riskSizingFa: string;
  if (trades.tradeCount >= 5 && trades.avgPnlPct != null && trades.avgPnlPct > 10) {
    riskSizingFa = `حجم استاندارد (۱۰۰٪ سقف مجاز): تاریخچهٔ واقعی شما در این شهر مثبت است (${trades.winRatePct}٪ برد · میانگین +${trades.avgPnlPct}٪).`;
  } else if (trades.tradeCount >= 5 && trades.avgPnlPct != null && trades.avgPnlPct < -10) {
    riskSizingFa = `حجم کنترل‌شده (۵۰٪ معمول) تا تثبیت کالیبراسیون جدید: میانگین معاملات قبلی شما در این شهر ${trades.avgPnlPct}٪ بوده است؛ گارد کیفیت و Profit Ratchet را فعال نگه دارید.`;
  } else if (mode === 'INTRADAY_METAR_HUNTER') {
    riskSizingFa = `حجم محافظه‌کارانه (۵۰٪ تا ۶۵٪ معمول) + فعال‌سازی اجباری METAR Auto-Stop و سیو سود پله‌ای (Profit Ratchet).`;
  } else {
    riskSizingFa = `حجم استاندارد با اولویت قیمت‌های متعادل (۳۰¢ تا ۶۵¢) و پرهیز از خرید باکت‌های با شانس مدل کمتر از ۲۰٪.`;
  }

  return {
    entryRuleFa,
    timingWindowFa,
    stationTrapFa,
    riskSizingFa,
  };
}

/**
 * Pure, deterministic Strategy Lab Dossier Engine.
 * Transforms real city profiles, closed user trade history, live open markets, and Per-City Climate DNA
 * into an actionable, per-city specialized playbook report for all 28 Polymarket cities.
 */
export function buildStrategyLabSummary(params: {
  profiles: Map<string, CityFormProfile>;
  historyRows: HistoryRow[];
  openMaxMarkets: MarketRecord[];
  openMinMarkets?: MarketRecord[];
}): StrategyLabSummary {
  const { profiles, historyRows, openMaxMarkets } = params;

  const maxProfiles = [...profiles.values()]
    .filter((p) => p.market_type === 'max')
    .sort(
      (a, b) =>
        b.recent_hit_pct - a.recent_hit_pct ||
        b.recent_within1_pct - a.recent_within1_pct ||
        a.recent_mae - b.recent_mae,
    );

  const dossiers: CityStrategyDossier[] = [];

  for (const prof of maxProfiles) {
    const slug = prof.city;
    const loc = LOCATIONS[slug];
    const dna = getCityClimateDna(slug);
    const minProf = profiles.get(`${slug}|min`) ?? null;

    const cleanHistory = prof.clean_history || [];
    const cleanHistoryCount = prof.clean_history_count ?? cleanHistory.length;
    const calibrationProgressPct = Math.min(100, Math.round((cleanHistoryCount / 14) * 100));

    // Only display active DNA models (>0.5% weight) — eliminates noisy "JMA: 0% | METEOFRANCE: 0%" clutter!
    const activeWeights = Object.entries(prof.submodel_weights || {})
      .filter(([, w]) => w > 0.005)
      .sort((a, b) => b[1] - a[1])
      .map(([model, w]) => ({
        model: model.toUpperCase(),
        pct: Math.round(w * 100),
        mae: prof.submodel_maes?.[model] ?? null,
      }));

    // Fallback to DNA prior if clean submodel history hasn't accumulated yet
    if (activeWeights.length === 0) {
      for (const [m, w] of Object.entries(dna.maxPrior).sort((a, b) => b[1] - a[1])) {
        activeWeights.push({
          model: m.toUpperCase(),
          pct: Math.round(w * 100),
          mae: prof.submodel_maes?.[m] ?? null,
        });
      }
    }

    const shadowModels = dna.shadowModels.map((sm) => {
      const cleanDays = cleanHistory.filter((d) => Number.isFinite(Number(d.modelsRaw?.[sm]))).length;
      return {
        model: sm.toUpperCase(),
        cleanDays,
        targetDays: 7,
      };
    });

    const trades = computeCityTrades(historyRows, slug);
    const liveOpportunity = computeLiveOpportunity(openMaxMarkets, slug);
    const { mode, labelFa, shortHintFa } = classifyStrategyMode(prof, dna);
    const playbook = buildCityPlaybook({ slug, prof, dna, mode, trades });

    dossiers.push({
      slug,
      cityName: prof.city_name,
      isUs: prof.is_us,
      unit: prof.unit,
      station: loc?.station || '-',
      resolveSourceLabel: resolveSourceHumanLabel(loc?.resolve_source),
      climateLabelFa: dna.climateLabelFa,
      peakHourLocal: dna.peakHourLocal,
      peakWindowFa: formatPeakHourWindow(dna.peakHourLocal),
      strategyMode: mode,
      strategyModeLabelFa: labelFa,
      strategyShortHintFa: shortHintFa,
      exactHitPct: prof.recent_hit_pct,
      within1HitPct: prof.recent_within1_pct,
      recentMae: prof.recent_mae,
      recentBias: prof.recent_bias,
      oldHitPct: prof.old_hit_pct,
      hitDelta: prof.hit_delta_pct,
      formStatus: prof.form_status,
      formLabel: prof.form_label,
      gateDecision: prof.gate_decision,
      gateReason: prof.gate_reason,
      cleanHistoryCount,
      calibrationProgressPct,
      minExactHitPct: minProf ? minProf.recent_hit_pct : null,
      minWithin1HitPct: minProf ? minProf.recent_within1_pct : null,
      activeWeights,
      shadowModels,
      trades,
      liveOpportunity,
      playbook,
    });
  }

  const totalCities = dossiers.length;
  const sniperCitiesCount = dossiers.filter((d) => d.strategyMode === 'SINGLE_SNIPER').length;
  const twoBucketEliteCount = dossiers.filter((d) => d.within1HitPct >= 85).length;
  const metarHunterCount = dossiers.filter((d) => d.strategyMode === 'INTRADAY_METAR_HUNTER').length;
  const liveOpportunityCount = dossiers.filter(
    (d) => d.liveOpportunity.hasGolden || d.liveOpportunity.hasHighCertaintyTwoBucket,
  ).length;
  const avgExactHitPct =
    totalCities > 0
      ? Number((dossiers.reduce((s, d) => s + d.exactHitPct, 0) / totalCities).toFixed(1))
      : 0;
  const avgWithin1HitPct =
    totalCities > 0
      ? Number((dossiers.reduce((s, d) => s + d.within1HitPct, 0) / totalCities).toFixed(1))
      : 0;

  return {
    totalCities,
    sniperCitiesCount,
    twoBucketEliteCount,
    metarHunterCount,
    liveOpportunityCount,
    avgExactHitPct,
    avgWithin1HitPct,
    dossiers,
  };
}
