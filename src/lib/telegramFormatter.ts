import { buildPolymarketUrl, formatIranDateTime, getCityName, localDayStatus, LOCATIONS } from './locations';
import { toCents } from './calibrationEngine';

export interface ActiveLockTelegramItem {
  city: string;
  date: string;
  marketType: 'max' | 'min';
  side: 'YES' | 'NO';
  bucketLabel: string;
  unitSym: string;
  entryPrice: number;
  currentPrice: number;
  pct: number;
  pctInt: number;
  isPendingEntry?: boolean;
  pendingLimitPrice?: number | null;
  currentAskPrice?: number | null;
  justFilledEntry?: boolean;
  modelFairPrice?: number | null;
  intradayEliminated?: boolean;
  forecastMean?: number | null;
  observedIntradayTemp?: number | null;
  ratchetFloorPrice?: number | null;
  ratchetPeakPrice?: number | null;
  whipsawGuardNote?: string | null;
}

export interface ClosedLockTelegramItem {
  city: string;
  date: string;
  marketType: 'max' | 'min';
  side: 'YES' | 'NO';
  bucketLabel: string;
  entryPrice: number;
  exitPrice: number | null;
  pct: number | null;
  reasonTag: string;
  icon: string;
}

const TAKE_PROFIT_PCT = 20;
const STOP_LOSS_PCT = 10;
const NEAR_RESOLVE_HOURS = 3.0;

function formatLocalDayLabel(hoursLeft: number, awaitingSettlement: boolean): string {
  if (awaitingSettlement) return 'awaiting official settlement';
  const totalMinutes = Math.max(0, Math.round(hoursLeft * 60));
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return `${h}h ${m}m to resolve`;
}

function buildCityBlocks(items: ActiveLockTelegramItem[], now: Date): string[] {
  const grouped = new Map<string, ActiveLockTelegramItem[]>();
  for (const item of items) {
    const key = `${item.city}|${item.date}|${item.marketType}`;
    const arr = grouped.get(key);
    if (arr) arr.push(item);
    else grouped.set(key, [item]);
  }

  const blocks: string[] = [];
  for (const key of [...grouped.keys()].sort()) {
    const group = grouped.get(key)!;
    const first = group[0];
    const isMin = first.marketType === 'min';
    const loc = LOCATIONS[first.city];
    const cityName = getCityName(first.city);
    const link = buildPolymarketUrl(first.city, first.date, isMin);
    const timing = localDayStatus(first.date, loc?.tz || 'UTC', now);
    const awaitingSettlement = timing.kind === 'awaiting_settlement';
    const hoursLeft = timing.remainingSeconds / 3600;
    const nearResolve = !awaitingSettlement && hoursLeft <= NEAR_RESOLVE_HOURS;

    let star = false;
    const lines: string[] = [];

    for (const item of group) {
      const sideTag = item.side === 'NO' ? ' [NO]' : '';
      const entryC = toCents(item.entryPrice);
      const currC = toCents(item.currentPrice);
      const fairC = item.modelFairPrice != null ? toCents(item.modelFairPrice) : null;

      if (item.isPendingEntry) {
        const limC = toCents(item.pendingLimitPrice ?? item.entryPrice);
        const askC = toCents(item.currentAskPrice ?? item.currentPrice);
        lines.push(
          ` ⏳ ${item.bucketLabel}${sideTag}: منتظر خرید شرطی ≤${limC ?? '-'}¢ (فعلی Ask: ${askC ?? '-'}¢)`,
        );
        if (fairC != null) {
          lines.push(`    • ارزش منصفانه مدل: ${fairC}¢`);
        }
        continue;
      }

      if (item.justFilledEntry) {
        star = true;
        lines.push(` ✅ ${item.bucketLabel}${sideTag}: خرید شرطی در ${entryC ?? '-'}¢ انجام شد`);
        if (fairC != null) {
          lines.push(`    • ارزش منصفانه مدل: ${fairC}¢`);
        }
        continue;
      }

      const diffC = (currC ?? 0) - (entryC ?? 0);
      const arrow = diffC >= 0 ? '↑' : '↓';
      const color = diffC > 0 ? '🟢' : diffC < 0 ? '🔴' : '⚪';
      const pctSign = item.pctInt >= 0 ? '+' : '';

      const triggered =
        item.pct >= TAKE_PROFIT_PCT ||
        item.pct <= -STOP_LOSS_PCT ||
        Boolean(item.intradayEliminated && item.side === 'YES') ||
        Boolean(fairC != null && currC != null && diffC > 0 && currC >= fairC && item.pctInt >= 10);
      if (triggered) star = true;

      lines.push(
        ` ${color} ${item.bucketLabel}${sideTag}: ${entryC ?? '-'}¢ → ${currC ?? '-'}¢ (${pctSign}${item.pctInt}% ${arrow})`,
      );

      // Concise, high-signal contextual notes (only when relevant)
      if (item.whipsawGuardNote) {
        lines.push(`    ${item.whipsawGuardNote}`);
      } else if (item.ratchetFloorPrice != null) {
        const floorC = (item.ratchetFloorPrice * 100).toFixed(1);
        const peakC = item.ratchetPeakPrice != null ? toCents(item.ratchetPeakPrice) : null;
        const peakSuffix = peakC != null ? ` (قله: ${peakC}¢)` : '';
        lines.push(`    🔒 سپر قفل سود پلکانی فعال است: کف سود تضمین‌شده در ${floorC}¢${peakSuffix}`);
      }

      if (item.intradayEliminated && item.side === 'YES') {
        lines.push('    🚨 هشدار خروج فوری: دمای ثبت‌شدهٔ امروز از این باکت عبور کرد! (احتمال مدل: 0¢)');
      } else if (fairC != null && currC != null && entryC != null) {
        if (diffC > 0 && currC >= fairC && item.pctInt >= 10) {
          lines.push(
            `    💰 پیشنهاد سیو سود: قیمت بازار (${currC}¢) به ارزش منصفانه مدل (${fairC}¢) رسید!`,
          );
        } else if (item.pctInt >= TAKE_PROFIT_PCT) {
          lines.push(`    🎯 در ناحیه سیو سود (+${item.pctInt}% | ارزش منصفانه مدل: ${fairC}¢)`);
        } else if (fairC <= entryC - 5 && fairC < currC) {
          lines.push(
            `    ⚠️ هشدار تضعیف مدل: ارزش مدل به ${fairC}¢ (زیر قیمت ورود ${entryC}¢) کاهش یافت`,
          );
        } else if (fairC >= currC + 4) {
          lines.push(`    ⏳ ارزش منصفانه مدل: ${fairC}¢ (پتانسیل رشد تا هدف مدل: +${fairC - currC}¢)`);
        } else {
          lines.push(`    • ارزش منصفانه مدل: ${fairC}¢`);
        }
      }

      if (item.forecastMean != null) {
        const fStr = `${Number(item.forecastMean).toFixed(1)}${item.unitSym}`;
        if (item.observedIntradayTemp != null) {
          lines.push(
            `    • پیش‌بینی مدل: ${fStr} | ثبت‌شدهٔ امروز تا این لحظه: ${Number(item.observedIntradayTemp).toFixed(1)}${item.unitSym}`,
          );
        } else {
          lines.push(`    • دمای پیش‌بینی مدل: ${fStr}`);
        }
      }
    }

    const marks = `${star ? '⭐' : ''}${nearResolve ? (star ? ' ⏰' : '⏰') : ''}`;
    const cityLink = `<a href="${link}">${cityName}</a>`;
    const titlePrefix = marks ? `${marks} ` : '';
    const title = `${titlePrefix}${cityLink} — ${first.date} (${formatLocalDayLabel(hoursLeft, awaitingSettlement)})`;
    blocks.push(`${title}\n${lines.join('\n')}`);
  }

  return blocks;
}

/**
 * Formats the Telegram lock-monitoring status message with:
 * - Clickable Polymarket hyperlinks on every city name (both open and closed positions)
 * - Clean separation of max (🔥) and min (❄️) markets grouped by city/date
 * - Concise, useful contextual notes (Profit Ratchet floor, anti-whipsaw, fair-value exit advice, forecast & METAR)
 */
export function buildLockMonitorTelegramMessage(params: {
  now: Date;
  activeItems: ActiveLockTelegramItem[];
  closedItems: ClosedLockTelegramItem[];
}): string {
  const { now, activeItems, closedItems } = params;
  const iranNow = formatIranDateTime(now);
  const parts: string[] = [`📊 <b>وضعیت قفل‌ها</b> — ${iranNow} (ایران)`];

  if (closedItems.length > 0) {
    const closedLines = closedItems.map((c) => {
      const cityName = getCityName(c.city);
      const link = buildPolymarketUrl(c.city, c.date, c.marketType === 'min');
      const sideTag = c.side === 'NO' ? ' [NO]' : '';
      const entryC = toCents(c.entryPrice);
      const exitC = c.exitPrice != null ? toCents(c.exitPrice) : null;
      const pctStr = c.pct != null ? `${c.pct >= 0 ? '+' : ''}${c.pct.toFixed(1)}%` : '-';
      const pricePart = exitC != null ? ` | ${entryC ?? '-'}¢ → ${exitC}¢ (${pctStr})` : '';
      return `${c.icon} ${c.reasonTag}: <a href="${link}">${cityName}</a> (${c.date}) ${c.bucketLabel}${sideTag}${pricePart}`;
    });
    parts.push('', '🔔 <b>خروج‌های انجام‌شده در این اسکن:</b>', ...closedLines);
  }

  const maxItems = activeItems.filter((x) => x.marketType !== 'min');
  const minItems = activeItems.filter((x) => x.marketType === 'min');
  const maxBlocks = buildCityBlocks(maxItems, now);
  const minBlocks = buildCityBlocks(minItems, now);

  if (maxBlocks.length > 0) {
    parts.push('', '🔥 <b>حداکثر دما</b>', '', ...maxBlocks.flatMap((b, i) => (i > 0 ? ['', b] : [b])));
  }
  if (minBlocks.length > 0) {
    parts.push('', '❄️ <b>حداقل دما</b>', '', ...minBlocks.flatMap((b, i) => (i > 0 ? ['', b] : [b])));
  }

  if (activeItems.length === 0 && closedItems.length === 0) {
    parts.push('', 'هیچ قفل باز فعالی وجود ندارد.');
  }

  return parts.join('\n');
}
