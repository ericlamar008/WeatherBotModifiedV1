import { LOCATIONS, US_CITIES } from './locations';
import type { CityFormProfile, DistributionBucket, MarketRecord } from './calibrationEngine';

export type SignalGuardMode = 'ADVISORY' | 'ENFORCE';

export type SignalHealthTier = 'STABLE' | 'DEGRADING' | 'FRAGILE' | 'NO_TRADE';

export type DiurnalStallLevel = 'NONE' | 'WATCH' | 'WARNING' | 'CRITICAL';

export interface SignalGuardConfig {
  mode: SignalGuardMode;
  spreadGateEnabled: boolean;
  maxSpreadCents: number;
  maxHalfSpreadCents: number;
  edgeGateEnabled: boolean;
  minModelEdgeCents: number;
  boundaryGateEnabled: boolean;
  minBoundaryZ: number;
  diurnalMetarEnabled: boolean;
  liquidityVacuumGuardEnabled: boolean;
  liquidityVacuumGapCents: number;
}

export const DEFAULT_SIGNAL_GUARD_CONFIG: SignalGuardConfig = {
  mode: 'ADVISORY',
  spreadGateEnabled: true,
  maxSpreadCents: 6.0,
  maxHalfSpreadCents: 3.0,
  edgeGateEnabled: true,
  minModelEdgeCents: -5.0,
  boundaryGateEnabled: true,
  minBoundaryZ: 0.7,
  diurnalMetarEnabled: true,
  liquidityVacuumGuardEnabled: true,
  liquidityVacuumGapCents: 8.0,
};

export interface FragilityFlag {
  code:
    | 'ZERO_MODEL_FAIR'
    | 'METAR_ELIMINATED'
    | 'WIDE_SPREAD'
    | 'NEGATIVE_MODEL_EDGE'
    | 'BOUNDARY_FRAGILE'
    | 'HIGH_SIGMA'
    | 'CITY_REGIME_CAUTION'
    | 'WUNDERGROUND_GAP'
    | 'CROSS_BUCKET_SHIFT'
    | 'SHARP_PRICE_DROP'
    | 'DIURNAL_STALL_RISK'
    | 'THIN_ORDERBOOK'
    | 'ADVERSE_OBI'
    | 'LIQUIDITY_PULL';
  severity: 'info' | 'warning' | 'critical';
  penalty: number;
  hardBlock: boolean;
  message: string;
}

export interface OrderbookMicrostructure {
  source: 'live_clob_l2' | 'cached_market_snapshot';
  tokenId: string;
  fetchedAtIso: string;
  bestBid: number | null;
  bestAsk: number | null;
  midPrice: number | null;
  spread: number | null;
  top5BidUsd: number | null;
  top5AskUsd: number | null;
  obi: number | null; // [-1, +1]
  liquidityPullPct: number | null; // positive = bid depth dropped
  bidLevels: Array<{ price: number; size: number }>;
  askLevels: Array<{ price: number; size: number }>;
  note?: string;
}

export interface DiurnalFeasibilityResult {
  level: DiurnalStallLevel;
  localHour: number | null;
  observedTemp: number | null;
  requiredGap: number | null;
  message: string | null;
}

export interface SignalHealthAssessment {
  score: number; // 0..100
  tier: SignalHealthTier;
  tierLabel: string;
  hardBlocked: boolean;
  spreadCents: number | null;
  modelEdgeCents: number | null;
  boundaryZ: number | null;
  crossBucketShift: boolean;
  diurnalFeasibility: DiurnalFeasibilityResult;
  flags: FragilityFlag[];
}

export function sanitizeSignalGuardConfig(raw: unknown): SignalGuardConfig {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const mode: SignalGuardMode = obj.mode === 'ENFORCE' ? 'ENFORCE' : 'ADVISORY';
  const clampNum = (v: unknown, def: number, min: number, max: number): number => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : def;
  };
  return {
    mode,
    spreadGateEnabled: obj.spreadGateEnabled !== false,
    maxSpreadCents: clampNum(obj.maxSpreadCents, DEFAULT_SIGNAL_GUARD_CONFIG.maxSpreadCents, 1, 25),
    maxHalfSpreadCents: clampNum(obj.maxHalfSpreadCents, DEFAULT_SIGNAL_GUARD_CONFIG.maxHalfSpreadCents, 0.5, 15),
    edgeGateEnabled: obj.edgeGateEnabled !== false,
    minModelEdgeCents: clampNum(obj.minModelEdgeCents, DEFAULT_SIGNAL_GUARD_CONFIG.minModelEdgeCents, -25, 25),
    boundaryGateEnabled: obj.boundaryGateEnabled !== false,
    minBoundaryZ: clampNum(obj.minBoundaryZ, DEFAULT_SIGNAL_GUARD_CONFIG.minBoundaryZ, 0.1, 2.0),
    diurnalMetarEnabled: obj.diurnalMetarEnabled !== false,
    liquidityVacuumGuardEnabled: obj.liquidityVacuumGuardEnabled !== false,
    liquidityVacuumGapCents: clampNum(
      obj.liquidityVacuumGapCents,
      DEFAULT_SIGNAL_GUARD_CONFIG.liquidityVacuumGapCents,
      2,
      30,
    ),
  };
}

export function getCityLocalClock(
  tzName: string,
  now: Date = new Date(),
): { localDate: string; localHour: number } | null {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tzName || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(now);
    const get = (t: string) => parts.find((p) => p.type === t)?.value || '00';
    const localDate = `${get('year')}-${get('month')}-${get('day')}`;
    const h = Number(get('hour')) % 24;
    const m = Number(get('minute'));
    return { localDate, localHour: Number((h + m / 60).toFixed(2)) };
  } catch {
    return null;
  }
}

/**
 * Two-sided intraday METAR feasibility check:
 * Complements the existing upper-bound elimination by detecting diurnal heating stall (Max)
 * or overnight cooling stall (Min) when local time is past peak heating/cooling windows.
 */
export function evaluateDiurnalMetarFeasibility(
  market: MarketRecord,
  bucket: DistributionBucket,
  now: Date = new Date(),
  overrideLocalHour?: number | null,
): DiurnalFeasibilityResult {
  const obsRaw = market.observed_intraday_temp;
  const locMeta = LOCATIONS[market.city];
  const isProxyObs = Boolean(
    market.observed_intraday_source === 'proxy_metar' ||
      (locMeta?.resolve_source === 'hko' && market.observed_intraday_source !== 'hko_official'),
  );
  const obsDateMismatch = Boolean(market.observed_intraday_date && market.observed_intraday_date !== market.date);
  if (
    isProxyObs ||
    obsDateMismatch ||
    obsRaw == null ||
    Number.isNaN(Number(obsRaw)) ||
    !bucket.range ||
    bucket.range.length < 2
  ) {
    return { level: 'NONE', localHour: null, observedTemp: null, requiredGap: null, message: null };
  }

  const obs = Number(obsRaw);
  const unit = (market.unit || LOCATIONS[market.city]?.unit || 'C').replace('°', '').toUpperCase();
  const isF = unit === 'F';
  const isMin = market.market_type === 'min';
  const [low, high] = bucket.range;

  let localHour: number | null = overrideLocalHour ?? null;
  if (localHour == null) {
    const tz = LOCATIONS[market.city]?.tz || 'UTC';
    const clock = getCityLocalClock(tz, now);
    if (!clock || clock.localDate !== market.date) {
      return { level: 'NONE', localHour: clock?.localHour ?? null, observedTemp: obs, requiredGap: null, message: null };
    }
    localHour = clock.localHour;
  }

  if (!isMin) {
    // Max temperature market: needs warming up to at least (low - 0.5)
    if (low <= -998) {
      return { level: 'NONE', localHour, observedTemp: obs, requiredGap: 0, message: null };
    }
    const targetFloor = low - 0.5;
    const gap = Number((targetFloor - obs).toFixed(2));
    if (gap <= 0) {
      return { level: 'NONE', localHour, observedTemp: obs, requiredGap: 0, message: null };
    }

    // Typical remaining diurnal warming capacity shrinks rapidly after 13:00 -> 15:00 -> 17:00 local
    const scale = isF ? 1.8 : 1.0;
    const unitSym = isF ? '°F' : '°C';
    if (localHour >= 16.5 && gap >= 0.8 * scale) {
      return {
        level: 'CRITICAL',
        localHour,
        observedTemp: obs,
        requiredGap: gap,
        message: `توقف گرمایش روزانه: ساعت محلی ${localHour.toFixed(1)} است اما دمای METAR (${obs.toFixed(1)}${unitSym}) هنوز ${gap.toFixed(1)}${unitSym} پایین‌تر از کف باکت است.`,
      };
    }
    if (localHour >= 14.5 && gap >= 1.5 * scale) {
      return {
        level: 'WARNING',
        localHour,
        observedTemp: obs,
        requiredGap: gap,
        message: `ریسک نرسیدن به سقف دما: در ساعت ${localHour.toFixed(1)} محلی، دمای فرودگاه هنوز ${gap.toFixed(1)}${unitSym} تا ورود به باکت فاصله دارد.`,
      };
    }
    if (localHour >= 12.5 && gap >= 2.6 * scale) {
      return {
        level: 'WATCH',
        localHour,
        observedTemp: obs,
        requiredGap: gap,
        message: `هشدار شیب گرمایش: ظهر گذشته (ساعت ${localHour.toFixed(1)}) ولی فاصله دمای METAR تا کف باکت ${gap.toFixed(1)}${unitSym} است.`,
      };
    }
    return { level: 'NONE', localHour, observedTemp: obs, requiredGap: gap, message: null };
  }

  // Min temperature market: needs cooling down to at most (high + 0.5)
  if (high >= 998) {
    return { level: 'NONE', localHour, observedTemp: obs, requiredGap: 0, message: null };
  }
  const targetCeil = high + 0.5;
  const gap = Number((obs - targetCeil).toFixed(2));
  if (gap <= 0) {
    return { level: 'NONE', localHour, observedTemp: obs, requiredGap: 0, message: null };
  }

  const scale = isF ? 1.8 : 1.0;
  const unitSym = isF ? '°F' : '°C';
  if (localHour >= 9.0 && localHour <= 18.0 && gap >= 1.5 * scale) {
    return {
      level: 'WARNING',
      localHour,
      observedTemp: obs,
      requiredGap: gap,
      message: `ریسک کمینه دما: صبح گذشته (ساعت ${localHour.toFixed(1)}) و دمای METAR همچنان ${gap.toFixed(1)}${unitSym} بالاتر از سقف باکت کمینه است.`,
    };
  }
  return { level: 'NONE', localHour, observedTemp: obs, requiredGap: gap, message: null };
}

/**
 * Evaluates pre-entry fragility and live signal health (0-100) for any bucket in a market.
 */
export function evaluateBucketSignalHealth(
  market: MarketRecord,
  bucket: DistributionBucket,
  profile: CityFormProfile | null = market.city_form ?? null,
  config: SignalGuardConfig = DEFAULT_SIGNAL_GUARD_CONFIG,
  side: 'YES' | 'NO' = 'YES',
  liveBook: OrderbookMicrostructure | null = null,
  now: Date = new Date(),
  overrideLocalHour?: number | null,
): SignalHealthAssessment {
  const flags: FragilityFlag[] = [];
  let score = 100;

  const isUs = US_CITIES.has(market.city) || (market.unit || '').includes('F');
  const unitSym = isUs ? '°F' : '°C';
  const rawYesPrice = Number(bucket.yes_price ?? bucket.ask ?? 0);
  const marketPrice = side === 'NO' ? Math.max(0.001, 1 - rawYesPrice) : rawYesPrice;

  const rawModelProb = Number(bucket.smart_model_prob ?? bucket.model_prob ?? 0);
  const modelProb = side === 'NO' ? Math.max(0, 1 - rawModelProb) : rawModelProb;

  const spreadRaw =
    liveBook?.spread != null
      ? liveBook.spread
      : bucket.bid_ask_spread != null
        ? Number(bucket.bid_ask_spread)
        : bucket.best_ask != null && bucket.best_bid != null
          ? Math.max(0, Number(bucket.best_ask) - Number(bucket.best_bid))
          : null;
  const spreadCents = spreadRaw != null ? Number((spreadRaw * 100).toFixed(1)) : null;

  const effAsk =
    side === 'YES'
      ? Number(bucket.effective_ask ?? bucket.best_ask ?? bucket.yes_price ?? marketPrice)
      : marketPrice;
  const modelEdgeCents = Number(((modelProb - effAsk) * 100).toFixed(1));

  // 1. Hard veto: METAR eliminated or zero model fair value (historically 0% WR / -99.8% avg)
  if (side === 'YES' && bucket.intraday_eliminated) {
    flags.push({
      code: 'METAR_ELIMINATED',
      severity: 'critical',
      penalty: 95,
      hardBlock: true,
      message: 'باکت توسط دمای ثبت‌شده فرودگاه (METAR) حذف شده است (شانس برد ۰٪).',
    });
    score -= 95;
  } else if (modelProb <= 0.005) {
    flags.push({
      code: 'ZERO_MODEL_FAIR',
      severity: 'critical',
      penalty: 85,
      hardBlock: true,
      message: 'ارزش منصفانه مدل نزدیک صفر (0¢) است — در تاریخچه این الگو ۱۰۰٪ زیان‌ده بوده است.',
    });
    score -= 85;
  }

  // 2. Spread & Liquidity Friction Gate
  if (config.spreadGateEnabled && spreadCents != null) {
    const relSpreadPct = marketPrice > 0.02 ? (spreadCents / (marketPrice * 100)) * 100 : 0;
    if (spreadCents >= config.maxSpreadCents || relSpreadPct >= 18) {
      const severe = spreadCents >= config.maxSpreadCents * 1.6 || relSpreadPct >= 25;
      const pen = severe ? 28 : 18;
      flags.push({
        code: 'WIDE_SPREAD',
        severity: severe ? 'critical' : 'warning',
        penalty: pen,
        hardBlock: true,
        message: `اسپرد سنگین Bid/Ask (${spreadCents.toFixed(1)}¢ | ${relSpreadPct.toFixed(0)}% قیمت) — هزینه نقدشوندگی فوری بالا است.`,
      });
      score -= pen;
    } else if (spreadCents >= config.maxSpreadCents * 0.7) {
      flags.push({
        code: 'WIDE_SPREAD',
        severity: 'info',
        penalty: 6,
        hardBlock: false,
        message: `اسپرد متوسط (${spreadCents.toFixed(1)}¢) — ورود با سفارش Limit بهتر از خرید فوری است.`,
      });
      score -= 6;
    }
  }

  // 3. True Model Edge Gate (prevents chasing negative-edge buckets like Istanbul Nov 20's -13c)
  if (config.edgeGateEnabled && modelEdgeCents < config.minModelEdgeCents) {
    const extremeNeg = modelEdgeCents <= -25;
    const deepNeg = modelEdgeCents <= config.minModelEdgeCents - 6;
    const pen = extremeNeg ? 40 : deepNeg ? 28 : 18;
    flags.push({
      code: 'NEGATIVE_MODEL_EDGE',
      severity: deepNeg ? 'critical' : 'warning',
      penalty: pen,
      hardBlock: true,
      message: `لبه واقعی مدل منفی است (${modelEdgeCents.toFixed(1)}¢ زیر قیمت بازار) — بازار گران‌تر از ارزش منصفانه مدل است.`,
    });
    score -= pen;
  }

  // 4. Boundary Margin & Elevated Sigma Gate
  const mean = market.smart_forecast_mean ?? market.forecast_mean ?? null;
  const sigma = Number(market.smart_sigma ?? market.sigma ?? (isUs ? 1.8 : 0.85));
  let boundaryZ: number | null = null;
  if (config.boundaryGateEnabled && mean != null && sigma > 0 && bucket.range && bucket.range.length >= 2) {
    const [low, high] = bucket.range;
    const lowEdge = low <= -998 ? -Infinity : low - 0.5;
    const highEdge = high >= 998 ? Infinity : high + 0.5;
    const distLow = Number.isFinite(lowEdge) ? Math.abs(mean - lowEdge) : Infinity;
    const distHigh = Number.isFinite(highEdge) ? Math.abs(highEdge - mean) : Infinity;
    const nearestDist = Math.min(distLow, distHigh);

    if (Number.isFinite(nearestDist)) {
      boundaryZ = Number((nearestDist / sigma).toFixed(2));
      const insideBucket = mean >= lowEdge && mean <= highEdge;
      if (insideBucket && boundaryZ < config.minBoundaryZ) {
        const veryClose = boundaryZ < 0.45;
        const pen = veryClose ? 22 : 14;
        flags.push({
          code: 'BOUNDARY_FRAGILE',
          severity: veryClose ? 'critical' : 'warning',
          penalty: pen,
          hardBlock: veryClose && modelEdgeCents < 3,
          message: `پیش‌بینی (${mean.toFixed(2)}${unitSym}) بسیار نزدیک مرز باکت است (${nearestDist.toFixed(2)}${unitSym} معادل ${boundaryZ}σ) — تغییر کوچک دما باکت را عوض می‌کند.`,
        });
        score -= pen;
      }
    }

    const normalSigma = isUs ? 1.85 : 0.85;
    if (sigma > normalSigma * 1.25) {
      const pen = sigma > normalSigma * 1.55 ? 16 : 10;
      flags.push({
        code: 'HIGH_SIGMA',
        severity: 'warning',
        penalty: pen,
        hardBlock: false,
        message: `عدم قطعیت مدل بالا است (σ=${sigma.toFixed(2)}${unitSym} در برابر نرمال ${normalSigma}${unitSym}).`,
      });
      score -= pen;
    }
  }

  // 5. City Calibration Regime & Wunderground Discrepancy Caution
  if (profile) {
    if (profile.form_status === 'weak' || profile.form_status === 'cold_drop') {
      const pen = profile.form_status === 'weak' ? 14 : 10;
      flags.push({
        code: 'CITY_REGIME_CAUTION',
        severity: 'warning',
        penalty: pen,
        hardBlock: false,
        message: `فرم اخیر شهر ضعیف/افت‌کرده است (${profile.form_label}) — حساسیت سیگنال بالاتر است.`,
      });
      score -= pen;
    } else if (profile.gate_decision === 'revert_to_shadow') {
      flags.push({
        code: 'CITY_REGIME_CAUTION',
        severity: 'info',
        penalty: 6,
        hardBlock: false,
        message: 'کالیبراسیون این شهر در وضعیت Revert-to-Shadow قرار دارد (دقت مدل کالیبره افت کرده بود).',
      });
      score -= 6;
    }
  }

  const rsInfo = (market.resolve_source_info || {}) as Record<string, unknown>;
  const wgGap = rsInfo.gap_vs_bot != null ? Number(rsInfo.gap_vs_bot) : null;
  const wgThresh = isUs ? 2.2 : 1.2;
  if (wgGap != null && !Number.isNaN(wgGap) && Math.abs(wgGap) >= wgThresh) {
    flags.push({
      code: 'WUNDERGROUND_GAP',
      severity: 'warning',
      penalty: 9,
      hardBlock: false,
      message: `اختلاف زیاد با منبع رزولوشن (${wgGap > 0 ? '+' : ''}${wgGap.toFixed(1)}${unitSym}) — احتمال جریان سفارش معکوس از سوی معامله‌گران عوام.`,
    });
    score -= 9;
  }

  // 6. Cross-Bucket Divergence & Sharp Price Drop (Istanbul Nov 20 signature: target drops while adjacent jumps)
  const p10mChg = Number(bucket.yes_price_10m_change ?? 0);
  const signed10m = side === 'NO' ? -p10mChg : p10mChg;
  let crossBucketShift = false;
  if (signed10m <= -0.04 && market.full_distribution && market.full_distribution.length > 1) {
    const idx = market.full_distribution.findIndex((b) => String(b.market_id) === String(bucket.market_id));
    const neighbors = [market.full_distribution[idx - 1], market.full_distribution[idx + 1]].filter(Boolean);
    const rivalSurging = neighbors.some((nb) => {
      const nbChg = Number(nb.yes_price_10m_change ?? 0);
      return side === 'YES' ? nbChg >= 0.04 : nbChg <= -0.04;
    });
    if (rivalSurging) {
      crossBucketShift = true;
      flags.push({
        code: 'CROSS_BUCKET_SHIFT',
        severity: 'critical',
        penalty: 24,
        hardBlock: true,
        message: 'چرخش جریان پول به باکت مجاور شناسایی شد (افت قیمت این باکت همزمان با جهش باکت همسایه).',
      });
      score -= 24;
    } else if (signed10m <= -0.08) {
      flags.push({
        code: 'SHARP_PRICE_DROP',
        severity: 'warning',
        penalty: 16,
        hardBlock: false,
        message: `ریزش سریع قیمت در ۱۰ دقیقه اخیر (${(signed10m * 100).toFixed(1)}¢).`,
      });
      score -= 16;
    }
  }

  // 7. Two-Sided Diurnal METAR Feasibility
  const diurnal = config.diurnalMetarEnabled
    ? evaluateDiurnalMetarFeasibility(market, bucket, now, overrideLocalHour)
    : { level: 'NONE' as DiurnalStallLevel, localHour: null, observedTemp: null, requiredGap: null, message: null };
  if (diurnal.level === 'CRITICAL') {
    flags.push({
      code: 'DIURNAL_STALL_RISK',
      severity: 'critical',
      penalty: 26,
      hardBlock: true,
      message: diurnal.message || 'توقف گرمایش/سرمایش روزانه در گزارش METAR.',
    });
    score -= 26;
  } else if (diurnal.level === 'WARNING') {
    flags.push({
      code: 'DIURNAL_STALL_RISK',
      severity: 'warning',
      penalty: 15,
      hardBlock: false,
      message: diurnal.message || 'ریسک کندی روند دمایی METAR.',
    });
    score -= 15;
  } else if (diurnal.level === 'WATCH') {
    flags.push({
      code: 'DIURNAL_STALL_RISK',
      severity: 'info',
      penalty: 7,
      hardBlock: false,
      message: diurnal.message || 'فاصله دمای فعلی METAR با کف باکت زیاد است.',
    });
    score -= 7;
  }

  // 8. Optional Live L2 Microstructure Overlay (Advisory signals: Depth, OBI, Liquidity Pull)
  if (liveBook && liveBook.source === 'live_clob_l2') {
    if (liveBook.top5BidUsd != null && liveBook.top5BidUsd < 50) {
      flags.push({
        code: 'THIN_ORDERBOOK',
        severity: 'warning',
        penalty: 14,
        hardBlock: false,
        message: `عمق خریداران (Top-5 Bid) بسیار نازک است ($${liveBook.top5BidUsd.toFixed(0)}) — خطر اسلیپیج شدید هنگام خروج.`,
      });
      score -= 14;
    }
    if (liveBook.obi != null && liveBook.obi <= -0.45) {
      flags.push({
        code: 'ADVERSE_OBI',
        severity: 'warning',
        penalty: 12,
        hardBlock: false,
        message: `عدم توازن منفی دفتر سفارش (OBI=${(liveBook.obi * 100).toFixed(0)}%) — فشار فروش غالب است.`,
      });
      score -= 12;
    }
    if (liveBook.liquidityPullPct != null && liveBook.liquidityPullPct >= 50) {
      flags.push({
        code: 'LIQUIDITY_PULL',
        severity: 'critical',
        penalty: 18,
        hardBlock: false,
        message: `تخلیه ناگهانی نقدینگی خرید (-${liveBook.liquidityPullPct.toFixed(0)}% افت عمق Bid نسبت به اسنپ‌شات قبلی).`,
      });
      score -= 18;
    }
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  const hardBlocked = flags.some((f) => f.hardBlock);

  const hasCriticalHardBlock = flags.some((f) => f.hardBlock && f.severity === 'critical');
  let tier: SignalHealthTier;
  let tierLabel: string;
  if (flags.some((f) => f.code === 'METAR_ELIMINATED' || f.code === 'ZERO_MODEL_FAIR')) {
    tier = 'NO_TRADE';
    tierLabel = '⛔ غیرقابل معامله';
  } else if (score >= 70 && !hardBlocked) {
    tier = 'STABLE';
    tierLabel = '🟢 پایدار';
  } else if (score >= 45 && !hasCriticalHardBlock) {
    tier = 'DEGRADING';
    tierLabel = '🟡 نیازمند احتیاط';
  } else {
    tier = 'FRAGILE';
    tierLabel = '🔴 شکننده';
  }

  return {
    score,
    tier,
    tierLabel,
    hardBlocked,
    spreadCents,
    modelEdgeCents,
    boundaryZ,
    crossBucketShift,
    diurnalFeasibility: diurnal,
    flags,
  };
}

export interface BacktestSliceStats {
  count: number;
  wins: number;
  losses: number;
  winRatePct: number;
  avgPnlPct: number;
  totalUnitPnl: number;
  severeLossCount: number;
}

export interface SignalGuardBacktestSummary {
  sampleSize: number;
  baseline: BacktestSliceStats;
  passed: BacktestSliceStats;
  blocked: BacktestSliceStats;
  zeroFairCount: number;
  zeroFairAvgPnlPct: number;
  vacuumExitsCount: number;
}

function calcSliceStats(
  items: Array<{ entry_price?: number; exit_price?: number | null }>,
): BacktestSliceStats {
  const pcts: number[] = [];
  for (const x of items) {
    const e = Number(x.entry_price);
    const ex = Number(x.exit_price);
    if (Number.isFinite(e) && e > 0 && Number.isFinite(ex)) {
      pcts.push(((ex - e) / e) * 100);
    }
  }
  const n = pcts.length;
  const wins = pcts.filter((p) => p > 0).length;
  const losses = pcts.filter((p) => p < 0).length;
  const avg = n > 0 ? pcts.reduce((a, b) => a + b, 0) / n : 0;
  const sum = pcts.reduce((a, b) => a + b / 100, 0);
  const severe = pcts.filter((p) => p <= -50).length;
  return {
    count: n,
    wins,
    losses,
    winRatePct: n > 0 ? Number(((wins / n) * 100).toFixed(1)) : 0,
    avgPnlPct: Number(avg.toFixed(1)),
    totalUnitPnl: Number(sum.toFixed(2)),
    severeLossCount: severe,
  };
}

/**
 * Computes empirical backtest stats on historical locked trades for Strategy Lab transparency.
 */
export function computeHistoricalGateBacktest(
  locks: Array<{
    status?: string;
    entry_price?: number;
    entry_mid?: number | null;
    entry_bid?: number | null;
    model_fair_cents?: number | null;
    exit_price?: number | null;
    last_mid?: number | null;
  }>,
  config: SignalGuardConfig = DEFAULT_SIGNAL_GUARD_CONFIG,
): SignalGuardBacktestSummary {
  const recentWithFields = locks.filter(
    (l) =>
      l.entry_bid != null &&
      l.entry_mid != null &&
      l.model_fair_cents != null &&
      l.exit_price != null &&
      Number(l.entry_price) > 0,
  );

  const passed: typeof recentWithFields = [];
  const blocked: typeof recentWithFields = [];

  for (const l of recentWithFields) {
    const halfSpreadCents = (Number(l.entry_mid) - Number(l.entry_bid)) * 100;
    const fairCents = Number(l.model_fair_cents);
    const entryCents = Number(l.entry_price) * 100;
    const edgeCents = fairCents - entryCents;

    const failZero = fairCents <= 0;
    const failSpread = config.spreadGateEnabled && halfSpreadCents >= config.maxHalfSpreadCents;
    const failEdge = config.edgeGateEnabled && edgeCents < config.minModelEdgeCents;

    if (failZero || failSpread || failEdge) {
      blocked.push(l);
    } else {
      passed.push(l);
    }
  }

  const zeroFair = recentWithFields.filter((l) => Number(l.model_fair_cents) <= 0);
  const zeroStats = calcSliceStats(zeroFair);

  const vacuumExits = locks.filter(
    (l) =>
      String(l.status || '').startsWith('closed_auto_') &&
      l.last_mid != null &&
      l.exit_price != null &&
      (Number(l.last_mid) - Number(l.exit_price)) * 100 >= config.liquidityVacuumGapCents,
  );

  return {
    sampleSize: recentWithFields.length,
    baseline: calcSliceStats(recentWithFields),
    passed: calcSliceStats(passed),
    blocked: calcSliceStats(blocked),
    zeroFairCount: zeroStats.count,
    zeroFairAvgPnlPct: zeroStats.avgPnlPct,
    vacuumExitsCount: vacuumExits.length,
  };
}
