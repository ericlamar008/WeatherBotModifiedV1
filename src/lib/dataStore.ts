import fs from 'node:fs';
import path from 'node:path';
import {
  EntryOrderType,
  ExecutionMode,
  ExitPolicy,
  PositionState,
  SystemHealth,
  buildExitPlan,
  computeProfitRatchetFloor,
  computeSmartAutopilotParams,
  evaluatePendingEntry,
  evaluateTrigger,
  simulateSell,
  validateExitRules,
  type ExitRuleConfig,
  type MarketSnapshot,
  type PositionRecord,
} from './autoExitEngine';
import {
  CLOSED_LOCK_STATUSES,
  buildCityFormProfiles,
  calcCentConsistentPct,
  enrichMarketWithSmartGate,
  labelForRange,
  parseCsvLine,
  toCents,
  type CityFormProfile,
  type MarketRecord,
} from './calibrationEngine';
import {
  formatSignedPct,
  formatSignedUsd,
  groupDailyClosedLocks,
  type DailyMarketSectionSummary,
} from './dailyReportGrouping';
import {
  buildPolymarketUrl,
  formatIranDate,
  formatIranTimeRange,
  getCityName,
} from './locations';
import {
  DEFAULT_SIGNAL_GUARD_CONFIG,
  computeHistoricalGateBacktest,
  evaluateBucketSignalHealth,
  sanitizeSignalGuardConfig,
  type OrderbookMicrostructure,
  type SignalGuardBacktestSummary,
  type SignalGuardConfig,
  type SignalHealthAssessment,
} from './signalQualityEngine';

export interface LockRecord {
  issue_number?: number;
  issue_id?: number;
  repo?: string;
  city: string;
  date: string;
  market_id: string;
  market_type?: 'max' | 'min';
  token_id?: string;
  side: 'YES' | 'NO';
  entry_price: number;
  entry_order_type?: string;
  limit_buy_price?: number | null;
  position_state?: string;
  execution_mode?: string;
  exit_policy?: string;
  smart_autopilot?: boolean;
  auto_exit_enabled?: boolean;
  tp_enabled?: boolean;
  sl_enabled?: boolean;
  tp_price?: number | null;
  sl_price?: number | null;
  tp_pct?: number | null;
  sl_pct?: number | null;
  trailing_stop_enabled?: boolean;
  trailing_offset_pct?: number;
  trailing_activation_pct?: number;
  profit_ratchet_enabled?: boolean;
  break_even_trigger_pct?: number;
  sl_confirm_with_model?: boolean;
  sl_confirm_ticks?: number;
  sl_breach_count?: number;
  metar_auto_stop?: boolean;
  auto_sell_99c?: boolean;
  max_slippage_pct?: number;
  tick_size?: number;
  usdc_amount?: number | null;
  quantity_shares?: number | null;
  filled_shares?: number | null;
  peak_bid?: number | null;
  rule_version?: number;
  locked_at: string;
  status: string;
  last_price?: number | null;
  last_pct?: number | null;
  exit_price?: number | null;
  closed_at?: string | null;
  close_reason?: string | null;
  actual_temp?: number | null;
  last_checked_at?: string | null;
  model_fair_cents?: number | null;
  entry_mid?: number | null;
  entry_bid?: number | null;
  last_mid?: number | null;
  intraday_eliminated?: boolean;
  latched_exit_reason?: string | null;
  outcome_pct?: number | null;
  notified_close?: boolean;
}

export interface HistoryRow {
  date: string;
  city: string;
  city_name: string;
  signal_label: string;
  final_temp: string;
  buy_cents: number | string;
  sell_cents: number | null;
  outcome_pct: number | null;
}

export interface LastScanInfo {
  iso: string | null;
  kindLabel: string;
}

const ROOT_DIR = process.cwd();
const DATA_DIR = path.join(ROOT_DIR, 'data');
const MARKETS_DIR = path.join(DATA_DIR, 'markets');
const LOCKS_FILE = path.join(DATA_DIR, 'locked_signals.json');
const ACCURACY_CSV = path.join(DATA_DIR, 'accuracy_report.csv');
const CALIBRATION_FILE = path.join(DATA_DIR, 'calibration.json');
const LAST_SCAN_FILE = path.join(DATA_DIR, 'last_scan.json');
const SIGNAL_GUARD_CONFIG_FILE = path.join(DATA_DIR, 'signal_guard_config.json');

export class WeatherDataStore {
  private allMaxMarkets: MarketRecord[] = [];
  private allMinMarkets: MarketRecord[] = [];
  private marketByKey = new Map<string, MarketRecord>();
  private openMaxMarkets: MarketRecord[] = [];
  private openMinMarkets: MarketRecord[] = [];
  private profiles = new Map<string, CityFormProfile>();
  private locks: LockRecord[] = [];
  private accuracyCsvRows: string[][] = [];
  private calibrationData: Record<string, Record<string, unknown>> = {};
  private lastScan: LastScanInfo = { iso: null, kindLabel: '' };
  private signalGuardConfig: SignalGuardConfig = { ...DEFAULT_SIGNAL_GUARD_CONFIG };
  private loaded = false;

  public ensureLoaded(): void {
    if (!this.loaded) {
      this.reload();
    }
  }

  public reload(): void {
    this.allMaxMarkets = [];
    this.allMinMarkets = [];
    this.marketByKey.clear();

    if (fs.existsSync(MARKETS_DIR)) {
      const files = fs.readdirSync(MARKETS_DIR).filter((f) => f.endsWith('.json'));
      for (const file of files) {
        try {
          const raw = fs.readFileSync(path.join(MARKETS_DIR, file), 'utf-8');
          const d = JSON.parse(raw) as MarketRecord;
          const isMin = file.endsWith('_min.json');
          d.market_type = isMin ? 'min' : 'max';
          const key = `${d.city}|${d.date}|${d.market_type}`;
          this.marketByKey.set(key, d);
          if (isMin) this.allMinMarkets.push(d);
          else this.allMaxMarkets.push(d);
        } catch {
          // Skip malformed market file
        }
      }
    }

    this.accuracyCsvRows = [];
    if (fs.existsSync(ACCURACY_CSV)) {
      try {
        const text = fs.readFileSync(ACCURACY_CSV, 'utf-8').replace(/^\uFEFF/, '');
        const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
        for (let i = 1; i < lines.length; i++) {
          this.accuracyCsvRows.push(parseCsvLine(lines[i]));
        }
      } catch {
        this.accuracyCsvRows = [];
      }
    }

    this.calibrationData = {};
    if (fs.existsSync(CALIBRATION_FILE)) {
      try {
        this.calibrationData = JSON.parse(fs.readFileSync(CALIBRATION_FILE, 'utf-8')) as Record<
          string,
          Record<string, unknown>
        >;
      } catch {
        this.calibrationData = {};
      }
    }

    this.locks = [];
    if (fs.existsSync(LOCKS_FILE)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(LOCKS_FILE, 'utf-8'));
        if (Array.isArray(parsed)) {
          this.locks = parsed as LockRecord[];
        }
      } catch {
        this.locks = [];
      }
    }

    this.signalGuardConfig = this.readSignalGuardConfig();
    this.lastScan = this.readLastScan();
    this.profiles = buildCityFormProfiles(
      [...this.allMaxMarkets, ...this.allMinMarkets],
      this.accuracyCsvRows,
      this.calibrationData,
    );

    const attachHealth = (m: MarketRecord): MarketRecord => {
      let topDiurnalMsg: string | null = null;
      for (const b of m.full_distribution || []) {
        const health = evaluateBucketSignalHealth(m, b, m.city_form ?? null, this.signalGuardConfig, 'YES');
        b.signal_health = health;
        if (
          !topDiurnalMsg &&
          b.is_smart_main &&
          health.diurnalFeasibility.level !== 'NONE' &&
          health.diurnalFeasibility.message
        ) {
          topDiurnalMsg = health.diurnalFeasibility.message;
        }
      }
      m.diurnal_warning = topDiurnalMsg;
      return m;
    };

    this.openMaxMarkets = this.allMaxMarkets
      .filter((m) => m.status === 'open' && m.full_distribution && m.full_distribution.length > 0)
      .map((m) => {
        const enriched = attachHealth(enrichMarketWithSmartGate(m, this.profiles.get(`${m.city}|max`) ?? null));
        this.marketByKey.set(`${enriched.city}|${enriched.date}|max`, enriched);
        return enriched;
      });

    this.openMinMarkets = this.allMinMarkets
      .filter((m) => m.status === 'open' && m.full_distribution && m.full_distribution.length > 0)
      .map((m) => {
        const enriched = attachHealth(
          enrichMarketWithSmartGate(
            m,
            this.profiles.get(`${m.city}|min`) ?? this.profiles.get(`${m.city}|max`) ?? null,
          ),
        );
        this.marketByKey.set(`${enriched.city}|${enriched.date}|min`, enriched);
        return enriched;
      });

    this.loaded = true;
  }

  private readSignalGuardConfig(): SignalGuardConfig {
    if (!fs.existsSync(SIGNAL_GUARD_CONFIG_FILE)) {
      return { ...DEFAULT_SIGNAL_GUARD_CONFIG };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(SIGNAL_GUARD_CONFIG_FILE, 'utf-8'));
      return sanitizeSignalGuardConfig(parsed);
    } catch {
      return { ...DEFAULT_SIGNAL_GUARD_CONFIG };
    }
  }

  private persistSignalGuardConfig(): void {
    try {
      fs.writeFileSync(SIGNAL_GUARD_CONFIG_FILE, JSON.stringify(this.signalGuardConfig, null, 2), 'utf-8');
    } catch {
      // Ephemeral filesystem write errors should not crash in-memory state
    }
  }

  public getSignalGuardConfig(): SignalGuardConfig {
    this.ensureLoaded();
    return { ...this.signalGuardConfig };
  }

  public updateSignalGuardConfig(patch: Record<string, unknown>): SignalGuardConfig {
    this.ensureLoaded();
    this.signalGuardConfig = sanitizeSignalGuardConfig({
      ...this.signalGuardConfig,
      ...patch,
    });
    this.persistSignalGuardConfig();
    this.refreshOpenMarketHealth();
    return { ...this.signalGuardConfig };
  }

  private refreshOpenMarketHealth(): void {
    const refreshList = (list: MarketRecord[]) => {
      for (const m of list) {
        let topDiurnalMsg: string | null = null;
        for (const b of m.full_distribution || []) {
          const health = evaluateBucketSignalHealth(m, b, m.city_form ?? null, this.signalGuardConfig, 'YES');
          b.signal_health = health;
          if (
            !topDiurnalMsg &&
            b.is_smart_main &&
            health.diurnalFeasibility.level !== 'NONE' &&
            health.diurnalFeasibility.message
          ) {
            topDiurnalMsg = health.diurnalFeasibility.message;
          }
        }
        m.diurnal_warning = topDiurnalMsg;
      }
    };
    refreshList(this.openMaxMarkets);
    refreshList(this.openMinMarkets);
  }

  public getHistoricalGateBacktest(): SignalGuardBacktestSummary {
    this.ensureLoaded();
    return computeHistoricalGateBacktest(this.locks, this.signalGuardConfig);
  }

  public findBucketByTokenId(tokenId: string): {
    market: MarketRecord;
    bucket: NonNullable<MarketRecord['full_distribution']>[number];
    side: 'YES' | 'NO';
  } | null {
    this.ensureLoaded();
    const tid = (tokenId || '').trim();
    if (!tid) return null;
    for (const m of [...this.openMaxMarkets, ...this.openMinMarkets]) {
      for (const b of m.full_distribution || []) {
        if (String(b.yes_token_id || '') === tid) return { market: m, bucket: b, side: 'YES' };
        if (String(b.no_token_id || '') === tid) return { market: m, bucket: b, side: 'NO' };
      }
    }
    return null;
  }

  public evaluateLockHealth(
    lock: LockRecord,
    liveBook: OrderbookMicrostructure | null = null,
  ): SignalHealthAssessment | null {
    this.ensureLoaded();
    const isMin = lock.market_type === 'min';
    const list = isMin ? this.openMinMarkets : this.openMaxMarkets;
    const mkt =
      list.find((m) => m.city === lock.city && m.date === lock.date) ||
      this.getMarketByKey(lock.city, lock.date, isMin ? 'min' : 'max');
    const bucket = mkt?.full_distribution?.find((b) => String(b.market_id) === String(lock.market_id));
    if (!mkt || !bucket) return null;
    const prof = mkt.city_form ?? this.profiles.get(`${lock.city}|${isMin ? 'min' : 'max'}`) ?? null;
    return evaluateBucketSignalHealth(mkt, bucket, prof, this.signalGuardConfig, lock.side || 'YES', liveBook);
  }

  private readLastScan(): LastScanInfo {
    if (!fs.existsSync(LAST_SCAN_FILE)) return { iso: null, kindLabel: '' };
    try {
      const data = JSON.parse(fs.readFileSync(LAST_SCAN_FILE, 'utf-8')) as Record<string, string>;
      const candidates: Array<{ kind: string; ts: string; ms: number }> = [];
      for (const kind of ['full', 'lite']) {
        const ts = data[kind];
        if (!ts) continue;
        const ms = Date.parse(ts);
        if (!Number.isNaN(ms)) candidates.push({ kind, ts, ms });
      }
      if (candidates.length === 0) return { iso: null, kindLabel: '' };
      candidates.sort((a, b) => b.ms - a.ms);
      const best = candidates[0];
      return {
        iso: best.ts,
        kindLabel: best.kind === 'full' ? 'اسکن کامل' : 'اسکن سبک',
      };
    } catch {
      return { iso: null, kindLabel: '' };
    }
  }

  private persistLocks(): void {
    try {
      fs.writeFileSync(LOCKS_FILE, JSON.stringify(this.locks, null, 2), 'utf-8');
    } catch {
      // Ephemeral filesystem write errors should not crash in-memory state
    }
  }

  public getOpenMaxMarkets(): MarketRecord[] {
    this.ensureLoaded();
    return this.openMaxMarkets;
  }

  public getOpenMinMarkets(): MarketRecord[] {
    this.ensureLoaded();
    return this.openMinMarkets;
  }

  public getAllMarkets(): MarketRecord[] {
    this.ensureLoaded();
    return [...this.allMaxMarkets, ...this.allMinMarkets];
  }

  public getMarketByKey(city: string, date: string, marketType: 'max' | 'min' = 'max'): MarketRecord | null {
    this.ensureLoaded();
    return this.marketByKey.get(`${city}|${date}|${marketType}`) ?? null;
  }

  public getProfiles(): Map<string, CityFormProfile> {
    this.ensureLoaded();
    return this.profiles;
  }

  public getLocks(): LockRecord[] {
    this.ensureLoaded();
    return this.locks;
  }

  public getAccuracyCsvRows(): string[][] {
    this.ensureLoaded();
    return this.accuracyCsvRows;
  }

  public getLastScan(): LastScanInfo {
    this.ensureLoaded();
    return this.lastScan;
  }

  public getAccuracyCsvPath(): string {
    return ACCURACY_CSV;
  }

  public findBucketLabel(mkt: MarketRecord | null, marketId: string | number): string {
    if (!mkt?.full_distribution) return '-';
    const unitSym = mkt.unit || '';
    for (const b of mkt.full_distribution) {
      if (String(b.market_id) === String(marketId)) {
        return labelForRange(b.range, unitSym);
      }
    }
    return '-';
  }

  public getHistoryRows(): HistoryRow[] {
    this.ensureLoaded();
    const closedLocks = this.locks
      .filter((l) => CLOSED_LOCK_STATUSES.has(l.status))
      .slice()
      .sort((a, b) => (b.closed_at || b.date || '').localeCompare(a.closed_at || a.date || ''));

    return closedLocks.map((l) => {
      const mtype: 'max' | 'min' = l.market_type === 'min' ? 'min' : 'max';
      const mkt = this.getMarketByKey(l.city, l.date, mtype);
      const unitSym = mkt?.unit || '';
      const signalLabel = this.findBucketLabel(mkt, l.market_id);
      const actualTemp = l.actual_temp ?? mkt?.actual_temp;
      const finalTemp = actualTemp != null ? `${Number(actualTemp).toFixed(1)}${unitSym}` : '-';
      const { entryCents, exitCents, pct } = calcCentConsistentPct(l.entry_price, l.exit_price);
      return {
        date: l.date,
        city: l.city,
        city_name: getCityName(l.city),
        signal_label: signalLabel,
        final_temp: finalTemp,
        buy_cents: entryCents != null ? entryCents : '-',
        sell_cents: exitCents,
        outcome_pct: pct,
      };
    });
  }

  public buildHistoryCsv(): string {
    const rows = this.getHistoryRows();
    const header = 'تاریخ,شهر,دمای سیگنال,دمای نهایی,قیمت خرید (سنت),قیمت فروش (سنت),برآیند (%)';
    const lines = rows.map((r) => {
      const finalT = r.final_temp === '-' ? '' : r.final_temp;
      const sell = r.sell_cents != null ? String(r.sell_cents) : '';
      const pct = r.outcome_pct != null ? String(r.outcome_pct) : '';
      return [r.date, r.city_name, r.signal_label, finalT, String(r.buy_cents), sell, pct].join(',');
    });
    return '\uFEFF' + [header, ...lines].join('\n');
  }

  public createLock(body: Record<string, unknown>): { ok: boolean; error?: string; lock?: LockRecord } {
    this.ensureLoaded();
    const city = String(body.city || '').trim();
    const date = String(body.date || '').trim();
    const rawMid = String(body.market_id || '').trim();
    const marketId = rawMid.includes('|') ? rawMid.split('|')[0] : rawMid;
    const tokenId = String(body.token_id || (rawMid.includes('|') ? rawMid.split('|')[1] : '') || '').trim();
    const side: 'YES' | 'NO' = String(body.side || 'YES').toUpperCase() === 'NO' ? 'NO' : 'YES';
    const marketType: 'max' | 'min' = body.market_type === 'min' ? 'min' : 'max';

    if (!city || !date || !marketId) {
      return { ok: false, error: 'پارامترهای شهر، تاریخ یا شناسه بازار ناقص است.' };
    }

    const existing = this.locks.find(
      (l) => l.status === 'open' && l.city === city && l.date === date && String(l.market_id) === marketId,
    );
    if (existing) {
      return this.updateLockRules(body);
    }

    const entryOrderType =
      body.entry_order_type === EntryOrderType.CONDITIONAL_LIMIT_GTC
        ? EntryOrderType.CONDITIONAL_LIMIT_GTC
        : EntryOrderType.IMMEDIATE_MARKETABLE;

    const rawPrice = Number(body.price ?? 0.25);
    const limitBuyPrice = body.limit_buy_price != null ? Number(body.limit_buy_price) : null;
    const entryPrice =
      entryOrderType === EntryOrderType.CONDITIONAL_LIMIT_GTC && limitBuyPrice && limitBuyPrice > 0
        ? limitBuyPrice
        : rawPrice;

    if (!Number.isFinite(entryPrice) || entryPrice <= 0 || entryPrice >= 1) {
      return { ok: false, error: 'قیمت ورود باید عددی بین 0.001 و 0.999 باشد.' };
    }

    // Signal Quality Pre-Entry Gate (only blocks when mode === 'ENFORCE' and user did not force_override)
    const forceOverride = Boolean(body.force_override);
    const openList = marketType === 'min' ? this.openMinMarkets : this.openMaxMarkets;
    const mktForGate =
      openList.find((m) => m.city === city && m.date === date) || this.getMarketByKey(city, date, marketType);
    const bucketForGate = mktForGate?.full_distribution?.find((b) => String(b.market_id) === marketId);
    if (this.signalGuardConfig.mode === 'ENFORCE' && !forceOverride && mktForGate && bucketForGate) {
      const prof = mktForGate.city_form ?? this.profiles.get(`${city}|${marketType}`) ?? null;
      const health = evaluateBucketSignalHealth(mktForGate, bucketForGate, prof, this.signalGuardConfig, side);
      if (health.hardBlocked) {
        const blockReasons = health.flags
          .filter((f) => f.hardBlock)
          .map((f) => f.message)
          .join(' | ');
        return {
          ok: false,
          error: `🛡️ گارد کیفیت سیگنال (حالت Enforce) ورود را مسدود کرد (امتیاز سلامت: ${health.score}/100): ${blockReasons}`,
        };
      }
    }

    const autoExitEnabled = body.auto_exit_enabled !== false;
    const smartAutopilot = Boolean(body.smart_autopilot);
    let tpEnabled = body.tp_enabled !== false && autoExitEnabled;
    let slEnabled = body.sl_enabled !== false && autoExitEnabled;
    let tpPrice = body.tp_price != null ? Number(body.tp_price) : null;
    let slPrice = body.sl_price != null ? Number(body.sl_price) : null;
    let tpPct = body.tp_pct != null ? Number(body.tp_pct) : null;
    let slPct = body.sl_pct != null ? Number(body.sl_pct) : null;

    if (autoExitEnabled && smartAutopilot && (tpPrice == null || slPrice == null)) {
      const mkt = this.getMarketByKey(city, date, marketType);
      const bucket = mkt?.full_distribution?.find((b) => String(b.market_id) === marketId);
      const modelProb = bucket?.smart_model_prob ?? bucket?.model_prob ?? null;
      const beliefProb = bucket?.smart_belief_prob ?? bucket?.belief_prob ?? null;
      const ev = bucket?.smart_ev ?? bucket?.ev ?? null;
      const ap = computeSmartAutopilotParams(rawPrice, null, modelProb, beliefProb, ev, entryOrderType);
      tpPrice = ap.tpPrice;
      slPrice = ap.slPrice;
      tpPct = ap.tpPct;
      slPct = ap.slPct;
      tpEnabled = true;
      slEnabled = true;
    }

    if (autoExitEnabled) {
      const check = validateExitRules(entryPrice, tpEnabled, tpPrice, slEnabled, slPrice);
      if (!check.valid) {
        return { ok: false, error: check.error };
      }
    }

    const usdcAmount = body.usdc_amount != null ? Number(body.usdc_amount) : null;
    const quantityShares =
      body.quantity_shares != null
        ? Number(body.quantity_shares)
        : usdcAmount != null && entryPrice > 0
          ? Number((usdcAmount / entryPrice).toFixed(2))
          : null;

    const nowIso = new Date().toISOString();
    const maxIssue = this.locks.reduce((m, l) => Math.max(m, Number(l.issue_number || 0)), 0);
    const explicitIssueNumber =
      body.issue_number != null && Number.isFinite(Number(body.issue_number)) && Number(body.issue_number) > 0
        ? Math.floor(Number(body.issue_number))
        : maxIssue + 1;
    const explicitIssueId =
      body.issue_id != null && Number.isFinite(Number(body.issue_id)) && Number(body.issue_id) > 0
        ? Math.floor(Number(body.issue_id))
        : undefined;
    const rawFairProb = bucketForGate?.smart_model_prob ?? bucketForGate?.model_prob ?? null;
    const derivedFairCents =
      body.model_fair_cents != null && Number.isFinite(Number(body.model_fair_cents))
        ? Math.round(Number(body.model_fair_cents))
        : rawFairProb != null
          ? Math.round((side === 'NO' ? 1 - Number(rawFairProb) : Number(rawFairProb)) * 100)
          : null;
    const entryMidVal =
      body.entry_mid != null && Number.isFinite(Number(body.entry_mid))
        ? Number(Number(body.entry_mid).toFixed(4))
        : null;
    const entryBidVal =
      body.entry_bid != null && Number.isFinite(Number(body.entry_bid))
        ? Number(Number(body.entry_bid).toFixed(4))
        : null;

    const lock: LockRecord = {
      issue_number: explicitIssueNumber,
      ...(explicitIssueId != null ? { issue_id: explicitIssueId } : {}),
      ...(typeof body.repo === 'string' && body.repo.trim() ? { repo: body.repo.trim() } : {}),
      city,
      date,
      market_id: marketId,
      market_type: marketType,
      token_id: tokenId,
      side,
      entry_price: Number(entryPrice.toFixed(4)),
      entry_mid: entryMidVal,
      entry_bid: entryBidVal,
      model_fair_cents: derivedFairCents,
      entry_order_type: entryOrderType,
      limit_buy_price: entryOrderType === EntryOrderType.CONDITIONAL_LIMIT_GTC ? Number(entryPrice.toFixed(4)) : null,
      position_state:
        entryOrderType === EntryOrderType.CONDITIONAL_LIMIT_GTC ? PositionState.ENTRY_PENDING : PositionState.WATCHING,
      execution_mode: String(body.execution_mode || ExecutionMode.SHADOW),
      exit_policy: String(body.exit_policy || ExitPolicy.MARKETABLE_FAK),
      smart_autopilot: smartAutopilot,
      auto_exit_enabled: autoExitEnabled,
      tp_enabled: tpEnabled,
      sl_enabled: slEnabled,
      tp_price: tpEnabled && tpPrice != null ? Number(tpPrice.toFixed(4)) : null,
      sl_price: slEnabled && slPrice != null ? Number(slPrice.toFixed(4)) : null,
      tp_pct: tpPct,
      sl_pct: slPct,
      trailing_stop_enabled:
        (body.trailing_stop_enabled !== undefined ? Boolean(body.trailing_stop_enabled) : smartAutopilot) &&
        autoExitEnabled,
      trailing_offset_pct: Number(body.trailing_offset_pct ?? 8),
      trailing_activation_pct: Number(body.trailing_activation_pct ?? 18),
      profit_ratchet_enabled:
        (body.profit_ratchet_enabled !== undefined ? Boolean(body.profit_ratchet_enabled) : true) && autoExitEnabled,
      break_even_trigger_pct: Number(body.break_even_trigger_pct ?? 15),
      sl_confirm_with_model:
        (body.sl_confirm_with_model !== undefined ? Boolean(body.sl_confirm_with_model) : true) && autoExitEnabled,
      sl_confirm_ticks: Number(body.sl_confirm_ticks ?? 2),
      sl_breach_count: 0,
      metar_auto_stop:
        (body.metar_auto_stop !== undefined ? Boolean(body.metar_auto_stop) : true) && autoExitEnabled,
      auto_sell_99c:
        (body.auto_sell_99c !== undefined ? Boolean(body.auto_sell_99c) : true) && autoExitEnabled,
      max_slippage_pct: Number(body.max_slippage_pct ?? 2),
      tick_size: Number(body.tick_size ?? 0.01),
      usdc_amount: usdcAmount,
      quantity_shares: quantityShares,
      filled_shares: entryOrderType === EntryOrderType.CONDITIONAL_LIMIT_GTC ? 0 : quantityShares,
      peak_bid: entryOrderType === EntryOrderType.CONDITIONAL_LIMIT_GTC ? null : Number(entryPrice.toFixed(4)),
      rule_version: 1,
      locked_at: nowIso,
      status: 'open',
      last_price: Number(rawPrice.toFixed(4)),
      last_pct: 0,
      exit_price: null,
      closed_at: null,
      last_checked_at: nowIso,
    };

    this.locks.push(lock);
    this.persistLocks();
    return { ok: true, lock };
  }

  public updateLockRules(body: Record<string, unknown>): { ok: boolean; error?: string; lock?: LockRecord } {
    this.ensureLoaded();
    const city = String(body.city || '').trim();
    const date = String(body.date || '').trim();
    const rawMid = String(body.market_id || '').trim();
    const marketId = rawMid.includes('|') ? rawMid.split('|')[0] : rawMid;

    const target = this.locks.find(
      (l) => l.status === 'open' && l.city === city && l.date === date && String(l.market_id) === marketId,
    );
    if (!target) {
      return { ok: false, error: 'پوزیشن باز مورد نظر یافت نشد.' };
    }

    const entryPrice =
      body.entry_order_type === EntryOrderType.CONDITIONAL_LIMIT_GTC && body.limit_buy_price != null
        ? Number(body.limit_buy_price)
        : target.entry_price;

    const autoExitEnabled = body.auto_exit_enabled !== false;
    const tpEnabled = body.tp_enabled !== false && autoExitEnabled;
    const slEnabled = body.sl_enabled !== false && autoExitEnabled;
    const tpPrice = body.tp_price != null ? Number(body.tp_price) : target.tp_price ?? null;
    const slPrice = body.sl_price != null ? Number(body.sl_price) : target.sl_price ?? null;

    if (autoExitEnabled) {
      const check = validateExitRules(entryPrice, tpEnabled, tpPrice, slEnabled, slPrice);
      if (!check.valid) {
        return { ok: false, error: check.error };
      }
    }

    target.entry_price = Number(entryPrice.toFixed(4));
    if (body.side === 'YES' || body.side === 'NO') target.side = body.side;
    if (body.execution_mode) target.execution_mode = String(body.execution_mode);
    if (body.entry_order_type) {
      target.entry_order_type = String(body.entry_order_type);
      target.limit_buy_price =
        body.entry_order_type === EntryOrderType.CONDITIONAL_LIMIT_GTC ? Number(entryPrice.toFixed(4)) : null;
      target.position_state =
        body.entry_order_type === EntryOrderType.CONDITIONAL_LIMIT_GTC
          ? PositionState.ENTRY_PENDING
          : PositionState.WATCHING;
      if (body.entry_order_type === EntryOrderType.CONDITIONAL_LIMIT_GTC) {
        target.peak_bid = null;
        target.sl_breach_count = 0;
      } else if (target.peak_bid == null) {
        target.peak_bid = Number(entryPrice.toFixed(4));
      }
    }
    if (body.usdc_amount != null) {
      target.usdc_amount = Number(body.usdc_amount);
      target.quantity_shares = Number((target.usdc_amount / Math.max(0.005, target.entry_price)).toFixed(2));
    }
    target.smart_autopilot = Boolean(body.smart_autopilot);
    target.auto_exit_enabled = autoExitEnabled;
    target.tp_enabled = tpEnabled;
    target.sl_enabled = slEnabled;
    target.tp_price = tpEnabled && tpPrice != null ? Number(tpPrice.toFixed(4)) : null;
    target.sl_price = slEnabled && slPrice != null ? Number(slPrice.toFixed(4)) : null;
    if (body.tp_pct != null) target.tp_pct = Number(body.tp_pct);
    if (body.sl_pct != null) target.sl_pct = Number(body.sl_pct);
    if (body.trailing_stop_enabled !== undefined) {
      target.trailing_stop_enabled = Boolean(body.trailing_stop_enabled) && autoExitEnabled;
    } else if (!autoExitEnabled) {
      target.trailing_stop_enabled = false;
    }
    if (body.trailing_offset_pct != null) target.trailing_offset_pct = Number(body.trailing_offset_pct);
    if (body.trailing_activation_pct != null) target.trailing_activation_pct = Number(body.trailing_activation_pct);
    if (body.profit_ratchet_enabled !== undefined) {
      target.profit_ratchet_enabled = Boolean(body.profit_ratchet_enabled) && autoExitEnabled;
    } else if (!autoExitEnabled) {
      target.profit_ratchet_enabled = false;
    }
    if (body.break_even_trigger_pct != null) target.break_even_trigger_pct = Number(body.break_even_trigger_pct);
    if (body.sl_confirm_with_model !== undefined) {
      target.sl_confirm_with_model = Boolean(body.sl_confirm_with_model) && autoExitEnabled;
    } else if (!autoExitEnabled) {
      target.sl_confirm_with_model = false;
    }
    if (body.sl_confirm_ticks != null) target.sl_confirm_ticks = Number(body.sl_confirm_ticks);
    if (body.metar_auto_stop !== undefined) {
      target.metar_auto_stop = Boolean(body.metar_auto_stop) && autoExitEnabled;
    } else if (!autoExitEnabled) {
      target.metar_auto_stop = false;
    }
    if (body.auto_sell_99c !== undefined) {
      target.auto_sell_99c = Boolean(body.auto_sell_99c) && autoExitEnabled;
    } else if (!autoExitEnabled) {
      target.auto_sell_99c = false;
    }
    if (body.exit_policy) target.exit_policy = String(body.exit_policy);
    if (body.max_slippage_pct != null) target.max_slippage_pct = Number(body.max_slippage_pct);
    if (body.tick_size != null) target.tick_size = Number(body.tick_size);

    target.rule_version = (target.rule_version || 1) + 1;
    target.last_checked_at = new Date().toISOString();
    this.persistLocks();
    return { ok: true, lock: target };
  }

  public unlockPosition(body: Record<string, unknown>): { ok: boolean; error?: string; lock?: LockRecord } {
    this.ensureLoaded();
    const city = String(body.city || '').trim();
    const date = String(body.date || '').trim();
    const rawMid = String(body.market_id || '').trim();
    const marketId = rawMid.includes('|') ? rawMid.split('|')[0] : rawMid;

    const target = this.locks.find(
      (l) => l.status === 'open' && l.city === city && l.date === date && String(l.market_id) === marketId,
    );
    if (!target) {
      return { ok: false, error: 'پوزیشن باز مورد نظر یافت نشد.' };
    }

    const mtype: 'max' | 'min' = target.market_type === 'min' ? 'min' : 'max';
    const mkt = this.getMarketByKey(city, date, mtype);
    const bucket = mkt?.full_distribution?.find((b) => String(b.market_id) === marketId);
    const explicitExitRaw = body.exit_price != null && body.exit_price !== '' ? Number(body.exit_price) : null;
    let currentPrice = target.last_price ?? target.entry_price;
    if (explicitExitRaw != null && Number.isFinite(explicitExitRaw) && explicitExitRaw >= 0 && explicitExitRaw <= 1) {
      currentPrice = explicitExitRaw;
    } else if (bucket?.yes_price != null) {
      currentPrice = target.side === 'NO' ? Number((1 - bucket.yes_price).toFixed(4)) : Number(bucket.yes_price);
    }

    const { pct } = calcCentConsistentPct(target.entry_price, currentPrice);
    target.status = 'closed_manual';
    target.position_state = PositionState.CLOSED;
    target.exit_price = Number(currentPrice.toFixed(4));
    target.last_price = Number(currentPrice.toFixed(4));
    target.outcome_pct = pct ?? 0;
    target.last_pct = pct ?? 0;
    target.closed_at = new Date().toISOString();
    target.close_reason = 'manual_unlock';
    target.latched_exit_reason = 'MANUAL_FORCE_EXIT';
    target.notified_close = false;

    this.persistLocks();
    return { ok: true, lock: target };
  }

  public simulateTick(body: Record<string, unknown>): {
    ok: boolean;
    error?: string;
    message?: string;
    triggered?: boolean;
    peakBid?: number | null;
    ratchetFloor?: number | null;
    ratchetStage?: string | null;
    decision?: unknown;
    execution?: unknown;
  } {
    this.ensureLoaded();
    const city = String(body.city || '').trim();
    const date = String(body.date || '').trim();
    const marketId = String(body.market_id || '').trim();
    const simulatedBid = Number(body.simulated_bid);
    const simulatedAskRaw = body.simulated_ask != null && body.simulated_ask !== '' ? Number(body.simulated_ask) : null;
    const simulatedAsk =
      simulatedAskRaw != null && Number.isFinite(simulatedAskRaw) && simulatedAskRaw > 0 && simulatedAskRaw < 1
        ? simulatedAskRaw
        : simulatedBid;
    const forceMetarEliminated = Boolean(body.force_metar_eliminated);

    if (!Number.isFinite(simulatedBid) || simulatedBid <= 0 || simulatedBid >= 1) {
      return { ok: false, error: 'قیمت شبیه‌سازی باید بین 0.005 و 0.999 باشد.' };
    }

    const target = this.locks.find(
      (l) => l.status === 'open' && l.city === city && l.date === date && String(l.market_id) === marketId,
    );
    if (!target) {
      return { ok: false, error: 'پوزیشن باز مورد نظر یافت نشد.' };
    }

    const mtype: 'max' | 'min' = target.market_type === 'min' ? 'min' : 'max';
    const mkt = this.getMarketByKey(city, date, mtype);
    const bucket = mkt?.full_distribution?.find((b) => String(b.market_id) === marketId);
    const rawMp = bucket?.smart_model_prob ?? bucket?.model_prob ?? null;
    const modelFairPrice =
      rawMp != null ? (target.side === 'NO' ? 1 - Number(rawMp) : Number(rawMp)) : null;

    const pos: PositionRecord = {
      positionId: `${city}:${date}:${marketId}`,
      city,
      cityName: getCityName(city),
      date,
      marketId,
      tokenId: target.token_id || marketId,
      side: target.side || 'YES',
      marketType: mtype,
      bucketLabel: this.findBucketLabel(mkt, marketId),
      entryPrice: target.entry_price,
      quantityShares: target.quantity_shares || 60,
      usdcAmount: target.usdc_amount || 15,
      tickSize: target.tick_size || 0.01,
      executionMode: (target.execution_mode as ExecutionMode) || ExecutionMode.SHADOW,
      entryOrderType: (target.entry_order_type as EntryOrderType) || EntryOrderType.IMMEDIATE_MARKETABLE,
      smartAutopilot: Boolean(target.smart_autopilot),
      limitBuyPrice: target.limit_buy_price ?? null,
      state: (target.position_state as PositionState) || PositionState.WATCHING,
      latchedExitReason: target.latched_exit_reason ?? null,
    };

    const rules: ExitRuleConfig = {
      positionId: pos.positionId,
      autoExitEnabled: target.auto_exit_enabled !== false,
      tpEnabled: target.tp_enabled !== false,
      tpPrice: target.tp_price ?? null,
      slEnabled: target.sl_enabled !== false,
      slPrice: target.sl_price ?? null,
      trailingStopEnabled: Boolean(target.trailing_stop_enabled),
      trailingOffsetPct: target.trailing_offset_pct ?? 8,
      trailingActivationPct: target.trailing_activation_pct ?? 18,
      profitRatchetEnabled: target.profit_ratchet_enabled !== false,
      breakEvenTriggerPct: target.break_even_trigger_pct ?? 15,
      slConfirmWithModel: target.sl_confirm_with_model !== false,
      slConfirmTicks: target.sl_confirm_ticks ?? 2,
      slBreachCount: target.sl_breach_count ?? 0,
      peakBid: target.peak_bid ?? target.entry_price,
      metarAutoStop: target.metar_auto_stop !== false,
      autoSell99c: target.auto_sell_99c !== false,
      exitPolicy: (target.exit_policy as ExitPolicy) || ExitPolicy.MARKETABLE_FAK,
      maxSlippagePct: target.max_slippage_pct ?? 2,
      liquidityVacuumGuardEnabled: this.signalGuardConfig.liquidityVacuumGuardEnabled,
      liquidityVacuumMaxGap: this.signalGuardConfig.liquidityVacuumGapCents / 100,
      version: target.rule_version || 1,
    };

    const snapshot: MarketSnapshot = {
      tokenId: pos.tokenId,
      bestBid: simulatedBid,
      bestAsk: Math.max(simulatedBid, simulatedAsk),
      midPrice: simulatedAsk > simulatedBid ? Number(((simulatedBid + simulatedAsk) / 2).toFixed(4)) : simulatedBid,
      tickSize: pos.tickSize,
      timestampMs: Date.now(),
      intradayEliminated: forceMetarEliminated,
      modelFairPrice,
    };

    if (pos.state === PositionState.ENTRY_PENDING) {
      const entryDec = evaluatePendingEntry(pos, rules, snapshot);
      return {
        ok: true,
        triggered: entryDec.action !== 'NONE',
        peakBid: target.peak_bid ?? null,
        ratchetFloor: null,
        ratchetStage: null,
        decision: entryDec,
        message: entryDec.details,
      };
    }

    const decision = evaluateTrigger(pos, rules, snapshot, SystemHealth.HEALTHY, Date.now());
    target.sl_breach_count = rules.slBreachCount;
    target.peak_bid = rules.peakBid;
    this.persistLocks();

    const ratchet =
      rules.autoExitEnabled && rules.profitRatchetEnabled && rules.peakBid != null
        ? computeProfitRatchetFloor(
            pos.entryPrice,
            rules.peakBid,
            rules.tpEnabled ? rules.tpPrice : null,
            rules.breakEvenTriggerPct,
            pos.tickSize,
          )
        : { floorPrice: null, stageLabel: null };

    if (decision.shouldExit) {
      const plan = buildExitPlan(pos, rules, decision);
      const execResult = simulateSell(plan, snapshot, pos.executionMode);
      const { pct } = calcCentConsistentPct(pos.entryPrice, execResult.avgFillPrice ?? simulatedBid);
      const pctText = pct != null ? `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%` : '';
      return {
        ok: true,
        triggered: true,
        peakBid: rules.peakBid,
        ratchetFloor: ratchet.floorPrice,
        ratchetStage: ratchet.stageLabel,
        decision,
        execution: execResult,
        message: `⚡ [${pos.executionMode}] ${decision.details} | اجرا: ${execResult.message}${pctText ? ` (${pctText})` : ''}`,
      };
    }

    const bidCents = Number((simulatedBid * 100).toFixed(1));
    const entryCents = Number((pos.entryPrice * 100).toFixed(1));
    const pnlPct = entryCents > 0 ? (((bidCents - entryCents) / entryCents) * 100).toFixed(1) : '0.0';
    const ratchetNote =
      ratchet.floorPrice != null
        ? ` | 🔒 قفل سود پلکانی مسلح شد (قله: ${(Number(rules.peakBid) * 100).toFixed(1)}¢ ← کف تضمین‌شده: ${(ratchet.floorPrice * 100).toFixed(1)}¢ — ${ratchet.stageLabel})`
        : rules.autoExitEnabled && rules.profitRatchetEnabled
          ? ` | قله فعلی: ${(Number(rules.peakBid ?? simulatedBid) * 100).toFixed(1)}¢ (فعال‌سازی قفل سود از +${rules.breakEvenTriggerPct}%)`
          : '';
    return {
      ok: true,
      triggered: false,
      peakBid: rules.peakBid,
      ratchetFloor: ratchet.floorPrice,
      ratchetStage: ratchet.stageLabel,
      decision,
      message:
        decision.details !== 'No trigger hit'
          ? `🛡️ ${decision.details}${ratchetNote}`
          : `👁️ در قیمت ${bidCents}¢ (${Number(pnlPct) >= 0 ? '+' : ''}${pnlPct}%) پوزیشن در حالت پایش (WATCHING) باقی می‌ماند.${ratchetNote}`,
    };
  }

  public buildDailyReportText(targetDate?: string, now: Date = new Date()): string {
    this.ensureLoaded();
    const reportDate = (targetDate && /^\d{4}-\d{2}-\d{2}$/.test(targetDate) ? targetDate : formatIranDate(now)) || formatIranDate(now);

    const daily = new Map<string, LockRecord[]>();
    for (const l of this.locks) {
      if (!CLOSED_LOCK_STATUSES.has(l.status)) continue;
      if (!l.closed_at || !l.entry_price || l.exit_price == null) continue;
      const localDate = formatIranDate(l.closed_at);
      if (!localDate) continue;
      const arr = daily.get(localDate);
      if (arr) arr.push(l);
      else daily.set(localDate, [l]);
    }

    const openLocks = this.locks.filter((l) => l.status === 'open');
    const locksToday = daily.get(reportDate) || [];

    if (locksToday.length === 0) {
      const lines: string[] = [
        `📅 <b>گزارش روزانه — ${reportDate}</b> (به وقت ایران)`,
        '',
        '📭 امروز هیچ معاملهٔ بسته‌شده‌ای ثبت نشده است.',
      ];

      if (openLocks.length > 0) {
        lines.push('');
        lines.push(`🔓 <b>پوزیشن‌های باز فعلی (${openLocks.length} مورد):</b>`);
        for (const ol of openLocks.slice(0, 10)) {
          const mtype: 'max' | 'min' = ol.market_type === 'min' ? 'min' : 'max';
          const mkt = this.getMarketByKey(ol.city, ol.date, mtype);
          const label = this.findBucketLabel(mkt, ol.market_id);
          const name = getCityName(ol.city);
          const entryC = toCents(ol.entry_price);
          const lastC = toCents(ol.last_price ?? ol.entry_price);
          const { pctInt } = calcCentConsistentPct(ol.entry_price, ol.last_price ?? ol.entry_price);
          const pctStr = pctInt != null ? `${pctInt >= 0 ? '+' : ''}${pctInt}%` : '0%';
          const sideTag = ol.side === 'NO' ? ' [NO]' : '';
          const link = buildPolymarketUrl(ol.city, ol.date, mtype === 'min');
          lines.push(` • <a href="${link}">${name}</a> (${ol.date}) ${label}${sideTag}: ${entryC ?? '-'}¢ → ${lastC ?? '-'}¢ (${pctStr})`);
        }
      } else {
        lines.push('🔓 در حال حاضر هیچ پوزیشن بازی فعال نیست.');
      }

      if (daily.size > 0) {
        const lastClosedDate = [...daily.keys()].sort().pop()!;
        const lastCount = daily.get(lastClosedDate)?.length || 0;
        lines.push('');
        lines.push(`ℹ️ آخرین روز دارای معاملهٔ بسته‌شده: <b>${lastClosedDate}</b> (${lastCount} معامله)`);
      }

      return lines.join('\n');
    }

    const reasonMap: Record<string, string> = {
      closed_resolved: 'تسویه نهایی بازار',
      closed_auto_tp: 'سیو سود خودکار (TP)',
      closed_auto_sl: 'حد ضرر خودکار (SL)',
      closed_auto_metar: 'خروج هوشمند دمای فرودگاه (METAR)',
      closed_auto_trailing: 'تریلینگ استاپ خودکار',
      closed_auto_ratchet: 'قفل سود پلکانی (Profit Ratchet)',
      closed_manual: 'خروج دستی',
    };

    const groupedDay = groupDailyClosedLocks(locksToday);

    const formatSection = (section: DailyMarketSectionSummary): string | null => {
      if (section.tradeCount === 0) return null;
      const isMin = section.marketType === 'min';
      const secIcon = isMin ? '❄️' : '🔥';
      const secTitle = isMin ? 'بازار کمینه (MIN)' : 'بازار بیشینه (MAX)';
      const secResult =
        section.totalPnlUsd != null
          ? `${formatSignedUsd(section.totalPnlUsd)} (${formatSignedPct(section.combinedPct)})`
          : formatSignedPct(section.combinedPct);
      const secRecordParts = [`${section.winCount} برد`, `${section.lossCount} باخت`];
      if (section.flatCount > 0) secRecordParts.push(`${section.flatCount} سر‌به‌سر`);

      const sectionLines: string[] = [
        `${secIcon} <b>${secTitle}</b> — جمع: <b>${secResult}</b> (${section.groupCount} بازار | ${section.tradeCount} معامله | ${secRecordParts.join(' • ')})`,
      ];

      for (const group of section.groups) {
        const link = buildPolymarketUrl(group.city, group.date, isMin);
        const mkt = this.getMarketByKey(group.city, group.date, section.marketType);
        const unitSym = mkt?.unit || '';
        const groupResult =
          group.totalPnlUsd != null
            ? `${formatSignedUsd(group.totalPnlUsd)} (${formatSignedPct(group.combinedPct)})`
            : formatSignedPct(group.combinedPct);
        const groupEmoji = (group.totalPnlUsd ?? group.combinedPct) > 0 ? '🟢' : (group.totalPnlUsd ?? group.combinedPct) < 0 ? '🔴' : '⚪';
        const groupCountNote = group.tradeCount > 1 ? ` [${group.tradeCount} پوزیشن]` : '';
        const resultLabel = group.hasWeightedRoi ? 'برآیند نهایی' : group.tradeCount > 1 ? 'میانگین برآیند' : 'برآیند';

        sectionLines.push('');
        sectionLines.push(
          `<a href="${link}">${group.cityName}</a> — ${group.date}${groupCountNote} | ${groupEmoji} ${resultLabel}: <b>${groupResult}</b>`,
        );

        for (const pos of group.positions) {
          const l = pos.lock;
          const label = this.findBucketLabel(mkt, l.market_id);
          const reason =
            l.latched_exit_reason === 'PROFIT_RATCHET'
              ? 'قفل سود پلکانی (Profit Ratchet)'
              : reasonMap[l.status] || 'خروج دستی';
          const entryStr = pos.entryCents != null ? `${pos.entryCents}¢` : '-';
          const exitStr = pos.exitCents != null ? `${pos.exitCents}¢` : '-';
          const pctStr = pos.pctInt != null ? `${pos.pctInt >= 0 ? '+' : ''}${pos.pctInt}%` : '-';
          const usdSuffix = pos.pnlUsd != null ? ` | ${formatSignedUsd(pos.pnlUsd)}` : '';
          const color = (pos.pct ?? 0) > 0 ? '🟢' : (pos.pct ?? 0) < 0 ? '🔴' : '⚪';
          const sideTag = l.side === 'NO' ? ' [NO]' : '';

          sectionLines.push(` ${color} ${label}${sideTag}: ${entryStr} → ${exitStr} (${pctStr}${usdSuffix})`);
          const actualTemp = l.actual_temp ?? mkt?.actual_temp;
          if (mkt?.forecast_mean != null || actualTemp != null) {
            const tempParts: string[] = [];
            if (mkt?.forecast_mean != null) tempParts.push(`مدل: ${Number(mkt.forecast_mean).toFixed(1)}${unitSym}`);
            if (actualTemp != null) tempParts.push(`واقعی: ${Number(actualTemp).toFixed(1)}${unitSym}`);
            sectionLines.push(`    🌡 ${tempParts.join(' | ')}`);
          }
          sectionLines.push(`    ⏱ ${formatIranTimeRange(l.locked_at, l.closed_at)} (${reason})`);
        }
      }

      return sectionLines.join('\n');
    };

    const sectionBlocks = [formatSection(groupedDay.max), formatSection(groupedDay.min)].filter(
      (b): b is string => b != null,
    );

    const overallVal = groupedDay.totalPnlUsd ?? groupedDay.combinedPct;
    const sign = overallVal > 0 ? '🟢' : overallVal < 0 ? '🔴' : '⚪';
    const overallLabel = groupedDay.totalPnlUsd != null ? 'برآیند کل' : 'میانگین برآیند';
    const overallResult =
      groupedDay.totalPnlUsd != null
        ? `${formatSignedUsd(groupedDay.totalPnlUsd)} (${formatSignedPct(groupedDay.combinedPct)})`
        : formatSignedPct(groupedDay.combinedPct);
    const recordParts = [`${groupedDay.winCount} برد`, `${groupedDay.lossCount} باخت`];
    if (groupedDay.flatCount > 0) recordParts.push(`${groupedDay.flatCount} سر‌به‌سر`);
    const openFooter =
      openLocks.length > 0 ? `\n\n🔓 پوزیشن‌های باز فعلی: <b>${openLocks.length}</b> مورد` : '';
    const header =
      `📅 <b>گزارش روزانه — ${reportDate}</b> (به وقت ایران)\n\n` +
      `${sign} ${overallLabel}: <b>${overallResult}</b> (${groupedDay.groupCount} بازار | ${groupedDay.tradeCount} معامله | ${recordParts.join(' • ')})`;
    return `${header}\n\n${sectionBlocks.join('\n\n──────────\n\n')}${openFooter}`;
  }
}

export const dataStore = new WeatherDataStore();
export { toCents };
