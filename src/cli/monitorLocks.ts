import fs from 'node:fs';
import path from 'node:path';
import {
  EntryOrderType,
  ExecutionMode,
  ExitPolicy,
  PositionState,
  SystemHealth,
  TriggerReason,
  buildExitPlan,
  computeProfitRatchetFloor,
  evaluatePendingEntry,
  evaluateTrigger,
  simulateSell,
  type ExitRuleConfig,
  type MarketSnapshot,
  type PositionRecord,
} from '../lib/autoExitEngine';
import { calcCentConsistentPct, RESOLVED_LIKE_STATUSES, toCents } from '../lib/calibrationEngine';
import { fetchLiveOrderbookL2 } from '../lib/clobOrderbookService';
import { dataStore, type LockRecord } from '../lib/dataStore';
import { getCityName } from '../lib/locations';
import {
  buildLockMonitorTelegramMessage,
  type ActiveLockTelegramItem,
  type ClosedLockTelegramItem,
} from '../lib/telegramFormatter';

const ROOT_DIR = process.cwd();
const DATA_DIR = path.join(ROOT_DIR, 'data');
const LOCKS_FILE = path.join(DATA_DIR, 'locked_signals.json');
const HISTORY_CSV = path.join(DATA_DIR, 'lock_history.csv');
const STATUS_TXT = path.join(DATA_DIR, 'last_price_status.txt');

function triggerReasonToLockStatus(reason?: TriggerReason): string {
  switch (reason) {
    case TriggerReason.TAKE_PROFIT:
    case TriggerReason.AUTO_SELL_99C:
      return 'closed_auto_tp';
    case TriggerReason.PROFIT_RATCHET:
      return 'closed_auto_ratchet';
    case TriggerReason.TRAILING_STOP:
      return 'closed_auto_trailing';
    case TriggerReason.METAR_ELIMINATED:
      return 'closed_auto_metar';
    case TriggerReason.STOP_LOSS:
      return 'closed_auto_sl';
    default:
      return 'closed_manual';
  }
}

async function main(): Promise<void> {
  dataStore.reload();
  const locks = dataStore.getLocks();
  const guardCfg = dataStore.getSignalGuardConfig();
  const now = new Date();
  const nowIso = now.toISOString();
  const nowMs = now.getTime();

  const openLocks = locks.filter((l) => l.status === 'open');
  const activeItems: ActiveLockTelegramItem[] = [];
  const closedItems: ClosedLockTelegramItem[] = [];

  for (const lock of openLocks) {
    const isMin = lock.market_type === 'min';
    const mtype: 'max' | 'min' = isMin ? 'min' : 'max';
    const mkt = dataStore.getMarketByKey(lock.city, lock.date, mtype);
    const bucket = mkt?.full_distribution?.find((b) => String(b.market_id) === String(lock.market_id)) || null;
    const cityName = getCityName(lock.city);
    const label = dataStore.findBucketLabel(mkt, lock.market_id);
    const unitSym = mkt?.unit === 'F' ? '°F' : mkt?.unit === 'C' ? '°C' : '';
    const side: 'YES' | 'NO' = lock.side === 'NO' ? 'NO' : 'YES';

    const tokenId = String(
      lock.token_id || (side === 'NO' ? bucket?.no_token_id : bucket?.yes_token_id) || '',
    ).trim();

    const fallbackYes = bucket?.yes_price ?? lock.last_price ?? lock.entry_price;
    const fallbackSidePrice = side === 'NO' ? Number((1 - fallbackYes).toFixed(4)) : fallbackYes;

    const ob = tokenId
      ? await fetchLiveOrderbookL2(tokenId, {
          bestBid: side === 'YES' ? (bucket?.best_bid ?? null) : null,
          bestAsk: side === 'YES' ? (bucket?.best_ask ?? null) : null,
          yesPrice: fallbackSidePrice,
        })
      : {
          tokenId: '',
          source: 'market_snapshot_fallback' as const,
          bestBid: fallbackSidePrice,
          bestAsk: fallbackSidePrice,
          midPrice: fallbackSidePrice,
          spread: 0,
          top5BidUsd: null,
          top5AskUsd: null,
          obi: null,
          liquidityPullPct: null,
          fetchedAt: nowIso,
        };

    const bestBid = ob.bestBid ?? ob.midPrice ?? fallbackSidePrice;
    const bestAsk = ob.bestAsk ?? ob.midPrice ?? fallbackSidePrice;
    const midPrice = ob.midPrice ?? bestBid;

    const rawMp = bucket?.smart_model_prob ?? bucket?.model_prob ?? null;
    const modelFairPrice = rawMp != null ? (side === 'NO' ? 1 - Number(rawMp) : Number(rawMp)) : null;
    const intradayEliminated = Boolean(bucket?.intraday_eliminated);
    const forecastMean = mkt?.smart_forecast_mean ?? mkt?.forecast_mean ?? null;
    const observedIntradayTemp = mkt?.observed_intraday_temp ?? null;

    // If underlying market already resolved, settle lock cleanly
    if (mkt?.status && RESOLVED_LIKE_STATUSES.has(mkt.status)) {
      const settlePrice = bestBid >= 0.9 ? 1.0 : bestBid <= 0.1 ? 0.0 : bestBid;
      const { pct } = calcCentConsistentPct(lock.entry_price, settlePrice);
      lock.status = 'closed_resolved';
      lock.position_state = PositionState.CLOSED;
      lock.exit_price = settlePrice;
      lock.last_price = settlePrice;
      lock.last_mid = midPrice;
      lock.outcome_pct = pct ?? 0;
      lock.last_pct = pct ?? 0;
      lock.closed_at = nowIso;
      lock.last_checked_at = nowIso;
      lock.actual_temp = mkt.actual_temp ?? lock.actual_temp ?? null;
      closedItems.push({
        city: lock.city,
        date: lock.date,
        marketType: mtype,
        side,
        bucketLabel: label,
        entryPrice: lock.entry_price,
        exitPrice: settlePrice,
        pct: pct ?? 0,
        reasonTag: 'تسویه بازار',
        icon: '🏁',
      });
      continue;
    }

    const pos: PositionRecord = {
      positionId: `${lock.city}:${lock.date}:${lock.market_id}`,
      city: lock.city,
      cityName,
      date: lock.date,
      marketId: String(lock.market_id),
      tokenId: tokenId || String(lock.market_id),
      side,
      marketType: mtype,
      bucketLabel: label,
      entryPrice: lock.entry_price,
      quantityShares: lock.quantity_shares || 60,
      usdcAmount: lock.usdc_amount || 15,
      tickSize: lock.tick_size || 0.01,
      executionMode: (lock.execution_mode as ExecutionMode) || ExecutionMode.SHADOW,
      entryOrderType: (lock.entry_order_type as EntryOrderType) || EntryOrderType.IMMEDIATE_MARKETABLE,
      smartAutopilot: Boolean(lock.smart_autopilot),
      limitBuyPrice: lock.limit_buy_price ?? null,
      state: (lock.position_state as PositionState) || PositionState.WATCHING,
      latchedExitReason: lock.latched_exit_reason ?? null,
    };

    const rules: ExitRuleConfig = {
      positionId: pos.positionId,
      autoExitEnabled: lock.auto_exit_enabled !== false,
      tpEnabled: lock.tp_enabled !== false,
      tpPrice: lock.tp_price ?? null,
      slEnabled: lock.sl_enabled !== false,
      slPrice: lock.sl_price ?? null,
      trailingStopEnabled: Boolean(lock.trailing_stop_enabled),
      trailingOffsetPct: lock.trailing_offset_pct ?? 8,
      trailingActivationPct: lock.trailing_activation_pct ?? 18,
      profitRatchetEnabled: lock.profit_ratchet_enabled !== false,
      breakEvenTriggerPct: lock.break_even_trigger_pct ?? 15,
      slConfirmWithModel: lock.sl_confirm_with_model !== false,
      slConfirmTicks: lock.sl_confirm_ticks ?? 2,
      slBreachCount: lock.sl_breach_count ?? 0,
      peakBid: lock.peak_bid ?? (pos.state === PositionState.ENTRY_PENDING ? null : lock.entry_price),
      metarAutoStop: lock.metar_auto_stop !== false,
      autoSell99c: lock.auto_sell_99c !== false,
      exitPolicy: (lock.exit_policy as ExitPolicy) || ExitPolicy.MARKETABLE_FAK,
      maxSlippagePct: lock.max_slippage_pct ?? 2,
      liquidityVacuumGuardEnabled: guardCfg.liquidityVacuumGuardEnabled,
      liquidityVacuumMaxGap: guardCfg.liquidityVacuumGapCents / 100,
      version: lock.rule_version || 1,
    };

    const snapshot: MarketSnapshot = {
      tokenId: pos.tokenId,
      bestBid,
      bestAsk,
      midPrice,
      tickSize: pos.tickSize,
      timestampMs: nowMs,
      intradayEliminated,
      modelFairPrice,
    };

    lock.last_price = Number(bestBid.toFixed(4));
    lock.last_mid = Number(midPrice.toFixed(4));
    lock.last_checked_at = nowIso;
    lock.intraday_eliminated = intradayEliminated;
    if (modelFairPrice != null) {
      lock.model_fair_cents = Math.round(modelFairPrice * 100);
    }

    if (pos.state === PositionState.ENTRY_PENDING) {
      const entryDec = evaluatePendingEntry(pos, rules, snapshot);
      if (entryDec.action === 'CANCEL_METAR') {
        lock.status = 'closed_auto_metar';
        lock.position_state = PositionState.ENTRY_CANCELLED;
        lock.closed_at = nowIso;
        lock.close_reason = 'entry_metar_cancelled';
        lock.latched_exit_reason = TriggerReason.ENTRY_METAR_CANCELLED;
        closedItems.push({
          city: lock.city,
          date: lock.date,
          marketType: mtype,
          side,
          bucketLabel: label,
          entryPrice: lock.entry_price,
          exitPrice: null,
          pct: null,
          reasonTag: 'لغو سفارش شرطی (METAR)',
          icon: '🌡️',
        });
        continue;
      }
      if (entryDec.action === 'FILL_ENTRY' && entryDec.fillPrice != null) {
        lock.entry_price = Number(entryDec.fillPrice.toFixed(4));
        lock.position_state = PositionState.WATCHING;
        lock.filled_shares = lock.quantity_shares ?? null;
        lock.peak_bid = Number(bestBid.toFixed(4));
        lock.last_pct = 0;
        activeItems.push({
          city: lock.city,
          date: lock.date,
          marketType: mtype,
          side,
          bucketLabel: label,
          unitSym,
          entryPrice: lock.entry_price,
          currentPrice: bestBid,
          pct: 0,
          pctInt: 0,
          justFilledEntry: true,
          modelFairPrice,
          forecastMean,
          observedIntradayTemp,
        });
        continue;
      }
      activeItems.push({
        city: lock.city,
        date: lock.date,
        marketType: mtype,
        side,
        bucketLabel: label,
        unitSym,
        entryPrice: lock.entry_price,
        currentPrice: bestAsk,
        pct: 0,
        pctInt: 0,
        isPendingEntry: true,
        pendingLimitPrice: lock.limit_buy_price ?? lock.entry_price,
        currentAskPrice: bestAsk,
        modelFairPrice,
        forecastMean,
        observedIntradayTemp,
      });
      continue;
    }

    const { pct, pctInt } = calcCentConsistentPct(lock.entry_price, bestBid);
    lock.last_pct = pct ?? 0;

    const decision = evaluateTrigger(pos, rules, snapshot, SystemHealth.HEALTHY, nowMs);
    lock.sl_breach_count = rules.slBreachCount;
    lock.peak_bid = rules.peakBid;

    if (decision.shouldExit) {
      const plan = buildExitPlan(pos, rules, decision);
      const exec = simulateSell(plan, snapshot, pos.executionMode);
      const fillPrice = exec.avgFillPrice ?? bestBid;
      const exitCalc = calcCentConsistentPct(lock.entry_price, fillPrice);
      lock.status = triggerReasonToLockStatus(decision.reason);
      lock.position_state = PositionState.CLOSED;
      lock.exit_price = Number(fillPrice.toFixed(4));
      lock.outcome_pct = exitCalc.pct ?? 0;
      lock.last_pct = exitCalc.pct ?? 0;
      lock.closed_at = nowIso;
      lock.latched_exit_reason = decision.reason ?? null;
      closedItems.push({
        city: lock.city,
        date: lock.date,
        marketType: mtype,
        side,
        bucketLabel: label,
        entryPrice: lock.entry_price,
        exitPrice: fillPrice,
        pct: exitCalc.pct ?? 0,
        reasonTag: `خروج خودکار (${decision.reason})`,
        icon: '⚡',
      });
      continue;
    }

    const ratchet =
      rules.autoExitEnabled && rules.profitRatchetEnabled && rules.peakBid != null
        ? computeProfitRatchetFloor(
            lock.entry_price,
            rules.peakBid,
            rules.tpEnabled ? rules.tpPrice : null,
            rules.breakEvenTriggerPct,
            pos.tickSize,
          )
        : { floorPrice: null, stageLabel: null };

    let whipsawGuardNote: string | null = null;
    if (rules.slBreachCount > 0 && rules.slEnabled && rules.slPrice != null && bestBid <= rules.slPrice) {
      const fairC = modelFairPrice != null ? toCents(modelFairPrice) : null;
      const reqTicks = Math.max(1, rules.slConfirmTicks);
      whipsawGuardNote =
        fairC != null
          ? `🛡️ محافظ ضد نوسان کاذب (برخورد ${rules.slBreachCount}/${reqTicks}): ارزش مدل (${fairC}¢) همچنان قوی است — جلوگیری از فروش هیجانی`
          : `🛡️ محافظ تایید دومرحله‌ای استاپ (برخورد ${rules.slBreachCount}/${reqTicks}) — انتظار برای تایید در اسکن بعدی`;
    }

    activeItems.push({
      city: lock.city,
      date: lock.date,
      marketType: mtype,
      side,
      bucketLabel: label,
      unitSym,
      entryPrice: lock.entry_price,
      currentPrice: bestBid,
      pct: pct ?? 0,
      pctInt: pctInt ?? 0,
      modelFairPrice,
      intradayEliminated,
      forecastMean,
      observedIntradayTemp,
      ratchetFloorPrice: ratchet.floorPrice,
      ratchetPeakPrice: rules.peakBid,
      whipsawGuardNote,
    });
  }

  fs.writeFileSync(LOCKS_FILE, JSON.stringify(locks as LockRecord[], null, 2), 'utf-8');
  dataStore.reload();
  fs.writeFileSync(HISTORY_CSV, dataStore.buildHistoryCsv(), 'utf-8');

  const msg = buildLockMonitorTelegramMessage({ now, activeItems, closedItems });
  fs.writeFileSync(STATUS_TXT, msg, 'utf-8');
  console.log(`[monitorLocks] Checked ${openLocks.length} open locks; closed ${closedItems.length}.`);
}

main().catch((err) => {
  console.error('[monitorLocks] Fatal error:', err);
  process.exit(1);
});

