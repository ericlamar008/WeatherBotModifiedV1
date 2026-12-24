import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EntryOrderType,
  ExecutionMode,
  ExitPolicy,
  PositionState,
  SystemHealth,
  TriggerReason,
  buildExitPlan,
  computeProfitRatchetFloor,
  computeSmartAutopilotParams,
  evaluatePendingEntry,
  evaluateTrigger,
  roundToTick,
  sanitizeSensitiveText,
  simulateSell,
  validateExitRules,
  type ExitRuleConfig,
  type MarketSnapshot,
  type PositionRecord,
} from './autoExitEngine';
import {
  buildCityFormProfiles,
  calcCentConsistentPct,
  computeDebiasedBmaForecast,
  enrichMarketWithSmartGate,
  isExactBucketHit,
  isWithinOneBucketHit,
  labelForRange,
  parseCsvLine,
  studentTCdf5,
  type MarketRecord,
} from './calibrationEngine';
import {
  computeIntradayMetarNowcast,
  computeRobustConsensus,
  getMetarIcaoStation,
  resolveEffectiveCalibrationBias,
  selectRegionalNwpModels,
} from './intradayNowcast';
import {
  computeOrderbookMetrics,
  isValidClobTokenId,
} from './clobOrderbookService';
import {
  DEFAULT_SIGNAL_GUARD_CONFIG,
  computeHistoricalGateBacktest,
  evaluateBucketSignalHealth,
  evaluateDiurnalMetarFeasibility,
} from './signalQualityEngine';

function makePosition(overrides: Partial<PositionRecord> = {}): PositionRecord {
  return {
    positionId: 'ankara:2026-11-29:1001',
    city: 'ankara',
    cityName: 'آنکارا',
    date: '2026-11-29',
    marketId: '1001',
    tokenId: 'tok_1001',
    side: 'YES',
    marketType: 'max',
    bucketLabel: '10C',
    entryPrice: 0.25,
    quantityShares: 60,
    usdcAmount: 15,
    tickSize: 0.01,
    executionMode: ExecutionMode.SHADOW,
    entryOrderType: EntryOrderType.IMMEDIATE_MARKETABLE,
    smartAutopilot: true,
    state: PositionState.WATCHING,
    ...overrides,
  };
}

function makeRules(overrides: Partial<ExitRuleConfig> = {}): ExitRuleConfig {
  return {
    positionId: 'ankara:2026-11-29:1001',
    autoExitEnabled: true,
    tpEnabled: true,
    tpPrice: 0.42,
    slEnabled: true,
    slPrice: 0.17,
    trailingStopEnabled: true,
    trailingOffsetPct: 8,
    trailingActivationPct: 18,
    profitRatchetEnabled: true,
    breakEvenTriggerPct: 15,
    slConfirmWithModel: true,
    slConfirmTicks: 2,
    slBreachCount: 0,
    peakBid: 0.25,
    metarAutoStop: true,
    autoSell99c: true,
    exitPolicy: ExitPolicy.MARKETABLE_FAK,
    maxSlippagePct: 2,
    version: 1,
    ...overrides,
  };
}

describe('autoExitEngine', () => {
  it('computes Smart Auto-Pilot parameters for IMMEDIATE and CONDITIONAL_LIMIT_GTC', () => {
    const imm = computeSmartAutopilotParams(0.25, 0.24, 0.45, 0.38, 0.25, EntryOrderType.IMMEDIATE_MARKETABLE);
    assert.equal(imm.entryPrice, 0.25);
    assert.equal(imm.limitBuyPrice, null);
    assert.ok(imm.tpPrice > imm.entryPrice && imm.tpPrice >= 0.44);
    assert.ok(imm.slPrice > 0 && imm.slPrice < imm.entryPrice);
    assert.equal(validateExitRules(imm.entryPrice, true, imm.tpPrice, true, imm.slPrice).valid, true);

    const gtc = computeSmartAutopilotParams(0.3, 0.28, 0.45, 0.38, 0.2, EntryOrderType.CONDITIONAL_LIMIT_GTC);
    assert.ok(gtc.limitBuyPrice !== null && gtc.limitBuyPrice < 0.3);
    assert.equal(gtc.entryPrice, gtc.limitBuyPrice);
    assert.equal(validateExitRules(gtc.entryPrice, true, gtc.tpPrice, true, gtc.slPrice).valid, true);
  });

  it('validates exit rule invariants (0 < SL < Entry < TP < 1)', () => {
    assert.equal(validateExitRules(0.25, true, 0.4, true, 0.18).valid, true);
    assert.equal(validateExitRules(0.25, true, 0.25, true, 0.18).valid, false);
    assert.equal(validateExitRules(0.25, true, 0.4, true, 0.25).valid, false);
    assert.equal(validateExitRules(0.25, true, 1.0, true, 0.18).valid, false);
    assert.equal(validateExitRules(0.0, true, 0.4, true, 0.18).valid, false);
  });

  it('computes Profit Ratchet floors across stages and near-TP protection', () => {
    assert.equal(computeProfitRatchetFloor(0.25, 0.27, 0.45).floorPrice, null);

    const stage1 = computeProfitRatchetFloor(0.25, 0.29, 0.55); // +16%
    assert.ok(stage1.floorPrice !== null && stage1.floorPrice >= 0.26);

    const stage4 = computeProfitRatchetFloor(0.25, 0.42, 0.65); // +68%
    assert.ok(stage4.floorPrice !== null && stage4.floorPrice >= 0.35);

    const nearTp = computeProfitRatchetFloor(0.25, 0.31, 0.32); // 85.7% of target span -> raises floor above stage 1
    assert.ok(nearTp.floorPrice !== null && nearTp.floorPrice >= 0.29 && nearTp.stageLabel?.includes('TP'));
  });

  it('evaluates trigger priority: METAR > 99.5c > TP > Ratchet > Trailing > Anti-Whipsaw SL', () => {
    const now = Date.now();
    const pos = makePosition();

    // Priority 1: METAR elimination fires immediately even with low bid
    const metarRules = makeRules();
    const metarDec = evaluateTrigger(
      pos,
      metarRules,
      { tokenId: pos.tokenId, bestBid: 0.05, bestAsk: 0.06, timestampMs: now, intradayEliminated: true },
      SystemHealth.HEALTHY,
      now,
    );
    assert.equal(metarDec.shouldExit, true);
    assert.equal(metarDec.reason, TriggerReason.METAR_ELIMINATED);

    // Priority 2: 99.5c auto-sell beats TP
    const auto99Dec = evaluateTrigger(
      pos,
      makeRules(),
      { tokenId: pos.tokenId, bestBid: 0.996, bestAsk: 0.999, timestampMs: now },
      SystemHealth.HEALTHY,
      now,
    );
    assert.equal(auto99Dec.shouldExit, true);
    assert.equal(auto99Dec.reason, TriggerReason.AUTO_SELL_99C);

    // Priority 3: Take-Profit
    const tpDec = evaluateTrigger(
      pos,
      makeRules(),
      { tokenId: pos.tokenId, bestBid: 0.43, bestAsk: 0.44, timestampMs: now },
      SystemHealth.HEALTHY,
      now,
    );
    assert.equal(tpDec.shouldExit, true);
    assert.equal(tpDec.reason, TriggerReason.TAKE_PROFIT);

    // Priority 4: Profit Ratchet after reaching peak
    const ratchetRules = makeRules({ peakBid: 0.36 }); // +44% -> stage 3 floor ~0.31
    const ratchetDec = evaluateTrigger(
      pos,
      ratchetRules,
      { tokenId: pos.tokenId, bestBid: 0.3, bestAsk: 0.31, timestampMs: now },
      SystemHealth.HEALTHY,
      now,
    );
    assert.equal(ratchetDec.shouldExit, true);
    assert.equal(ratchetDec.reason, TriggerReason.PROFIT_RATCHET);

    // Priority 5: Trailing Stop (when profit ratchet disabled)
    const trailRules = makeRules({ profitRatchetEnabled: false, peakBid: 0.35, trailingOffsetPct: 8 });
    const trailDec = evaluateTrigger(
      pos,
      trailRules,
      { tokenId: pos.tokenId, bestBid: 0.31, bestAsk: 0.32, timestampMs: now },
      SystemHealth.HEALTHY,
      now,
    );
    assert.equal(trailDec.shouldExit, true);
    assert.equal(trailDec.reason, TriggerReason.TRAILING_STOP);

    // Priority 6: Anti-whipsaw SL requires 2 consecutive ticks when model is strong
    const slRules = makeRules({ slPrice: 0.17, slConfirmTicks: 2, slBreachCount: 0 });
    const tick1 = evaluateTrigger(
      pos,
      slRules,
      { tokenId: pos.tokenId, bestBid: 0.16, bestAsk: 0.17, timestampMs: now, modelFairPrice: 0.3 },
      SystemHealth.HEALTHY,
      now,
    );
    assert.equal(tick1.shouldExit, false);
    assert.equal(slRules.slBreachCount, 1);

    const tick2 = evaluateTrigger(
      pos,
      slRules,
      { tokenId: pos.tokenId, bestBid: 0.16, bestAsk: 0.17, timestampMs: now, modelFairPrice: 0.3 },
      SystemHealth.HEALTHY,
      now,
    );
    assert.equal(tick2.shouldExit, true);
    assert.equal(tick2.reason, TriggerReason.STOP_LOSS);

    // Catastrophic drop bypasses anti-whipsaw immediately
    const crashRules = makeRules({ slPrice: 0.2, slConfirmTicks: 2, slBreachCount: 0 });
    const crashDec = evaluateTrigger(
      pos,
      crashRules,
      { tokenId: pos.tokenId, bestBid: 0.1, bestAsk: 0.11, timestampMs: now, modelFairPrice: 0.3 },
      SystemHealth.HEALTHY,
      now,
    );
    assert.equal(crashDec.shouldExit, true);
    assert.equal(crashDec.reason, TriggerReason.STOP_LOSS);

    // Stale snapshot guard blocks non-METAR exit
    const staleDec = evaluateTrigger(
      pos,
      makeRules(),
      { tokenId: pos.tokenId, bestBid: 0.5, bestAsk: 0.51, timestampMs: now - 10_000 },
      SystemHealth.HEALTHY,
      now,
      5000,
    );
    assert.equal(staleDec.shouldExit, false);
    assert.match(staleDec.details, /stale/i);
  });

  it('evaluates pending conditional limit entries and METAR cancellation', () => {
    const pos = makePosition({
      entryOrderType: EntryOrderType.CONDITIONAL_LIMIT_GTC,
      limitBuyPrice: 0.22,
      state: PositionState.ENTRY_PENDING,
    });
    const rules = makeRules();

    const metarCancel = evaluatePendingEntry(pos, rules, {
      tokenId: pos.tokenId,
      bestBid: 0.03,
      bestAsk: 0.05,
      intradayEliminated: true,
    });
    assert.equal(metarCancel.action, 'CANCEL_METAR');

    const fill = evaluatePendingEntry(pos, rules, {
      tokenId: pos.tokenId,
      bestBid: 0.2,
      bestAsk: 0.22,
      intradayEliminated: false,
    });
    assert.equal(fill.action, 'FILL_ENTRY');
    assert.equal(fill.fillPrice, 0.22);

    const wait = evaluatePendingEntry(pos, rules, {
      tokenId: pos.tokenId,
      bestBid: 0.24,
      bestAsk: 0.25,
      intradayEliminated: false,
    });
    assert.equal(wait.action, 'NONE');
  });

  it('builds exit plans and simulates FAK/FOK fills with slippage guard', () => {
    const pos = makePosition({ quantityShares: 100 });
    const rules = makeRules({ exitPolicy: ExitPolicy.MARKETABLE_FOK, maxSlippagePct: 2 });
    const decision = {
      shouldExit: true,
      reason: TriggerReason.TAKE_PROFIT,
      observedBestBid: 0.45,
      triggerPrice: 0.42,
      ruleVersion: 1,
      details: 'TP',
    };
    const plan = buildExitPlan(pos, rules, decision);
    assert.equal(plan.allowed, true);
    assert.equal(plan.orderType, 'FOK');

    const thinBook: MarketSnapshot = {
      tokenId: pos.tokenId,
      bestBid: 0.45,
      bestAsk: 0.46,
      bids: [{ price: 0.45, size: 40 }],
    };
    const fokRejected = simulateSell(plan, thinBook, ExecutionMode.SHADOW);
    assert.equal(fokRejected.ok, false);
    assert.equal(fokRejected.status, 'REJECTED');

    const fakPlan = buildExitPlan(pos, makeRules({ exitPolicy: ExitPolicy.MARKETABLE_FAK }), decision);
    const fakPartial = simulateSell(fakPlan, thinBook, ExecutionMode.PAPER);
    assert.equal(fakPartial.ok, true);
    assert.equal(fakPartial.status, 'PARTIAL');
    assert.equal(fakPartial.filledShares, 40);
    assert.equal(fakPartial.remainingShares, 60);
  });

  it('redacts sensitive credentials and proxies and rounds to tick', () => {
    assert.equal(roundToTick(0.257, 0.01, 'down'), 0.25);
    assert.equal(roundToTick(0.251, 0.01, 'up'), 0.26);
    const raw = `https://user:secret@proxy.local 0x${'a'.repeat(64)}`;
    const clean = sanitizeSensitiveText(raw);
    assert.ok(!clean.includes('secret'));
    assert.ok(!clean.includes('aaaa'));
  });
});

describe('calibrationEngine', () => {
  it('computes Student-t CDF (df=5), bucket hit checks, and cent-consistent PnL', () => {
    assert.ok(Math.abs(studentTCdf5(0) - 0.5) < 1e-6);
    assert.ok(studentTCdf5(2.5) > 0.95);
    assert.ok(studentTCdf5(-2.5) < 0.05);

    assert.equal(isExactBucketHit(12.3, 12.1, false), true);
    assert.equal(isExactBucketHit(12.6, 12.1, false), false);
    assert.equal(isExactBucketHit(72.4, 71.5, true), true);
    assert.equal(isWithinOneBucketHit(13.0, 12.0, false), true);

    const pnl = calcCentConsistentPct(0.25, 0.4);
    assert.equal(pnl.entryCents, 25);
    assert.equal(pnl.exitCents, 40);
    assert.equal(pnl.pct, 60);

    assert.equal(labelForRange([-999, 8], '°C'), '≤8°C');
    assert.equal(labelForRange([12, 999], '°C'), '≥12°C');
    assert.equal(labelForRange([10, 10], '°C'), '10°C');
    assert.deepEqual(parseCsvLine('a,"b,c",d'), ['a', 'b,c', 'd']);
  });

  it('enriches markets with Smart Gate and eliminates METAR-crossed buckets with 0.2° safety buffer', () => {
    const baseMarket: MarketRecord = {
      city: 'ankara',
      date: '2026-11-29',
      unit: 'C',
      status: 'open',
      market_type: 'max',
      forecast_mean: 11.2,
      forecast_mean_shadow: 11.0,
      sigma: 1.0,
      observed_intraday_temp: 10.6,
      full_distribution: [
        { market_id: 'm1', range: [-999, 9], yes_price: 0.02 },
        { market_id: 'm2', range: [10, 10], yes_price: 0.08 },
        { market_id: 'm3', range: [11, 11], yes_price: 0.35 },
        { market_id: 'm4', range: [12, 999], yes_price: 0.25 },
      ],
    };

    // At 10.6C: 9C is eliminated, while 10C stays alive thanks to the 0.2° safety buffer (floor(10.6 - 0.2 + 0.5) = 10)
    const borderline = enrichMarketWithSmartGate(baseMarket, null);
    assert.equal(borderline.full_distribution![0].intraday_eliminated, true);
    assert.equal(borderline.full_distribution![1].intraday_eliminated, false);

    // At 10.7C: floor(10.7 - 0.2 + 0.5) = 11 -> both 9C and 10C are cleanly eliminated
    const enriched = enrichMarketWithSmartGate({ ...baseMarket, observed_intraday_temp: 10.7 }, null);
    const dist = enriched.full_distribution!;
    assert.equal(dist[0].intraday_eliminated, true);
    assert.equal(dist[0].smart_model_prob, 0);
    assert.equal(dist[1].intraday_eliminated, true);
    assert.equal(dist[1].smart_model_prob, 0);
    assert.equal(dist[2].intraday_eliminated, false);
    assert.equal(dist[3].intraday_eliminated, false);

    const probSum = dist.reduce((acc, b) => acc + (b.smart_model_prob || 0), 0);
    assert.ok(Math.abs(probSum - 1.0) < 0.01);
    assert.ok(enriched.smart_main_market_id === 'm3' || enriched.smart_main_market_id === 'm4');
  });
});

describe('signalQualityEngine & Liquidity Vacuum Guard', () => {
  it('flags Istanbul Nov 20 forensic scenario as FRAGILE / hardBlocked', () => {
    const istanbulNov20: MarketRecord = {
      city: 'istanbul',
      date: '2026-11-20',
      unit: '°C',
      status: 'open',
      market_type: 'max',
      forecast_mean: 22.15,
      smart_forecast_mean: 22.15,
      sigma: 1.055,
      smart_sigma: 1.055,
      full_distribution: [
        {
          market_id: '7136537',
          range: [21, 21],
          yes_price: 0.36,
          yes_price_10m_change: 0.06,
        },
        {
          market_id: '7136538',
          range: [22, 22],
          yes_price: 0.58,
          best_bid: 0.48,
          best_ask: 0.68,
          bid_ask_spread: 0.2,
          smart_model_prob: 0.45,
          yes_price_10m_change: -0.07,
        },
      ],
    };

    const health = evaluateBucketSignalHealth(
      istanbulNov20,
      istanbulNov20.full_distribution![1],
      null,
      DEFAULT_SIGNAL_GUARD_CONFIG,
      'YES',
    );
    assert.equal(health.tier, 'FRAGILE');
    assert.equal(health.hardBlocked, true);
    assert.ok(health.score < 40);
    assert.equal(health.crossBucketShift, true);
    const codes = new Set(health.flags.map((f) => f.code));
    assert.ok(codes.has('WIDE_SPREAD'));
    assert.ok(codes.has('NEGATIVE_MODEL_EDGE'));
    assert.ok(codes.has('BOUNDARY_FRAGILE'));
    assert.ok(codes.has('CROSS_BUCKET_SHIFT'));
  });

  it('hard-vetoes zero model fair value (0c) as NO_TRADE', () => {
    const mkt: MarketRecord = {
      city: 'chicago',
      date: '2026-11-24',
      unit: '°F',
      status: 'open',
      market_type: 'max',
      smart_forecast_mean: 45.0,
      smart_sigma: 1.5,
      full_distribution: [
        { market_id: 'm0', range: [50, 51], yes_price: 0.59, smart_model_prob: 0.0 },
      ],
    };
    const health = evaluateBucketSignalHealth(mkt, mkt.full_distribution![0], null, DEFAULT_SIGNAL_GUARD_CONFIG, 'YES');
    assert.equal(health.tier, 'NO_TRADE');
    assert.equal(health.hardBlocked, true);
    assert.ok(health.flags.some((f) => f.code === 'ZERO_MODEL_FAIR'));
  });

  it('detects two-sided diurnal METAR heating stall only after midday', () => {
    const mkt: MarketRecord = {
      city: 'istanbul',
      date: '2026-11-20',
      unit: '°C',
      market_type: 'max',
      observed_intraday_temp: 19.0,
      full_distribution: [{ market_id: 'b22', range: [22, 22], yes_price: 0.45, smart_model_prob: 0.5 }],
    };
    const bucket = mkt.full_distribution![0];
    // Morning 09:00 local -> plenty of heating hours left -> NONE
    assert.equal(evaluateDiurnalMetarFeasibility(mkt, bucket, new Date(), 9.0).level, 'NONE');
    // Late afternoon 16:45 local with 2.5C gap remaining -> CRITICAL
    const late = evaluateDiurnalMetarFeasibility(mkt, bucket, new Date(), 16.75);
    assert.equal(late.level, 'CRITICAL');
    assert.ok(late.message && late.message.includes('توقف گرمایش'));
  });

  it('blocks blind Profit Ratchet exit during Liquidity Vacuum (Istanbul Nov 25 scenario) while preserving METAR emergency exit', () => {
    const now = Date.now();
    const pos = makePosition({ entryPrice: 0.52 });
    const rules = makeRules({
      peakBid: 0.7, // +34.6% -> stage 2 floor ~0.58
      tpPrice: 0.85,
      slPrice: 0.35,
      liquidityVacuumGuardEnabled: true,
      liquidityVacuumMaxGap: 0.08,
    });

    // Mid = 0.645, BestBid = 0.40 -> 24.5c vacuum gap -> must NOT panic-dump on ratchet!
    const vacDecision = evaluateTrigger(
      pos,
      rules,
      { tokenId: pos.tokenId, bestBid: 0.4, bestAsk: 0.89, midPrice: 0.645, timestampMs: now },
      SystemHealth.HEALTHY,
      now,
    );
    assert.equal(vacDecision.shouldExit, false);
    assert.equal(vacDecision.liquidityVacuumBlocked, true);
    assert.equal(vacDecision.reason, TriggerReason.PROFIT_RATCHET);

    // Normal liquid drop (Mid = 0.41, BestBid = 0.40 -> 1c gap) -> fires ratchet normally!
    const liquidDecision = evaluateTrigger(
      pos,
      rules,
      { tokenId: pos.tokenId, bestBid: 0.4, bestAsk: 0.42, midPrice: 0.41, timestampMs: now },
      SystemHealth.HEALTHY,
      now,
    );
    assert.equal(liquidDecision.shouldExit, true);
    assert.equal(liquidDecision.reason, TriggerReason.PROFIT_RATCHET);

    // METAR elimination MUST still fire even during a liquidity vacuum
    const metarDecision = evaluateTrigger(
      pos,
      rules,
      { tokenId: pos.tokenId, bestBid: 0.4, bestAsk: 0.89, midPrice: 0.645, timestampMs: now, intradayEliminated: true },
      SystemHealth.HEALTHY,
      now,
    );
    assert.equal(metarDecision.shouldExit, true);
    assert.equal(metarDecision.reason, TriggerReason.METAR_ELIMINATED);
  });

  it('computes L2 CLOB OBI, Top-5 USD depth, Liquidity Pull %, and validates token IDs', () => {
    assert.equal(isValidClobTokenId('1234567890abcdef'), true);
    assert.equal(isValidClobTokenId('../evil?x=1'), false);

    const metrics = computeOrderbookMetrics(
      'tok_test_1',
      {
        bids: [
          { price: '0.40', size: '100' }, // $40
          { price: '0.38', size: '50' }, // $19 -> total $59
        ],
        asks: [
          { price: '0.45', size: '400' }, // $180
          { price: '0.47', size: '200' }, // $94 -> total $274
        ],
      },
      200, // previous top5 bid USD was $200 -> dropped to $59 (~70.5% pull)
      '2026-11-28T12:00:00Z',
    );
    assert.equal(metrics.bestBid, 0.4);
    assert.equal(metrics.bestAsk, 0.45);
    assert.equal(metrics.spread, 0.05);
    assert.equal(metrics.top5BidUsd, 59);
    assert.equal(metrics.top5AskUsd, 274);
    assert.ok(metrics.obi != null && metrics.obi < -0.5);
    assert.ok(metrics.liquidityPullPct != null && metrics.liquidityPullPct > 70);
  });

  it('computes historical backtest summary accurately', () => {
    const bt = computeHistoricalGateBacktest([
      { status: 'closed_auto_tp', entry_price: 0.4, entry_mid: 0.4, entry_bid: 0.39, model_fair_cents: 50, exit_price: 0.6 },
      { status: 'closed_resolved', entry_price: 0.58, entry_mid: 0.58, entry_bid: 0.48, model_fair_cents: 45, exit_price: 0.0 },
      { status: 'closed_auto_trailing', entry_price: 0.52, entry_mid: 0.52, entry_bid: 0.48, model_fair_cents: 49, last_mid: 0.645, exit_price: 0.4 },
    ]);
    assert.equal(bt.sampleSize, 3);
    assert.equal(bt.passed.count, 1);
    assert.equal(bt.blocked.count, 2);
    assert.equal(bt.vacuumExitsCount, 1);
  });
});

describe('Bug-fix regressions (Profit Ratchet & Daily Report)', () => {
  it('Lock #199 regression: respects breakEvenTriggerPct=60% and never triggers early at +25%', () => {
    // Chicago 42-43F: entry=4c, peak=5c (+25%), tp=10c, breakEvenTriggerPct=60%
    const early = computeProfitRatchetFloor(0.04, 0.05, 0.1, 60.0, 0.01);
    assert.equal(early.floorPrice, null);
    assert.equal(early.stageLabel, null);

    // Once peak reaches +60% (6.4c -> 7c), stage 1 activates cleanly
    const armed = computeProfitRatchetFloor(0.04, 0.07, 0.1, 60.0, 0.01);
    assert.ok(armed.floorPrice !== null && armed.floorPrice >= 0.04 && armed.floorPrice < 0.07);
    assert.ok(armed.stageLabel !== null);

    // Verify evaluateTrigger does NOT exit Lock #199 when peak=5c and bid drops back to 4c
    const now = Date.now();
    const pos = makePosition({ entryPrice: 0.04 });
    const rules = makeRules({
      tpPrice: 0.1,
      slPrice: 0.02,
      profitRatchetEnabled: true,
      breakEvenTriggerPct: 60.0,
      trailingStopEnabled: false,
      peakBid: 0.05,
    });
    const dec = evaluateTrigger(
      pos,
      rules,
      { tokenId: pos.tokenId, bestBid: 0.04, bestAsk: 0.05, timestampMs: now },
      SystemHealth.HEALTHY,
      now,
    );
    assert.equal(dec.shouldExit, false);
  });

  it('handles IEEE-754 floating-point boundary precision on Profit Ratchet and Trailing Stop', () => {
    // (0.23 - 0.20) / 0.20 = 0.14999999999999997 in JS float -> must still trigger at 15%
    const exact15 = computeProfitRatchetFloor(0.2, 0.23, 0.45, 15.0, 0.01);
    assert.ok(exact15.floorPrice !== null && exact15.floorPrice >= 0.2, 'exact +15% boundary must arm Stage 1');

    // (0.26 - 0.20) / 0.20 = 0.30000000000000004 -> Stage 2
    const exact30 = computeProfitRatchetFloor(0.2, 0.26, 0.45, 15.0, 0.01);
    assert.ok(exact30.floorPrice !== null && exact30.floorPrice >= 0.22);
  });

  it('includes closed_auto_ratchet in CLOSED_LOCK_STATUSES and scopes Daily Report strictly to target Iran date', async () => {
    const { CLOSED_LOCK_STATUSES } = await import('./calibrationEngine');
    assert.equal(CLOSED_LOCK_STATUSES.has('closed_auto_ratchet'), true);

    const { dataStore } = await import('./dataStore');
    // Future date with zero closed locks must report that exact date with zero trades, NEVER repeat a past date
    const emptyDayReport = dataStore.buildDailyReportText('2029-01-15');
    assert.ok(emptyDayReport.includes('2029-01-15'), 'report must display requested date');
    assert.ok(
      emptyDayReport.includes('هیچ معامله') || emptyDayReport.includes('بسته نشده'),
      'empty day report must explicitly state no trades closed on this date',
    );
    assert.ok(!emptyDayReport.includes('2026-11-25'), 'must never repeat stale past date');
  });
});

describe('Accuracy Upgrade & Intraday METAR Nowcast Engine', () => {
  it('selects per-city Climate DNA vetted NWP models without toxic JMA or MeteoFrance', () => {
    const tlv = selectRegionalNwpModels('tel-aviv').map((m) => m.key);
    assert.ok(tlv.includes('ecmwf') && tlv.includes('icon'));
    assert.ok(!tlv.includes('jma') && !tlv.includes('meteofrance'));

    const kl = selectRegionalNwpModels('kuala-lumpur').map((m) => m.key);
    assert.ok(kl.includes('ecmwf') && kl.includes('icon'));
    assert.ok(!kl.includes('jma') && !kl.includes('meteofrance'));

    const chi = selectRegionalNwpModels('chicago').map((m) => m.key);
    assert.ok(chi.includes('ecmwf') && chi.includes('icon') && chi.includes('hrrr'));

    const mil = selectRegionalNwpModels('milan').map((m) => m.key);
    assert.ok(mil.includes('aifs'), 'hard microclimate cities include shadow ECMWF AIFS in same batch');
  });

  it('maps Hong Kong HKO to VHHH ICAO station for live METAR', () => {
    assert.equal(getMetarIcaoStation('HKO'), 'VHHH');
    assert.equal(getMetarIcaoStation('LLBG'), 'LLBG');
    assert.equal(getMetarIcaoStation('OEJN'), 'OEJN');
    assert.equal(getMetarIcaoStation(''), null);
    assert.equal(getMetarIcaoStation('INVALID_CODE'), null);
  });

  it('prunes GEM on GEM_PRUNED_CITIES max markets and rejects extreme single-model outliers', () => {
    // Tel Aviv max: GEM (29.0) must be excluded before averaging
    const tlv = computeRobustConsensus(
      { ecmwf: 24.0, gfs: 24.4, icon: 24.2, gem: 29.0 },
      'tel-aviv',
      'C',
      false,
    );
    assert.ok(!('gem' in tlv.usedModels));
    assert.ok(tlv.prunedModels.includes('gem:gem_pruned'));
    assert.ok(tlv.mean != null && Math.abs(tlv.mean - 24.2) < 0.05);

    // Chicago max: GEM is kept when reasonable, but a wild outlier (> 2.7F from median) is pruned
    const chi = computeRobustConsensus(
      { ecmwf: 50.0, gfs: 50.4, icon: 50.2, gem: 56.5 },
      'chicago',
      'F',
      false,
    );
    assert.ok(!('gem' in chi.usedModels));
    assert.ok(chi.prunedModels.includes('gem:outlier'));
    assert.ok(chi.mean != null && Math.abs(chi.mean - 50.2) < 0.05);
  });

  it('keeps intraday METAR nowcast strictly NO-OP on D1/D2 and assimilates safely on D0', () => {
    // Future day (D1/D2): strictly NO-OP
    const future = computeIntradayMetarNowcast({
      forecastMean: 25.0,
      baseSigma: 1.0,
      unit: 'C',
      marketType: 'max',
      isLocalToday: false,
      localHourDecimal: 14.0,
      observedIntradayExtreme: 27.0,
      observedLatestTemp: 27.0,
      nwpExpectedCurrentHourTemp: 24.0,
    });
    assert.equal(future.active, false);
    assert.equal(future.adjustedMean, 25.0);
    assert.equal(future.adjustedSigma, 1.0);

    // Local today at 13:00: METAR is +2.0C warmer than NWP expected -> shifts mean up safely (capped <= +1.5C)
    const warmDay = computeIntradayMetarNowcast({
      forecastMean: 25.0,
      baseSigma: 1.0,
      unit: 'C',
      marketType: 'max',
      isLocalToday: true,
      localHourDecimal: 13.0,
      observedIntradayExtreme: 25.5,
      observedLatestTemp: 25.5,
      nwpExpectedCurrentHourTemp: 23.5,
    });
    assert.equal(warmDay.active, true);
    assert.ok(warmDay.adjustedMean > 25.5 && warmDay.adjustedMean <= 26.5);
    assert.ok(warmDay.reason && warmDay.reason.includes('METAR'));

    // Physical monotonicity: observed max (27.2C) already exceeds forecast (25.0C) -> mean >= 27.2C
    const crossed = computeIntradayMetarNowcast({
      forecastMean: 25.0,
      baseSigma: 1.0,
      unit: 'C',
      marketType: 'max',
      isLocalToday: true,
      localHourDecimal: 15.0,
      observedIntradayExtreme: 27.2,
    });
    assert.ok(crossed.adjustedMean >= 27.2);
    assert.ok(crossed.adjustedSigma < 1.0 && crossed.adjustedSigma >= 0.42);

    // Late afternoon (18:00) close to forecast: tightens sigma safely above floor
    const late = computeIntradayMetarNowcast({
      forecastMean: 25.4,
      baseSigma: 0.9,
      unit: 'C',
      marketType: 'max',
      isLocalToday: true,
      localHourDecimal: 18.0,
      observedIntradayExtreme: 25.0,
    });
    assert.ok(late.adjustedMean >= 25.0 && late.adjustedMean < 25.4);
    assert.ok(late.adjustedSigma >= 0.42 && late.adjustedSigma < 0.9);
  });

  it('enforces Do-No-Harm Rescue BMA: rescues weak city when validated, never touches strong city (>=50%)', () => {
    const mkts: MarketRecord[] = [];
    const csvRows: string[][] = [];

    // 1. Weak city (tel-aviv): champion forecast_mean is off by +1.4C (0% hit), while ECMWF has consistent -1.0C bias and 0 variance
    for (let i = 1; i <= 20; i++) {
      const day = `2026-10-${String(i).padStart(2, '0')}`;
      const actual = 24 + (i % 3);
      const ecmwf = actual - 1.0; // constant bias -> perfect after debiasing!
      const gfs = actual + (i % 2 === 0 ? 1.8 : -1.8); // noisy
      const fCal = actual + 1.4; // weak champion (0% exact hit)
      mkts.push({
        city: 'tel-aviv',
        city_name: 'تل‌آویو',
        date: day,
        unit: '°C',
        status: 'resolved',
        market_type: 'max',
        forecast_mean: fCal,
        forecast_mean_shadow: fCal,
        actual_temp: actual,
        model_means_raw: { ecmwf, gfs, gem: actual + 3.0 },
      });
      csvRows.push(['تل‌آویو', day, 'بیشینه', '0', String(fCal), '0.8', String(actual), '1.4', '0']);
    }

    // 2. Strong city (chicago): champion forecast_mean is accurate (100% hit, 0.2F error)
    for (let i = 1; i <= 20; i++) {
      const day = `2026-10-${String(i).padStart(2, '0')}`;
      const actual = 60 + (i % 4);
      const fCal = actual + 0.2; // 100% exact hit
      mkts.push({
        city: 'chicago',
        city_name: 'شیکاگو',
        date: day,
        unit: '°F',
        status: 'resolved',
        market_type: 'max',
        forecast_mean: fCal,
        forecast_mean_shadow: fCal,
        actual_temp: actual,
        model_means_raw: { ecmwf: actual, gfs: actual + 0.1 },
      });
      csvRows.push(['شیکاگو', day, 'بیشینه', '0', String(fCal), '1.0', String(actual), '0.2', '1']);
    }

    const profiles = buildCityFormProfiles(mkts, csvRows, {});
    const tlvProf = profiles.get('tel-aviv|max')!;
    const chiProf = profiles.get('chicago|max')!;

    assert.equal(tlvProf.bma_rescue_active, true, 'weak city with validated BMA gain must activate BMA rescue');
    assert.equal(tlvProf.gate_decision, 'smart_submodel_blend');
    assert.equal(chiProf.bma_rescue_active, false, 'strong city >=50% hit must NEVER be touched by BMA rescue');
    assert.equal(chiProf.gate_decision, 'use_calibrated');

    // Verify debiased BMA forecast corrects Tel Aviv toward actual (~25C) instead of weak champion (26.4C)
    const bmaPred = computeDebiasedBmaForecast(
      { ecmwf: 24.0, gfs: 26.8, gem: 29.0 },
      tlvProf.submodel_biases,
      tlvProf.submodel_weights,
      'tel-aviv',
      'C',
      false,
    );
    assert.ok(bmaPred != null && Math.abs(bmaPred - 25.0) < 0.6, `expected ~25.0, got ${bmaPred}`);

    // Verify enrichMarketWithSmartGate actually applies the BMA rescue blend on open Tel Aviv D1 market
    const openTlv: MarketRecord = {
      city: 'tel-aviv',
      date: '2026-12-05',
      unit: '°C',
      status: 'open',
      market_type: 'max',
      forecast_mean: 26.4,
      forecast_mean_shadow: 26.4,
      sigma: 0.9,
      model_means_raw: { ecmwf: 24.0, gfs: 26.8, gem: 29.0 },
      full_distribution: [
        { market_id: 'b25', range: [25, 25], yes_price: 0.35 },
        { market_id: 'b26', range: [26, 26], yes_price: 0.4 },
      ],
    };
    const enrichedTlv = enrichMarketWithSmartGate(openTlv, tlvProf);
    assert.ok(
      enrichedTlv.smart_forecast_mean != null && enrichedTlv.smart_forecast_mean < 25.8,
      `expected BMA rescue to pull 26.4 down toward 25.0, got ${enrichedTlv.smart_forecast_mean}`,
    );
  });

  it('resolves calibration bias safely: respects revert_to_shadow and shrinks active bias toward base_bias_raw', () => {
    // Chicago revert_to_shadow: uses base_bias_raw (+0.508), NOT overcorrected live bias (+2.424)
    assert.equal(
      resolveEffectiveCalibrationBias({ bias: 2.424, base_bias_raw: 0.508, gate_status: 'revert_to_shadow' }),
      0.508,
    );
    // Active Dallas: blends 50/50 between bias (1.747) and base_bias_raw (0.404) -> 1.076
    assert.equal(
      resolveEffectiveCalibrationBias({ bias: 1.747, base_bias_raw: 0.404, gate_status: 'use_calibrated' }),
      1.076,
    );
    // Unfrozen auto-gated Tel Aviv: preserves validated bias directly
    assert.equal(
      resolveEffectiveCalibrationBias({ bias: 0.21, base_bias_raw: -0.932, source: 'smart_gated_14d_auto' }),
      0.21,
    );
  });
});

describe('GitHub Pages Static Mode & Lock Event Regressions', () => {
  it('parses raw JSON, fenced JSON, and key:value GitHub Issue payloads cleanly', async () => {
    const { parseIssuePayload } = await import('../cli/processLockEvents');

    const raw = parseIssuePayload(
      '{"mode":"create","city":"chicago","date":"2026-12-02","market_id":"7305079|tok_abc","price":0.45,"profit_ratchet_enabled":true,"trailing_stop_enabled":false}',
    );
    assert.equal(raw.city, 'chicago');
    assert.equal(raw.market_id, '7305079|tok_abc');
    assert.equal(raw.price, 0.45);
    assert.equal(raw.trailing_stop_enabled, false);

    const fenced = parseIssuePayload('```json\n{"city":"ankara","date":"2026-12-02","market_id":"999"}\n```');
    assert.equal(fenced.city, 'ankara');
    assert.equal(fenced.market_id, '999');

    const kv = parseIssuePayload('city: istanbul\ndate: 2026-12-02\nmarket_id: 12345\nprice: 0.32\ntrailing_stop_enabled: false');
    assert.equal(kv.city, 'istanbul');
    assert.equal(kv.market_id, '12345');
    assert.equal(kv.price, 0.32);
    assert.equal(kv.trailing_stop_enabled, false);
  });

  it('respects explicit false rule toggles in createLock and handles market_id|tokenId in unlockPosition', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { WeatherDataStore } = await import('./dataStore');

    const locksFile = path.join(process.cwd(), 'data', 'locked_signals.json');
    const backup = fs.existsSync(locksFile) ? fs.readFileSync(locksFile, 'utf-8') : null;

    try {
      const store = new WeatherDataStore();
      store.reload();
      const testMarketId = '__unit_test_999999__';

      const created = store.createLock({
        city: 'chicago',
        date: '2029-12-31',
        market_id: `${testMarketId}|tok_xyz_test`,
        side: 'YES',
        price: 0.45,
        tp_price: 0.6,
        sl_price: 0.35,
        smart_autopilot: true,
        profit_ratchet_enabled: true,
        break_even_trigger_pct: 15,
        sl_confirm_with_model: false,
        trailing_stop_enabled: false,
        force_override: true,
      });
      assert.equal(created.ok, true);
      assert.equal(created.lock?.market_id, testMarketId);
      assert.equal(created.lock?.token_id, 'tok_xyz_test');
      assert.equal(created.lock?.profit_ratchet_enabled, true);
      assert.equal(created.lock?.sl_confirm_with_model, false, 'explicit false sl_confirm_with_model must be respected');
      assert.equal(created.lock?.trailing_stop_enabled, false, 'explicit false trailing_stop_enabled must be respected');

      // Unlocking with legacy market_id|token_id format must succeed
      const unlocked = store.unlockPosition({
        city: 'chicago',
        date: '2029-12-31',
        market_id: `${testMarketId}|tok_xyz_test`,
      });
      assert.equal(unlocked.ok, true);
      assert.equal(unlocked.lock?.status, 'closed_manual');
    } finally {
      if (backup !== null) {
        fs.writeFileSync(locksFile, backup, 'utf-8');
      }
    }
  });

  it('renders GitHub Pages-compatible relative links and static fallbacks without window.open/alert', async () => {
    const { dataStore } = await import('./dataStore');
    const { renderSimpleDashboard, renderStrategyLabPage } = await import('./dashboardRenderer');
    dataStore.reload();

    const simpleHtml = renderSimpleDashboard(dataStore);
    assert.ok(simpleHtml.includes('href="strategy-lab.html"'), 'must use relative strategy-lab.html link');
    assert.ok(simpleHtml.includes('href="lock_history.csv"'), 'must use relative lock_history.csv link');
    assert.ok(simpleHtml.includes('href="accuracy_report.csv"'), 'must use relative accuracy_report.csv link');
    assert.ok(!simpleHtml.includes('href="/strategy-lab.html"'), 'must NOT have root-absolute /strategy-lab.html');
    assert.ok(!simpleHtml.includes('href="/lock_history.csv"'), 'must NOT have root-absolute /lock_history.csv');
    assert.ok(!simpleHtml.includes('href="/data/accuracy_report.csv"'), 'must NOT have root-absolute /data/accuracy_report.csv');
    assert.ok(simpleHtml.includes('function isStaticGitHubPages()'));
    assert.ok(simpleHtml.includes('function safeParseJsonResponse('));
    assert.ok(simpleHtml.includes('function submitOrderViaGitHubIssue('));
    assert.ok(simpleHtml.includes('function quickLockViaGitHubIssue('));
    assert.ok(simpleHtml.includes('function unlockViaGitHubIssue('));
    assert.ok(simpleHtml.includes('function evaluateTickClientSide('));
    assert.ok(simpleHtml.includes('function fetchDirectClobOrderbook('));
    assert.ok(!simpleHtml.includes('window.open('), 'must NOT use window.open');
    assert.ok(!simpleHtml.includes('window.alert('), 'must NOT use window.alert');

    const stratHtml = renderStrategyLabPage(dataStore);
    assert.ok(stratHtml.includes('href="simple.html"'), 'Strategy Lab back link must be relative simple.html');
    assert.ok(!stratHtml.includes('href="/"'), 'Strategy Lab must NOT use root-absolute href="/"');
    assert.ok(simpleHtml.includes('(3h: '), 'Dashboard must label scan deltas as (3h: ...)');
    assert.ok(!simpleHtml.includes('(6h: '), 'Dashboard must NOT retain stale (6h: ...) labels');
  });
});

describe('Forensic Fixes: Local-Date METAR, HKO Protection, Batched Open-Meteo, 3h Deltas & Telegram Links', () => {
  it('filters 36h METAR strictly by city local date, ignores SPECI, and parses RMK T-group tenths', async () => {
    const { aggregateMetarForLocalDate, parseMetarTenthTempC } = await import('./intradayNowcast');

    assert.equal(parseMetarTenthTempC('METAR KDAL 011953Z 18008KT 10SM CLR 22/11 A2998 RMK AO2 T02220111'), 22.2);
    assert.equal(parseMetarTenthTempC('METAR LTFM 020950Z 04012KT 9999 SCT030 M02/M05 RMK T10181050'), -1.8);

    // Dallas KDAL: yesterday Dec 1 hit 22.2°C (72°F), today Dec 2 morning is only 15.6°C (60.1°F)
    const dallasObs = [
      {
        icaoId: 'KDAL',
        temp: 22.2,
        obsTime: Math.floor(Date.parse('2026-12-01T21:53:00Z') / 1000), // 15:53 CST Dec 1 (YESTERDAY!)
        rawOb: 'METAR KDAL 012153Z ... RMK T02220080',
      },
      {
        icaoId: 'KDAL',
        temp: 19.0,
        obsTime: Math.floor(Date.parse('2026-12-02T10:15:00Z') / 1000), // 04:15 CST Dec 2 — SPECI must be ignored!
        rawOb: 'SPECI KDAL 021015Z ...',
        metarType: 'SPECI',
      },
      {
        icaoId: 'KDAL',
        temp: 15,
        obsTime: Math.floor(Date.parse('2026-12-02T14:53:00Z') / 1000), // 08:53 CST Dec 2
        rawOb: 'METAR KDAL 021453Z ... RMK T01560100',
      },
    ];

    const summary = aggregateMetarForLocalDate(dallasObs, 'America/Chicago', '2026-12-02');
    assert.ok(summary != null);
    assert.equal(summary.maxC, 15.6, 'yesterday 22.2C and SPECI 19.0C must NOT pollute Dec 2 max');
    assert.equal(summary.latestC, 15.6);
    assert.equal(summary.count, 1);
  });

  it('never hard-eliminates Hong Kong buckets from proxy VHHH airport METAR readings', () => {
    // Reproduces the exact Hong Kong Dec 1 bug: VHHH hit 27°C while HKO resolved at 25°C
    const hkMarket: MarketRecord = {
      city: 'hong-kong',
      city_name: 'Hong Kong',
      date: '2026-12-01',
      unit: 'C',
      status: 'open',
      market_type: 'max',
      forecast_mean: 25.4,
      forecast_mean_shadow: 25.6,
      sigma: 0.67,
      observed_intraday_temp: 27.0, // legacy proxy VHHH reading without observed_intraday_source: 'hko_official'
      full_distribution: [
        { market_id: 'hk25', range: [25, 25], yes_price: 0.999, model_prob: 0, intraday_eliminated: true },
        { market_id: 'hk26', range: [26, 26], yes_price: 0.001, model_prob: 0, intraday_eliminated: true },
        { market_id: 'hk27', range: [27, 27], yes_price: 0.001, model_prob: 0.84, intraday_eliminated: false },
      ],
    };

    const enriched = enrichMarketWithSmartGate(hkMarket, null);
    const b25 = enriched.full_distribution!.find((b) => b.market_id === 'hk25')!;
    assert.equal(b25.intraday_eliminated, false, 'proxy VHHH reading must NEVER eliminate HKO 25°C bucket');
    assert.ok((b25.smart_model_prob ?? 0) > 0.25, `expected realistic prob for 25°C, got ${b25.smart_model_prob}`);
  });

  it('prevents calibration bias double-counting and enforces realistic sigma floor on narrow calibration entries', async () => {
    const { computeIntradayMetarNowcast } = await import('./intradayNowcast');

    // Dallas: forecastMean 71.7 already includes +1.1°F bias over raw NWP 70.6;
    // METAR is 70.0 when raw NWP hourly is 68.9 -> expected at station is 68.9 + 1.1 = 70.0 -> anomaly is 0.0!
    const noDoubleCount = computeIntradayMetarNowcast({
      forecastMean: 71.7,
      baseSigma: 1.4,
      unit: 'F',
      marketType: 'max',
      isLocalToday: true,
      localHourDecimal: 13.0,
      observedIntradayExtreme: 70.0,
      observedLatestTemp: 70.0,
      nwpExpectedCurrentHourTemp: 68.9,
      appliedCalibrationBias: 1.1,
      metarObsAgeMinutes: 15,
    });
    assert.equal(noDoubleCount.shift, 0, 'station bias already in forecastMean must NOT be double-counted');

    // Stale METAR (> 90 min old) must NOT drive diurnal anomaly shifts
    const staleObs = computeIntradayMetarNowcast({
      forecastMean: 71.7,
      baseSigma: 1.4,
      unit: 'F',
      marketType: 'max',
      isLocalToday: true,
      localHourDecimal: 14.0,
      observedIntradayExtreme: 70.0,
      observedLatestTemp: 74.0,
      nwpExpectedCurrentHourTemp: 68.0,
      appliedCalibrationBias: 0,
      metarObsAgeMinutes: 140,
    });
    assert.equal(staleObs.shift, 0, 'stale METAR (> 90 min) must not inject fake diurnal shift');

    // Istanbul narrow sigma (0.596°C) + model spread must be floored >= 0.85°C so neighboring bucket isn't crushed
    const istMarket: MarketRecord = {
      city: 'istanbul',
      date: '2026-12-09',
      unit: 'C',
      status: 'open',
      market_type: 'max',
      forecast_mean: 7.0,
      forecast_mean_shadow: 6.8,
      sigma: 0.596,
      model_spread: 0.75,
      model_means_raw: { ecmwf: 6.9, gfs: 8.3, icon: 6.8, gem: 6.8, meteofrance: 8.2 },
      full_distribution: [
        { market_id: 'i5', range: [5, 5], yes_price: 0.09 },
        { market_id: 'i6', range: [6, 6], yes_price: 0.58 },
        { market_id: 'i7', range: [7, 7], yes_price: 0.32 },
        { market_id: 'i8', range: [8, 8], yes_price: 0.02 },
      ],
    };
    const enrichedIst = enrichMarketWithSmartGate(istMarket, null);
    assert.ok((enrichedIst.smart_sigma ?? 0) >= 0.9, `expected floored/spread-aware sigma >= 0.9, got ${enrichedIst.smart_sigma}`);
  });

  it('parses single batched Open-Meteo multi-model response cleanly with hourly consensus and shadow exclusion', async () => {
    const { parseOpenMeteoMultiModelResponse, selectRegionalNwpModels, lookupInterpolatedHourlyTemp } = await import(
      './intradayNowcast'
    );
    const models = selectRegionalNwpModels('chicago');
    const parsed = parseOpenMeteoMultiModelResponse(
      {
        daily: {
          time: ['2026-12-02'],
          temperature_2m_max_ecmwf_ifs025: [36.9],
          temperature_2m_min_ecmwf_ifs025: [23.6],
          temperature_2m_max_gfs_seamless: [38.3],
          temperature_2m_min_gfs_seamless: [25.2],
          temperature_2m_max_icon_seamless: [36.8],
          temperature_2m_min_icon_seamless: [24.2],
          temperature_2m_max_gem_seamless: [36.8],
          temperature_2m_min_gem_seamless: [24.4],
          temperature_2m_max_ncep_hrrr_conus: [41.5],
          temperature_2m_min_ncep_hrrr_conus: [26.0],
        },
        hourly: {
          time: ['2026-12-02T12:00', '2026-12-02T13:00'],
          temperature_2m_ecmwf_ifs025: [35.0, 36.0],
          temperature_2m_gfs_seamless: [36.0, 37.0],
          temperature_2m_icon_seamless: [35.2, 36.2],
          temperature_2m_gem_seamless: [35.4, 36.4],
          temperature_2m_ncep_hrrr_conus: [42.0, 43.0], // shadow model must NOT skew hourly consensus
        },
      },
      models,
      ['2026-12-02'],
      'chicago',
    );

    assert.equal(Object.keys(parsed.daily['2026-12-02'].max).length, 5);
    assert.equal(parsed.daily['2026-12-02'].max.hrrr, 41.5);
    assert.equal(parsed.daily['2026-12-02'].max.ecmwf, 36.9);
    // Median of [35.0, 35.2, 35.4, 36.0] = 35.3 (shadow HRRR 42.0 excluded)
    assert.equal(parsed.hourlyByDate['2026-12-02']['2026-12-02T12'], 35.3);
    assert.equal(lookupInterpolatedHourlyTemp(parsed.hourlyByDate['2026-12-02'], '2026-12-02', 12.5), 35.8);
  });

  it('tracks 3h and 10m deltas reliably across 10m refreshes and back-to-back 3h scans', async () => {
    const { computeScanDeltas } = await import('./intradayNowcast');

    // 1. Initial 3h scan at 0.45 market / 0.30 model
    const t0 = computeScanDeltas({
      scanKind: '3h',
      shouldRotateBaseline: true,
      newYesPrice: 0.45,
      newModelProb: 0.3,
      prev: null,
    });
    assert.equal(t0.scan6h_yes_price, 0.45);
    assert.equal(t0.yes_price_6h_change, 0);

    // 2. 10m price refresh moves market from 0.45 -> 0.57 (+12% both 10m and 3h!)
    const t10m = computeScanDeltas({
      scanKind: '10m',
      shouldRotateBaseline: false,
      newYesPrice: 0.57,
      newModelProb: 0.3,
      prev: { ...t0, yes_price: 0.45, model_prob: 0.3 },
    });
    assert.equal(t10m.yes_price_10m_change, 0.12);
    assert.equal(t10m.yes_price_6h_change, 0.12, '10m refresh MUST update 3h price change relative to 3h anchor');
    assert.equal(t10m.scan6h_yes_price, 0.45, '10m refresh must preserve 3h anchor');

    // 3. Next 3h scan (after 3h elapsed, shouldRotateBaseline=true): market is 0.61, model shifted 0.30 -> 0.42
    const t3h = computeScanDeltas({
      scanKind: '3h',
      shouldRotateBaseline: true,
      newYesPrice: 0.61,
      newModelProb: 0.42,
      prev: { ...t10m, yes_price: 0.57, model_prob: 0.3 },
    });
    assert.equal(t3h.yes_price_6h_change, 0.16, '3h price change must measure 0.61 - 0.45 (not 0.61 - 0.57!)');
    assert.equal(t3h.yes_price_10m_change, 0.04, '10m change measures 0.61 - 0.57');
    assert.equal(t3h.model_prob_6h_change, 0.12, '3h model delta must capture +12%');

    // 4. Retry / back-to-back 3h scan 10 minutes later (shouldRotateBaseline=false) MUST NOT wipe 3h deltas to 0!
    const tRetry = computeScanDeltas({
      scanKind: '3h',
      shouldRotateBaseline: false,
      newYesPrice: 0.61,
      newModelProb: 0.42,
      prev: { ...t3h, yes_price: 0.61, model_prob: 0.42 },
    });
    assert.equal(tRetry.yes_price_6h_change, 0.16, 'back-to-back retry must NOT zero out 3h price delta');
    assert.equal(tRetry.model_prob_6h_change, 0.12, 'back-to-back retry must NOT zero out 3h model delta');
  });

  it('formats Telegram lock monitoring messages with clickable city links and concise contextual notes', async () => {
    const { buildLockMonitorTelegramMessage } = await import('./telegramFormatter');

    const msg = buildLockMonitorTelegramMessage({
      now: new Date('2026-12-02T10:00:00Z'),
      activeItems: [
        {
          city: 'istanbul',
          date: '2026-12-02',
          marketType: 'max',
          side: 'YES',
          bucketLabel: '6°C',
          unitSym: '°C',
          entryPrice: 0.4,
          currentPrice: 0.58,
          pct: 45,
          pctInt: 45,
          modelFairPrice: 0.52,
          forecastMean: 6.4,
          observedIntradayTemp: 5.0,
          ratchetFloorPrice: 0.46,
          ratchetPeakPrice: 0.6,
        },
      ],
      closedItems: [
        {
          city: 'hong-kong',
          date: '2026-12-01',
          marketType: 'max',
          side: 'YES',
          bucketLabel: '25°C',
          entryPrice: 0.42,
          exitPrice: 1.0,
          pct: 138.1,
          reasonTag: 'تسویه بازار',
          icon: '🏁',
        },
      ],
    });

    assert.ok(
      msg.includes('<a href="https://polymarket.com/event/highest-temperature-in-istanbul-on-december-2-2026">Istanbul</a>'),
      'Active city name MUST be a clickable Polymarket link',
    );
    assert.ok(
      msg.includes('<a href="https://polymarket.com/event/highest-temperature-in-hong-kong-on-december-1-2026">Hong Kong</a>'),
      'Closed city name MUST be a clickable Polymarket link',
    );
    assert.ok(msg.includes('سپر قفل سود پلکانی فعال است'), 'Must include concise Profit Ratchet note when active');
    assert.ok(msg.includes('پیشنهاد سیو سود'), 'Must include smart fair-value profit-taking note');
    assert.ok(msg.includes('پیش‌بینی مدل: 6.4°C | ثبت‌شدهٔ امروز تا این لحظه: 5.0°C'), 'Must include forecast & METAR context');
  });

  it('uses verified Polymarket resolution stations (Denver KBKF, Milan LIMC) and exact resolve_source parity across all 28 cities', async () => {
    const { LOCATIONS } = await import('./locations');
    assert.equal(Object.keys(LOCATIONS).length, 28);
    assert.equal(LOCATIONS.milan.station, 'LIMC', 'Milan must resolve at Malpensa (LIMC), not Linate (LIML)');
    assert.equal(LOCATIONS.milan.lat, 45.6306);
    assert.equal(LOCATIONS.milan.lon, 8.7281);

    assert.equal(LOCATIONS.denver.station, 'KBKF', 'Denver must resolve at Buckley SFB (KBKF) per verified Polymarket rules');
    assert.equal(LOCATIONS.denver.lat, 39.7017);
    assert.equal(LOCATIONS.denver.lon, -104.7527);

    const counts = { wunderground: 0, noaa: 0, hko: 0 };
    for (const loc of Object.values(LOCATIONS)) {
      if (loc.resolve_source === 'wunderground') counts.wunderground++;
      else if (loc.resolve_source === 'noaa') counts.noaa++;
      else if (loc.resolve_source === 'hko') counts.hko++;
    }
    assert.deepEqual(counts, { wunderground: 23, noaa: 4, hko: 1 });
    assert.equal(LOCATIONS['hong-kong'].resolve_source, 'hko');
    for (const noaaSlug of ['istanbul', 'tel-aviv', 'buenos-aires', 'seattle']) {
      assert.equal(LOCATIONS[noaaSlug].resolve_source, 'noaa');
    }
  });

  it('includes high-resolution US HRRR model and handles D2 nulls plus Polymarket settled temp extraction', async () => {
    const { parseOpenMeteoMultiModelResponse, extractPolymarketSettledTemp } = await import('./intradayNowcast');
    const usModels = selectRegionalNwpModels('dallas');
    assert.ok(
      usModels.some((m) => m.key === 'hrrr' && m.apiModel === 'ncep_hrrr_conus'),
      'US cities must include NCEP HRRR 3km CONUS model',
    );

    const parsed = parseOpenMeteoMultiModelResponse(
      {
        daily: {
          time: ['2026-12-11', '2026-12-12', '2026-12-13'],
          temperature_2m_max_ecmwf_ifs025: [68.0, 73.0, 61.0],
          temperature_2m_max_gfs_seamless: [68.4, 73.5, 62.0],
          temperature_2m_max_icon_seamless: [67.8, 72.9, 61.5],
          temperature_2m_max_gem_seamless: [68.1, 73.2, 61.8],
          temperature_2m_max_ncep_hrrr_conus: [68.2, 73.7, null],
        },
      },
      usModels,
      ['2026-12-11', '2026-12-12', '2026-12-13'],
      'dallas',
    );
    assert.equal(parsed.daily['2026-12-11'].max.hrrr, 68.2);
    assert.equal(parsed.daily['2026-12-12'].max.hrrr, 73.7);
    assert.equal(parsed.daily['2026-12-13'].max.hrrr, undefined, 'D2 null HRRR must be omitted cleanly');

    assert.equal(
      extractPolymarketSettledTemp([
        { range: [15, 15], yesPrice: 0.0 },
        { range: [16, 16], yesPrice: 1.0 },
      ]),
      16.0,
    );
    assert.equal(
      extractPolymarketSettledTemp([
        { range: [68, 69], yesPrice: 0.999 },
        { range: [70, 71], yesPrice: 0.001 },
      ]),
      68.5,
    );
    assert.equal(
      extractPolymarketSettledTemp([{ range: [80, 999], yesPrice: 1.0 }]),
      80.0,
    );
  });

  it('reports manual lock closures once in the next 10-minute Telegram scan and suppresses ancient legacy locks', async () => {
    const { buildLockMonitorTelegramMessage, collectUnnotifiedClosedLocks } = await import('./telegramFormatter');
    const now = new Date('2026-12-11T12:00:00Z');
    const locks = [
      {
        city: 'dallas',
        date: '2026-12-11',
        market_id: 'm1',
        market_type: 'max' as const,
        side: 'YES' as const,
        entry_price: 0.4,
        exit_price: 0.56,
        status: 'closed_manual',
        closed_at: '2026-12-11T11:55:00Z',
        notified_close: false,
      },
      {
        city: 'milan',
        date: '2026-11-20',
        market_id: 'm_old',
        market_type: 'max' as const,
        side: 'YES' as const,
        entry_price: 0.5,
        exit_price: 1.0,
        status: 'closed_resolved',
        closed_at: '2026-11-21T08:00:00Z',
        // legacy lock with undefined notified_close > 24h ago
      },
    ];

    const firstPass = collectUnnotifiedClosedLocks({
      locks,
      now,
      resolveBucketLabel: () => '68-69°F',
    });
    assert.equal(firstPass.length, 1, 'Only the newly manually closed lock should be reported');
    assert.equal(firstPass[0].city, 'dallas');
    assert.equal(firstPass[0].reasonTag, 'خروج دستی');
    assert.equal(firstPass[0].pct, 40);
    assert.equal(locks[0].notified_close, true);
    assert.equal(locks[1].notified_close, true, 'Ancient legacy lock must be silently flagged notified_close=true');

    const msg = buildLockMonitorTelegramMessage({ now, activeItems: [], closedItems: firstPass });
    assert.ok(msg.includes('قفل‌های بسته‌شده از آخرین بررسی'));
    assert.ok(msg.includes('خروج دستی'));
    assert.ok(msg.includes('40¢ → 56¢ (+40.0%)'));

    const secondPass = collectUnnotifiedClosedLocks({
      locks,
      now: new Date('2026-12-11T12:10:00Z'),
      resolveBucketLabel: () => '68-69°F',
    });
    assert.equal(secondPass.length, 0, 'Already-notified manual close must NOT repeat on subsequent scans');
  });

  it('resolves daily report Iran date accurately even when GitHub schedule cron fires delayed past midnight', async () => {
    const { resolveDailyReportDate } = await import('./telegramFormatter');

    // On-time schedule: 2026-12-10 20:17 UTC = 2026-12-10 23:47 Iran -> reports 2026-12-10
    assert.equal(
      resolveDailyReportDate({
        now: new Date('2026-12-10T20:17:00Z'),
        isScheduled: true,
      }),
      '2026-12-10',
    );

    // Delayed GitHub schedule: fired at 2026-12-11 06:46 UTC = 2026-12-11 10:16 Iran -> MUST report yesterday (2026-12-10)
    assert.equal(
      resolveDailyReportDate({
        now: new Date('2026-12-11T06:46:00Z'),
        isScheduled: true,
      }),
      '2026-12-10',
    );

    // Delayed GitHub schedule at 2026-12-11 10:20 UTC = 2026-12-11 13:50 Iran -> MUST still report 2026-12-10
    assert.equal(
      resolveDailyReportDate({
        now: new Date('2026-12-11T10:20:00Z'),
        isScheduled: true,
      }),
      '2026-12-10',
    );

    // Manual override always wins
    assert.equal(
      resolveDailyReportDate({
        now: new Date('2026-12-11T10:20:00Z'),
        explicitDate: '2026-12-05',
        isScheduled: false,
      }),
      '2026-12-05',
    );
  });

  it('restores original Python parity: 10-city GEM pruning, 15-city geo-physical blending, regime drift, dynamic sigma, spread penalty & Polymarket rounding', async () => {
    const { GEM_PRUNED_CITIES } = await import('./locations');
    const {
      computeDynamicSpreadSigma,
      computeEffectiveEntryPrice,
      computeGeoPhysicalBaseMean,
      computeRegimeDriftAdjustment,
      pmRoundWholeDegree,
    } = await import('./intradayNowcast');

    // Full 10-city GEM_PRUNED_CITIES restored
    assert.equal(GEM_PRUNED_CITIES.size, 10);
    for (const c of ['toronto', 'mexico-city', 'seattle', 'buenos-aires', 'kuala-lumpur', 'milan', 'shanghai']) {
      assert.ok(GEM_PRUNED_CITIES.has(c), `${c} must be in GEM_PRUNED_CITIES`);
    }

    // Geo-physical station weighting & gates
    const houston = computeGeoPhysicalBaseMean({ ecmwf: 70, gfs: 75 }, 'houston', 'F', false);
    assert.equal(houston.mean, 74.0, 'Houston must weight 80% GFS + 20% ECMWF');
    assert.equal(houston.useSingleBudget, true);

    const denverColdTrough = computeGeoPhysicalBaseMean({ ecmwf: 40, gfs: 42.5 }, 'denver', 'F', false);
    assert.equal(denverColdTrough.mean, 40.0, 'Denver cold-trough gate must follow ECMWF when GFS - ECMWF >= 1.2F');
    assert.equal(denverColdTrough.overrideBias, -0.5);

    const buePampero = computeGeoPhysicalBaseMean({ ecmwf: 26, gfs: 23 }, 'buenos-aires', 'C', false);
    assert.equal(buePampero.mean, 23.75, 'Buenos Aires Pampero gate must weight 75% GFS when ECMWF - GFS >= 2.0C');
    assert.equal(buePampero.overrideBias, 0.0);

    // Persistent Regime Drift Guard
    assert.equal(computeRegimeDriftAdjustment([0.5, 0.6, 0.7, 0.8]), 0, 'Must not activate with < 6 samples');
    assert.equal(
      computeRegimeDriftAdjustment([0.1, 0.8, 1.0, 1.2, 0.9, 1.1]),
      0.35,
      'Must apply 35% of median of last 5 when >= 4 of last 5 exceed +0.35',
    );

    // Dynamic Spread-Skill Sigma
    assert.ok(computeDynamicSpreadSigma(1.2, 0.3, 'C') < 1.2, 'Tight agreement sharpens sigma');
    assert.ok(computeDynamicSpreadSigma(1.2, 1.8, 'C') > 1.4, 'Wide divergence widens sigma');

    // Bid-Ask Spread Penalty
    const tight = computeEffectiveEntryPrice(0.45, 0.44, 0.46);
    assert.equal(tight.effectivePrice, 0.45, 'Spread <= 3c must not incur penalty');
    const wide = computeEffectiveEntryPrice(0.45, 0.35, 0.45);
    assert.ok((wide.effectivePrice ?? 0) > 0.48, '10c spread must incur realistic entry penalty');

    // Polymarket official half-up rounding
    assert.equal(pmRoundWholeDegree(16.5), 17);
    assert.equal(pmRoundWholeDegree(-8.5), -8);
  });

  it('prevents sigma double-inflation, applies 0.65 belief weight, and uses dynamic rolling 14-day city form window', () => {
    const baseMarket: MarketRecord = {
      city: 'paris',
      date: '2026-12-15',
      unit: 'C',
      status: 'open',
      market_type: 'max',
      forecast_mean: 10.0,
      sigma: 1.2,
      sigma_spread_applied: true,
      model_spread: 1.5,
      full_distribution: [
        { market_id: 'p9', range: [9, 9], yes_price: 0.25 },
        { market_id: 'p10', range: [10, 10], yes_price: 0.4, best_bid: 0.35, best_ask: 0.45 },
        { market_id: 'p11', range: [11, 11], yes_price: 0.25 },
      ],
    };

    const enrichedAlreadyApplied = enrichMarketWithSmartGate(baseMarket, null);
    assert.equal(
      enrichedAlreadyApplied.smart_sigma,
      1.2,
      'Must NOT inflate sigma a second time when sigma_spread_applied is true',
    );

    const enrichedLegacy = enrichMarketWithSmartGate({ ...baseMarket, sigma_spread_applied: false }, null);
    assert.ok(
      (enrichedLegacy.smart_sigma ?? 0) > 1.35,
      'Legacy markets without sigma_spread_applied should still receive spread-aware sigma inflation',
    );

    // Verify 0.65 model / 0.35 market belief weight
    const b10 = enrichedAlreadyApplied.full_distribution![1];
    const expectedBelief = Number((0.65 * (b10.smart_model_prob || 0) + 0.35 * 0.4).toFixed(4));
    assert.equal(b10.smart_belief_prob, expectedBelief, 'smart_belief_prob must use 65/35 model/market blend');

    // Dynamic rolling 14-day form window works in December/2027 without hardcoded Oct 2026 dates
    const csvRows: string[][] = [];
    for (let i = 1; i <= 20; i++) {
      const dateStr = `2027-02-${String(i).padStart(2, '0')}`;
      // First 6 days miss (2C error), last 14 days hit exactly (0.1C error)
      const f = i <= 6 ? 12.0 : 10.1;
      const a = 10.0;
      csvRows.push(['Paris', dateStr, 'بیشینه', '0', String(f), '1.0', String(a), String(Math.abs(a - f)), '0']);
    }
    const profiles = buildCityFormProfiles([], csvRows, {});
    const parisProf = profiles.get('paris|max')!;
    assert.equal(parisProf.recent_n, 14, 'recent window must dynamically take last 14 days');
    assert.equal(parisProf.recent_hit_pct, 100);
    assert.equal(parisProf.old_n, 6, 'older window must contain prior 6 days');
    assert.equal(parisProf.old_hit_pct, 0);
  });

  it('returns smart-enriched open markets from dataStore.getMarketByKey()', async () => {
    const { dataStore } = await import('./dataStore');
    dataStore.reload();
    const openMax = dataStore.getOpenMaxMarkets();
    if (openMax.length > 0) {
      const sample = openMax[0];
      const byKey = dataStore.getMarketByKey(sample.city, sample.date, 'max');
      assert.ok(byKey != null);
      assert.equal(byKey.smart_forecast_mean, sample.smart_forecast_mean);
      assert.ok(
        byKey.full_distribution?.[0]?.smart_model_prob != null,
        'getMarketByKey() must return smart-enriched buckets (not raw un-enriched JSON)',
      );
    }
  });

  it('fixes NO-side fallback pricing, authoritative settlement derivation, and public-repo Issue authorization', async () => {
    const { resolveFallbackSidePrice, deriveSettlementPriceFromActual } = await import('../cli/monitorLocks');
    const { isAuthorizedIssueAuthor, validateLockIdentifiers } = await import('../cli/processLockEvents');

    // NO-side fallback must NEVER invert lock.last_price (already stored in NO coordinates)
    assert.equal(resolveFallbackSidePrice('NO', null, 0.72, 0.65), 0.72);
    assert.equal(resolveFallbackSidePrice('NO', 0.28, 0.72, 0.65), 0.72);
    assert.equal(resolveFallbackSidePrice('YES', null, 0.35, 0.3), 0.35);

    // Authoritative binary settlement from official actual_temp + Polymarket rounding
    assert.equal(deriveSettlementPriceFromActual(16.5, [17, 17], 'YES'), 1.0);
    assert.equal(deriveSettlementPriceFromActual(16.5, [17, 17], 'NO'), 0.0);
    assert.equal(deriveSettlementPriceFromActual(16.4, [17, 17], 'YES'), 0.0);
    assert.equal(deriveSettlementPriceFromActual(16.4, [17, 17], 'NO'), 1.0);

    // Public-repo GitHub Issue security gate
    const repo = 'ericlamar008/WeatherBotModifiedV1';
    assert.equal(isAuthorizedIssueAuthor({ author_association: 'OWNER', user: { login: 'ericlamar008' } }, repo), true);
    assert.equal(isAuthorizedIssueAuthor({ author_association: 'COLLABORATOR', user: { login: 'helper' } }, repo), true);
    assert.equal(isAuthorizedIssueAuthor({ author_association: 'NONE', user: { login: 'stranger' } }, repo), false);
    assert.equal(
      isAuthorizedIssueAuthor({ author_association: 'NONE', user: { login: 'trusted_friend' } }, repo, 'trusted_friend'),
      true,
    );
    assert.equal(
      isAuthorizedIssueAuthor({ author_association: 'OWNER', user: { login: 'ericlamar008' }, pull_request: {} }, repo),
      false,
      'Pull requests must never be processed as lock events',
    );

    // Identifier validation
    assert.equal(validateLockIdentifiers('hong-kong', '2026-12-11', '7305079').valid, true);
    assert.equal(validateLockIdentifiers('../etc', '2026-12-11', '7305079').valid, false);
    assert.equal(validateLockIdentifiers('dallas', '12/11/2026', '7305079').valid, false);
    assert.equal(validateLockIdentifiers('dallas', '2026-12-11', 'bad id!').valid, false);
  });
});

describe('Per-City Climate DNA, Seasonal Regime Reset & Signal Tiering', () => {
  it('defines dedicated Climate DNA profiles for all 28 cities with zero JMA and <= 5 batched models', async () => {
    const { CITY_CLIMATE_DNA, getCityClimateDna } = await import('./cityClimateDna');
    const { LOCATIONS } = await import('./locations');
    const allSlugs = Object.keys(LOCATIONS);
    assert.equal(allSlugs.length, 28);

    for (const slug of allSlugs) {
      const dna = CITY_CLIMATE_DNA[slug];
      assert.ok(dna != null, `Missing CITY_CLIMATE_DNA for ${slug}`);
      assert.ok(dna.nwpModels.length >= 2 && dna.nwpModels.length <= 5, `${slug} must batch 2-5 models`);
      assert.ok(!dna.nwpModels.some((m) => m.key === 'jma'), `${slug} must never include toxic JMA`);
      assert.ok(dna.peakHourLocal >= 12.5 && dna.peakHourLocal <= 16.5, `${slug} peakHourLocal out of range`);
      assert.ok(Object.keys(dna.maxPrior).length >= 1, `${slug} needs maxPrior`);
      assert.ok(Object.keys(dna.minPrior).length >= 1, `${slug} needs minPrior`);
    }

    assert.equal(getCityClimateDna('los-angeles').peakHourLocal, 13.5);
    assert.equal(getCityClimateDna('madrid').peakHourLocal, 15.5);
    assert.ok(getCityClimateDna('milan').shadowModels.includes('aifs'));
    assert.ok(getCityClimateDna('denver').shadowModels.includes('aifs'));
    assert.ok(getCityClimateDna('nyc').shadowModels.includes('hrrr'));
  });

  it('detects and excludes Open-Meteo Archive-tainted records while sparing official HKO & US .5 midpoints', async () => {
    const { isArchiveTaintedRecord } = await import('./cityClimateDna');

    // Explicit archive fallback source -> tainted
    assert.equal(
      isArchiveTaintedRecord({
        city: 'madrid',
        date: '2026-12-12',
        isMin: false,
        actual_temp: 12.0,
        resolution_actual_source: 'open_meteo_archive_fallback',
      }),
      true,
    );

    // Physically impossible MAX (METAR already higher by > 0.5°C) -> tainted
    assert.equal(
      isArchiveTaintedRecord({
        city: 'jeddah',
        date: '2026-12-09',
        isMin: false,
        actual_temp: 28.0,
        observed_intraday_temp: 29.2,
      }),
      true,
    );

    // Nov 28 - Dec 10 arbitrary tenth decimal (ERA5 grid) -> tainted
    assert.equal(
      isArchiveTaintedRecord({
        city: 'seoul',
        date: '2026-12-03',
        isMin: false,
        actual_temp: 10.3,
      }),
      true,
    );

    // Official Hong Kong HKO tenths -> CLEAN
    assert.equal(
      isArchiveTaintedRecord({
        city: 'hong-kong',
        date: '2026-12-03',
        isMin: false,
        actual_temp: 21.4,
      }),
      false,
    );

    // Official Polymarket US 2°F bucket midpoint (.5) -> CLEAN
    assert.equal(
      isArchiveTaintedRecord({
        city: 'chicago',
        date: '2026-12-03',
        isMin: false,
        actual_temp: 32.5,
      }),
      false,
    );
  });

  it('triggers seasonal regime reset on sign-flip, corrects Jeddah cold bias, and promotes shadow models only after >=7 winning clean days', async () => {
    const { computeCityDnaAdaptiveModel } = await import('./cityClimateDna');

    // 1. Seasonal sign-flip reset: 6 older autumn days had -1.5°C bias, last 5 winter days flipped to +1.8°C bias
    const historySignFlip = [
      ...Array.from({ length: 6 }, (_, i) => ({
        date: `2026-11-${String(10 + i).padStart(2, '0')}`,
        actual: 28.5,
        modelsRaw: { ecmwf: 30.0, icon: 30.0, gfs: 30.0 },
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        date: `2026-12-${String(1 + i).padStart(2, '0')}`,
        actual: 31.8,
        modelsRaw: { ecmwf: 30.0, icon: 30.0, gfs: 30.0 },
      })),
    ];

    const jeddahRes = computeCityDnaAdaptiveModel({
      citySlug: 'jeddah',
      unit: 'C',
      isMin: false,
      modelMeansRaw: { ecmwf: 29.0, icon: 29.0, gfs: 29.0, aifs: 30.5 },
      cleanHistory: historySignFlip,
    });
    assert.equal(jeddahRes.regimeResetDetected, true, 'Must detect seasonal sign-flip');
    assert.ok(
      (jeddahRes.forecastMean ?? 0) > 29.5,
      `Must adapt upward for winter warm-actual shift, got ${jeddahRes.forecastMean}`,
    );
    assert.equal(jeddahRes.promotedShadowModels.length, 0, 'AIFS must NOT promote without >=7 clean samples');

    // 2. Los Angeles ignores inland-warm GFS/ICON and unpromoted shadow AIFS, while blending active HRRR + ECMWF (falling back to ECMWF on D2)
    const laRes = computeCityDnaAdaptiveModel({
      citySlug: 'los-angeles',
      unit: 'F',
      isMin: false,
      modelMeansRaw: { ecmwf: 68.0, icon: 74.0, gfs: 75.0, aifs: 68.5, hrrr: 73.0 },
      cleanHistory: [],
    });
    assert.equal('icon' in laRes.usedModels, false, 'LA must exclude inland-warm ICON');
    assert.equal('gfs' in laRes.usedModels, false, 'LA must exclude inland-warm GFS');
    assert.equal('aifs' in laRes.usedModels, false, 'LA must keep unpromoted AIFS in shadow');
    assert.ok(laRes.weights.hrrr > 0 && laRes.weights.ecmwf > 0, 'LA MAX must blend active HRRR + ECMWF');
    const laD2Res = computeCityDnaAdaptiveModel({
      citySlug: 'los-angeles',
      unit: 'F',
      isMin: false,
      modelMeansRaw: { ecmwf: 68.0, icon: 74.0, gfs: 75.0 },
      cleanHistory: [],
    });
    assert.ok(Math.abs((laD2Res.forecastMean ?? 0) - 68.0) < 0.05, 'LA D2 without HRRR must fall back to ECMWF marine layer');

    // 3. Shadow model promotion (HRRR on Dallas after 8 clean days where HRRR beats ECMWF/ICON)
    const dallasHist = Array.from({ length: 8 }, (_, i) => ({
      date: `2026-12-${String(1 + i).padStart(2, '0')}`,
      actual: 60.0,
      modelsRaw: { ecmwf: 58.2, icon: 58.4, gfs: 57.5, hrrr: 59.8 },
    }));
    const dallasRes = computeCityDnaAdaptiveModel({
      citySlug: 'dallas',
      unit: 'F',
      isMin: false,
      modelMeansRaw: { ecmwf: 58.0, icon: 58.0, gfs: 57.5, hrrr: 60.0 },
      cleanHistory: dallasHist,
    });
    assert.ok(dallasRes.promotedShadowModels.includes('hrrr'), 'HRRR should promote after 8 superior clean days');
    assert.ok((dallasRes.weights.hrrr ?? 0) > 0, 'Promoted HRRR must receive positive weight');
  });

  it('uses city-specific peakHourLocal for intraday METAR sigma tightening and evaluates Golden / 2-Bucket / Divergence signal tiers', async () => {
    const { evaluateSignalTiering } = await import('./cityClimateDna');

    // Coastal LA (peakHourLocal = 13.5) tightens earlier than plateau Madrid (peakHourLocal = 15.5) at 15:00 local
    const laTight = computeIntradayMetarNowcast({
      forecastMean: 20.0,
      baseSigma: 1.4,
      observedIntradayExtreme: 19.8,
      observedLatestTemp: 19.5,
      localHourDecimal: 15.0,
      marketType: 'max',
      unit: 'C',
      isLocalToday: true,
      peakHourLocal: 13.5,
    });
    const madridNotYetTight = computeIntradayMetarNowcast({
      forecastMean: 20.0,
      baseSigma: 1.4,
      observedIntradayExtreme: 19.8,
      observedLatestTemp: 19.5,
      localHourDecimal: 15.0,
      marketType: 'max',
      unit: 'C',
      isLocalToday: true,
      peakHourLocal: 15.5,
    });
    assert.ok(
      laTight.adjustedSigma < madridNotYetTight.adjustedSigma,
      `Coastal 13:30 peak (${laTight.adjustedSigma}) should tighten earlier at 15:00 than plateau 15:30 peak (${madridNotYetTight.adjustedSigma})`,
    );

    // Golden signal on D0 with tight spread & center-of-bucket forecast
    const golden = evaluateSignalTiering({
      citySlug: 'london',
      unit: 'C',
      isMin: false,
      horizonDays: 0,
      forecastMean: 12.05,
      modelSpread: 0.25,
      observedIntradayTemp: 11.8,
      isProxyObs: false,
      buckets: [
        { market_id: 'b11', range: [11, 11], yes_price: 0.18, smart_model_prob: 0.2, best_ask: 0.19 },
        { market_id: 'b12', range: [12, 12], yes_price: 0.56, smart_model_prob: 0.62, best_ask: 0.57 },
        { market_id: 'b13', range: [13, 13], yes_price: 0.22, smart_model_prob: 0.18, best_ask: 0.23 },
      ],
      labelForBucket: (b) => `${b.range![0]}°C`,
    });
    assert.equal(golden.tier, 'GOLDEN');
    assert.ok(golden.badgeLabel?.includes('طلایی'));

    // Two-bucket suggestion when forecast sits on .5° knife-edge
    const twoBucket = evaluateSignalTiering({
      citySlug: 'milan',
      unit: 'C',
      isMin: false,
      horizonDays: 0,
      forecastMean: 11.48,
      modelSpread: 0.9,
      observedIntradayTemp: null,
      isProxyObs: false,
      buckets: [
        { market_id: 'm11', range: [11, 11], yes_price: 0.36, smart_model_prob: 0.44, best_ask: 0.37 },
        { market_id: 'm12', range: [12, 12], yes_price: 0.38, smart_model_prob: 0.42, best_ask: 0.39 },
        { market_id: 'm13', range: [13, 13], yes_price: 0.14, smart_model_prob: 0.1, best_ask: 0.15 },
      ],
      labelForBucket: (b) => `${b.range![0]}°C`,
    });
    assert.equal(twoBucket.tier, 'TWO_BUCKET');
    assert.ok(twoBucket.twoBucketSuggestion != null);
    assert.equal(twoBucket.twoBucketSuggestion?.combinedAskCents, 76);

    // Market divergence warning when Polymarket implies >= 1.5°C gap vs model
    const divergent = evaluateSignalTiering({
      citySlug: 'seoul',
      unit: 'C',
      isMin: false,
      horizonDays: 0,
      forecastMean: 8.0,
      modelSpread: 0.3,
      observedIntradayTemp: 10.2,
      isProxyObs: false,
      buckets: [
        { market_id: 's8', range: [8, 8], yes_price: 0.05, smart_model_prob: 0.55, best_ask: 0.06 },
        { market_id: 's10', range: [10, 10], yes_price: 0.75, smart_model_prob: 0.15, best_ask: 0.76 },
        { market_id: 's11', range: [11, 11], yes_price: 0.2, smart_model_prob: 0.05, best_ask: 0.21 },
      ],
      labelForBucket: (b) => `${b.range![0]}°C`,
    });
    assert.ok(divergent.marketDivergenceWarning != null, 'Must flag severe market vs model divergence');
    assert.notEqual(divergent.tier, 'GOLDEN', 'Must suppress Golden badge when severe market divergence exists');
  });

  it('always identifies near-certain 2-bucket pairs and renders Strategy Lab per-city playbooks from real data', async () => {
    const { evaluateSignalTiering } = await import('./cityClimateDna');
    const { buildStrategyLabSummary } = await import('./strategyPlaybookEngine');
    const { dataStore } = await import('./dataStore');
    const { renderSimpleDashboard, renderStrategyLabPage } = await import('./dashboardRenderer');

    // Even in a STANDARD/GOLDEN D0 market, combined >= 80% adjacent top-2 must populate highCertaintyTwoBucket
    const nearCertain = evaluateSignalTiering({
      citySlug: 'seoul',
      unit: 'C',
      isMin: false,
      horizonDays: 1,
      forecastMean: 8.3,
      modelSpread: 0.4,
      observedIntradayTemp: null,
      isProxyObs: false,
      historicalWithin1Pct: 100,
      buckets: [
        { market_id: 'k7', range: [7, 7], yes_price: 0.05, smart_model_prob: 0.08, best_ask: 0.06 },
        { market_id: 'k8', range: [8, 8], yes_price: 0.48, smart_model_prob: 0.54, best_ask: 0.49 },
        { market_id: 'k9', range: [9, 9], yes_price: 0.34, smart_model_prob: 0.36, best_ask: 0.35 },
        { market_id: 'k10', range: [10, 10], yes_price: 0.04, smart_model_prob: 0.02, best_ask: 0.05 },
      ],
      labelForBucket: (b) => `${b.range![0]}°C`,
    });
    assert.ok(nearCertain.highCertaintyTwoBucket != null, 'Must detect 90% adjacent 2-bucket pair');
    assert.equal(nearCertain.highCertaintyTwoBucket?.primaryMarketId, 'k8');
    assert.equal(nearCertain.highCertaintyTwoBucket?.secondaryMarketId, 'k9');
    assert.equal(nearCertain.highCertaintyTwoBucket?.combinedModelProbPct, 90);

    // Real-data Strategy Lab summary & rendered pages
    dataStore.reload();
    const summary = buildStrategyLabSummary({
      profiles: dataStore.getProfiles(),
      historyRows: dataStore.getHistoryRows(),
      openMaxMarkets: dataStore.getOpenMaxMarkets(),
      openMinMarkets: dataStore.getOpenMinMarkets(),
    });
    assert.equal(summary.totalCities, 28, 'Must produce dossiers for all 28 cities');
    for (const d of summary.dossiers) {
      assert.ok(d.playbook.entryRuleFa.length > 20, `${d.slug} needs concrete entry playbook`);
      assert.ok(d.playbook.stationTrapFa.length > 20, `${d.slug} needs station-specific trap note`);
      assert.ok(d.activeWeights.every((w) => w.pct > 0), `${d.slug} must hide 0% banned models`);
    }

    const simpleHtml = renderSimpleDashboard(dataStore);
    assert.ok(simpleHtml.includes('two-bucket-pair-row'), 'Dashboard must highlight near-certain 2-bucket rows');
    assert.ok(simpleHtml.includes('two-bucket-tag'), 'Dashboard must show 2-bucket pair tags');
    const maxSectionHtml = simpleHtml.slice(simpleHtml.indexOf('id="max-section"'), simpleHtml.indexOf('id="daily-section"'));
    assert.ok(maxSectionHtml.includes('<details class="date-block">'), 'Market date cards must render collapsed by default');
    assert.ok(!maxSectionHtml.includes('<details class="date-block" open>'), 'Market date cards must NOT auto-expand when opening a city');

    const labHtml = renderStrategyLabPage(dataStore);
    assert.ok(labHtml.includes('آزمایشگاه استراتژی و کتابچهٔ معامله‌گری شهرها'));
    assert.ok(labHtml.includes('toggleDossier('), 'Strategy Lab must include expandable city playbooks');
    assert.ok(labHtml.includes('setStrategyFilter('), 'Strategy Lab must include interactive strategy filters');
    assert.ok(!labHtml.includes('JMA: 0%'), 'Strategy Lab must NOT show banned 0% JMA clutter');
  });
});







