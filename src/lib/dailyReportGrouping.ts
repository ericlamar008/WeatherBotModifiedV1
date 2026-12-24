import { calcCentConsistentPct } from './calibrationEngine';
import type { LockRecord } from './dataStore';
import { getCityName } from './locations';

export type DailyMarketType = 'max' | 'min';

export interface DailyPositionMetrics {
  lock: LockRecord;
  entryCents: number | null;
  exitCents: number | null;
  pct: number | null;
  pctInt: number | null;
  usdcAmount: number | null;
  pnlUsd: number | null;
}

export interface DailyMarketGroup {
  key: string;
  city: string;
  cityName: string;
  date: string;
  marketType: DailyMarketType;
  positions: DailyPositionMetrics[];
  tradeCount: number;
  winCount: number;
  lossCount: number;
  flatCount: number;
  combinedPct: number;
  totalUsdc: number | null;
  totalPnlUsd: number | null;
  hasWeightedRoi: boolean;
}

export interface DailyMarketSectionSummary {
  marketType: DailyMarketType;
  groups: DailyMarketGroup[];
  tradeCount: number;
  groupCount: number;
  winCount: number;
  lossCount: number;
  flatCount: number;
  combinedPct: number;
  totalUsdc: number | null;
  totalPnlUsd: number | null;
  hasWeightedRoi: boolean;
}

export interface DailyReportGroupedDay {
  max: DailyMarketSectionSummary;
  min: DailyMarketSectionSummary;
  tradeCount: number;
  groupCount: number;
  winCount: number;
  lossCount: number;
  flatCount: number;
  combinedPct: number;
  totalUsdc: number | null;
  totalPnlUsd: number | null;
  hasWeightedRoi: boolean;
}

function normalizePositiveUsdc(raw: unknown): number | null {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function computePositionMetrics(lock: LockRecord): DailyPositionMetrics {
  const { entryCents, exitCents, pct, pctInt } = calcCentConsistentPct(lock.entry_price, lock.exit_price);
  const usdcAmount = normalizePositiveUsdc(lock.usdc_amount);
  const entryPrice = Number(lock.entry_price);
  const exitPrice = lock.exit_price == null ? null : Number(lock.exit_price);
  const pnlUsd =
    usdcAmount != null && Number.isFinite(entryPrice) && entryPrice > 0 && exitPrice != null && Number.isFinite(exitPrice)
      ? usdcAmount * ((exitPrice - entryPrice) / entryPrice)
      : null;

  return {
    lock,
    entryCents,
    exitCents,
    pct,
    pctInt,
    usdcAmount,
    pnlUsd,
  };
}

function aggregateMetrics(items: DailyPositionMetrics[]): {
  winCount: number;
  lossCount: number;
  flatCount: number;
  combinedPct: number;
  totalUsdc: number | null;
  totalPnlUsd: number | null;
  hasWeightedRoi: boolean;
} {
  let winCount = 0;
  let lossCount = 0;
  let flatCount = 0;
  const pcts: number[] = [];

  for (const item of items) {
    if (item.pct == null) continue;
    pcts.push(item.pct);
    if (item.pct > 0) winCount++;
    else if (item.pct < 0) lossCount++;
    else flatCount++;
  }

  const allHaveUsd = items.length > 0 && items.every((i) => i.usdcAmount != null && i.pnlUsd != null);
  if (allHaveUsd) {
    const totalUsdc = items.reduce((acc, i) => acc + (i.usdcAmount ?? 0), 0);
    const totalPnlUsd = items.reduce((acc, i) => acc + (i.pnlUsd ?? 0), 0);
    const combinedPct = totalUsdc > 0 ? (totalPnlUsd / totalUsdc) * 100 : 0;
    return {
      winCount,
      lossCount,
      flatCount,
      combinedPct,
      totalUsdc,
      totalPnlUsd,
      hasWeightedRoi: true,
    };
  }

  const combinedPct = pcts.length > 0 ? pcts.reduce((acc, v) => acc + v, 0) / pcts.length : 0;
  return {
    winCount,
    lossCount,
    flatCount,
    combinedPct,
    totalUsdc: null,
    totalPnlUsd: null,
    hasWeightedRoi: false,
  };
}

function buildSectionSummary(marketType: DailyMarketType, items: DailyPositionMetrics[]): DailyMarketSectionSummary {
  const byMarket = new Map<string, DailyPositionMetrics[]>();
  for (const item of items) {
    const key = `${item.lock.city}|${item.lock.date}|${marketType}`;
    const arr = byMarket.get(key);
    if (arr) arr.push(item);
    else byMarket.set(key, [item]);
  }

  const groups: DailyMarketGroup[] = [...byMarket.entries()]
    .map(([key, positions]) => {
      const first = positions[0].lock;
      const agg = aggregateMetrics(positions);
      return {
        key,
        city: first.city,
        cityName: getCityName(first.city),
        date: first.date,
        marketType,
        positions,
        tradeCount: positions.length,
        winCount: agg.winCount,
        lossCount: agg.lossCount,
        flatCount: agg.flatCount,
        combinedPct: agg.combinedPct,
        totalUsdc: agg.totalUsdc,
        totalPnlUsd: agg.totalPnlUsd,
        hasWeightedRoi: agg.hasWeightedRoi,
      };
    })
    .sort((a, b) => {
      const cityCmp = a.cityName.localeCompare(b.cityName);
      if (cityCmp !== 0) return cityCmp;
      return b.date.localeCompare(a.date);
    });

  const sectionAgg = aggregateMetrics(items);
  return {
    marketType,
    groups,
    tradeCount: items.length,
    groupCount: groups.length,
    winCount: sectionAgg.winCount,
    lossCount: sectionAgg.lossCount,
    flatCount: sectionAgg.flatCount,
    combinedPct: sectionAgg.combinedPct,
    totalUsdc: sectionAgg.totalUsdc,
    totalPnlUsd: sectionAgg.totalPnlUsd,
    hasWeightedRoi: sectionAgg.hasWeightedRoi,
  };
}

export function groupDailyClosedLocks(locks: LockRecord[]): DailyReportGroupedDay {
  const allMetrics = locks.map(computePositionMetrics);
  const maxItems = allMetrics.filter((i) => i.lock.market_type !== 'min');
  const minItems = allMetrics.filter((i) => i.lock.market_type === 'min');

  const max = buildSectionSummary('max', maxItems);
  const min = buildSectionSummary('min', minItems);
  const overall = aggregateMetrics(allMetrics);

  return {
    max,
    min,
    tradeCount: allMetrics.length,
    groupCount: max.groupCount + min.groupCount,
    winCount: overall.winCount,
    lossCount: overall.lossCount,
    flatCount: overall.flatCount,
    combinedPct: overall.combinedPct,
    totalUsdc: overall.totalUsdc,
    totalPnlUsd: overall.totalPnlUsd,
    hasWeightedRoi: overall.hasWeightedRoi,
  };
}

export function formatSignedUsd(value: number): string {
  const abs = Math.abs(value).toFixed(2);
  if (Math.abs(value) < 0.005) return '$0.00';
  return value > 0 ? `+$${abs}` : `-$${abs}`;
}

export function formatSignedPct(value: number, decimals = 1): string {
  if (!Number.isFinite(value)) return '0.0%';
  const rounded = value.toFixed(decimals);
  return `${value >= 0 ? '+' : ''}${rounded}%`;
}
