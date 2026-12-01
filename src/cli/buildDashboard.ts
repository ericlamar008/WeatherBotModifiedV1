import fs from 'node:fs';
import path from 'node:path';
import { CLOSED_LOCK_STATUSES } from '../lib/calibrationEngine';
import { dataStore } from '../lib/dataStore';
import { renderSimpleDashboard, renderStrategyLabPage } from '../lib/dashboardRenderer';
import { formatIranDateTime, getCityName } from '../lib/locations';

const ROOT_DIR = process.cwd();
const DOCS_DIR = path.join(ROOT_DIR, 'docs');
const DATA_DIR = path.join(ROOT_DIR, 'data');

function ensureDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function buildStrategyTelegramSummary(): string {
  const allMarkets = dataStore.getAllMarkets();
  const locks = dataStore.getLocks();
  const profiles = Array.from(dataStore.getProfiles().values());
  const bt = dataStore.getHistoricalGateBacktest();
  const nowIran = formatIranDateTime(new Date());

  const openLocks = locks.filter((l) => l.status === 'open').length;
  const closedLocks = locks.filter((l) => CLOSED_LOCK_STATUSES.has(l.status)).length;

  const sortedProfiles = [...profiles].sort((a, b) => b.recent_hit_pct - a.recent_hit_pct);
  const topCities = sortedProfiles.filter((p) => p.recent_n >= 5).slice(0, 3);
  const weakCities = [...profiles]
    .filter((p) => p.recent_n >= 5 && p.recent_hit_pct < 40)
    .sort((a, b) => a.recent_hit_pct - b.recent_hit_pct)
    .slice(0, 3);

  const lines: string[] = [
    `🧠 <b>آزمایشگاه استراتژی و کوانت WeatherBet</b> — ${nowIran}`,
    '',
    `📊 وضعیت کل: <b>${allMarkets.length}</b> بازار | قفل‌های فعال: <b>${openLocks}</b> | بسته‌شده: <b>${closedLocks}</b>`,
    `🎯 شهرهای ارزیابی‌شده: <b>${profiles.length}</b>`,
  ];

  if (topCities.length > 0) {
    lines.push('');
    lines.push('🏆 <b>پایدارترین شهرهای مدل:</b>');
    for (const c of topCities) {
      const name = c.city_name || getCityName(c.city);
      lines.push(
        `• ${name}: دقت دقیق ${c.recent_hit_pct.toFixed(0)}% | ±۱ باکت ${c.recent_within1_pct.toFixed(0)}% (${c.recent_n} روز)`,
      );
    }
  }

  if (weakCities.length > 0) {
    lines.push('');
    lines.push('⚠️ <b>شهرهای نیازمند احتیاط:</b>');
    for (const c of weakCities) {
      const name = c.city_name || getCityName(c.city);
      lines.push(`• ${name}: دقت دقیق ${c.recent_hit_pct.toFixed(0)}% | MAE ${c.recent_mae.toFixed(2)}°`);
    }
  }

  if (bt.sampleSize > 0) {
    lines.push('');
    lines.push(
      `🛡 <b>فیلتر کیفیت سیگنال:</b> نرخ برد عبورکرده‌ها ${bt.passed.winRatePct.toFixed(0)}% (${bt.passed.count}) در برابر مسدودشده‌ها ${bt.blocked.winRatePct.toFixed(0)}% (${bt.blocked.count})`,
    );
  }

  return lines.join('\n');
}

function main(): void {
  const mode = (process.argv[2] || 'all').toLowerCase();
  dataStore.reload();
  ensureDir(DOCS_DIR);
  ensureDir(DATA_DIR);

  const noJekyll = path.join(DOCS_DIR, '.nojekyll');
  if (!fs.existsSync(noJekyll)) {
    fs.writeFileSync(noJekyll, '', 'utf8');
  }

  if (mode === 'all' || mode === 'dashboard') {
    const html = renderSimpleDashboard(dataStore);
    fs.writeFileSync(path.join(ROOT_DIR, 'simple.html'), html, 'utf8');
    fs.writeFileSync(path.join(DOCS_DIR, 'simple.html'), html, 'utf8');
    fs.writeFileSync(path.join(DOCS_DIR, 'index.html'), html, 'utf8');
    const csv = dataStore.buildHistoryCsv();
    fs.writeFileSync(path.join(DATA_DIR, 'lock_history.csv'), csv, 'utf8');
    fs.writeFileSync(path.join(DOCS_DIR, 'lock_history.csv'), csv, 'utf8');
    const accCsvPath = dataStore.getAccuracyCsvPath();
    if (fs.existsSync(accCsvPath)) {
      fs.copyFileSync(accCsvPath, path.join(DOCS_DIR, 'accuracy_report.csv'));
    }
    console.log(`[buildDashboard] Wrote simple.html, docs/index.html (${html.length} bytes) & CSV exports`);
  }

  if (mode === 'all' || mode === 'strategy') {
    const strategyHtml = renderStrategyLabPage(dataStore);
    fs.writeFileSync(path.join(ROOT_DIR, 'quant_strategy_report.html'), strategyHtml, 'utf8');
    fs.writeFileSync(path.join(DOCS_DIR, 'strategy-lab.html'), strategyHtml, 'utf8');
    const tgSummary = buildStrategyTelegramSummary();
    fs.writeFileSync(path.join(DATA_DIR, 'quant_strategy_telegram.txt'), tgSummary, 'utf8');
    console.log(`[buildDashboard] Wrote quant_strategy_report.html (${strategyHtml.length} bytes) & data/quant_strategy_telegram.txt`);
  }
}

main();
