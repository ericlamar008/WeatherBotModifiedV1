import crypto from 'node:crypto';

export enum ExecutionMode {
  PAPER = 'PAPER',
  SHADOW = 'SHADOW',
  LIVE = 'LIVE',
}

export enum EntryOrderType {
  IMMEDIATE_MARKETABLE = 'IMMEDIATE_MARKETABLE',
  CONDITIONAL_LIMIT_GTC = 'CONDITIONAL_LIMIT_GTC',
}

export enum PositionState {
  ENTRY_PENDING = 'ENTRY_PENDING',
  ENTRY_PARTIAL = 'ENTRY_PARTIAL',
  WATCHING = 'WATCHING',
  EXIT_PENDING = 'EXIT_PENDING',
  PARTIALLY_EXITED = 'PARTIALLY_EXITED',
  CLOSED = 'CLOSED',
  ENTRY_CANCELLED = 'ENTRY_CANCELLED',
  ERROR_LOCKED = 'ERROR_LOCKED',
}

export enum SystemHealth {
  HEALTHY = 'HEALTHY',
  DEGRADED = 'DEGRADED',
  HALTED = 'HALTED',
}

export enum ExitPolicy {
  MARKETABLE_FAK = 'MARKETABLE_FAK',
  MARKETABLE_FOK = 'MARKETABLE_FOK',
  STRICT_LIMIT = 'STRICT_LIMIT',
}

export enum TriggerReason {
  TAKE_PROFIT = 'TAKE_PROFIT',
  PROFIT_RATCHET = 'PROFIT_RATCHET',
  STOP_LOSS = 'STOP_LOSS',
  TRAILING_STOP = 'TRAILING_STOP',
  METAR_ELIMINATED = 'METAR_ELIMINATED',
  AUTO_SELL_99C = 'AUTO_SELL_99C',
  MANUAL_FORCE_EXIT = 'MANUAL_FORCE_EXIT',
  ENTRY_LIMIT_FILLED = 'ENTRY_LIMIT_FILLED',
  ENTRY_METAR_CANCELLED = 'ENTRY_METAR_CANCELLED',
}

export const DEFAULT_MAX_PRICE_AGE_MS = 5000;

export interface OrderBookLevel {
  price: number;
  size: number;
}

export interface MarketSnapshot {
  tokenId: string;
  bestBid: number | null;
  bestAsk: number | null;
  midPrice?: number | null;
  lastTradePrice?: number | null;
  tickSize?: number;
  timestampMs?: number;
  bids?: OrderBookLevel[];
  asks?: OrderBookLevel[];
  intradayEliminated?: boolean;
  modelFairPrice?: number | null;
}

export interface ExitRuleConfig {
  positionId: string;
  autoExitEnabled: boolean;
  tpEnabled: boolean;
  tpPrice: number | null;
  tpPct?: number | null;
  slEnabled: boolean;
  slPrice: number | null;
  slPct?: number | null;
  trailingStopEnabled: boolean;
  trailingOffsetPct: number;
  trailingActivationPct: number;
  profitRatchetEnabled: boolean;
  breakEvenTriggerPct: number;
  slConfirmWithModel: boolean;
  slConfirmTicks: number;
  slBreachCount: number;
  peakBid: number | null;
  metarAutoStop: boolean;
  autoSell99c: boolean;
  exitPolicy: ExitPolicy;
  maxSlippagePct: number;
  liquidityVacuumGuardEnabled?: boolean;
  liquidityVacuumMaxGap?: number;
  version: number;
}

export interface PositionRecord {
  positionId: string;
  city: string;
  cityName: string;
  date: string;
  marketId: string;
  tokenId: string;
  side: string;
  marketType: string;
  bucketLabel: string;
  entryPrice: number;
  quantityShares: number;
  usdcAmount: number;
  tickSize: number;
  negRisk?: boolean;
  executionMode: ExecutionMode;
  entryOrderType: EntryOrderType;
  smartAutopilot: boolean;
  limitBuyPrice?: number | null;
  filledShares?: number;
  state: PositionState;
  latchedExitReason?: string | null;
  activeOrderId?: string | null;
  exitPrice?: number | null;
  outcomePct?: number | null;
}

export interface TriggerDecision {
  shouldExit: boolean;
  reason?: TriggerReason;
  observedBestBid?: number;
  triggerPrice?: number;
  liquidityVacuumBlocked?: boolean;
  ruleVersion: number;
  details: string;
}

export interface EntryTriggerDecision {
  action: 'NONE' | 'FILL_ENTRY' | 'CANCEL_METAR';
  reason?: TriggerReason;
  fillPrice?: number;
  details: string;
}

export interface ExecutionPlan {
  positionId: string;
  tokenId: string;
  reason: TriggerReason;
  quantity: number;
  observedBestBid: number;
  triggerPrice: number;
  worstAcceptablePrice: number;
  selectedOrderPrice: number;
  tickSize: number;
  orderType: 'FAK' | 'FOK' | 'GTC';
  idempotencyKey: string;
  allowed: boolean;
  blockReason?: string;
}

export interface ExecutionResult {
  ok: boolean;
  mode: ExecutionMode;
  orderId: string | null;
  status: 'FILLED' | 'PARTIAL' | 'OPEN' | 'REJECTED' | 'BLOCKED' | 'CANCELLED';
  filledShares: number;
  remainingShares: number;
  avgFillPrice: number | null;
  message: string;
}

export interface SmartAutopilotParams {
  entryPrice: number;
  limitBuyPrice: number | null;
  tpEnabled: boolean;
  tpPrice: number;
  tpPct: number;
  slEnabled: boolean;
  slPrice: number;
  slPct: number;
  trailingStopEnabled: boolean;
  trailingOffsetPct: number;
  trailingActivationPct: number;
  profitRatchetEnabled: boolean;
  breakEvenTriggerPct: number;
  slConfirmWithModel: boolean;
  slConfirmTicks: number;
  metarAutoStop: boolean;
  autoSell99c: boolean;
  exitPolicy: ExitPolicy;
  maxSlippagePct: number;
}

export function roundToTick(price: number, tickSize: number, mode: 'down' | 'up' = 'down'): number {
  const tick = tickSize > 0 ? tickSize : 0.001;
  const ratio = price / tick;
  const steps = mode === 'up' ? Math.ceil(ratio - 1e-9) : Math.floor(ratio + 1e-9);
  const res = Number((steps * tick).toFixed(4));
  if (res < tick) return Number(tick.toFixed(4));
  const maxP = Number((1 - tick).toFixed(4));
  if (res > maxP) return maxP;
  return res;
}

export function computeProfitRatchetFloor(
  entryPrice: number,
  peakBid: number | null,
  tpPrice: number | null = null,
  breakEvenTriggerPct = 15.0,
  tickSize = 0.01,
): { floorPrice: number | null; stageLabel: string | null } {
  if (peakBid == null || entryPrice <= 0 || peakBid <= entryPrice) {
    return { floorPrice: null, stageLabel: null };
  }

  const EPS = 1e-6;
  const tick = tickSize > 0 ? tickSize : 0.01;
  const gainPct = ((peakBid - entryPrice) / entryPrice) * 100;
  const beTrig = Math.max(5.0, Number.isFinite(breakEvenTriggerPct) ? breakEvenTriggerPct : 15.0);

  // Stage thresholds scale cleanly from breakEvenTriggerPct:
  // Default (beTrig=15): 15% / 25% / 40% / 60%
  // Custom (e.g. beTrig=60): 60% / 70% / 85% / 105% — NEVER fires below user's breakEvenTriggerPct!
  const s1 = beTrig;
  const s2 = Math.max(25.0, beTrig + 10.0);
  const s3 = Math.max(40.0, beTrig + 25.0);
  const s4 = Math.max(60.0, beTrig + 45.0);

  let floorPx: number | null = null;
  let stageLabel: string | null = null;

  if (gainPct + EPS >= s1) {
    if (gainPct + EPS >= s4) {
      const minLockMult = 1 + Math.max(0.42, (s4 * 0.7) / 100);
      const cand = Math.max(entryPrice * minLockMult, peakBid * 0.88);
      floorPx = roundToTick(cand, tick, 'down');
      const lockedPct = Math.round(((floorPx - entryPrice) / entryPrice) * 100);
      stageLabel = `پله ۴ قفل سود (حداقل +${Math.max(42, lockedPct)}% سود تضمین‌شده)`;
    } else if (gainPct + EPS >= s3) {
      const minLockMult = 1 + Math.max(0.25, (s3 * 0.62) / 100);
      const cand = Math.max(entryPrice * minLockMult, peakBid * 0.86);
      floorPx = roundToTick(cand, tick, 'down');
      const lockedPct = Math.round(((floorPx - entryPrice) / entryPrice) * 100);
      stageLabel = `پله ۳ قفل سود (حداقل +${Math.max(25, lockedPct)}% سود تضمین‌شده)`;
    } else if (gainPct + EPS >= s2) {
      const minLockMult = 1 + Math.max(0.12, (s2 * 0.48) / 100);
      const cand = Math.max(entryPrice * minLockMult, entryPrice + tick);
      floorPx = roundToTick(cand, tick, 'down');
      const lockedPct = Math.round(((floorPx - entryPrice) / entryPrice) * 100);
      stageLabel = `پله ۲ قفل سود (حداقل +${Math.max(12, lockedPct)}% سود تضمین‌شده)`;
    } else {
      const minLockMult = beTrig > 20 ? 1 + (beTrig * 0.25) / 100 : 1.02;
      const cand = Math.max(entryPrice * minLockMult, entryPrice + tick);
      floorPx = roundToTick(cand, tick, 'down');
      stageLabel = 'پله ۱ سپر ریسک‌فری (Break-Even + سود پایه)';
    }
  }

  if (tpPrice != null && tpPrice > entryPrice) {
    const targetSpan = tpPrice - entryPrice;
    const achievedSpan = peakBid - entryPrice;
    // Near-TP guard activates when price has covered >=85% of the distance to TP
    // AND either break-even trigger is met or TP itself is tighter than breakEvenTriggerPct
    const tpGainPct = (targetSpan / entryPrice) * 100;
    const eligibleForNearTp = gainPct + EPS >= beTrig || tpGainPct <= beTrig + EPS;
    if (eligibleForNearTp && targetSpan > 0 && achievedSpan / targetSpan + EPS >= 0.85) {
      const nearTpFloor = roundToTick(entryPrice + achievedSpan * 0.72, tick, 'down');
      if (nearTpFloor > entryPrice && (floorPx == null || nearTpFloor > floorPx)) {
        floorPx = nearTpFloor;
        stageLabel = 'محافظ نزدیکی به هدف TP (قفل ۷۲٪ سود قله)';
      }
    }
  }

  if (floorPx != null && floorPx >= peakBid) {
    floorPx = Number(Math.max(entryPrice, peakBid - tick).toFixed(4));
  }

  return { floorPrice: floorPx, stageLabel };
}

export function validateExitRules(
  entryPrice: number,
  tpEnabled: boolean,
  tpPrice: number | null,
  slEnabled: boolean,
  slPrice: number | null,
): { valid: boolean; error?: string } {
  if (!(entryPrice > 0 && entryPrice < 1)) {
    return { valid: false, error: `قیمت ورود (${entryPrice}) باید بین 0.001 و 0.999 باشد.` };
  }
  if (tpEnabled) {
    if (tpPrice == null) return { valid: false, error: 'قیمت سیو سود (TP) مشخص نشده است.' };
    if (tpPrice <= entryPrice) {
      return { valid: false, error: `قیمت سیو سود (${tpPrice}) باید بزرگ‌تر از قیمت ورود (${entryPrice}) باشد.` };
    }
    if (tpPrice >= 1) return { valid: false, error: 'قیمت سیو سود (TP) باید کمتر از 1.00 دلار (100¢) باشد.' };
  }
  if (slEnabled) {
    if (slPrice == null) return { valid: false, error: 'قیمت حد ضرر (SL) مشخص نشده است.' };
    if (slPrice <= 0) return { valid: false, error: 'قیمت حد ضرر (SL) باید بزرگ‌تر از صفر باشد.' };
    if (slPrice >= entryPrice) {
      return { valid: false, error: `قیمت حد ضرر (${slPrice}) باید کوچک‌تر از قیمت ورود (${entryPrice}) باشد.` };
    }
  }
  if (tpEnabled && slEnabled && tpPrice != null && slPrice != null && slPrice >= tpPrice) {
    return { valid: false, error: 'حد ضرر (SL) باید کوچک‌تر از حد سود (TP) باشد.' };
  }
  return { valid: true };
}

export function computeSmartAutopilotParams(
  marketAsk: number,
  _marketBid: number | null,
  modelProb: number | null,
  beliefProb: number | null,
  ev: number | null,
  entryOrderType: EntryOrderType = EntryOrderType.IMMEDIATE_MARKETABLE,
  tickSize = 0.01,
): SmartAutopilotParams {
  const tick = tickSize > 0 ? tickSize : 0.01;
  const ask = roundToTick(Math.max(0.01, Math.min(0.99, marketAsk || 0.25)), tick, 'down');
  const mProb = modelProb != null ? modelProb : ask;
  const bProb = beliefProb != null ? beliefProb : mProb;
  const evVal = ev != null ? ev : 0;

  let entryPrice = ask;
  if (entryOrderType === EntryOrderType.CONDITIONAL_LIMIT_GTC) {
    const cand1 = ask - 0.02;
    const cand2 = mProb * 0.82;
    const rawLimit = mProb > 0.03 ? Math.min(cand1, cand2) : cand1;
    entryPrice = roundToTick(Math.max(tick, rawLimit), tick, 'down');
    if (entryPrice >= ask && ask > tick) {
      entryPrice = roundToTick(ask - tick, tick, 'down');
    }
  }

  const minTp = Math.min(0.99, entryPrice + Math.max(0.03, tick * 3));
  let rawTp = entryPrice * 1.3;
  if (evVal >= 0.15 && mProb >= minTp) {
    rawTp = Math.max(mProb, bProb, entryPrice * 1.25);
  } else if (mProb > entryPrice + 0.04) {
    rawTp = Math.max(mProb, entryPrice * 1.25);
  }

  let tpPrice = roundToTick(Math.min(0.99, Math.max(minTp, rawTp)), tick, 'down');
  if (tpPrice <= entryPrice) {
    tpPrice = Math.min(0.999, Number((entryPrice + tick).toFixed(4)));
  }

  const maxSl = Math.max(tick, entryPrice - tick);
  let rawSl: number;
  if (entryPrice < 0.15) {
    rawSl = entryPrice * 0.58;
  } else if (entryPrice < 0.35) {
    rawSl = entryPrice * 0.7;
  } else {
    rawSl = entryPrice * 0.78;
  }

  let slPrice = roundToTick(Math.min(maxSl, Math.max(tick, rawSl)), tick, 'down');
  if (slPrice >= entryPrice && entryPrice > 0.001) {
    slPrice = Math.max(0.001, Number((entryPrice - 0.001).toFixed(4)));
  }

  const tpPct = entryPrice > 0 ? Number((((tpPrice - entryPrice) / entryPrice) * 100).toFixed(1)) : 30.0;
  const slPct = entryPrice > 0 ? Number((((entryPrice - slPrice) / entryPrice) * 100).toFixed(1)) : 25.0;

  return {
    entryPrice,
    limitBuyPrice: entryOrderType === EntryOrderType.CONDITIONAL_LIMIT_GTC ? entryPrice : null,
    tpEnabled: true,
    tpPrice,
    tpPct,
    slEnabled: true,
    slPrice,
    slPct,
    trailingStopEnabled: true,
    trailingOffsetPct: 8.0,
    trailingActivationPct: 18.0,
    profitRatchetEnabled: true,
    breakEvenTriggerPct: 15.0,
    slConfirmWithModel: true,
    slConfirmTicks: 2,
    metarAutoStop: true,
    autoSell99c: true,
    exitPolicy: ExitPolicy.MARKETABLE_FAK,
    maxSlippagePct: 2.0,
  };
}

export function evaluatePendingEntry(
  position: PositionRecord,
  rules: ExitRuleConfig,
  snapshot: MarketSnapshot,
): EntryTriggerDecision {
  if (position.state !== PositionState.ENTRY_PENDING) {
    return { action: 'NONE', details: 'Position is not in ENTRY_PENDING state' };
  }

  if (rules.metarAutoStop && position.side.toUpperCase() === 'YES' && snapshot.intradayEliminated) {
    return {
      action: 'CANCEL_METAR',
      reason: TriggerReason.ENTRY_METAR_CANCELLED,
      details:
        'دمای واقعی فرودگاه (METAR) از سقف این باکت عبور کرد؛ سفارش خرید شرطی خودکار لغو شد تا وارد باکت سوخته نشوید.',
    };
  }

  const targetBuy = position.limitBuyPrice ?? position.entryPrice;
  if (snapshot.bestAsk != null && snapshot.bestAsk > 0 && snapshot.bestAsk <= targetBuy) {
    return {
      action: 'FILL_ENTRY',
      reason: TriggerReason.ENTRY_LIMIT_FILLED,
      fillPrice: snapshot.bestAsk,
      details: `قیمت فروشنده بازار (${snapshot.bestAsk}) به قیمت خرید شرطی (${targetBuy}) رسید؛ خرید انجام و چتر TP/SL فعال شد.`,
    };
  }

  return { action: 'NONE', details: 'Waiting for Best Ask to reach limit_buy_price' };
}

export function evaluateTrigger(
  position: PositionRecord,
  rules: ExitRuleConfig,
  snapshot: MarketSnapshot,
  health: SystemHealth = SystemHealth.HEALTHY,
  nowMs: number = Date.now(),
  maxPriceAgeMs: number = DEFAULT_MAX_PRICE_AGE_MS,
): TriggerDecision {
  if (
    position.state !== PositionState.WATCHING &&
    position.state !== PositionState.PARTIALLY_EXITED &&
    position.state !== PositionState.ENTRY_PARTIAL
  ) {
    return { shouldExit: false, ruleVersion: rules.version, details: `Position state is ${position.state}` };
  }

  if (position.latchedExitReason) {
    return { shouldExit: false, ruleVersion: rules.version, details: `Already latched: ${position.latchedExitReason}` };
  }

  if (!rules.autoExitEnabled) {
    return { shouldExit: false, ruleVersion: rules.version, details: 'Auto-exit disabled for this position' };
  }

  // Priority #1: METAR Intraday Elimination Auto-Stop
  if (rules.metarAutoStop && position.side.toUpperCase() === 'YES' && snapshot.intradayEliminated) {
    const bid = snapshot.bestBid && snapshot.bestBid > 0 ? snapshot.bestBid : 0.001;
    return {
      shouldExit: true,
      reason: TriggerReason.METAR_ELIMINATED,
      observedBestBid: bid,
      triggerPrice: bid,
      ruleVersion: rules.version,
      details: 'دمای واقعی فرودگاه (METAR) از سقف باکت عبور کرد (احتمال برد ۰٪) — خروج اضطراری فعال شد',
    };
  }

  if (health !== SystemHealth.HEALTHY) {
    return { shouldExit: false, ruleVersion: rules.version, details: `System health is ${health}` };
  }

  const ts = snapshot.timestampMs ?? nowMs;
  if (nowMs - ts > maxPriceAgeMs) {
    return { shouldExit: false, ruleVersion: rules.version, details: 'Market snapshot is stale' };
  }

  const bestBid = snapshot.bestBid;
  if (bestBid == null || bestBid <= 0) {
    return { shouldExit: false, ruleVersion: rules.version, details: 'No valid best_bid in orderbook' };
  }

  if (rules.peakBid == null || bestBid > rules.peakBid) {
    rules.peakBid = bestBid;
  }

  // Priority #2: 99.5c Auto-Sell
  if (rules.autoSell99c && bestBid >= 0.995) {
    return {
      shouldExit: true,
      reason: TriggerReason.AUTO_SELL_99C,
      observedBestBid: bestBid,
      triggerPrice: 0.995,
      ruleVersion: rules.version,
      details: `Best bid (${bestBid}) reached >= 99.5c auto-settlement lock`,
    };
  }

  // Priority #3: Take-Profit (TP)
  if (rules.tpEnabled && rules.tpPrice != null && bestBid >= rules.tpPrice) {
    return {
      shouldExit: true,
      reason: TriggerReason.TAKE_PROFIT,
      observedBestBid: bestBid,
      triggerPrice: rules.tpPrice,
      ruleVersion: rules.version,
      details: `سیو سود (TP) فعال شد: Best Bid (${bestBid}) >= TP (${rules.tpPrice})`,
    };
  }

  // Liquidity Vacuum Guard check for protective exits (Ratchet, Trailing, SL):
  // Prevents dumping via MARKETABLE_FAK into a temporary empty bid book (e.g., Istanbul Nov 25: Mid 64.5c vs Bid 40c).
  const derivedMid =
    snapshot.midPrice != null && snapshot.midPrice > 0
      ? snapshot.midPrice
      : snapshot.bestAsk != null && snapshot.bestAsk > bestBid
        ? (bestBid + snapshot.bestAsk) / 2
        : null;
  const vacuumEnabled = rules.liquidityVacuumGuardEnabled !== false;
  const vacuumMaxGap = rules.liquidityVacuumMaxGap ?? 0.08;
  const midToBidGap = derivedMid != null ? Number((derivedMid - bestBid).toFixed(4)) : 0;
  const isLiquidityVacuum = Boolean(
    vacuumEnabled &&
      rules.exitPolicy !== ExitPolicy.STRICT_LIMIT &&
      derivedMid != null &&
      midToBidGap >= vacuumMaxGap,
  );
  const vacuumHoldDecision = (blockedReason: TriggerReason, triggerPx: number, labelFa: string): TriggerDecision => ({
    shouldExit: false,
    reason: blockedReason,
    observedBestBid: bestBid,
    triggerPrice: triggerPx,
    liquidityVacuumBlocked: true,
    ruleVersion: rules.version,
    details:
      `🛡️ گارد خلاء نقدینگی فعال شد (${labelFa} متوقف ماند): شکاف Mid (${(derivedMid! * 100).toFixed(1)}¢) تا Best Bid (${(bestBid * 100).toFixed(1)}¢) معادل ${(midToBidGap * 100).toFixed(1)}¢ است — از فروش کورکورانه در اوردربوک خالی جلوگیری شد (توصیه: STRICT_LIMIT).`,
  });

  // Priority #4: Profit Ratchet & Break-Even Shield
  if (rules.profitRatchetEnabled && rules.peakBid != null && rules.peakBid > position.entryPrice) {
    const { floorPrice, stageLabel } = computeProfitRatchetFloor(
      position.entryPrice,
      rules.peakBid,
      rules.tpEnabled ? rules.tpPrice : null,
      rules.breakEvenTriggerPct,
      position.tickSize,
    );
    if (floorPrice != null && bestBid <= floorPrice) {
      if (isLiquidityVacuum) {
        return vacuumHoldDecision(TriggerReason.PROFIT_RATCHET, floorPrice, 'قفل سود پلکانی');
      }
      return {
        shouldExit: true,
        reason: TriggerReason.PROFIT_RATCHET,
        observedBestBid: bestBid,
        triggerPrice: floorPrice,
        ruleVersion: rules.version,
        details: `قفل سود پلکانی (${stageLabel}) فعال شد: Best Bid (${bestBid}) <= کف سود قفل‌شده (${floorPrice}) پس از قلهٔ ${rules.peakBid}`,
      };
    }
  }

  // Priority #5: Adaptive Profit-Activated Trailing Stop
  if (
    rules.trailingStopEnabled &&
    rules.peakBid != null &&
    rules.peakBid > position.entryPrice &&
    rules.trailingOffsetPct > 0
  ) {
    const peakGainPct = ((rules.peakBid - position.entryPrice) / position.entryPrice) * 100;
    if (peakGainPct + 1e-6 >= rules.trailingActivationPct) {
      const effOffset = peakGainPct + 1e-6 >= 45.0 ? Math.min(rules.trailingOffsetPct, 6.0) : rules.trailingOffsetPct;
      const trailFactor = 1 - effOffset / 100;
      const trailingStopPrice = roundToTick(rules.peakBid * trailFactor, position.tickSize, 'down');
      if (bestBid <= trailingStopPrice) {
        if (isLiquidityVacuum) {
          return vacuumHoldDecision(TriggerReason.TRAILING_STOP, trailingStopPrice, 'حد ضرر متحرک');
        }
        return {
          shouldExit: true,
          reason: TriggerReason.TRAILING_STOP,
          observedBestBid: bestBid,
          triggerPrice: trailingStopPrice,
          ruleVersion: rules.version,
          details: `حد ضرر متحرک (Trailing Stop) فعال شد: Best Bid (${bestBid}) <= ${trailingStopPrice} (قله: ${rules.peakBid})`,
        };
      }
    }
  }

  // Priority #6: Anti-Whipsaw Stop-Loss (SL)
  if (rules.slEnabled && rules.slPrice != null) {
    if (bestBid <= rules.slPrice) {
      rules.slBreachCount = (rules.slBreachCount || 0) + 1;
      const emergencyCrashFloor = rules.slPrice * 0.6;
      const isCatastrophicDrop = bestBid <= emergencyCrashFloor;

      let modelStillStrong = false;
      if (rules.slConfirmWithModel && snapshot.modelFairPrice != null) {
        if (
          snapshot.modelFairPrice >= position.entryPrice * 0.95 &&
          snapshot.modelFairPrice >= rules.slPrice * 1.3
        ) {
          modelStillStrong = true;
        }
      }

      let requiredTicks = Math.max(1, Math.floor(rules.slConfirmTicks || 1));
      if (modelStillStrong && requiredTicks < 2) {
        requiredTicks = 2;
      }

      if (!isCatastrophicDrop && rules.slBreachCount < requiredTicks) {
        let guardNote =
          `فیلتر ضد نوسان کاذب فعال شد (برخورد ${rules.slBreachCount} از ${requiredTicks}) — ` +
          `قیمت Bid (${bestBid}) به زیر SL (${rules.slPrice}) رفت اما از فروش هیجانی در کف جلوگیری شد`;
        if (modelStillStrong) {
          guardNote += ` چون ارزش منصفانه مدل (${snapshot.modelFairPrice}) همچنان قوی و بالای قیمت ورود است.`;
        }
        return {
          shouldExit: false,
          observedBestBid: bestBid,
          triggerPrice: rules.slPrice,
          ruleVersion: rules.version,
          details: guardNote,
        };
      }

      if (isLiquidityVacuum && !isCatastrophicDrop) {
        return vacuumHoldDecision(TriggerReason.STOP_LOSS, rules.slPrice, 'حد ضرر SL');
      }

      return {
        shouldExit: true,
        reason: TriggerReason.STOP_LOSS,
        observedBestBid: bestBid,
        triggerPrice: rules.slPrice,
        ruleVersion: rules.version,
        details: `حد ضرر (SL) پس از تایید پایداری فعال شد: Best Bid (${bestBid}) <= SL (${rules.slPrice})`,
      };
    }
    rules.slBreachCount = 0;
  }

  return {
    shouldExit: false,
    observedBestBid: bestBid,
    ruleVersion: rules.version,
    details: 'No trigger hit',
  };
}

export function buildIdempotencyKey(positionId: string, ruleVersion: number, reason: string): string {
  return crypto.createHash('sha256').update(`${positionId}:v${ruleVersion}:${reason}`).digest('hex').slice(0, 32);
}

export function buildExitPlan(
  position: PositionRecord,
  rules: ExitRuleConfig,
  decision: TriggerDecision,
): ExecutionPlan {
  const bestBid = decision.observedBestBid ?? 0.001;
  const triggerPrice = decision.triggerPrice ?? bestBid;
  const tick = position.tickSize > 0 ? position.tickSize : 0.01;
  const reason = decision.reason ?? TriggerReason.MANUAL_FORCE_EXIT;
  const idemKey = buildIdempotencyKey(position.positionId, rules.version, reason);
  const slipFraction = rules.maxSlippagePct / 100;

  const rawFloor =
    reason === TriggerReason.TAKE_PROFIT
      ? Math.min(bestBid, triggerPrice) * (1 - slipFraction)
      : bestBid * (1 - slipFraction);

  const worstAcceptable = roundToTick(Math.max(tick, rawFloor), tick, 'down');

  if (bestBid < worstAcceptable) {
    return {
      positionId: position.positionId,
      tokenId: position.tokenId,
      reason,
      quantity: position.quantityShares,
      observedBestBid: bestBid,
      triggerPrice,
      worstAcceptablePrice: worstAcceptable,
      selectedOrderPrice: worstAcceptable,
      tickSize: tick,
      orderType: 'FAK',
      idempotencyKey: idemKey,
      allowed: false,
      blockReason: `Best bid (${bestBid}) is below slippage floor (${worstAcceptable})`,
    };
  }

  let orderType: 'FAK' | 'FOK' | 'GTC' = 'FAK';
  let selectedPrice = worstAcceptable;
  if (rules.exitPolicy === ExitPolicy.STRICT_LIMIT) {
    orderType = 'GTC';
    selectedPrice = roundToTick(bestBid, tick, 'down');
  } else if (rules.exitPolicy === ExitPolicy.MARKETABLE_FOK) {
    orderType = 'FOK';
    selectedPrice = worstAcceptable;
  }

  return {
    positionId: position.positionId,
    tokenId: position.tokenId,
    reason,
    quantity: position.quantityShares,
    observedBestBid: bestBid,
    triggerPrice,
    worstAcceptablePrice: worstAcceptable,
    selectedOrderPrice: selectedPrice,
    tickSize: tick,
    orderType,
    idempotencyKey: idemKey,
    allowed: true,
  };
}

export function simulateSell(
  plan: ExecutionPlan,
  snapshot: MarketSnapshot,
  mode: ExecutionMode,
): ExecutionResult {
  if (!plan.allowed) {
    return {
      ok: false,
      mode,
      orderId: null,
      status: 'BLOCKED',
      filledShares: 0,
      remainingShares: plan.quantity,
      avgFillPrice: null,
      message: plan.blockReason || 'Blocked by execution planner',
    };
  }

  let bids = snapshot.bids || [];
  if (bids.length === 0 && snapshot.bestBid && snapshot.bestBid > 0) {
    bids = [{ price: snapshot.bestBid, size: plan.quantity * 2 }];
  }

  const eligibleBids = bids
    .filter((b) => b.price >= plan.selectedOrderPrice && b.size > 0)
    .sort((a, b) => b.price - a.price);

  if (eligibleBids.length === 0) {
    return {
      ok: false,
      mode,
      orderId: `sim_${Date.now()}`,
      status: 'REJECTED',
      filledShares: 0,
      remainingShares: plan.quantity,
      avgFillPrice: null,
      message: `هیچ خریداری در قیمت بالای کف مجاز (${plan.selectedOrderPrice}) یافت نشد.`,
    };
  }

  const totalAvailable = eligibleBids.reduce((acc, b) => acc + b.size, 0);
  if (plan.orderType === 'FOK' && totalAvailable < plan.quantity) {
    return {
      ok: false,
      mode,
      orderId: `sim_fok_${Date.now()}`,
      status: 'REJECTED',
      filledShares: 0,
      remainingShares: plan.quantity,
      avgFillPrice: null,
      message: `FOK rejected: available depth (${totalAvailable}) < requested (${plan.quantity})`,
    };
  }

  let remaining = plan.quantity;
  let filled = 0;
  let notional = 0;
  for (const lvl of eligibleBids) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, lvl.size);
    filled += take;
    notional += take * lvl.price;
    remaining -= take;
  }

  const avgPx = filled > 0 ? roundToTick(notional / filled, plan.tickSize, 'down') : null;
  const status = remaining <= 1e-6 ? 'FILLED' : 'PARTIAL';
  const prefix = mode === ExecutionMode.PAPER ? 'paper' : 'shadow';

  return {
    ok: true,
    mode,
    orderId: `${prefix}_${Date.now()}`,
    status,
    filledShares: Number(filled.toFixed(4)),
    remainingShares: Number(Math.max(0, remaining).toFixed(4)),
    avgFillPrice: avgPx,
    message: `[${mode}] Executed ${filled.toFixed(2)}/${plan.quantity.toFixed(2)} shares @ avg ${avgPx}`,
  };
}

export function sanitizeSensitiveText(text: string): string {
  if (!text) return '';
  return String(text)
    .replace(/((?:https?|socks5h?):\/\/)([^:/@\s]+):([^@\s]+)@/g, '$1***:***@')
    .replace(/(?:0x)?[a-fA-F0-9]{64}/g, '0x***REDACTED_KEY***');
}

export function getAccountStatus(): Record<string, unknown> {
  const pk = (process.env.POLY_PRIVATE_KEY || process.env.POLYMARKET_PRIVATE_KEY || '').trim();
  const funder = (process.env.POLY_FUNDER_ADDRESS || process.env.POLYMARKET_FUNDER_ADDRESS || '').trim();
  const proxyUrl = (process.env.POLY_PROXY_URL || process.env.POLYMARKET_PROXY_URL || '').trim();
  const sigEnv = process.env.POLY_SIGNATURE_TYPE ?? process.env.POLYMARKET_SIGNATURE_TYPE;
  const signatureType = Number(sigEnv ?? (funder ? '2' : '0'));
  const chainId = Number(process.env.POLY_CHAIN_ID || '137');

  const hasPk = pk.length >= 64;
  const hasFunder = funder.startsWith('0x');
  const hasProxy = Boolean(proxyUrl);
  const sigLabel =
    signatureType === 2
      ? 'MetaMask Gnosis Safe Proxy (Type 2)'
      : signatureType === 0
        ? 'MetaMask Direct EOA (Type 0)'
        : 'Magic/Email Proxy (Type 1)';

  const maskedFunder =
    funder.length >= 12 ? `${funder.slice(0, 6)}...${funder.slice(-4)}` : funder || 'تنظیم نشده (در فایل .env سرور قرار می‌گیرد)';

  return {
    live_ready: false,
    has_private_key: hasPk,
    has_funder_address: hasFunder,
    has_proxy: hasProxy,
    funder_preview: maskedFunder,
    signature_type: signatureType,
    signature_label: sigLabel,
    chain_id: chainId,
    recommended_mode: 'SHADOW',
    status_text:
      '🛡️ حالت ایمن SHADOW / PAPER فعال است (پایش و شبیه‌سازی زنده روی اوردربوک پلی‌مارکت بدون کسر پول)',
  };
}
