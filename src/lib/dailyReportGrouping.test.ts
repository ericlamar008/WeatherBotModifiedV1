import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatSignedPct,
  formatSignedUsd,
  groupDailyClosedLocks,
} from './dailyReportGrouping';
import { dataStore, type LockRecord } from './dataStore';
import { renderSimpleDashboard } from './dashboardRenderer';

function makeLock(overrides: Partial<LockRecord>): LockRecord {
  return {
    city: 'miami',
    date: '2026-12-15',
    market_id: 'mkt-1',
    market_type: 'max',
    side: 'YES',
    entry_price: 0.5,
    exit_price: 1.0,
    usdc_amount: null,
    status: 'closed_resolved',
    locked_at: '2026-12-15T12:00:00.000Z',
    closed_at: '2026-12-16T06:37:44.303Z',
    ...overrides,
  };
}

describe('Daily Report MAX/MIN separation & city+date grouping', () => {
  it('separates MAX and MIN markets strictly even for the same city and date', () => {
    const locks: LockRecord[] = [
      makeLock({ market_id: 'max-1', market_type: 'max', entry_price: 0.4, exit_price: 1.0, usdc_amount: 5 }),
      makeLock({ market_id: 'max-2', market_type: 'max', entry_price: 0.6, exit_price: 0.0, usdc_amount: 5 }),
      makeLock({ market_id: 'min-1', market_type: 'min', entry_price: 0.55, exit_price: 0.0, usdc_amount: 4.1 }),
      makeLock({ market_id: 'min-2', market_type: 'min', entry_price: 0.32, exit_price: 1.0, usdc_amount: 2.75 }),
      makeLock({ market_id: 'min-3', market_type: 'min', entry_price: 0.14, exit_price: 0.0, usdc_amount: 1.0 }),
    ];

    const grouped = groupDailyClosedLocks(locks);
    assert.equal(grouped.tradeCount, 5);
    assert.equal(grouped.groupCount, 2);
    assert.equal(grouped.max.tradeCount, 2);
    assert.equal(grouped.max.groupCount, 1);
    assert.equal(grouped.min.tradeCount, 3);
    assert.equal(grouped.min.groupCount, 1);

    // MAX group: +7.50 - 5.00 = +2.50 on $10 => +25.0%
    const maxGroup = grouped.max.groups[0];
    assert.equal(maxGroup.hasWeightedRoi, true);
    assert.equal(maxGroup.totalUsdc, 10);
    assert.ok(Math.abs((maxGroup.totalPnlUsd ?? 0) - 2.5) < 1e-6);
    assert.ok(Math.abs(maxGroup.combinedPct - 25.0) < 1e-4);
    assert.equal(maxGroup.winCount, 1);
    assert.equal(maxGroup.lossCount, 1);

    // MIN group: -4.10 + 2.75*(0.68/0.32) - 1.00 = +0.74375 on $7.85 => +9.4745%
    const minGroup = grouped.min.groups[0];
    assert.equal(minGroup.hasWeightedRoi, true);
    assert.ok(Math.abs((minGroup.totalUsdc ?? 0) - 7.85) < 1e-6);
    assert.ok(Math.abs((minGroup.totalPnlUsd ?? 0) - 0.74375) < 1e-6);
    assert.ok(Math.abs(minGroup.combinedPct - (0.74375 / 7.85) * 100) < 1e-4);
    assert.equal(minGroup.winCount, 1);
    assert.equal(minGroup.lossCount, 2);
  });

  it('falls back to average percentage when any position in a group lacks usdc_amount', () => {
    const locks: LockRecord[] = [
      makeLock({ market_id: 'a', entry_price: 0.5, exit_price: 1.0, usdc_amount: 10 }), // +100%
      makeLock({ market_id: 'b', entry_price: 0.5, exit_price: 0.25, usdc_amount: null }), // -50%
    ];
    const grouped = groupDailyClosedLocks(locks);
    const group = grouped.max.groups[0];
    assert.equal(group.hasWeightedRoi, false);
    assert.equal(group.totalUsdc, null);
    assert.equal(group.totalPnlUsd, null);
    assert.ok(Math.abs(group.combinedPct - 25.0) < 1e-4);
  });

  it('groups different target dates separately under the same city', () => {
    const locks: LockRecord[] = [
      makeLock({ city: 'ankara', date: '2026-12-14', market_id: 'a1' }),
      makeLock({ city: 'ankara', date: '2026-12-15', market_id: 'a2' }),
      makeLock({ city: 'ankara', date: '2026-12-15', market_id: 'a3' }),
    ];
    const grouped = groupDailyClosedLocks(locks);
    assert.equal(grouped.max.groupCount, 2);
    assert.equal(grouped.max.groups[0].date, '2026-12-15');
    assert.equal(grouped.max.groups[0].tradeCount, 2);
    assert.equal(grouped.max.groups[1].date, '2026-12-14');
    assert.equal(grouped.max.groups[1].tradeCount, 1);
  });

  it('handles empty days and formatting helpers cleanly', () => {
    const empty = groupDailyClosedLocks([]);
    assert.equal(empty.tradeCount, 0);
    assert.equal(empty.groupCount, 0);
    assert.equal(empty.combinedPct, 0);
    assert.equal(formatSignedUsd(0.001), '$0.00');
    assert.equal(formatSignedUsd(1.234), '+$1.23');
    assert.equal(formatSignedUsd(-4.1), '-$4.10');
    assert.equal(formatSignedPct(9.4745), '+9.5%');
    assert.equal(formatSignedPct(-100), '-100.0%');
  });

  it('renders standalone top-level MAX and MIN sections and shared city+date cards in dashboard HTML and daily report text for 2026-12-16', () => {
    const html = renderSimpleDashboard(dataStore);
    const maxStart = html.indexOf('data-daily-top-section="max"');
    const minStart = html.indexOf('data-daily-top-section="min"');
    assert.ok(maxStart >= 0, 'Expected standalone MAX daily report section');
    assert.ok(minStart >= 0, 'Expected standalone MIN daily report section');
    assert.ok(minStart > maxStart, 'MIN section should render after MAX section');

    const maxSection = html.slice(maxStart, minStart);
    const minSection = html.slice(minStart, html.indexOf('id="history-section"', minStart));

    assert.ok(maxSection.includes('data-daily-date="2026-12-16" data-daily-market-type="max"'));
    assert.ok(maxSection.includes('data-group-key="miami|2026-12-15|max"'));
    assert.ok(maxSection.includes('data-group-key="ankara|2026-12-15|max"'));
    assert.ok(!maxSection.includes('data-group-key="miami|2026-12-15|min"'), 'MIN group must NOT appear inside MAX section');

    assert.ok(minSection.includes('data-daily-date="2026-12-16" data-daily-market-type="min"'));
    assert.ok(minSection.includes('data-group-key="miami|2026-12-15|min"'));
    assert.ok(!minSection.includes('data-group-key="miami|2026-12-15|max"'), 'MAX group must NOT appear inside MIN section');
    assert.ok(maxSection.includes('برآیند نهایی:') && minSection.includes('برآیند نهایی:'));

    const text = dataStore.buildDailyReportText('2026-12-16');
    assert.ok(text.includes('بازار بیشینه (MAX)'));
    assert.ok(text.includes('بازار کمینه (MIN)'));
    assert.ok(text.includes('[2 پوزیشن]'));
    assert.ok(text.includes('[3 پوزیشن]'));
    assert.ok(text.includes('برآیند نهایی:'));
  });
});
