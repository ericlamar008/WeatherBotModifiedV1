import { computeProfitRatchetFloor } from './autoExitEngine';
import {
  BUCKET_PLAUSIBILITY_MIN,
  CLOSED_LOCK_STATUSES,
  EV_GATE_THRESHOLD,
  RESOLVED_LIKE_STATUSES,
  calcCentConsistentPct,
  labelForRange,
  type CityFormProfile,
  type DistributionBucket,
  type MarketRecord,
} from './calibrationEngine';
import type { LockRecord, WeatherDataStore } from './dataStore';
import {
  formatSignedPct,
  formatSignedUsd,
  groupDailyClosedLocks,
  type DailyMarketGroup,
} from './dailyReportGrouping';
import type { SignalHealthAssessment } from './signalQualityEngine';
import { getCityClimateDna } from './cityClimateDna';
import { buildStrategyLabSummary } from './strategyPlaybookEngine';
import {
  LOCATIONS,
  US_CITIES,
  buildPolymarketUrl,
  formatIranDate,
  formatIranDateTime,
  getCityName,
  hoursLeftStr,
  localDayStatus,
} from './locations';

const DAILY_PNL_VISIBLE_DAYS = 5;
const GITHUB_REPO = process.env.GITHUB_REPOSITORY || 'ericlamar008/WeatherBotModifiedV1';

function escapeHtml(val: unknown): string {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeJsStr(val: unknown): string {
  return String(val ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/"/g, '&quot;')
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e');
}

function mainSignalMarketId(market: MarketRecord): string | null {
  if (market.smart_main_market_id) return String(market.smart_main_market_id);
  const allocation = market.committed_allocation || market.live_allocation || [];
  for (const a of allocation) {
    if (a.role === 'main_signal' && a.market_id != null) {
      return String(a.market_id);
    }
  }
  return null;
}

function signalBadgeHtml(isMain: boolean, isSmartMain: boolean, evVal: number | null | undefined): string {
  const ev = evVal ?? 0;
  const activeMain = Boolean(isSmartMain || isMain);
  const smartTag = isSmartMain && !isMain ? ' (هوشمند)' : '';
  if (activeMain && ev >= EV_GATE_THRESHOLD) {
    return `<span class="signal-badge signal-green">🟢 سیگنال نهایی${smartTag}</span>`;
  }
  if (activeMain) {
    return `<span class="signal-badge signal-blue">🔵 محتمل‌ترین${smartTag}</span>`;
  }
  if (ev >= EV_GATE_THRESHOLD) {
    return '<span class="signal-badge signal-purple">🟣 ارزش بالا</span>';
  }
  return '';
}

function formatPctParen(pctVal: number | null | undefined, pct3hVal: number | null | undefined = null): string {
  if (pctVal == null && pct3hVal == null) return '';
  const v10 = Number(pctVal ?? pct3hVal ?? 0);
  const v3 = pct3hVal != null ? Number(pct3hVal) : null;
  if (v3 != null) {
    const c10 = Math.abs(v10) < 0.05 ? 'chg-zero' : v10 > 0 ? 'chg-pos' : 'chg-neg';
    const c3 = Math.abs(v3) < 0.05 ? 'chg-zero' : v3 > 0 ? 'chg-pos' : 'chg-neg';
    const s10 = Math.abs(v10) < 0.05 ? '0.0%' : `${v10 > 0 ? '+' : ''}${v10.toFixed(1)}%`;
    const s3 = Math.abs(v3) < 0.05 ? '0.0%' : `${v3 > 0 ? '+' : ''}${v3.toFixed(1)}%`;
    return (
      ` <span class="${c10}" title="تغییر نسبت به اسکن قبلی">(${s10})</span>` +
      `<div style="font-size:10.5px;color:var(--text-dim);line-height:1.2;margin-top:2px;direction:ltr" ` +
      `title="تغییر نسبت به اسکن ۳ ساعته اخیر">(3h: <span class="${c3}">${s3}</span>)</div>`
    );
  }
  if (Math.abs(v10) < 0.05) return ' <span class="chg-zero">(0.0%)</span>';
  const css = v10 > 0 ? 'chg-pos' : 'chg-neg';
  return ` <span class="${css}">(${v10 > 0 ? '+' : ''}${v10.toFixed(1)}%)</span>`;
}

function formatEvCell(v: number | null | undefined): string {
  if (v == null) return '-';
  const ep = v * 100;
  const ecss = ep > 0 ? 'win' : ep < 0 ? 'loss' : '';
  const esign = ep > 0 ? '+' : '';
  return ecss ? `<span class="${ecss}">${esign}${ep.toFixed(1)}%</span>` : `${ep.toFixed(1)}%`;
}

function gateBadgeHtml(gd: CityFormProfile['gate_decision'], reason?: string): string {
  const titleAttr = reason ? ` title="${escapeHtml(reason)}"` : '';
  if (gd === 'revert_to_shadow') {
    return `<span class="gate-badge"${titleAttr}>🛡️ سوئیچ به مدل Shadow (حذف اورکورکشن)</span>`;
  }
  if (gd === 'sign_flip_damped') {
    return `<span class="gate-badge"${titleAttr} style="background:var(--amber-bg);color:var(--amber);border-color:#b4530944">🍂 ترمز تغییر فصل فعال</span>`;
  }
  if (gd === 'smart_submodel_blend') {
    return `<span class="gate-badge"${titleAttr} style="background:var(--blue-bg);color:var(--blue);border-color:#2563eb44">⚖️ ترکیب نجات‌بخش زیرمدل‌ها (BMA)</span>`;
  }
  return `<span class="gate-badge"${titleAttr} style="background:var(--green-bg);color:var(--green);border-color:#16a34a44">✅ کالیبره سودمند</span>`;
}

function healthBadgeHtml(health: SignalHealthAssessment | null | undefined): string {
  if (!health) return '<span style="color:var(--text-dim);font-size:11px">-</span>';
  const cls =
    health.tier === 'STABLE'
      ? 'health-stable'
      : health.tier === 'DEGRADING'
        ? 'health-warn'
        : 'health-fragile';
  const icon =
    health.tier === 'STABLE' ? '🟢' : health.tier === 'DEGRADING' ? '🟡' : health.tier === 'NO_TRADE' ? '⛔' : '🔴';
  const tooltip =
    health.flags.length > 0
      ? health.flags.map((f) => `• ${f.message}`).join('\n')
      : 'سیگنال پایدار است — اسپرد، لبه مدل و حاشیه مرز مناسب هستند.';
  const shortTag =
    health.tier === 'NO_TRADE'
      ? 'ممنوع'
      : health.tier === 'FRAGILE'
        ? 'شکننده'
        : health.tier === 'DEGRADING'
          ? 'احتیاط'
          : 'پایدار';
  return (
    `<span class="health-badge ${cls}" title="${escapeHtml(tooltip)}">` +
    `${icon} ${health.score} <small style="font-weight:600">(${shortTag})</small></span>`
  );
}

function bucketTableHtml(
  citySlug: string,
  cityName: string,
  date: string,
  unitSym: string,
  fullDistribution: DistributionBucket[],
  lockedKeys: Set<string>,
  openLocksMap: Map<string, LockRecord>,
  mainId: string | null,
  marketType: 'max' | 'min',
  signalTiering?: MarketRecord['signal_tiering'],
): string {
  if (!fullDistribution || fullDistribution.length === 0) {
    return '<div class="empty">داده‌ای موجود نیست.</div>';
  }

  const rows: string[] = [
    '<table><thead><tr><th>باکت</th><th>احتمال مدل (هوشمند)</th><th>احتمال بازار (YES)</th>' +
      '<th>قیمت YES</th><th>باور نهایی</th><th>EV</th><th>سلامت سیگنال</th><th>عملیات</th></tr></thead><tbody>',
  ];
  let hasVisible = false;

  for (const b of fullDistribution) {
    const isElim = Boolean(b.intraday_eliminated);
    const isPlausible =
      Math.max(Number(b.smart_model_prob ?? b.model_prob ?? 0), Number(b.yes_price ?? 0)) >= BUCKET_PLAUSIBILITY_MIN;
    if (isPlausible) hasVisible = true;

    const label = labelForRange(b.range, unitSym);
    const modelProb = b.smart_model_prob ?? b.model_prob ?? null;
    const rawModelProb = b.model_prob ?? null;
    const yesPrice = b.yes_price ?? null;

    let m3hChg = b.model_prob_6h_change ?? b.model_prob_change ?? null;
    if ((m3hChg == null || Math.abs(m3hChg) < 0.0005) && rawModelProb != null && b.prev_scan6h_model_prob != null) {
      m3hChg = Number((rawModelProb - b.prev_scan6h_model_prob).toFixed(4));
    }
    if (m3hChg == null) m3hChg = 0;

    const m10mChg = b.model_prob_10m_change ?? b.model_prob_change ?? m3hChg;
    let smartM3hChg = m3hChg;
    let smartM10mChg = m10mChg;
    if (isElim && b.prev_scan6h_model_prob != null && b.prev_scan6h_model_prob > 0.0005) {
      smartM3hChg = -Number(b.prev_scan6h_model_prob.toFixed(4));
      smartM10mChg = smartM3hChg;
    } else if (
      Math.abs(smartM3hChg) < 0.0005 &&
      modelProb != null &&
      b.prev_scan6h_model_prob != null &&
      Math.abs(modelProb - b.prev_scan6h_model_prob) >= 0.0005
    ) {
      smartM3hChg = Number((modelProb - b.prev_scan6h_model_prob).toFixed(4));
      if (Math.abs(smartM10mChg) < 0.0005) smartM10mChg = smartM3hChg;
    }

    let p10mChg = b.yes_price_10m_change ?? null;
    if (
      (p10mChg == null || Math.abs(p10mChg) < 0.0005) &&
      yesPrice != null &&
      b.prev_10m_yes_price != null &&
      Math.abs(yesPrice - b.prev_10m_yes_price) >= 0.0005
    ) {
      p10mChg = Number((yesPrice - b.prev_10m_yes_price).toFixed(4));
    }
    if (p10mChg == null) p10mChg = b.yes_price_change ?? 0;

    let p10mPct = b.yes_price_10m_pct_change ?? null;
    if ((p10mPct == null || (Math.abs(p10mPct) < 0.05 && Math.abs(p10mChg) >= 0.0005)) && yesPrice != null) {
      const prev10mP = b.prev_10m_yes_price ?? yesPrice - p10mChg;
      if (Math.abs(p10mChg) < 0.0005) p10mPct = 0;
      else if (prev10mP > 0.001) p10mPct = Number(((p10mChg / prev10mP) * 100).toFixed(1));
      else p10mPct = Number((p10mChg * 100).toFixed(1));
    }

    // Always compute live 3h price delta against stored 3h anchor if the cached 6h/3h change is stale or 0
    const ref3h =
      b.scan6h_yes_price != null && yesPrice != null && Math.abs(yesPrice - b.scan6h_yes_price) >= 0.0005
        ? b.scan6h_yes_price
        : (b.prev_scan6h_yes_price ?? b.scan6h_yes_price ?? null);
    let p3hChg = b.yes_price_6h_change ?? null;
    if (yesPrice != null && ref3h != null && (p3hChg == null || Math.abs(p3hChg) < 0.0005)) {
      const liveDiff = Number((yesPrice - ref3h).toFixed(4));
      if (Math.abs(liveDiff) >= 0.0005) p3hChg = liveDiff;
    }
    if (p3hChg == null) p3hChg = 0;

    let p3hPct = b.yes_price_6h_pct_change ?? null;
    if ((p3hPct == null || (Math.abs(p3hPct) < 0.05 && Math.abs(p3hChg) >= 0.0005)) && yesPrice != null) {
      const prev3hP = yesPrice - p3hChg;
      if (Math.abs(p3hChg) < 0.0005) p3hPct = 0;
      else if (prev3hP > 0.001) p3hPct = Number(((p3hChg / prev3hP) * 100).toFixed(1));
      else p3hPct = Number((p3hChg * 100).toFixed(1));
    }

    let modelStrSmart = modelProb != null ? `${(modelProb * 100).toFixed(1)}%` : '-';
    if (modelProb != null) {
      modelStrSmart += formatPctParen(smartM10mChg * 100, smartM3hChg * 100);
    }
    let modelStrLeg = rawModelProb != null ? `${(rawModelProb * 100).toFixed(1)}%` : modelStrSmart;
    if (rawModelProb != null) {
      modelStrLeg += formatPctParen(m10mChg * 100, m3hChg * 100);
    }
    const modelStr = `<span class="smart-val">${modelStrSmart}</span><span class="legacy-val" style="display:none">${modelStrLeg}</span>`;

    let marketStr = yesPrice != null ? `${(yesPrice * 100).toFixed(1)}%` : '-';
    if (yesPrice != null) {
      marketStr += formatPctParen(p10mChg * 100, p3hChg * 100);
    }

    let priceStr = yesPrice != null ? yesPrice.toFixed(3) : '-';
    if (yesPrice != null) {
      priceStr += formatPctParen(p10mPct, p3hPct);
    }

    const beliefVal = b.smart_belief_prob ?? b.belief_prob ?? null;
    const rawBeliefVal = b.belief_prob ?? null;
    const beliefStrSmart = beliefVal != null ? `${(beliefVal * 100).toFixed(1)}%` : '-';
    const beliefStrLeg = rawBeliefVal != null ? `${(rawBeliefVal * 100).toFixed(1)}%` : beliefStrSmart;
    const beliefStr = `<span class="smart-val">${beliefStrSmart}</span><span class="legacy-val" style="display:none">${beliefStrLeg}</span>`;

    const evVal = b.smart_ev ?? b.ev ?? null;
    const rawEvVal = b.ev ?? null;
    const evStr = `<span class="smart-val">${formatEvCell(evVal)}</span><span class="legacy-val" style="display:none">${formatEvCell(rawEvVal ?? evVal)}</span>`;

    const marketId = String(b.market_id ?? '');
    const yesToken = String(b.yes_token_id ?? '');
    const noToken = String(b.no_token_id ?? '');
    const isMain = !isElim && mainId != null && marketId === mainId;
    const isSmartMain = Boolean(b.is_smart_main);
    const twoBucketPair = signalTiering?.highCertaintyTwoBucket || signalTiering?.twoBucketSuggestion || null;
    const isPairPrimary = Boolean(!isElim && twoBucketPair && marketId === twoBucketPair.primaryMarketId);
    const isPairSecondary = Boolean(!isElim && twoBucketPair && marketId === twoBucketPair.secondaryMarketId);
    const isTwoBucketMember = isPairPrimary || isPairSecondary;
    const twoBucketTagHtml = isTwoBucketMember && twoBucketPair
      ? ` <span class="two-bucket-tag" title="${escapeHtml(twoBucketPair.reason)}">🛡️ زوج ۲-باکتی (${isPairPrimary ? '۱/۲' : '۲/۲'} · ${twoBucketPair.combinedModelProbPct}٪)</span>`
      : '';
    const labelHtml =
      `<span class="ltr-inline" style="font-weight:600">${escapeHtml(label)}</span> ` +
      (!isElim ? signalBadgeHtml(isMain, isSmartMain, evVal) : '') +
      twoBucketTagHtml;

    const lockKey = `${citySlug}|${date}|${marketId}`;
    const isLocked = lockedKeys.has(lockKey);
    const statusSpan = marketId ? `<span class="lock-status" id="lockstatus-${escapeHtml(marketId)}"></span>` : '';
    let actionHtml = '';

    const health = b.signal_health;
    const healthScore = health ? health.score : 100;
    const healthTier = health ? health.tier : 'STABLE';
    const healthSummary = health
      ? health.flags.map((f) => f.message).join(' | ')
      : '';
    const spreadCJs = health?.spreadCents != null ? health.spreadCents.toFixed(1) : 'null';
    const edgeCJs = health?.modelEdgeCents != null ? health.modelEdgeCents.toFixed(1) : 'null';
    const bzJs = health?.boundaryZ != null ? health.boundaryZ.toFixed(2) : 'null';
    const hbJs = health?.hardBlocked ? 'true' : 'false';

    if (yesPrice != null && marketId) {
      const mpJs = modelProb == null ? 'null' : modelProb.toFixed(4);
      const bpJs = beliefVal == null ? 'null' : beliefVal.toFixed(4);
      const evJs = evVal == null ? 'null' : evVal.toFixed(4);
      const healthCtxFields =
        `,healthScore:${healthScore},healthTier:'${escapeJsStr(healthTier)}',` +
        `healthSummary:'${escapeJsStr(healthSummary)}',spreadCents:${spreadCJs},` +
        `modelEdgeCents:${edgeCJs},boundaryZ:${bzJs},hardBlocked:${hbJs}`;

      if (isLocked) {
        const lockObj = openLocksMap.get(lockKey);
        const lSide = lockObj?.side || 'YES';
        const lEntry = Number(lockObj?.entry_price ?? yesPrice);
        const lTp = Number(lockObj?.tp_price ?? Math.min(0.99, lEntry * 1.35));
        const lSl = Number(lockObj?.sl_price ?? Math.max(0.01, lEntry * 0.72));
        const lUsdc = Number(lockObj?.usdc_amount ?? 15);
        const lExec = lockObj?.execution_mode || 'SHADOW';
        const lOtype = lockObj?.entry_order_type || 'IMMEDIATE_MARKETABLE';
        const lAuto = lockObj?.smart_autopilot !== false ? 'true' : 'false';
        const lAutoExit = lockObj?.auto_exit_enabled !== false ? 'true' : 'false';
        const lTpEn = lockObj?.tp_enabled !== false ? 'true' : 'false';
        const lSlEn = lockObj?.sl_enabled !== false ? 'true' : 'false';
        const lRatchetEn = lockObj?.profit_ratchet_enabled !== false ? 'true' : 'false';
        const lBreakEven = Number(lockObj?.break_even_trigger_pct ?? 15);
        const lTrailEn = lockObj?.trailing_stop_enabled ? 'true' : 'false';
        const lTrailOff = Number(lockObj?.trailing_offset_pct ?? 8);
        const lTrailAct = Number(lockObj?.trailing_activation_pct ?? 18);
        const lSlConf = lockObj?.sl_confirm_with_model !== false ? 'true' : 'false';
        const lMetarStop = lockObj?.metar_auto_stop !== false ? 'true' : 'false';
        const lSell99 = lockObj?.auto_sell_99c !== false ? 'true' : 'false';
        const lExitPol = lockObj?.exit_policy || 'MARKETABLE_FAK';
        const lSlip = Number(lockObj?.max_slippage_pct ?? 2);
        const lTick = Number(lockObj?.tick_size ?? 0.01);
        const lPeakJs = lockObj?.peak_bid != null ? Number(lockObj.peak_bid).toFixed(4) : 'null';

        const editCall =
          `openOrderModal({mode:'edit',city:'${escapeJsStr(citySlug)}',cityName:'${escapeJsStr(cityName)}',` +
          `date:'${escapeJsStr(date)}',marketId:'${escapeJsStr(marketId)}',tokenId:'${escapeJsStr(yesToken)}',` +
          `noTokenId:'${escapeJsStr(noToken)}',side:'${escapeJsStr(lSide)}',yesPrice:${yesPrice.toFixed(4)},` +
          `entryPrice:${lEntry.toFixed(4)},existingTpPrice:${lTp.toFixed(4)},existingSlPrice:${lSl.toFixed(4)},` +
          `usdcAmount:${lUsdc},executionMode:'${escapeJsStr(lExec)}',entryOrderType:'${escapeJsStr(lOtype)}',` +
          `smartAutopilot:${lAuto},autoExitEnabled:${lAutoExit},tpEnabled:${lTpEn},slEnabled:${lSlEn},` +
          `profitRatchetEnabled:${lRatchetEn},breakEvenTriggerPct:${lBreakEven},trailingStopEnabled:${lTrailEn},` +
          `trailingOffsetPct:${lTrailOff},trailingActivationPct:${lTrailAct},slConfirmWithModel:${lSlConf},` +
          `metarAutoStop:${lMetarStop},autoSell99c:${lSell99},exitPolicy:'${escapeJsStr(lExitPol)}',` +
          `maxSlippagePct:${lSlip},tickSize:${lTick},peakBid:${lPeakJs},` +
          `label:'${escapeJsStr(label)}',marketType:'${marketType}',` +
          `modelProb:${mpJs},beliefProb:${bpJs},ev:${evJs}${healthCtxFields}})`;
        const unlockCall = `unlockBucket('${escapeJsStr(citySlug)}','${escapeJsStr(cityName)}','${escapeJsStr(date)}','${escapeJsStr(marketId)}','${escapeJsStr(label)}')`;

        actionHtml =
          '<span class="locked-badge">🔒 پوزیشن فعال ✔</span>' +
          '<div style="display:flex;align-items:center;justify-content:center;gap:4px">' +
          `<button type="button" class="edit-btn" onclick="${editCall}">⚙️ تنظیمات TP/SL</button>` +
          `<button type="button" class="unlock-btn" onclick="${unlockCall}">حذف قفل / فروش</button>` +
          '</div>' +
          statusSpan;
      } else {
        const quickLockCall =
          `quickLockBucket('${escapeJsStr(citySlug)}','${escapeJsStr(cityName)}','${escapeJsStr(date)}',` +
          `'${escapeJsStr(marketId)}','${escapeJsStr(yesToken)}','YES',${yesPrice.toFixed(4)},` +
          `'${escapeJsStr(label)}','${marketType}')`;
        const createCall =
          `openOrderModal({mode:'create',city:'${escapeJsStr(citySlug)}',cityName:'${escapeJsStr(cityName)}',` +
          `date:'${escapeJsStr(date)}',marketId:'${escapeJsStr(marketId)}',tokenId:'${escapeJsStr(yesToken)}',` +
          `noTokenId:'${escapeJsStr(noToken)}',side:'YES',yesPrice:${yesPrice.toFixed(4)},` +
          `label:'${escapeJsStr(label)}',marketType:'${marketType}',modelProb:${mpJs},beliefProb:${bpJs},ev:${evJs}${healthCtxFields}})`;

        actionHtml =
          '<div style="display:flex;align-items:center;justify-content:center;gap:6px;flex-wrap:wrap">' +
          `<button type="button" class="quick-lock-btn" title="ثبت مستقیم قفل معمولی" onclick="${quickLockCall}">🔒 قفل معمولی</button>` +
          `<button type="button" class="lock-btn" title="باز کردن پنل پیشرفته خرید و تنظیم اتوماتیک TP/SL" onclick="${createCall}">⚡ خرید و تنظیم اتوماتیک</button>` +
          '</div>' +
          statusSpan;
      }
    }

    const rowClasses: string[] = [];
    if (!isPlausible) rowClasses.push('low-plausibility-row');
    if (isSmartMain) rowClasses.push('smart-main-row');
    if (isTwoBucketMember) rowClasses.push('two-bucket-pair-row');
    if (healthScore < 55) rowClasses.push('fragile-bucket-row');
    const clsAttr = rowClasses.length > 0 ? ` class="${rowClasses.join(' ')}"` : '';
    const styleAttr = !isPlausible ? ' style="display:none"' : '';
    rows.push(
      `<tr${clsAttr} data-health-score="${healthScore}"${styleAttr}><td>${labelHtml}</td><td class="ltr-inline">${modelStr}</td>` +
        `<td class="ltr-inline">${marketStr}</td><td class="ltr-inline">${priceStr}</td>` +
        `<td class="ltr-inline" style="font-weight:600">${beliefStr}</td><td class="ltr-inline">${evStr}</td>` +
        `<td>${healthBadgeHtml(health)}</td><td>${actionHtml}</td></tr>`,
    );
  }

  if (!hasVisible) {
    return '<div class="empty">داده‌ای موجود نیست.</div>';
  }
  rows.push('</tbody></table>');
  return rows.join('');
}

function submodelBarHtml(m: MarketRecord): string {
  const modelsRaw = m.model_means_raw || {};
  const prof = m.city_form || null;
  const rawUnit = String(m.unit || '').replace('°', '');
  const unitSym = rawUnit ? `°${rawUnit}` : '';
  const isF = rawUnit === 'F';
  const modelSpread = m.model_spread;
  const obsTemp = m.observed_intraday_temp;
  const dna = getCityClimateDna(m.city);
  const tiering = m.signal_tiering || null;
  if (Object.keys(modelsRaw).length === 0 && !prof && obsTemp == null && !tiering?.badgeLabel) return '';

  const bestM = prof?.best_submodel || null;
  const worstM = prof?.worst_submodel || null;
  const weights = (m.dna_weights && Object.keys(m.dna_weights).length > 0 ? m.dna_weights : prof?.submodel_weights) || {};
  const shadowSet = new Set(dna.shadowModels);

  // Order models: active weighted models descending first, then remaining active, then shadow-only
  const modelEntries = Object.entries(modelsRaw)
    .filter(([, v]) => v != null && Number.isFinite(Number(v)))
    .map(([name, val]) => {
      const w = name in weights ? Number(weights[name]) : 0;
      const isActive = w > 0.005;
      const isShadowOnly = shadowSet.has(name) && !isActive;
      return { name, val: Number(val), w, isActive, isShadowOnly };
    })
    .sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      if (a.isActive && b.isActive && Math.abs(b.w - a.w) > 0.001) return b.w - a.w;
      if (a.isShadowOnly !== b.isShadowOnly) return a.isShadowOnly ? 1 : -1;
      return a.name.localeCompare(b.name);
    });

  const modelChips = modelEntries.map((entry) => {
    let cls = 'sm-chip';
    let tip = entry.isActive
      ? `سهم در پیش‌بینی ربات: ${Math.round(entry.w * 100)}٪`
      : entry.isShadowOnly
        ? 'مدل سایه (فعلاً در میانگین ربات لحاظ نمی‌شود و فقط رصد می‌شود)'
        : 'فعلاً وزن فعال ندارد';
    if (bestM === entry.name) {
      cls += ' sm-best';
      tip = `دقیق‌ترین مدل اخیر • ${tip}`;
    } else if (worstM === entry.name && bestM !== entry.name) {
      cls += ' sm-worst';
      tip = `ضعیف‌ترین مدل اخیر • ${tip}`;
    } else if (entry.isShadowOnly) {
      cls += ' sm-shadow';
    }
    const weightTag = entry.isActive
      ? `<span class="sm-w">${Math.round(entry.w * 100)}%</span>`
      : entry.isShadowOnly
        ? `<span class="sm-w sm-w-shadow">سایه</span>`
        : '';
    return `<span class="${cls}" title="${escapeHtml(tip)}"><b>${escapeHtml(entry.name.toUpperCase())}</b> ${entry.val.toFixed(1)}${escapeHtml(unitSym)}${weightTag}</span>`;
  });

  // Compact consensus/spread indicator in plain Persian
  const metaParts: string[] = [];
  if (modelSpread != null && Number(modelSpread) > 0) {
    const sp = Number(modelSpread);
    const highDisagree = sp >= (isF ? 2.2 : 1.2);
    const moderate = sp >= (isF ? 1.2 : 0.7);
    const spLabel = highDisagree ? 'اختلاف بالا' : moderate ? 'اختلاف متوسط' : 'هماهنگ';
    const spCls = highDisagree ? 'sm-meta sm-meta-warn' : moderate ? 'sm-meta' : 'sm-meta sm-meta-ok';
    metaParts.push(
      `<span class="${spCls}" title="پراکندگی (اختلاف) بین پیش‌بینی مدل‌های فعال هواشناسی">پراکندگی: <b class="ltr-inline">±${sp.toFixed(1)}${escapeHtml(unitSym)}</b> (${spLabel})</span>`,
    );
  }

  const locCfg = LOCATIONS[m.city];
  const isProxyObs = Boolean(
    m.observed_intraday_source === 'proxy_metar' ||
      (locCfg?.resolve_source === 'hko' && m.observed_intraday_source !== 'hko_official'),
  );
  const obsDateOk = !m.observed_intraday_date || m.observed_intraday_date === m.date;
  if (obsTemp != null && !isProxyObs && obsDateOk) {
    const srcTag = m.observed_intraday_source === 'hko_official' ? 'رسمی HKO' : 'ایستگاه METAR';
    metaParts.push(
      `<span class="sm-meta sm-meta-obs" title="دمای واقعی ثبت‌شده تا این لحظه در ${escapeHtml(srcTag)}">دمای فعلی ثبت‌شده: <b class="ltr-inline">${Number(obsTemp).toFixed(1)}${escapeHtml(unitSym)}</b></span>`,
    );
  }

  // Secondary concise status chips (only when active — avoids bloated noise)
  const alertChips: string[] = [];
  if (tiering?.badgeLabel) {
    const isGolden = tiering.tier === 'GOLDEN';
    const tCls = isGolden ? 'sm-tag sm-tag-gold' : 'sm-tag sm-tag-indigo';
    const badgeTitle = tiering.twoBucketSuggestion
      ? tiering.twoBucketSuggestion.reason
      : tiering.goldenReasons.join(' • ');
    alertChips.push(
      `<span class="${tCls}" title="${escapeHtml(badgeTitle)}">${escapeHtml(tiering.badgeLabel)}</span>`,
    );
  }
  if (tiering?.highCertaintyTwoBucket && tiering.tier !== 'TWO_BUCKET') {
    const hc = tiering.highCertaintyTwoBucket;
    alertChips.push(
      `<span class="sm-tag sm-tag-teal" title="${escapeHtml(hc.reason)}">پوشش مطمئن ۲ باکت: <b class="ltr-inline">${escapeHtml(hc.primaryLabel)} + ${escapeHtml(hc.secondaryLabel)}</b> (شانس ${hc.combinedModelProbPct}٪ · هزینه <span class="ltr-inline">${hc.combinedAskCents}¢</span>)</span>`,
    );
  }
  if (m.intraday_nowcast_reason) {
    alertChips.push(
      `<span class="sm-tag sm-tag-blue" title="${escapeHtml(m.intraday_nowcast_reason)}">به‌روزرسانی زنده: اعمال شد</span>`,
    );
  }
  if (tiering?.marketDivergenceWarning) {
    const gapTxt =
      tiering.marketDivergenceGap != null
        ? ` <b class="ltr-inline">(${tiering.marketDivergenceGap > 0 ? '+' : ''}${tiering.marketDivergenceGap.toFixed(1)}${escapeHtml(unitSym)})</b>`
        : '';
    alertChips.push(
      `<span class="sm-tag sm-tag-orange" title="${escapeHtml(tiering.marketDivergenceWarning)}">اختلاف زیاد با بازار${gapTxt}</span>`,
    );
  }
  if (m.diurnal_warning) {
    alertChips.push(
      `<span class="sm-tag sm-tag-red" title="${escapeHtml(m.diurnal_warning)}">هشدار تغییر دما</span>`,
    );
  }

  // Technical diagnostics folded neatly behind one compact toggle (zero data removed)
  const detailLines: string[] = [];
  const peakH = Math.floor(dna.peakHourLocal);
  const peakM = Math.round((dna.peakHourLocal - peakH) * 60);
  const peakTimeStr = `${String(peakH).padStart(2, '0')}:${String(peakM).padStart(2, '0')}`;
  detailLines.push(
    `<div class="sm-detail-row"><span class="sm-detail-k">پروفایل اقلیمی:</span><span>${escapeHtml(dna.climateLabelFa)} — اوج معمول دما حدود ساعت <span class="ltr-inline">${peakTimeStr}</span> محلی</span></div>`,
  );
  if (m.dna_reason) {
    detailLines.push(`<div class="sm-detail-row"><span class="sm-detail-k">ترکیب فعال مدل‌ها:</span><span>${escapeHtml(m.dna_reason)}</span></div>`);
  }
  if (prof?.gate_reason) {
    detailLines.push(`<div class="sm-detail-row"><span class="sm-detail-k">وضعیت کالیبراسیون:</span><span>${escapeHtml(prof.gate_reason)}</span></div>`);
  }
  if (m.intraday_nowcast_reason) {
    detailLines.push(`<div class="sm-detail-row"><span class="sm-detail-k">اکنون‌نمایی زنده:</span><span>${escapeHtml(m.intraday_nowcast_reason)}</span></div>`);
  }
  if (tiering?.marketDivergenceWarning) {
    detailLines.push(`<div class="sm-detail-row"><span class="sm-detail-k">توضیح اختلاف بازار:</span><span>${escapeHtml(tiering.marketDivergenceWarning)}</span></div>`);
  }
  if (m.diurnal_warning) {
    detailLines.push(`<div class="sm-detail-row"><span class="sm-detail-k">هشدار الگوی روزانه:</span><span>${escapeHtml(m.diurnal_warning)}</span></div>`);
  }
  if (bestM || worstM) {
    const bwParts: string[] = [];
    if (bestM) bwParts.push(`دقیق‌ترین: <b class="ltr-inline">${escapeHtml(bestM.toUpperCase())}</b>`);
    if (worstM && worstM !== bestM) bwParts.push(`ضعیف‌ترین: <b class="ltr-inline">${escapeHtml(worstM.toUpperCase())}</b>`);
    detailLines.push(`<div class="sm-detail-row"><span class="sm-detail-k">عملکرد اخیر زیرمدل‌ها:</span><span>${bwParts.join(' · ')}</span></div>`);
  }

  const headHtml =
    `<div class="sm-head">` +
    `<div class="sm-models-wrap">` +
    `<span class="sm-title">مدل‌های هواشناسی</span>` +
    `${modelChips.join('')}` +
    `</div>` +
    `<div class="sm-right-wrap">` +
    `${metaParts.join('')}` +
    `<details class="sm-details"><summary>جزئیات فنی</summary><div class="sm-details-body">${detailLines.join('')}</div></details>` +
    `</div>` +
    `</div>`;

  const alertsHtml = alertChips.length > 0 ? `<div class="sm-alerts">${alertChips.join('')}</div>` : '';
  return `<div class="submodel-bar">${headHtml}${alertsHtml}</div>`;
}

function resolutionSourceBarHtml(m: MarketRecord, citySlug: string): string {
  const loc = LOCATIONS[citySlug];
  const rawUnit = String(m.unit || loc?.unit || 'C').replace('°', '');
  const unitSym = `°${rawUnit}`;
  const isF = rawUnit === 'F';
  const dateStr = m.date || '';
  const info = (m.resolve_source_info || {}) as Record<string, unknown>;

  const sourceCode = String(info.source_code || loc?.resolve_source || 'noaa').toLowerCase();
  const station = String(info.station || loc?.station || '').trim();
  const region = loc?.region || 'intl';

  let shortSourceName: string;
  let providerNote: string;
  let url: string;
  if (sourceCode === 'wunderground') {
    shortSourceName = station ? `Wunderground · ${station}` : 'Wunderground';
    providerNote = String(info.provider_note || (region === 'us' ? 'Weather.com / NWS' : 'Weather.com / ایستگاه فرودگاهی'));
    url = String(info.url || `https://www.wunderground.com/history/daily/${station}/date/${dateStr}`);
  } else if (sourceCode === 'hko') {
    shortSourceName = station ? `HKO · ${station}` : 'HKO';
    providerNote = String(info.provider_note || 'رصدخانه رسمی هنگ‌کنگ (HKO)');
    url = String(info.url || 'https://www.hko.gov.hk/en/wxinfo/currwx/fnd.htm');
  } else {
    shortSourceName = station ? `NOAA METAR · ${station}` : 'NOAA METAR';
    providerNote = String(info.provider_note || (region === 'us' ? 'NWS / NOAA METAR' : 'گزارش رسمی METAR فرودگاهی'));
    url = String(info.url || `https://aviationweather.gov/data/metar/?id=${station}`);
  }

  const modelsRaw = m.model_means_raw || {};
  const fSmart = m.smart_forecast_mean ?? m.forecast_mean ?? null;
  let fTemp: number | null = info.forecast_temp != null ? Number(info.forecast_temp) : null;
  if (fTemp == null) {
    if (modelsRaw.gfs != null) fTemp = Number(Number(modelsRaw.gfs).toFixed(1));
    else if (m.forecast_mean_shadow != null) fTemp = Number(Number(m.forecast_mean_shadow).toFixed(1));
  }

  let targetBucket = info.target_bucket ? String(info.target_bucket) : '';
  if (!targetBucket && fTemp != null) {
    const roundedT = Math.floor(fTemp + 0.5);
    for (const b of m.full_distribution || []) {
      if (b.range && b.range.length >= 2) {
        const [lo, hi] = b.range;
        if ((lo <= -998 && roundedT <= hi) || (hi >= 998 && roundedT >= lo) || (lo <= roundedT && roundedT <= hi)) {
          targetBucket = labelForRange(b.range, unitSym);
          break;
        }
      }
    }
    if (!targetBucket) targetBucket = `${roundedT}${unitSym}`;
  }

  const gapVal =
    fTemp != null && fSmart != null
      ? Number((fTemp - Number(fSmart)).toFixed(1))
      : info.gap_vs_bot != null
        ? Number(info.gap_vs_bot)
        : null;

  let chg = Number(info.temp_change || 0);
  if (fTemp != null && Math.abs(chg) < 0.01 && m.forecast_mean != null) {
    chg = Number((fTemp - Number(m.forecast_mean)).toFixed(1));
  }
  const chgTip =
    fTemp != null && Math.abs(chg) >= 0.05
      ? `تغییر نسبت به پیش‌بینی قبلی منبع: ${chg > 0 ? '+' : ''}${chg.toFixed(1)}${unitSym}`
      : 'عددی که منبع رسمی تسویه برای این روز نمایش می‌دهد';

  const forecastPill =
    fTemp != null
      ? `<span class="rs-kv" title="${escapeHtml(chgTip)}"><span class="rs-k">عدد منبع:</span> <b class="ltr-inline">${fTemp.toFixed(1)}${escapeHtml(unitSym)}</b></span>`
      : `<span class="rs-kv"><span class="rs-k">عدد منبع:</span> <b>—</b></span>`;

  const bucketPill = targetBucket
    ? `<span class="rs-kv rs-kv-bucket" title="بازه‌ای که بر اساس عدد منبع رسمی انتظار می‌رود برنده شود"><span class="rs-k">بازه هدف منبع:</span> <b class="ltr-inline">${escapeHtml(targetBucket)}</b></span>`
    : '';

  let gapPill = '';
  if (gapVal != null) {
    const absG = Math.abs(gapVal);
    const alignedThresh = isF ? 1.0 : 0.6;
    const largeThresh = isF ? 2.5 : 1.4;
    const word = absG <= alignedThresh ? 'هم‌نظر' : gapVal > 0 ? 'منبع گرم‌تر' : 'منبع سردتر';
    const cls = absG <= alignedThresh ? 'rs-kv rs-kv-ok' : absG >= largeThresh ? 'rs-kv rs-kv-warn' : 'rs-kv';
    gapPill = `<span class="${cls}" title="اختلاف عدد منبع رسمی نسبت به پیش‌بینی نهایی ربات (${word})"><span class="rs-k">اختلاف با ربات:</span> <b class="ltr-inline">${gapVal > 0 ? '+' : ''}${gapVal.toFixed(1)}${escapeHtml(unitSym)}</b> <span class="rs-note">(${word})</span></span>`;
  }

  return (
    `<div class="resolution-source-bar">` +
    `<div class="rs-main">` +
    `<span class="rs-title">منبع نتیجه</span>` +
    `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" class="rs-link" title="باز کردن ${escapeHtml(providerNote)}">${escapeHtml(shortSourceName)} ↗</a>` +
    `${forecastPill}${bucketPill}${gapPill}` +
    `</div>` +
    `<span class="rs-zero-weight" title="این عدد فقط برای دیدن انتظار معامله‌گران نمایش داده می‌شود و هیچ اثری روی پیش‌بینی ربات ندارد.">فقط نمایشی (۰٪ وزن)</span>` +
    `</div>`
  );
}

function dateBlockHtml(
  m: MarketRecord,
  citySlug: string,
  cityName: string,
  lockedKeys: Set<string>,
  openLocksMap: Map<string, LockRecord>,
  marketType: 'max' | 'min',
): string {
  const date = m.date || '';
  const unitSym = m.unit || '';
  const mainId = mainSignalMarketId(m);
  const link = buildPolymarketUrl(citySlug, date, marketType === 'min');
  const timeNote =
    m.time_status === 'awaiting_settlement' ? 'awaiting official settlement' : hoursLeftStr(m.hours_left);

  const fLegacy = m.forecast_mean ?? null;
  const fSmart = m.smart_forecast_mean ?? fLegacy;
  let meanHtml = '';
  if (fSmart != null) {
    const corrHtml =
      fLegacy != null && Math.abs(fSmart - fLegacy) >= 0.08
        ? ` <span class="ltr-inline smart-val" style="color:var(--purple);font-weight:600">(اصلاح از ${fLegacy.toFixed(1)}${escapeHtml(unitSym)})</span>`
        : '';
    const legValStr = fLegacy != null ? `${fLegacy.toFixed(1)}${escapeHtml(unitSym)}` : `${fSmart.toFixed(1)}${escapeHtml(unitSym)}`;
    meanHtml =
      ' <span style="font-size:12px;color:var(--text-dim);background:#fff;border:1px solid var(--border);border-radius:6px;padding:2px 8px;margin-right:6px">' +
      `<span class="smart-val">پیش‌بینی هوشمند: <b class="ltr-inline" style="color:var(--text)">${fSmart.toFixed(1)}${escapeHtml(unitSym)}</b></span>` +
      `<span class="legacy-val" style="display:none">پیش‌بینی مدل: <b class="ltr-inline" style="color:var(--text)">${legValStr}</b></span>` +
      `${corrHtml}</span>`;
  }

  const timeBadge = timeNote
    ? `<span class="time-note" style="background:#fff;border:1px solid var(--border);border-radius:6px;padding:2px 8px">⏱ ${escapeHtml(timeNote)}</span>`
    : '';

  const summary =
    '<div style="display:inline-flex;flex-wrap:wrap;align-items:center;justify-content:space-between;width:96%;gap:8px">' +
    `<div><a href="${escapeHtml(link)}" target="_blank" rel="noopener noreferrer" style="font-weight:700">${escapeHtml(cityName)} ↗</a> — <b class="ltr-inline">${escapeHtml(date)}</b>${meanHtml}</div>` +
    `${timeBadge}</div>`;

  const smBar = submodelBarHtml(m);
  const rsBar = resolutionSourceBarHtml(m, citySlug);
  const table = bucketTableHtml(
    citySlug,
    cityName,
    date,
    unitSym,
    m.full_distribution || [],
    lockedKeys,
    openLocksMap,
    mainId,
    marketType,
    m.signal_tiering,
  );

  return `<details class="date-block"><summary>${summary}</summary>${smBar}${rsBar}<div class="table-scroll">${table}</div></details>`;
}

function buildGroupSection(
  markets: MarketRecord[],
  locks: LockRecord[],
  profiles: Map<string, CityFormProfile>,
  marketType: 'max' | 'min',
): { html: string; count: number } {
  const lockedKeys = new Set<string>();
  const openLocksMap = new Map<string, LockRecord>();
  for (const l of locks) {
    if (l.status === 'open') {
      const k = `${l.city}|${l.date}|${String(l.market_id)}`;
      lockedKeys.add(k);
      openLocksMap.set(k, l);
    }
  }

  const groups = new Map<string, MarketRecord[]>();
  for (const m of markets) {
    const slug = m.city || '';
    const arr = groups.get(slug);
    if (arr) arr.push(m);
    else groups.set(slug, [m]);
  }
  for (const list of groups.values()) {
    list.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  }

  const groupHasSignal = (mlist: MarketRecord[]) => mlist.some((m) => mainSignalMarketId(m) != null);
  const sortedSlugs = [...groups.keys()].sort((a, b) => {
    const sa = groupHasSignal(groups.get(a)!) ? 0 : 1;
    const sb = groupHasSignal(groups.get(b)!) ? 0 : 1;
    if (sa !== sb) return sa - sb;
    return getCityName(a).localeCompare(getCityName(b));
  });

  if (sortedSlugs.length === 0) {
    return { html: '<div class="empty">هیچ بازار بازی برای نمایش وجود ندارد.</div>', count: 0 };
  }

  const parts: string[] = [];
  for (const slug of sortedSlugs) {
    const cityName = getCityName(slug);
    const mlist = groups.get(slug)!;
    const hasSignal = groupHasSignal(mlist);
    const prof = profiles.get(`${slug}|${marketType}`) || profiles.get(`${slug}|max`) || null;
    const usFlag = US_CITIES.has(slug) ? ' 🇺🇸' : '';
    const badge = hasSignal ? '<span class="main-badge">🟢 سیگنال فعال</span>' : '';
    let formBadge = '';
    let gateBadge = '';
    let hitPct = 100;
    if (prof) {
      hitPct = prof.recent_hit_pct;
      formBadge = `<span class="form-badge form-${prof.form_status}">${escapeHtml(prof.form_label)}</span>`;
      if (prof.gate_decision !== 'use_calibrated') {
        gateBadge = gateBadgeHtml(prof.gate_decision, prof.gate_reason);
      }
    }

    const inner = mlist
      .map((m) => dateBlockHtml(m, slug, cityName, lockedKeys, openLocksMap, marketType))
      .join('');
    const countNote =
      mlist.length > 1
        ? `<span class="city-count-chip">${mlist.length} تاریخ</span>`
        : '';

    const summary =
      '<div class="city-summary-row">' +
      `<div class="city-summary-main"><b class="city-summary-name">${escapeHtml(cityName)}</b>${usFlag}${countNote}${badge}</div>` +
      `<div class="city-summary-meta">${formBadge}${gateBadge}</div></div>`;

    const isUsAttr = US_CITIES.has(slug) ? '1' : '0';
    parts.push(
      `<details class="city-block" data-city-name="${escapeHtml(cityName)}" data-city-slug="${escapeHtml(slug)}" data-hit-pct="${hitPct}" data-is-us="${isUsAttr}">` +
        `<summary>${summary}</summary>${inner}</details>`,
    );
  }

  return { html: parts.join(''), count: sortedSlugs.length };
}

function lockedSignalsSectionHtml(store: WeatherDataStore, locks: LockRecord[]): string {
  const openLocks = locks.filter((l) => l.status === 'open');
  if (openLocks.length === 0) return '';

  const now = new Date();
  const visibleRows: string[] = [];

  const sorted = openLocks.slice().sort((a, b) => {
    const c = (a.city || '').localeCompare(b.city || '');
    return c !== 0 ? c : (a.date || '').localeCompare(b.date || '');
  });

  for (const l of sorted) {
    const city = l.city || '';
    const date = l.date || '';
    const isMin = l.market_type === 'min';
    const side = l.side || 'YES';
    const mkt = store.getMarketByKey(city, date, isMin ? 'min' : 'max');
    if (mkt?.status && RESOLVED_LIKE_STATUSES.has(mkt.status)) continue;

    const tz = LOCATIONS[city]?.tz || 'UTC';
    const timing = localDayStatus(date, tz, now);
    const timeStr =
      timing.kind === 'local_day_open' ? hoursLeftStr(timing.remainingSeconds / 3600) : 'awaiting official settlement';

    const bucketLabel = store.findBucketLabel(mkt, l.market_id);
    const bucketObj = mkt?.full_distribution?.find((b) => String(b.market_id) === String(l.market_id)) || null;
    const name = getCityName(city);
    const link = buildPolymarketUrl(city, date, isMin);
    const execMode = l.execution_mode || 'SHADOW';
    const isPending = l.position_state === 'ENTRY_PENDING';
    const smartAuto = l.smart_autopilot !== false;

    const execBadgeStyle =
      execMode === 'LIVE'
        ? 'background:var(--red-bg);color:var(--red);border:1px solid #dc262644'
        : execMode === 'SHADOW'
          ? 'background:var(--blue-bg);color:var(--blue);border:1px solid #2563eb44'
          : 'background:var(--surface-2);color:var(--text-dim);border:1px solid var(--border)';

    const autoBadge =
      smartAuto && l.auto_exit_enabled !== false
        ? '<span style="display:inline-block;padding:1px 6px;border-radius:4px;font-size:9.5px;font-weight:700;background:var(--green-bg);color:var(--green);border:1px solid #16a34a44">🤖 اتوماتیک</span>'
        : l.auto_exit_enabled === false
          ? '<span style="display:inline-block;padding:1px 6px;border-radius:4px;font-size:9.5px;font-weight:700;background:var(--surface-2);color:var(--text-dim);border:1px solid var(--border)">🔒 قفل معمولی</span>'
          : '';

    const cityColHtml =
      `<a href="${escapeHtml(link)}" target="_blank" rel="noopener noreferrer" style="font-weight:700;display:block">${escapeHtml(name)}</a>` +
      '<div style="display:flex;align-items:center;justify-content:center;gap:4px;margin-top:2px;flex-wrap:wrap">' +
      `<span class="ltr-inline" style="padding:1px 6px;border-radius:4px;font-size:10px;font-weight:700;${execBadgeStyle}">${escapeHtml(execMode)}</span>` +
      `${autoBadge}</div>`;

    const mtypeLabel = isMin ? '❄️ کمینه' : '🔥 بیشینه';
    const sideStyle = side === 'NO' ? 'background:#fef2f2;color:#dc2626' : 'background:#eff6ff;color:#2563eb';
    const stateHtml = isPending
      ? '<span style="display:block;margin-top:2px;font-size:10px;font-weight:700;color:var(--purple)">⏳ خرید شرطی</span>'
      : '<span style="display:block;margin-top:2px;font-size:10px;font-weight:700;color:var(--green)">👁️ فعال (WATCHING)</span>';

    const typeColHtml =
      `<div style="font-size:12px">${mtypeLabel}</div>` +
      `<span style="display:inline-block;margin-top:2px;padding:1px 6px;border-radius:4px;font-size:10.5px;font-weight:700;${sideStyle}">${escapeHtml(side)}</span>` +
      stateHtml;

    const sizeColHtml =
      l.usdc_amount != null
        ? `<div><b>$${Number(l.usdc_amount).toFixed(2)}</b><span style="display:block;font-size:10.5px;color:var(--text-dim)">${Number(l.quantity_shares || 0).toFixed(1)} سهم</span></div>`
        : '<span style="color:var(--text-dim)">1 واحد</span>';

    const entry = l.entry_price;
    let last = l.last_price ?? null;
    if (last == null && bucketObj?.yes_price != null) {
      last = side === 'NO' ? 1 - bucketObj.yes_price : bucketObj.yes_price;
    }

    const entryCStr = entry != null ? (entry * 100).toFixed(1) : '-';
    const currCStr = last != null ? (last * 100).toFixed(1) : '-';
    const rawMp = bucketObj?.smart_model_prob ?? bucketObj?.model_prob ?? null;
    const fairC =
      rawMp != null ? Math.round((side === 'NO' ? 1 - rawMp : rawMp) * 100) : (l.model_fair_cents ?? null);
    const fairNote =
      fairC != null ? `<span style="display:block;font-size:10.5px;color:var(--blue)">مدل: ${fairC}¢</span>` : '';

    const priceColHtml = isPending
      ? `<div><span style="font-size:10.5px;color:var(--purple);font-weight:700;display:block">شرط خرید: ≤${entryCStr}¢</span><span style="font-size:12px;color:var(--text-dim)">فعلی: ${currCStr}¢</span>${fairNote}</div>`
      : `<span style="color:var(--text-dim)">${entryCStr}¢</span><span style="margin:0 4px;color:#9aa0a6">→</span><span style="font-weight:700">${currCStr}¢</span>${fairNote}`;

    const marketId = String(l.market_id);
    const tokenId = String(l.token_id || '');
    const yesPVal = Number(bucketObj?.yes_price ?? entry ?? 0.25);
    const lEntryVal = Number(entry || 0.25);
    const lTpVal = Number(l.tp_price ?? Math.min(0.99, lEntryVal * 1.35));
    const lSlVal = Number(l.sl_price ?? Math.max(0.01, lEntryVal * 0.72));
    const lUsdcVal = Number(l.usdc_amount ?? 15);
    const lOtype = l.entry_order_type || 'IMMEDIATE_MARKETABLE';
    const lBreakEvenPct = Number(l.break_even_trigger_pct ?? 15);
    const lTrailOffsetPct = Number(l.trailing_offset_pct ?? 8);
    const lTrailActPct = Number(l.trailing_activation_pct ?? 18);
    const lTickSize = Number(l.tick_size ?? 0.01);
    const lSlippagePct = Number(l.max_slippage_pct ?? 2);
    const lExitPolicy = l.exit_policy || 'MARKETABLE_FAK';
    const mpJs = rawMp == null ? 'null' : Number(rawMp).toFixed(4);

    let tpslColHtml: string;
    if (l.auto_exit_enabled === false) {
      tpslColHtml = '<span style="color:var(--text-dim);font-size:11px">غیرفعال (قفل معمولی)</span>';
    } else {
      const tpC = l.tp_price != null ? Math.round(l.tp_price * 100) : Math.round(entry * 135);
      const slC = l.sl_price != null ? Math.round(l.sl_price * 100) : Math.round(entry * 72);
      const badges: string[] = [];
      if (l.tp_enabled !== false) {
        badges.push(
          `<span style="background:var(--green-bg);color:var(--green);border:1px solid #16a34a44;padding:2px 8px;border-radius:6px;font-size:10.5px;font-weight:700">🎯 TP: ${tpC}¢</span>`,
        );
      }
      if (l.sl_enabled !== false) {
        badges.push(
          `<span style="background:var(--red-bg);color:var(--red);border:1px solid #dc262644;padding:2px 8px;border-radius:6px;font-size:10.5px;font-weight:700">🛑 SL: ${slC}¢</span>`,
        );
      }
      if (l.profit_ratchet_enabled !== false) {
        const ratchet = computeProfitRatchetFloor(
          lEntryVal,
          l.peak_bid ?? null,
          l.tp_enabled !== false ? lTpVal : null,
          lBreakEvenPct,
          lTickSize,
        );
        if (ratchet.floorPrice != null && l.peak_bid != null) {
          badges.push(
            `<span title="${escapeHtml(ratchet.stageLabel || '')}" style="background:#ecfdf5;color:#047857;border:1px solid #10b98166;padding:2px 7px;border-radius:6px;font-size:10px;font-weight:700">🔒 قفل سود: ${(ratchet.floorPrice * 100).toFixed(1)}¢ (قله ${(l.peak_bid * 100).toFixed(1)}¢)</span>`,
          );
        } else {
          badges.push(
            `<span style="font-size:10px;color:#0f766e;font-weight:600">🔒 قفل سود پلکانی (≥+${lBreakEvenPct}%)</span>`,
          );
        }
      }
      if (l.trailing_stop_enabled) {
        badges.push(
          `<span style="font-size:10px;color:var(--purple);font-weight:600">📈 Trailing ${lTrailOffsetPct}%</span>`,
        );
      }
      tpslColHtml = `<div style="display:flex;flex-direction:column;align-items:center;gap:3px">${badges.join('') || '-'}</div>`;
    }

    let pct = l.last_pct ?? null;
    if (pct == null && entry > 0 && last != null) {
      pct = Number((((last - entry) / entry) * 100).toFixed(1));
    }
    const pnlColHtml = isPending
      ? '<span style="font-size:11px;font-weight:600;color:var(--purple)">در انتظار ورود</span>'
      : pct == null
        ? '-'
        : `<span class="${pct >= 0 ? 'win' : 'loss'}" style="font-size:13.5px">${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%</span>`;

    const updatedHtml = l.last_checked_at
      ? `<div class="relative-time" data-ts="${escapeHtml(l.last_checked_at)}" style="font-size:10px;opacity:0.8"></div>`
      : '';
    const timeColHtml = `<div class="ltr-inline" style="font-size:11px;color:var(--text-dim)"><div>${escapeHtml(timeStr || 'active')}</div>${updatedHtml}</div>`;

    const lockHealth = store.evaluateLockHealth(l);
    const lockHealthScore = lockHealth ? lockHealth.score : 100;
    const lockHealthTier = lockHealth ? lockHealth.tier : 'STABLE';
    const lockHealthSummary = lockHealth ? lockHealth.flags.map((f) => f.message).join(' | ') : '';
    const lockSpreadJs = lockHealth?.spreadCents != null ? lockHealth.spreadCents.toFixed(1) : 'null';
    const lockEdgeJs = lockHealth?.modelEdgeCents != null ? lockHealth.modelEdgeCents.toFixed(1) : 'null';
    const lockBzJs = lockHealth?.boundaryZ != null ? lockHealth.boundaryZ.toFixed(2) : 'null';
    const lockHbJs = lockHealth?.hardBlocked ? 'true' : 'false';
    const peakBidJs = l.peak_bid != null ? Number(l.peak_bid).toFixed(4) : 'null';

    const editCall =
      `openOrderModal({mode:'edit',city:'${escapeJsStr(city)}',cityName:'${escapeJsStr(name)}',date:'${escapeJsStr(date)}',` +
      `marketId:'${escapeJsStr(marketId)}',tokenId:'${escapeJsStr(tokenId)}',side:'${escapeJsStr(side)}',` +
      `yesPrice:${yesPVal.toFixed(4)},entryPrice:${lEntryVal.toFixed(4)},existingTpPrice:${lTpVal.toFixed(4)},` +
      `existingSlPrice:${lSlVal.toFixed(4)},usdcAmount:${lUsdcVal},executionMode:'${escapeJsStr(execMode)}',` +
      `entryOrderType:'${escapeJsStr(lOtype)}',smartAutopilot:${smartAuto ? 'true' : 'false'},` +
      `autoExitEnabled:${l.auto_exit_enabled !== false ? 'true' : 'false'},` +
      `tpEnabled:${l.tp_enabled !== false ? 'true' : 'false'},` +
      `slEnabled:${l.sl_enabled !== false ? 'true' : 'false'},` +
      `profitRatchetEnabled:${l.profit_ratchet_enabled !== false ? 'true' : 'false'},` +
      `breakEvenTriggerPct:${lBreakEvenPct},` +
      `trailingStopEnabled:${l.trailing_stop_enabled ? 'true' : 'false'},` +
      `trailingOffsetPct:${lTrailOffsetPct},trailingActivationPct:${lTrailActPct},` +
      `slConfirmWithModel:${l.sl_confirm_with_model !== false ? 'true' : 'false'},` +
      `metarAutoStop:${l.metar_auto_stop !== false ? 'true' : 'false'},` +
      `autoSell99c:${l.auto_sell_99c !== false ? 'true' : 'false'},` +
      `exitPolicy:'${escapeJsStr(lExitPolicy)}',maxSlippagePct:${lSlippagePct},tickSize:${lTickSize},peakBid:${peakBidJs},` +
      `label:'${escapeJsStr(bucketLabel)}',marketType:'${isMin ? 'min' : 'max'}',modelProb:${mpJs},beliefProb:${mpJs},ev:null,` +
      `healthScore:${lockHealthScore},healthTier:'${escapeJsStr(lockHealthTier)}',healthSummary:'${escapeJsStr(lockHealthSummary)}',` +
      `spreadCents:${lockSpreadJs},modelEdgeCents:${lockEdgeJs},boundaryZ:${lockBzJs},hardBlocked:${lockHbJs}})`;

    const unlockCall = `unlockBucket('${escapeJsStr(city)}','${escapeJsStr(name)}','${escapeJsStr(date)}','${escapeJsStr(marketId)}','${escapeJsStr(bucketLabel)}')`;
    const exitBtnLabel = isPending ? '✕ لغو خرید شرطی' : '🚨 خروج اضطراری';

    const actionHtml =
      '<div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:6px">' +
      `<button type="button" class="edit-btn" onclick="${editCall}">⚙️ تنظیمات / تست TP-SL</button>` +
      `<button type="button" class="unlock-btn" onclick="${unlockCall}">${exitBtnLabel}</button>` +
      '</div>' +
      `<span class="lock-status" id="lockstatus-${escapeHtml(marketId)}-active"></span>`;

    visibleRows.push(
      `<tr><td>${cityColHtml}</td><td>${typeColHtml}</td><td class="ltr-inline">${escapeHtml(date)}</td>` +
        `<td class="ltr-inline" style="font-weight:700">${escapeHtml(bucketLabel)}</td>` +
        `<td>${healthBadgeHtml(lockHealth)}</td>` +
        `<td class="ltr-inline">${sizeColHtml}</td><td class="ltr-inline">${priceColHtml}</td>` +
        `<td class="ltr-inline">${tpslColHtml}</td><td class="ltr-inline">${pnlColHtml}</td>` +
        `<td>${timeColHtml}</td><td>${actionHtml}</td></tr>`,
    );
  }

  if (visibleRows.length === 0) return '';

  const tableHtml =
    '<table><thead><tr><th>شهر / حالت</th><th>نوع / سمت</th><th>تاریخ</th><th>باکت دما</th>' +
    '<th>سلامت سیگنال</th><th>حجم پوزیشن</th><th>ورود ← Bid فعلی</th><th>اهداف خودکار (TP / SL)</th>' +
    '<th>سود / زیان</th><th>زمان باقی‌مانده</th><th>مدیریت سفارش و خروج</th></tr></thead><tbody>' +
    visibleRows.join('') +
    '</tbody></table>';

  return (
    '<details class="city-block locked-section" open style="margin-bottom:16px">' +
    '<summary style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px">' +
    `<span><b>🔒 پوزیشن‌ها و سیگنال‌های قفل‌شدهٔ فعال (${visibleRows.length})</b></span>` +
    '<span style="font-size:11px;font-weight:600;background:#fff;color:var(--green);border:1px solid #16a34a55;padding:2px 10px;border-radius:6px">🤖 موتور پایش خودکار TP / SL + گارد خلاء نقدینگی فعال است</span>' +
    `</summary><div class="table-scroll">${tableHtml}</div></details>`
  );
}

function dailyPnlSectionHtml(store: WeatherDataStore, locks: LockRecord[]): string {
  const daily = new Map<string, LockRecord[]>();
  for (const l of locks) {
    if (!CLOSED_LOCK_STATUSES.has(l.status)) continue;
    if (!l.closed_at || !l.entry_price || l.exit_price == null) continue;
    const localDate = formatIranDate(l.closed_at);
    if (!localDate) continue;
    const arr = daily.get(localDate);
    if (arr) arr.push(l);
    else daily.set(localDate, [l]);
  }
  if (daily.size === 0) return '';

  const reasonMap: Record<string, string> = {
    closed_resolved: 'resolve خودکار',
    closed_auto_tp: '🎯 سیو سود خودکار (TP)',
    closed_auto_sl: '🛑 حد ضرر خودکار (SL)',
    closed_auto_metar: '🌡️ حد ضرر METAR',
    closed_auto_trailing: '📈 تریلینگ استاپ خودکار',
    closed_auto_ratchet: '🔒 قفل سود پلکانی (Ratchet)',
    closed_manual: 'حذف دستی',
  };

  const resultToneClass = (pct: number, pnlUsd: number | null): 'is-win' | 'is-loss' | 'is-flat' => {
    const val = pnlUsd != null ? pnlUsd : pct;
    if (val > 0.0001) return 'is-win';
    if (val < -0.0001) return 'is-loss';
    return 'is-flat';
  };

  const formatRecordLabel = (winCount: number, lossCount: number, flatCount: number): string => {
    const parts = [`${winCount} برد`, `${lossCount} باخت`];
    if (flatCount > 0) parts.push(`${flatCount} سربه‌سر`);
    return parts.join(' • ');
  };

  const renderGroupCard = (group: DailyMarketGroup): string => {
    const mkt = store.getMarketByKey(group.city, group.date, group.marketType);
    const polyUrl = buildPolymarketUrl(group.city, group.date, group.marketType === 'min');
    const isMulti = group.tradeCount > 1;
    const tone = resultToneClass(group.combinedPct, group.totalPnlUsd);
    const pctText = formatSignedPct(group.combinedPct);
    const usdText = group.totalPnlUsd != null ? formatSignedUsd(group.totalPnlUsd) : '';
    const capText = group.totalUsdc != null ? `$${group.totalUsdc.toFixed(2)}` : '';

    const rowsHtml = group.positions.map((pos) => {
      const l = pos.lock;
      const label = store.findBucketLabel(mkt, l.market_id);
      const sideBadge =
        l.side === 'NO'
          ? '<span class="daily-side-badge side-no">NO</span>'
          : '<span class="daily-side-badge side-yes">YES</span>';
      const reason =
        l.latched_exit_reason === 'PROFIT_RATCHET'
          ? '🔒 قفل سود پلکانی (Ratchet)'
          : reasonMap[l.status] || 'حذف دستی';
      const entryStr = pos.entryCents != null ? `${pos.entryCents}¢` : '-';
      const exitStr = pos.exitCents != null ? `${pos.exitCents}¢` : '-';
      const capStr = pos.usdcAmount != null ? `$${pos.usdcAmount.toFixed(2)}` : '-';
      const posCss = (pos.pct ?? 0) > 0 ? 'win' : (pos.pct ?? 0) < 0 ? 'loss' : '';
      const pctStr = pos.pct != null ? `<span class="${posCss}">${formatSignedPct(pos.pct)}</span>` : '-';
      const usdCss = (pos.pnlUsd ?? 0) > 0 ? 'win' : (pos.pnlUsd ?? 0) < 0 ? 'loss' : '';
      const usdStr = pos.pnlUsd != null ? `<span class="${usdCss}">${formatSignedUsd(pos.pnlUsd)}</span>` : '-';
      return (
        `<tr>` +
        `<td class="ltr-inline" style="font-weight:700">${escapeHtml(label)}</td>` +
        `<td>${sideBadge}</td>` +
        `<td class="ltr-inline">${capStr}</td>` +
        `<td class="ltr-inline">${entryStr}</td>` +
        `<td class="ltr-inline">${exitStr}</td>` +
        `<td class="ltr-inline">${pctStr}</td>` +
        `<td class="ltr-inline">${usdStr}</td>` +
        `<td>${escapeHtml(reason)}</td>` +
        `</tr>`
      );
    });

    const multiTag = isMulti
      ? `<span class="daily-group-chip is-shared">${group.tradeCount} پوزیشن هم‌بازار</span>`
      : '<span class="daily-group-chip">۱ پوزیشن</span>';
    const recordTag = isMulti
      ? `<span class="daily-group-chip">${escapeHtml(formatRecordLabel(group.winCount, group.lossCount, group.flatCount))}</span>`
      : '';
    const capChip = capText
      ? `<span class="daily-group-chip">سرمایه: <span class="ltr-inline">${capText}</span></span>`
      : '';
    const resultDetail = usdText
      ? `<span class="daily-result-nums ltr-inline"><b>${usdText}</b><span class="daily-result-pct">(${pctText})</span></span>`
      : `<b class="daily-result-nums ltr-inline">${pctText}</b>`;
    const resultLabel = group.hasWeightedRoi ? 'برآیند نهایی:' : isMulti ? 'میانگین برآیند:' : 'برآیند:';

    return (
      `<div class="daily-market-group${isMulti ? ' is-multi' : ''}" data-group-key="${escapeHtml(group.key)}" data-market-type="${group.marketType}">` +
      '<div class="daily-market-group-head">' +
      '<div class="daily-group-identity">' +
      `<a class="daily-group-city" href="${escapeHtml(polyUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(group.cityName)}</a>` +
      `<span class="daily-group-date ltr-inline">${escapeHtml(group.date)}</span>` +
      multiTag +
      recordTag +
      capChip +
      '</div>' +
      `<div class="daily-group-result ${tone}">` +
      `<span class="daily-result-label">${resultLabel}</span>` +
      resultDetail +
      '</div>' +
      '</div>' +
      '<div class="table-scroll daily-group-table-wrap">' +
      '<table class="daily-group-table"><thead><tr>' +
      '<th>باکت</th><th>سمت</th><th>سرمایه</th><th>ورود</th><th>خروج</th><th>درصد</th><th>سود/زیان ($)</th><th>دلیل</th>' +
      `</tr></thead><tbody>${rowsHtml.join('')}</tbody></table>` +
      '</div>' +
      '</div>'
    );
  };

  const renderMarketTypeTopSection = (
    marketType: 'max' | 'min',
    dateMap: Map<string, LockRecord[]>,
  ): string => {
    if (dateMap.size === 0) return '';
    const isMax = marketType === 'max';
    const title = isMax ? '🔥 گزارش روزانه — بازارهای بیشینه (MAX)' : '❄️ گزارش روزانه — بازارهای کمینه (MIN)';
    const sectionCls = isMax ? 'daily-section-max' : 'daily-section-min';
    const allLocksForType = [...dateMap.values()].flat();
    const overall = groupDailyClosedLocks(allLocksForType)[marketType];
    const overallTone = resultToneClass(overall.combinedPct, overall.totalPnlUsd);
    const overallText =
      overall.totalPnlUsd != null
        ? `${formatSignedUsd(overall.totalPnlUsd)} (${formatSignedPct(overall.combinedPct)})`
        : formatSignedPct(overall.combinedPct);

    const renderDayBlock = (date: string, dayLocks: LockRecord[], openAttr: string): string => {
      const section = groupDailyClosedLocks(dayLocks)[marketType];
      const summaryCss = (section.totalPnlUsd ?? section.combinedPct) >= 0 ? 'win' : 'loss';
      const dayText =
        section.totalPnlUsd != null
          ? `${formatSignedUsd(section.totalPnlUsd)} (${formatSignedPct(section.combinedPct)})`
          : formatSignedPct(section.combinedPct);
      const groupsHtml = section.groups.map(renderGroupCard).join('');

      return (
        `<details class="date-block daily-day-block"${openAttr} data-daily-date="${escapeHtml(date)}" data-daily-market-type="${marketType}">` +
        '<summary class="daily-day-summary">' +
        `<b class="ltr-inline">${escapeHtml(date)}</b>` +
        `<span>—</span>` +
        `<span class="${summaryCss} ltr-inline">${escapeHtml(dayText)}</span>` +
        `<span class="daily-day-meta">(${section.groupCount} بازار • ${section.tradeCount} پوزیشن • ${escapeHtml(formatRecordLabel(section.winCount, section.lossCount, section.flatCount))})</span>` +
        '</summary>' +
        `<div class="daily-market-groups">${groupsHtml}</div>` +
        '</details>'
      );
    };

    const sortedDates = [...dateMap.keys()].sort((a, b) => b.localeCompare(a));
    const visibleDates = sortedDates.slice(0, DAILY_PNL_VISIBLE_DAYS);
    const olderDates = sortedDates.slice(DAILY_PNL_VISIBLE_DAYS);

    const blocks = visibleDates.map((d) => renderDayBlock(d, dateMap.get(d)!, ' open'));
    if (olderDates.length > 0) {
      const olderHtml = olderDates.map((d) => renderDayBlock(d, dateMap.get(d)!, '')).join('');
      blocks.push(
        `<details class="city-block daily-older-block"><summary>نمایش روزهای قدیمی‌تر ${isMax ? 'بیشینه' : 'کمینه'} (${olderDates.length} روز)</summary>${olderHtml}</details>`,
      );
    }

    return (
      `<section class="daily-market-section daily-top-section ${sectionCls}" data-daily-top-section="${marketType}">` +
      '<div class="daily-market-section-head">' +
      '<div class="daily-market-section-title">' +
      `<span>${title}</span>` +
      `<span class="daily-section-meta">${dateMap.size} روز • ${overall.groupCount} بازار • ${overall.tradeCount} معامله</span>` +
      `<span class="daily-section-meta">${escapeHtml(formatRecordLabel(overall.winCount, overall.lossCount, overall.flatCount))}</span>` +
      '</div>' +
      `<div class="daily-group-result ${overallTone}"><span class="daily-result-label">کل ${isMax ? 'بیشینه' : 'کمینه'}:</span><b class="daily-result-nums ltr-inline">${escapeHtml(overallText)}</b></div>` +
      '</div>' +
      blocks.join('') +
      '</section>'
    );
  };

  const maxDaily = new Map<string, LockRecord[]>();
  const minDaily = new Map<string, LockRecord[]>();
  for (const [date, dayLocks] of daily.entries()) {
    const maxArr = dayLocks.filter((l) => l.market_type !== 'min');
    const minArr = dayLocks.filter((l) => l.market_type === 'min');
    if (maxArr.length > 0) maxDaily.set(date, maxArr);
    if (minArr.length > 0) minDaily.set(date, minArr);
  }

  return (
    '<h2 id="daily-section">📅 گزارش روزانه (بر اساس تاریخ بسته‌شدن به وقت ایران)</h2>' +
    '<div class="daily-top-sections-stack">' +
    renderMarketTypeTopSection('max', maxDaily) +
    renderMarketTypeTopSection('min', minDaily) +
    '</div>'
  );
}

function historyTableHtml(store: WeatherDataStore): {
  tableHtml: string;
  cityOptions: string;
  dateOptions: string;
} {
  const rows = store.getHistoryRows();
  const cities = [...new Set(rows.map((r) => r.city_name))].sort();
  const dates = [...new Set(rows.map((r) => r.date))].sort((a, b) => b.localeCompare(a));
  const cityOptions = cities.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
  const dateOptions = dates.map((d) => `<option value="${escapeHtml(d)}">${escapeHtml(d)}</option>`).join('');

  if (rows.length === 0) {
    return {
      tableHtml: '<div class="empty">هنوز هیچ معامله‌ای بسته نشده.</div>',
      cityOptions,
      dateOptions,
    };
  }

  const bodyRows = rows.map((r) => {
    const pctHtml =
      r.outcome_pct == null
        ? '-'
        : `<span class="${r.outcome_pct >= 0 ? 'win' : 'loss'}">${r.outcome_pct >= 0 ? '+' : ''}${r.outcome_pct.toFixed(1)}%</span>`;
    const sell = r.sell_cents != null ? String(r.sell_cents) : '-';
    return (
      `<tr data-city="${escapeHtml(r.city_name)}" data-date="${escapeHtml(r.date)}">` +
      `<td>${escapeHtml(r.date)}</td><td>${escapeHtml(r.city_name)}</td>` +
      `<td class="ltr-inline">${escapeHtml(r.signal_label)}</td><td class="ltr-inline">${escapeHtml(r.final_temp)}</td>` +
      `<td>${escapeHtml(r.buy_cents)}</td><td>${escapeHtml(sell)}</td><td>${pctHtml}</td></tr>`
    );
  });

  const tableHtml =
    '<table id="historyTable"><thead><tr><th>تاریخ</th><th>شهر</th><th>دمای سیگنال</th>' +
    '<th>دمای نهایی</th><th>خرید (سنت)</th><th>فروش (سنت)</th><th>برآیند</th></tr></thead>' +
    `<tbody>${bodyRows.join('')}</tbody></table>`;

  return { tableHtml, cityOptions, dateOptions };
}

function buildAccuracyTabHtml(store: WeatherDataStore, profiles: Map<string, CityFormProfile>): string {
  const profList = [...profiles.values()].sort((a, b) => {
    if (b.recent_hit_pct !== a.recent_hit_pct) return b.recent_hit_pct - a.recent_hit_pct;
    return a.recent_mae - b.recent_mae;
  });

  const maxProfs = profList.filter((p) => p.market_type === 'max');
  const hotCount = maxProfs.filter((p) => p.recent_hit_pct >= 60).length;
  const usList = maxProfs.filter((p) => p.is_us);
  const usAvg = Number(
    (usList.reduce((s, p) => s + p.recent_hit_pct, 0) / Math.max(1, usList.length)).toFixed(1),
  );
  const revertedCount = maxProfs.filter(
    (p) => p.gate_decision === 'revert_to_shadow' || (p.hit_delta_pct != null && p.hit_delta_pct > 0),
  ).length;
  const flipsCount = maxProfs.filter((p) => p.sign_flip_detected).length;

  const rows = profList.map((p, idx) => {
    const usFlag = p.is_us ? ' 🇺🇸' : '';
    const isUsAttr = p.is_us ? '1' : '0';
    const mtypeLabel = p.market_type === 'max' ? '🔥 بیشینه' : '❄️ کمینه';
    const oldStr = p.old_hit_pct != null ? `${p.old_hit_pct}%` : '-';
    const deltaHtml =
      p.hit_delta_pct == null
        ? '-'
        : p.hit_delta_pct > 0
          ? `<span class="win">+${p.hit_delta_pct}% ↑</span>`
          : p.hit_delta_pct < 0
            ? `<span class="loss">${p.hit_delta_pct}% ↓</span>`
            : '0%';

    const calVsRaw =
      p.calibrated_mae != null && p.raw_shadow_mae != null
        ? `Cal: ${p.calibrated_mae} / Shd: <b>${p.raw_shadow_mae}</b>`
        : '-';

    let bestSm = p.best_submodel ? `<span class="win">✔ ${escapeHtml(p.best_submodel.toUpperCase())}</span>` : '-';
    if (p.worst_submodel && p.worst_submodel !== p.best_submodel) {
      bestSm += ` <span class="loss">(✖ ${escapeHtml(p.worst_submodel.toUpperCase())})</span>`;
    }

    const advice =
      p.form_status === 'hot'
        ? '🟢 اولویت بالا برای ورود'
        : p.form_status === 'stable'
          ? '🔵 مناسب با رعایت EV'
          : p.form_status === 'cold_drop'
            ? '🟠 احتیاط (چرخش فصلی)'
            : '🔴 فقط با حاشیه امنیت بالا';

    const displayStyle = p.market_type === 'max' ? '' : ' style="display:none"';
    return (
      `<tr data-city-name="${escapeHtml(p.city_name)}" data-mtype="${p.market_type}" data-is-us="${isUsAttr}"${displayStyle}>` +
      `<td>${idx + 1}</td><td><b>${escapeHtml(p.city_name)}</b>${usFlag}</td><td>${mtypeLabel}</td>` +
      `<td><span class="form-badge form-${p.form_status}">${escapeHtml(p.form_label)}</span></td>` +
      `<td title="بر اساس ${p.recent_n} روز تسویه‌شده"><b>${p.recent_hit_pct}%</b> <span style="font-size:10.5px;color:var(--muted)">(${p.recent_n} روز)</span></td><td style="color:var(--blue);font-weight:600">${p.recent_within1_pct}%</td>` +
      `<td>${oldStr}</td><td class="ltr-inline">${deltaHtml}</td>` +
      `<td class="ltr-inline">${p.recent_mae}°${p.unit}</td><td class="ltr-inline">${calVsRaw}</td>` +
      `<td class="ltr-inline">${bestSm}</td><td>${gateBadgeHtml(p.gate_decision)}</td><td>${advice}</td></tr>`
    );
  });

  const tableHtml =
    '<div class="table-scroll"><table id="accuracyLeaderboardTable">' +
    '<thead><tr><th>#</th><th>شهر</th><th>نوع</th><th>وضعیت فرم</th><th>دقت اخیر (باکت دقیق)</th>' +
    '<th>دقت با ±1 باکت</th><th>دقت قدیم</th><th>تغییر روند</th><th>خطای اخیر (MAE)</th>' +
    '<th>کالیبره vs Shadow</th><th>بهترین / بدترین مدل</th><th>تصمیم گیت هوشمند</th><th>پیشنهاد معاملاتی</th></tr></thead>' +
    `<tbody>${rows.join('')}</tbody></table></div>`;

  const csvRows = store.getAccuracyCsvRows();
  const totalAccLines = csvRows.length;
  const recentCsvRows = csvRows.slice(-120).reverse();
  const rawRowsHtml = recentCsvRows
    .filter((cols) => cols.length >= 9)
    .map((cols) => {
      const cName = cols[0].trim();
      const dtStr = cols[1].trim();
      const mtStr = cols[2].trim();
      const fM = cols[4].trim() || '-';
      const sigStr = cols[5].trim() || '-';
      const actStr = cols[6].trim() || '-';
      const errStr = cols[7].trim() || '-';
      const biasStr = cols[8].trim() || '-';
      const outRaw = (cols[9] || '').trim() || '-';
      const pnlRaw = (cols[10] || '').trim() || '-';
      const outHtml =
        outRaw === 'win'
          ? '<span style="background:var(--green-bg);color:var(--green);padding:2px 8px;border-radius:4px;font-size:11px;font-weight:600">برد</span>'
          : outRaw === 'loss'
            ? '<span style="background:var(--red-bg);color:var(--red);padding:2px 8px;border-radius:4px;font-size:11px;font-weight:600">باخت</span>'
            : escapeHtml(outRaw);
      return (
        `<tr data-city-name="${escapeHtml(cName)}">` +
        `<td style="font-weight:600">${escapeHtml(cName)}</td><td class="ltr-inline">${escapeHtml(dtStr)}</td>` +
        `<td>${escapeHtml(mtStr)}</td><td class="ltr-inline">${escapeHtml(fM)}</td>` +
        `<td class="ltr-inline">${escapeHtml(sigStr)}</td><td class="ltr-inline" style="font-weight:600">${escapeHtml(actStr)}</td>` +
        `<td class="ltr-inline">${escapeHtml(errStr)}</td><td class="ltr-inline">${escapeHtml(biasStr)}</td>` +
        `<td>${outHtml}</td><td class="ltr-inline">${escapeHtml(pnlRaw)}</td></tr>`
      );
    });

  const rawCardHtml =
    rawRowsHtml.length > 0
      ? `<div style="background:#fff;border:1px solid var(--border);border-radius:12px;padding:16px;margin-top:16px">` +
        `<h3 style="margin-top:0;font-size:14.5px">ریزِ رکوردهای روزانه دقت مدل در برابر دمای واقعی ایستگاه‌ها (${totalAccLines} رکورد)</h3>` +
        '<div class="table-scroll"><table id="rawAccuracyTable">' +
        '<thead><tr><th>شهر</th><th>تاریخ</th><th>نوع بازار</th><th>پیش‌بینی مدل</th><th>سیگما (σ)</th>' +
        '<th>دمای واقعی</th><th>خطای مطلق</th><th>بایاس</th><th>نتیجه</th><th>سود/زیان (u)</th></tr></thead>' +
        `<tbody>${rawRowsHtml.join('')}</tbody></table></div></div>`
      : '';

  return `
    <div style="background:#fff;border:1px solid var(--border);border-radius:12px;padding:16px">
      <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;margin-bottom:12px">
        <h2 style="margin:0;border:none;padding:0">🛡️ جدول رتبه‌بندی فرم اخیر شهرها و گیت کالیبراسیون هوشمند (Champion-Challenger 14d)</h2>
        <a class="download-btn" style="background:var(--blue);color:#fff;border-color:var(--blue)" href="accuracy_report.csv" download="accuracy_report.csv">⬇ دانلود CSV دقت</a>
      </div>
      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-title" style="color:var(--green)">🔥 شهرهای روی فرم (≥۶۰٪ دقت اخیر)</div>
          <div class="kpi-val">${hotCount} شهر</div>
          <div class="kpi-sub">شامل شهرهای اصلاح‌شده با گیت کالیبراسیون هوشمند ۱۴ روزه</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-title" style="color:var(--blue)">🇺🇸 میانگین دقت شهرهای آمریکا</div>
          <div class="kpi-val">${usAvg}%</div>
          <div class="kpi-sub">با احتساب باکت‌های ۲ درجه‌ای فارنهایت و اصلاح کالیبراسیون</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-title" style="color:var(--purple)">🔄 شهرهای ارتقایافته پس از اصلاح</div>
          <div class="kpi-val">${revertedCount} شهر</div>
          <div class="kpi-sub">حذف اورکورکشن و بازگشت شهرهای آسیب‌دیده به دقت بالا</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-title" style="color:var(--amber)">🛑 پایش چرخش فصلی (۵ روز به ۳۰ روز)</div>
          <div class="kpi-val">${flipsCount} شهر</div>
          <div class="kpi-sub">محافظت خودکار در برابر تغییر علامت بایاس فصلی</div>
        </div>
      </div>
      <div class="toolbar" style="margin-bottom:12px">
        <input type="text" id="accCitySearch" aria-label="جستجوی شهر در جدول دقت" placeholder="جستجوی شهر در جدول دقت..." oninput="filterAccuracyTable()">
        <button type="button" class="tab-btn active-blue" data-acc-type-btn="max" onclick="setAccuracyFilter('type','max')">🔥 دمای حداکثر (Max)</button>
        <button type="button" class="tab-btn" data-acc-type-btn="min" onclick="setAccuracyFilter('type','min')">❄️ دمای حداقل (Min)</button>
        <button type="button" class="tab-btn" data-acc-type-btn="all" onclick="setAccuracyFilter('type','all')">همه بازارها</button>
        <button type="button" class="tab-btn active-blue" data-acc-region-btn="all" onclick="setAccuracyFilter('region','all')">🌍 همه کشورها</button>
        <button type="button" class="tab-btn" data-acc-region-btn="us" onclick="setAccuracyFilter('region','us')">🇺🇸 فقط شهرهای آمریکا</button>
        <button type="button" class="tab-btn" data-acc-region-btn="non_us" onclick="setAccuracyFilter('region','non_us')">🌐 غیرآمریکایی (°C)</button>
      </div>
      ${tableHtml}
    </div>
    ${rawCardHtml}
  `;
}

export function renderSimpleDashboard(store: WeatherDataStore): string {
  const markets = store.getOpenMaxMarkets();
  const minMarkets = store.getOpenMinMarkets();
  const profiles = store.getProfiles();
  const locks = store.getLocks();

  const openLocksCount = locks.filter((l) => l.status === 'open').length;
  const lockedSection = lockedSignalsSectionHtml(store, locks);
  const maxSection = buildGroupSection(markets, locks, profiles, 'max');
  const minSection = buildGroupSection(minMarkets, locks, profiles, 'min');
  const history = historyTableHtml(store);
  const dailyPnl = dailyPnlSectionHtml(store, locks);
  const accuracyTab = buildAccuracyTabHtml(store, profiles);
  const lastScan = store.getLastScan();
  const guardCfg = store.getSignalGuardConfig();
  const refDate = lastScan.iso ? new Date(lastScan.iso) : new Date();
  const lastUpdateStr = formatIranDateTime(refDate);
  const openMarketsCount = markets.length + minMarkets.length;

  return `<!DOCTYPE html>
<html lang="fa" dir="rtl">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
<title>WeatherBet -- داشبورد ساده</title>
<meta name="description" content="Meteorological ensemble temperature verification, smart 14-day calibration gate dashboard, and Polymarket auto-exit position manager.">
<meta property="og:title" content="WeatherBet Dashboard">
<meta property="og:description" content="Meteorological ensemble temperature verification, smart 14-day calibration gate dashboard, and Polymarket auto-exit position manager.">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@500;600;700&family=Vazirmatn:wght@400;500;600;700;800&display=swap" rel="stylesheet">
<style>
* { box-sizing: border-box; }
:root{
  --bg: #f1f5f9;
  --surface: #ffffff;
  --surface-2: #f8fafc;
  --border: #e2e8f0;
  --border-strong: #cbd5e1;
  --text: #0f172a;
  --text-dim: #64748b;
  --accent: #2563eb;
  --accent-dim: #eff6ff;
  --green: #15803d;
  --green-bg: #ecfdf5;
  --red: #dc2626;
  --red-bg: #fef2f2;
  --amber: #b45309;
  --amber-bg: #fffbeb;
  --blue: #2563eb;
  --blue-bg: #eff6ff;
  --purple: #7e22ce;
  --purple-bg: #faf5ff;
}
body{
  background:var(--bg);color:var(--text);
  font-family:"Vazirmatn","Inter","Segoe UI",Tahoma,Arial,sans-serif;
  padding:0;margin:0;font-size:14px;line-height:1.6;
  -webkit-font-smoothing:antialiased;
  -moz-osx-font-smoothing:grayscale;
  font-feature-settings:"tnum" 1;
}
button,input,select,textarea{font-family:"Vazirmatn","Inter","Segoe UI",Tahoma,Arial,sans-serif}
.container{max-width:1320px;margin:0 auto;padding:18px 20px 32px}
.top-header-bar{
  display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:14px;
  background:var(--surface);border:1px solid var(--border);border-radius:14px;
  padding:14px 18px;margin-bottom:16px;box-shadow:0 1px 3px rgba(15,23,42,0.05);
}
.header-left{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.header-title{font-size:18px;font-weight:800;margin:0;color:var(--text);letter-spacing:-0.01em}
.meta-pill{
  font-size:11.5px;padding:4px 10px;border-radius:8px;font-weight:600;
  background:var(--surface-2);color:var(--text-dim);border:1px solid var(--border);
}
.gate-pill{
  font-size:11.5px;padding:4px 10px;border-radius:8px;font-weight:700;
  background:var(--green-bg);color:var(--green);border:1px solid #16a34a44;
}
.nav-tabs{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.tab-btn{
  border:1px solid var(--border);background:var(--surface-2);color:var(--text);
  border-radius:9px;padding:7px 13px;font-size:12px;font-weight:600;cursor:pointer;
  transition:all .15s ease;display:inline-flex;align-items:center;gap:5px;line-height:1.35;
}
.tab-btn:hover{background:#f1f5f9;border-color:var(--border-strong)}
.tab-btn.active-blue{background:#2563eb;color:#fff;border-color:#2563eb;box-shadow:0 2px 6px rgba(37,99,235,0.22)}
.tab-btn.active-blue:hover{background:#1d4ed8}
.refresh-btn{
  border:1px solid #bfdbfe;background:#eff6ff;color:#1d4ed8;
  border-radius:9px;padding:7px 13px;font-size:12px;font-weight:700;cursor:pointer;transition:all .15s ease;
}
.refresh-btn:hover{background:#dbeafe}
h1{font-size:19px;margin:6px 0 8px;font-weight:800;color:var(--text)}
h2{font-size:15px;margin-top:22px;margin-bottom:12px;border-bottom:1px solid var(--border);padding-bottom:8px;scroll-margin-top:24px;font-weight:800;color:var(--text);display:flex;align-items:center;gap:6px}
.subtitle-bar{
  font-size:12.5px;color:var(--text-dim);margin-bottom:14px;line-height:1.7;
  background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:10px 14px;
}
.toolbar{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;align-items:center}
.toolbar input[type=text]{
  flex:1;min-width:220px;background:var(--surface);border:1px solid var(--border-strong);
  color:var(--text);border-radius:10px;padding:9px 14px;font-size:13px;transition:border-color .15s,box-shadow .15s;
}
.toolbar input[type=text]:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px rgba(37,99,235,0.12)}
.jump-btn{
  display:inline-flex;align-items:center;gap:5px;background:var(--surface);color:var(--text);
  border:1px solid var(--border-strong);border-radius:10px;
  padding:8px 13px;font-size:12px;font-weight:700;text-decoration:none;white-space:nowrap;transition:all .15s;
}
.jump-btn:hover{background:#eff6ff;border-color:#93c5fd;color:#1d4ed8;text-decoration:none}
.smart-toggles{
  display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between;
  background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:10px 12px;margin-bottom:16px;
}
.smart-toggles-group{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.toggle-label{
  display:inline-flex;align-items:center;gap:7px;font-size:12px;font-weight:600;
  padding:6px 11px;border-radius:9px;border:1px solid var(--border);background:var(--surface-2);
  cursor:pointer;user-select:none;transition:all .15s;color:var(--text);
}
.toggle-label:hover{border-color:var(--border-strong);background:#fff}
.toggle-label input[type=checkbox]{width:15px;height:15px;accent-color:#2563eb;cursor:pointer;margin:0}
a{color:var(--accent);text-decoration:none}
a:hover{text-decoration:underline}
details.city-block{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:10px 14px;margin-bottom:10px;box-shadow:0 1px 2px rgba(15,23,42,0.03);transition:border-color .15s}
details.city-block:hover{border-color:var(--border-strong)}
details.city-block[open]{border-color:#cbd5e1;box-shadow:0 3px 10px rgba(15,23,42,0.05)}
details.date-block{background:var(--surface-2);border:1px solid var(--border);border-radius:10px;padding:10px 14px;margin:8px 0;transition:border-color .15s,background .15s}
details.date-block:hover{border-color:var(--border-strong);background:#fff}
details.date-block[open]{background:#fff;border-color:#cbd5e1}
summary{cursor:pointer;font-size:14px;color:var(--text);list-style:none;padding:5px 4px;font-weight:600;display:flex;align-items:center;gap:8px}
summary::-webkit-details-marker{display:none}
summary::before{content:"";display:inline-block;width:0;height:0;flex-shrink:0;border-top:4.5px solid transparent;border-bottom:4.5px solid transparent;border-right:6px solid var(--text-dim);transition:transform .15s ease}
details[open]>summary::before{transform:rotate(-90deg);border-right-color:var(--accent)}
.city-summary-row{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;flex:1;gap:8px}
.city-summary-main{display:inline-flex;align-items:center;gap:7px;flex-wrap:wrap}
.city-summary-name{font-size:14.5px;font-weight:700;font-family:"Inter","Vazirmatn",sans-serif}
.city-count-chip{font-size:11px;font-weight:600;color:var(--text-dim);background:var(--surface-2);border:1px solid var(--border);border-radius:6px;padding:2px 8px;display:inline-flex;align-items:center}
.city-summary-meta{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}
.main-badge{background:var(--green-bg);color:var(--green);border:1px solid #16a34a55;border-radius:7px;padding:2px 8px;font-size:11px;font-weight:700;white-space:nowrap}
.form-badge{border-radius:7px;padding:2px 9px;font-size:11px;font-weight:700;white-space:nowrap;border:1px solid}
.form-hot{background:var(--green-bg);color:var(--green);border-color:#16a34a55}
.form-stable{background:var(--blue-bg);color:var(--blue);border-color:#2563eb44}
.form-cold_drop{background:var(--amber-bg);color:var(--amber);border-color:#b4530955}
.form-weak{background:var(--red-bg);color:var(--red);border-color:#dc262644}
.gate-badge{background:var(--purple-bg);color:var(--purple);border:1px solid #9333ea44;border-radius:7px;padding:2px 8px;font-size:11px;font-weight:700}
.signal-badge{border-radius:7px;padding:2px 8px;font-size:10.5px;font-weight:700;white-space:nowrap;margin-right:6px;border:1px solid;display:inline-block}
.signal-blue{background:var(--blue-bg);color:var(--blue);border-color:#2563eb55}
.signal-purple{background:var(--purple-bg);color:var(--purple);border-color:#9333ea55}
.signal-green{background:var(--green-bg);color:var(--green);border-color:#16a34a55}
.health-badge{display:inline-flex;align-items:center;gap:3px;border-radius:7px;padding:2px 8px;font-size:11px;font-weight:700;border:1px solid;cursor:help;white-space:nowrap}
.health-stable{background:var(--green-bg);color:var(--green);border-color:#16a34a55}
.health-warn{background:var(--amber-bg);color:var(--amber);border-color:#b4530955}
.health-fragile{background:var(--red-bg);color:var(--red);border-color:#dc262655}
.guard-mode-bar{display:inline-flex;align-items:center;gap:7px;background:var(--surface-2);border:1px solid var(--border);border-radius:9px;padding:4px 10px;font-size:12px;font-weight:600}
.guard-mode-select{border:1px solid var(--border-strong);border-radius:7px;padding:4px 10px;font-size:11.5px;font-weight:700;background:#fff;color:var(--text);cursor:pointer}
.health-panel{border-radius:12px;padding:10px 12px;margin-top:10px;border:1px solid var(--border);background:#f8fafc;font-size:12px}
.health-panel.fragile{background:#fef2f2;border-color:#dc262655}
.health-panel.warn{background:#fffbeb;border-color:#d9770655}
.health-panel.stable{background:#f0fdf4;border-color:#16a34a55}
.time-note{color:var(--text-dim);font-size:11.5px;display:inline-block;margin-right:6px}
.ltr-inline{direction:ltr;unicode-bidi:embed;display:inline-block;font-family:"Inter","Vazirmatn",sans-serif;font-variant-numeric:tabular-nums}
td.ltr-inline,th.ltr-inline{display:table-cell}
.chg-pos{color:var(--green);font-weight:600;font-size:11.5px;direction:ltr;unicode-bidi:embed;display:inline-block;margin-right:3px;font-family:"Inter","Vazirmatn",sans-serif}
.chg-neg{color:var(--red);font-weight:600;font-size:11.5px;direction:ltr;unicode-bidi:embed;display:inline-block;margin-right:3px;font-family:"Inter","Vazirmatn",sans-serif}
.chg-zero{color:var(--text-dim);font-size:11px;direction:ltr;unicode-bidi:embed;display:inline-block;margin-right:3px;font-family:"Inter","Vazirmatn",sans-serif}
.submodel-bar{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:7px 10px;margin-top:8px;font-size:11px;color:var(--text-dim);display:flex;flex-direction:column;gap:5px}
.sm-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 10px}
.sm-models-wrap{display:flex;flex-wrap:wrap;align-items:center;gap:5px}
.sm-right-wrap{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.sm-title{color:var(--text);font-weight:700;font-size:11px;margin-left:2px;white-space:nowrap}
.sm-chip{padding:2px 7px;border-radius:5px;border:1px solid var(--border);background:var(--surface-2);color:var(--text);direction:ltr;unicode-bidi:isolate;display:inline-flex;align-items:center;gap:4px;font-size:10.5px;font-family:"Inter","Vazirmatn",sans-serif;font-variant-numeric:tabular-nums;white-space:nowrap}
.sm-chip b{font-weight:700;font-size:10px;color:#334155}
.sm-w{color:#64748b;font-weight:600;padding-left:4px;border-left:1px solid #cbd5e1;font-size:10px}
.sm-w-shadow{direction:rtl;font-family:"Vazirmatn",sans-serif}
.sm-best{background:#f0fdf4;color:#166534;border-color:#86efac}
.sm-best b,.sm-best .sm-w{color:#15803d;border-left-color:#86efac}
.sm-worst{background:#fef2f2;color:#991b1b;border-color:#fecaca}
.sm-worst b,.sm-worst .sm-w{color:#b91c1c;border-left-color:#fecaca}
.sm-shadow{background:#f8fafc;border-style:dashed;color:#64748b}
.sm-meta{font-size:10.5px;color:#475569;padding:2px 7px;border-radius:5px;background:#f8fafc;border:1px solid #e2e8f0;white-space:nowrap}
.sm-meta-ok{background:#f0fdf4;border-color:#bbf7d0;color:#166534}
.sm-meta-warn{background:#fff7ed;border-color:#fed7aa;color:#9a3412}
.sm-meta-obs{background:#fffbeb;border-color:#fcd34d;color:#92400e;font-weight:600}
.sm-alerts{display:flex;flex-wrap:wrap;align-items:center;gap:5px;padding-top:4px;border-top:1px dashed #e2e8f0}
.sm-tag{padding:2px 7px;border-radius:5px;font-size:10.5px;font-weight:600;border:1px solid transparent;white-space:normal;line-height:1.5;max-width:100%}
.sm-tag-gold{background:#fef9c3;color:#854d0e;border-color:#fde047}
.sm-tag-indigo{background:#eef2ff;color:#3730a3;border-color:#c7d2fe}
.sm-tag-teal{background:#f0fdfa;color:#0f766e;border-color:#99f6e4}
.sm-tag-blue{background:#eff6ff;color:#1d4ed8;border-color:#bfdbfe}
.sm-tag-orange{background:#fff7ed;color:#c2410c;border-color:#fdba74}
.sm-tag-red{background:#fef2f2;color:#b91c1c;border-color:#fca5a5}
.sm-details{position:relative;display:inline-block}
.sm-details summary{list-style:none;display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:10.5px;font-weight:600;color:#2563eb;padding:2px 8px;border-radius:5px;border:1px solid #bfdbfe;background:#eff6ff;white-space:nowrap;user-select:none}
.sm-details summary::-webkit-details-marker{display:none}
.sm-details summary::marker{display:none;content:""}
.sm-details summary::after{content:"▾";font-size:9px;line-height:1}
.sm-details[open] summary{background:#dbeafe}
.sm-details[open] summary::after{content:"▴"}
.sm-details-body{margin-top:6px;padding:8px 11px;border-radius:7px;background:#f8fafc;border:1px solid #cbd5e1;color:#334155;font-size:11px;line-height:1.65;display:flex;flex-direction:column;gap:4px;width:min(420px,82vw);position:absolute;left:0;z-index:20;box-shadow:0 8px 22px rgba(15,23,42,0.1)}
.sm-detail-row{display:flex;flex-wrap:wrap;gap:4px 6px}
.sm-detail-k{color:#0f172a;font-weight:700;white-space:nowrap}
@media (max-width:720px){.sm-details-body{position:static;width:100%;max-width:100%;box-shadow:none}.sm-right-wrap{width:100%}}
.resolution-source-bar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 10px;background:#f8fafc;border:1px solid #cbd5e1;border-radius:8px;padding:6px 10px;margin-top:5px;font-size:11px;color:#334155}
.rs-main{display:flex;flex-wrap:wrap;align-items:center;gap:5px 8px}
.rs-title{color:#0f172a;font-weight:700;font-size:11px;white-space:nowrap}
.rs-link{padding:2px 7px;border-radius:5px;border:1px solid #bfdbfe;background:#eff6ff;color:#1d4ed8;font-weight:600;font-size:10.5px;direction:ltr;unicode-bidi:isolate;display:inline-block;text-decoration:none;white-space:nowrap}
.rs-link:hover{background:#dbeafe;text-decoration:none}
.rs-kv{display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:5px;background:#ffffff;border:1px solid #e2e8f0;font-size:10.5px;color:#0f172a;white-space:nowrap}
.rs-k{color:#64748b;font-weight:500}
.rs-kv-bucket{background:#fefce8;border-color:#fde68a;color:#854d0e}
.rs-kv-bucket .rs-k{color:#a16207}
.rs-kv-ok{background:#f0fdf4;border-color:#bbf7d0;color:#166534}
.rs-kv-warn{background:#fff7ed;border-color:#fed7aa;color:#9a3412}
.rs-note{font-size:10px;opacity:0.85}
.rs-zero-weight{font-size:10px;color:#64748b;background:#ffffff;border:1px dashed #cbd5e1;border-radius:5px;padding:2px 7px;font-weight:500;white-space:nowrap}
.locked-section{border:1px solid #16a34a55;background:var(--green-bg)}
.table-scroll{overflow-x:auto;-webkit-overflow-scrolling:touch;margin-top:10px;border-radius:8px;border:1px solid var(--border);background:var(--surface)}
table{width:100%;min-width:580px;border-collapse:collapse;font-size:13px;background:var(--surface);font-variant-numeric:tabular-nums}
th,td{padding:10px 8px;text-align:center;border-bottom:1px solid var(--border);white-space:nowrap;vertical-align:middle}
th{color:var(--text-dim);font-weight:600;font-size:11.5px;background:var(--surface-2)}
#accuracyLeaderboardTable{font-size:12px}
#accuracyLeaderboardTable th,#accuracyLeaderboardTable td{padding:8px 5px}
tr:last-child td{border-bottom:none}
tr:hover td{background:rgba(246,248,251,0.65)}
.smart-main-row td{background:rgba(232,248,238,0.45)}
.two-bucket-pair-row td{background:linear-gradient(90deg,rgba(240,253,250,0.92),rgba(204,251,241,0.42),rgba(240,253,250,0.92));box-shadow:inset 0 1px 0 rgba(13,148,136,0.28),inset 0 -1px 0 rgba(13,148,136,0.28)}
.two-bucket-pair-row.smart-main-row td{background:linear-gradient(90deg,rgba(236,253,245,0.95),rgba(204,251,241,0.52),rgba(236,253,245,0.95));box-shadow:inset 0 1px 0 rgba(13,148,136,0.38),inset 0 -1px 0 rgba(13,148,136,0.38)}
.two-bucket-tag{display:inline-flex;align-items:center;gap:3px;padding:1px 7px;border-radius:6px;font-size:10.5px;font-weight:700;background:#f0fdfa;color:#0f766e;border:1px solid rgba(13,148,136,0.42);margin-right:4px;white-space:nowrap}
.lock-btn,.quick-lock-btn,.unlock-btn,.edit-btn{border:none;border-radius:9px;padding:7px 12px;font-size:12px;font-weight:600;cursor:pointer;font-family:inherit;transition:all .15s}
.lock-btn{background:var(--accent);color:#fff;box-shadow:0 1px 2px rgba(37,99,235,0.2)}
.lock-btn:hover{background:#1d4ed8}
.quick-lock-btn{background:var(--green);color:#fff;padding:7px 10px;box-shadow:0 1px 2px rgba(22,163,74,0.2)}
.quick-lock-btn:hover{background:#15803d}
.edit-btn{background:var(--accent);color:#fff;padding:5px 10px;font-size:11px;border-radius:8px}
.edit-btn:hover{background:#1d4ed8}
.unlock-btn{background:var(--red);color:#fff;padding:5px 10px;font-size:11px;border-radius:8px}
.unlock-btn:hover{background:#b91c1c}
.locked-badge{color:var(--green);font-size:11px;font-weight:700;display:block;margin-bottom:4px}
.lock-status{display:block;font-size:10.5px;margin-top:4px;line-height:1.35;max-width:170px;margin-left:auto;margin-right:auto}
.empty{color:var(--text-dim);font-style:italic;padding:14px 4px;text-align:center}
.win{color:var(--green);font-weight:600}
.loss{color:var(--red);font-weight:600}
.daily-day-summary{flex-wrap:wrap;gap:8px}
.daily-day-meta{font-size:12px;color:var(--text-dim);font-weight:500}
.daily-split-chip{font-size:11px;font-weight:700;padding:2px 8px;border-radius:6px;border:1px solid;white-space:nowrap}
.daily-split-chip.is-max{background:#fff7ed;color:#c2410c;border-color:#fdba74}
.daily-split-chip.is-min{background:#eff6ff;color:#1d4ed8;border-color:#bfdbfe}
.daily-sections-stack{display:flex;flex-direction:column;gap:12px;margin-top:10px}
.daily-market-section{border-radius:10px;border:1px solid var(--border);padding:10px 12px;background:var(--surface-2)}
.daily-section-max{border-color:#fed7aa;background:#fffbf5}
.daily-section-min{border-color:#bfdbfe;background:#f8fbff}
.daily-market-section-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px;padding-bottom:8px;border-bottom:1px solid rgba(15,23,42,0.08)}
.daily-market-section-title{display:flex;flex-wrap:wrap;align-items:center;gap:8px;font-size:13.5px;font-weight:800;color:var(--text)}
.daily-section-meta{font-size:11.5px;font-weight:600;color:var(--text-dim);background:#fff;border:1px solid var(--border);border-radius:6px;padding:2px 8px}
.daily-top-sections-stack{display:flex;flex-direction:column;gap:18px;margin-top:8px}
.daily-top-section{border-radius:12px;padding:14px 16px;box-shadow:0 1px 3px rgba(15,23,42,0.04)}
.daily-older-block{margin-top:10px;margin-bottom:0}
.daily-market-groups{display:flex;flex-direction:column;gap:10px;margin-top:10px}
.daily-market-group{background:#fff;border:1px solid var(--border);border-radius:9px;overflow:hidden;box-shadow:0 1px 2px rgba(15,23,42,0.03)}
.daily-market-group.is-multi{border-color:#cbd5e1;box-shadow:0 1px 4px rgba(15,23,42,0.06)}
.daily-market-group-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px;background:var(--surface-2);border-bottom:1px solid var(--border)}
.daily-group-identity{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.daily-group-city{font-size:13.5px;font-weight:800;color:var(--text)}
.daily-group-city:hover{color:var(--accent)}
.daily-group-date{font-size:12px;font-weight:600;color:var(--text-dim);background:#fff;border:1px solid var(--border);border-radius:6px;padding:1px 7px}
.daily-group-chip{font-size:11px;font-weight:600;color:var(--text-dim);background:#fff;border:1px solid var(--border);border-radius:6px;padding:1px 7px;white-space:nowrap}
.daily-group-chip.is-shared{background:var(--purple-bg);color:var(--purple);border-color:#d8b4fe;font-weight:700}
.daily-group-result{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:700;padding:3px 10px;border-radius:7px;border:1px solid;white-space:nowrap}
.daily-group-result.is-win{background:var(--green-bg);color:var(--green);border-color:#86efac}
.daily-group-result.is-loss{background:var(--red-bg);color:var(--red);border-color:#fca5a5}
.daily-group-result.is-flat{background:#f1f5f9;color:var(--text-dim);border-color:var(--border-strong)}
.daily-result-label{font-weight:600;font-size:11px}
.daily-result-nums{display:inline-flex;align-items:center;gap:4px;direction:ltr;unicode-bidi:isolate}
.daily-result-pct{font-weight:600;font-size:11.5px;opacity:0.9}
.daily-group-table-wrap{margin-top:0;border:none;border-radius:0}
.daily-group-table{min-width:560px}
.daily-side-badge{display:inline-block;font-size:10.5px;font-weight:700;padding:1px 6px;border-radius:5px;border:1px solid}
.daily-side-badge.side-yes{background:var(--green-bg);color:var(--green);border-color:#86efac}
.daily-side-badge.side-no{background:var(--red-bg);color:var(--red);border-color:#fca5a5}
.history-filters{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0;align-items:center;justify-content:space-between}
.history-filters select{background:var(--surface);border:1px solid var(--border);color:var(--text);border-radius:10px;padding:8px 12px;font-size:12.5px;font-family:inherit}
.download-btn{display:inline-block;background:var(--surface);color:var(--text);border:1px solid var(--border);border-radius:10px;padding:8px 16px;font-size:12.5px;font-weight:600;text-decoration:none}
.download-btn:hover{border-color:var(--accent);text-decoration:none}
.kpi-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px;margin-bottom:14px}
.kpi-card{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:12px}
.kpi-title{font-size:11.5px;font-weight:700;margin-bottom:4px}
.kpi-val{font-size:21px;font-weight:800}
.kpi-sub{font-size:11px;color:var(--text-dim);margin-top:4px}

.modal-backdrop{
  position:fixed;inset:0;z-index:999;background:rgba(15,23,42,0.62);
  backdrop-filter:blur(3px);display:none;align-items:center;justify-content:center;
  padding:12px;overflow-y:auto;
}
.modal-backdrop.open{display:flex}
.modal-card{
  background:#fff;border:1px solid var(--border);border-radius:16px;
  box-shadow:0 24px 48px rgba(0,0,0,0.28);width:100%;max-width:768px;
  overflow:hidden;margin:auto;
}
.modal-header{
  background:#0f172a;color:#fff;padding:16px 20px;
  display:flex;align-items:center;justify-content:space-between;gap:12px;
}
.modal-close-btn{
  width:32px;height:32px;border-radius:8px;background:rgba(255,255,255,0.12);
  color:#fff;border:none;font-size:16px;font-weight:700;cursor:pointer;display:flex;align-items:center;justify-content:center;
}
.modal-close-btn:hover{background:rgba(255,255,255,0.22)}
.modal-account-bar{
  background:#f8fafc;border-bottom:1px solid var(--border);padding:8px 20px;
  display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px;
}
.modal-body{padding:16px 20px;max-height:82vh;overflow-y:auto}
.modal-grid-4{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}
.modal-grid-3{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}
.modal-grid-2{display:grid;grid-template-columns:repeat(2,1fr);gap:12px}
.stat-mini{background:#fff;border:1px solid #e5eaf2;border-radius:8px;padding:8px;text-align:center}
.autopilot-box{
  border-radius:12px;padding:14px;border:1px solid var(--border);background:var(--surface-2);margin-top:12px;transition:all .15s;
}
.autopilot-box.active{background:var(--green-bg);border-color:#16a34a88}
.mode-btn{
  padding:8px 10px;border-radius:8px;font-size:11.5px;font-weight:700;cursor:pointer;
  border:1px solid var(--border);background:#fff;color:#4b5563;font-family:inherit;width:100%;transition:all .15s;
}
.mode-btn.active-blue{background:#2563eb;color:#fff;border-color:#2563eb}
.mode-btn.active-purple{background:#9333ea;color:#fff;border-color:#9333ea}
.mode-btn.active-green{background:#16a34a;color:#fff;border-color:#16a34a}
.mode-btn.active-red{background:#dc2626;color:#fff;border-color:#dc2626}
.mode-btn.active-dark{background:#1f2430;color:#fff;border-color:#1f2430}
.modal-input{
  width:100%;background:#fff;border:1px solid var(--border);border-radius:8px;
  padding:8px 10px;font-size:13.5px;font-weight:700;text-align:center;font-family:inherit;
}
.preset-btn{
  padding:4px 9px;border-radius:6px;font-size:11.5px;font-weight:700;cursor:pointer;
  border:1px solid var(--border);background:#fff;color:var(--text);font-family:inherit;
}
.preset-btn.active{background:#2563eb;color:#fff;border-color:#2563eb}
.rr-bar{width:100%;height:10px;background:#e5e7eb;border-radius:999px;overflow:hidden;display:flex;margin-top:6px}
.modal-footer{
  display:flex;align-items:center;justify-content:flex-end;gap:10px;
  padding-top:12px;margin-top:14px;border-top:1px solid var(--border);
}
.submit-order-btn{
  border:none;border-radius:12px;padding:10px 20px;font-size:13px;font-weight:700;
  color:#fff;cursor:pointer;font-family:inherit;background:#16a34a;transition:all .15s;
}
.submit-order-btn.purple{background:#9333ea}
.submit-order-btn:hover{filter:brightness(0.93)}
@media (max-width: 680px){
  .container{padding:12px}
  .modal-grid-4,.modal-grid-3,.modal-grid-2{grid-template-columns:1fr}
  th,td{padding:8px 5px;font-size:11.8px}
}
</style>
</head>
<body>
<div class="container">
  <header class="top-header-bar">
    <div class="header-left">
      <h1 id="mainPageTitle" class="header-title">WeatherBet -- داشبورد ساده</h1>
      <span class="meta-pill">${openMarketsCount} بازار باز • ${openLocksCount} قفل فعال</span>
      <span class="gate-pill">🛡️ گیت کالیبراسیون هوشمند (Champion-Challenger 14d) فعال</span>
    </div>
    <nav class="nav-tabs" aria-label="ناوبری داشبورد">
      <button type="button" id="tabBtnSimple" class="tab-btn active-blue" onclick="switchTab('simple')">داشبورد ساده (Simple)</button>
      <button type="button" id="tabBtnAccuracy" class="tab-btn" onclick="switchTab('accuracy')">📊 دقت شهرها و کالیبراسیون هوشمند</button>
      <a href="strategy-lab.html" class="tab-btn" style="background:#eef2ff;color:#4338ca;border-color:#c7d2fe;text-decoration:none">🔬 آزمایشگاه کمّی و استراتژی شهرها</a>
      <button type="button" id="refreshBtn" class="refresh-btn" onclick="refreshDashboardNow()">↻ بروزرسانی</button>
    </nav>
  </header>

  <main>
    <div id="view-simple">
      <div class="subtitle-bar">
        آخرین به‌روزرسانی: <b class="ltr-inline" style="color:var(--text)">${escapeHtml(lastUpdateStr)}</b> (به وقت ایران)
        <span class="time-note relative-time" data-ts="${escapeHtml(lastScan.iso || '')}" data-kind="${escapeHtml(lastScan.kindLabel)}">${lastScan.iso ? '' : 'بدون سابقهٔ اسکن'}</span>
        <br>
        مجهز به <b>مدل اختصاصی اقلیم هر شهر (Climate DNA + چرخش فصلی + ECMWF / ICON / HRRR / AIFS)</b> + <b>اکنون‌نمایی زنده METAR</b> + <b>سطح‌بندی سیگنال (بدون آسیب به شهرهای قوی)</b>
      </div>

      <div class="toolbar">
        <input type="text" id="citySearch" aria-label="جستجوی شهر" placeholder="جستجوی شهر (مثلاً Atlanta, Chicago, Cape Town, Ankara)..." oninput="filterCities()">
        <a class="jump-btn" href="#max-section">🔥 حداکثر (${maxSection.count})</a>
        <a class="jump-btn" href="#min-section">❄️ حداقل (${minSection.count})</a>
        <a class="jump-btn" href="#daily-section">📅 آمار روزانه</a>
        <a class="jump-btn" href="#history-section">مشاهدهٔ نتایج ↓</a>
      </div>

      <div class="smart-toggles">
        <div class="smart-toggles-group">
          <label class="toggle-label" style="border-color:#16a34a66;background:#f0fdf4">
            <input type="checkbox" id="useSmartGateToggle" checked onchange="filterCities()">
            🛡️ اعمال گیت کالیبراسیون هوشمند
          </label>
          <label class="toggle-label">
            <input type="checkbox" id="onlyGoodCitiesToggle" onchange="filterCities()">
            🔥 شهرهای روی فرم (≥۵۰٪)
          </label>
          <label class="toggle-label">
            <input type="checkbox" id="onlyUsCitiesToggle" onchange="filterCities()">
            🇺🇸 شهرهای آمریکا
          </label>
          <label class="toggle-label" style="color:var(--text-dim)">
            <input type="checkbox" id="showAllBucketsToggle" onchange="toggleLowPlausibilityBuckets()">
            نمایش باکت‌های زیر ۵٪
          </label>
          <label class="toggle-label" style="border-color:#d9770655">
            <input type="checkbox" id="hideFragileBucketsToggle" onchange="toggleFragileBuckets()">
            🛡️ مخفی‌سازی باکت‌های شکننده (&lt;۵۵)
          </label>
        </div>
        <div class="guard-mode-bar">
          <span>⚙️ گارد کیفیت سیگنال:</span>
          <select id="signalGuardModeSelect" aria-label="حالت گارد کیفیت سیگنال" class="guard-mode-select" onchange="updateSignalGuardMode(this.value)">
            <option value="ADVISORY"${guardCfg.mode === 'ADVISORY' ? ' selected' : ''}>🟡 هشدار ایمن (Advisory)</option>
            <option value="ENFORCE"${guardCfg.mode === 'ENFORCE' ? ' selected' : ''}>🛡️ مسدودسازی (Enforce)</option>
          </select>
          <span id="guardModeStatus" style="font-size:11px;color:var(--text-dim)"></span>
        </div>
      </div>

      ${lockedSection}

      <h2 id="max-section">🔥 دمای حداکثر (${maxSection.count} شهر)</h2>
      ${maxSection.html}
      <h2 id="min-section">❄️ دمای حداقل (${minSection.count} شهر)</h2>
      ${minSection.html}
      ${dailyPnl}
      <h2 id="history-section">تاریخچهٔ معاملات</h2>
      <div class="history-filters">
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <select id="historyCityFilter" aria-label="فیلتر شهر تاریخچه" onchange="filterHistory()"><option value="">همهٔ شهرها</option>${history.cityOptions}</select>
          <select id="historyDateFilter" aria-label="فیلتر تاریخ تاریخچه" onchange="filterHistory()"><option value="">همهٔ تاریخ‌ها</option>${history.dateOptions}</select>
          <button type="button" id="clearHistoryFilterBtn" onclick="clearHistoryFilters()" style="display:none;background:#f6f8fb;border:1px solid var(--border);border-radius:10px;padding:7px 12px;font-size:12px;color:var(--text-dim);cursor:pointer;font-family:inherit">✕ پاک کردن فیلتر</button>
        </div>
        <a class="download-btn" href="lock_history.csv" download="lock_history.csv">⬇ دانلود CSV کامل</a>
      </div>
      <div class="table-scroll">
        ${history.tableHtml}
      </div>
    </div>

    <div id="view-accuracy" style="display:none">
      ${accuracyTab}
    </div>
  </main>
</div>

<div id="orderConfigModal" class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="modalHeaderTitle" onclick="closeOrderModal()">
  <div class="modal-card" onclick="event.stopPropagation()">
    <div class="modal-header">
      <div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <span id="modalHeaderTitle" style="font-size:16.5px;font-weight:700">⚡ ثبت سفارش هوشمند و تنظیم اتوماتیک سیو سود / حد ضرر</span>
          <span id="modalTempTypeBadge" class="ltr-inline" style="padding:2px 8px;border-radius:6px;font-size:11px;font-weight:700;background:rgba(59,130,246,0.2);color:#93c5fd;border:1px solid rgba(96,165,250,0.3)">🔥 MAX TEMP</span>
        </div>
        <div style="font-size:12px;color:#cbd5e1;margin-top:4px;display:flex;flex-wrap:wrap;gap:8px;align-items:center">
          <span>شهر: <b id="modalCityName" style="color:#fff">-</b></span>
          <span>•</span>
          <span class="ltr-inline">تاریخ: <b id="modalDate" style="color:#fff">-</b></span>
          <span>•</span>
          <span>باکت دما: <b id="modalBucketLabel" class="ltr-inline" style="color:#fcd34d">-</b></span>
        </div>
      </div>
      <button type="button" class="modal-close-btn" aria-label="بستن پنل" onclick="closeOrderModal()">✕</button>
    </div>

    <div class="modal-account-bar">
      <div>
        <b style="color:var(--text)">🦊 وضعیت حساب پلی‌مارکت (MetaMask):</b>
        <span id="modalAccountStatusText" style="color:var(--blue);font-weight:600">آماده اجرا در حالت SHADOW (پایش زندهٔ اوردربوک در سرور محلی)</span>
      </div>
      <div class="ltr-inline" style="font-size:11px;color:var(--text-dim)">Chain: Polygon (137) • Auto-Exit Engine Ready</div>
    </div>

    <div class="modal-body">
      <div class="modal-grid-4" style="background:var(--surface-2);border:1px solid var(--border);border-radius:12px;padding:10px">
        <div class="stat-mini">
          <div style="font-size:11px;color:var(--text-dim)">قیمت فعلی بازار (<span id="statSideLabel">YES</span>)</div>
          <div id="statMarketPrice" class="ltr-inline" style="font-size:14px;font-weight:700;margin-top:2px">-</div>
        </div>
        <div class="stat-mini">
          <div style="font-size:11px;color:var(--text-dim)">ارزش منصفانه مدل هوشمند</div>
          <div id="statModelFair" class="ltr-inline" style="font-size:14px;font-weight:700;color:var(--blue);margin-top:2px">-</div>
        </div>
        <div class="stat-mini">
          <div style="font-size:11px;color:var(--text-dim)">باور نهایی (Belief)</div>
          <div id="statBelief" class="ltr-inline" style="font-size:14px;font-weight:700;margin-top:2px">-</div>
        </div>
        <div class="stat-mini">
          <div style="font-size:11px;color:var(--text-dim)">امید ریاضی سود (EV)</div>
          <div id="statEv" class="ltr-inline" style="font-size:14px;font-weight:700;margin-top:2px">-</div>
        </div>
      </div>

      <div id="modalHealthPanel" class="health-panel stable">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <b>🛡️ ارزیابی پایداری سیگنال (Signal Health):</b>
            <span id="modalHealthBadge" class="health-badge health-stable">-</span>
          </div>
          <button type="button" id="btnInspectL2Book" onclick="inspectLiveL2Orderbook()" style="background:#fff;border:1px solid #2563eb66;color:var(--blue);border-radius:8px;padding:4px 10px;font-size:11px;font-weight:700;cursor:pointer;font-family:inherit;white-space:nowrap">
            🔍 بررسی عمق زنده CLOB (L2)
          </button>
        </div>
        <div id="modalHealthMetrics" class="ltr-inline" style="display:block;margin-top:5px;font-size:11px;color:var(--text-dim);text-align:right"></div>
        <div id="modalHealthReasons" style="margin-top:5px;font-size:11.5px;color:#334155;line-height:1.6"></div>
        <div id="modalL2MetricsBox" style="display:none;margin-top:8px;padding-top:8px;border-top:1px dashed var(--border);font-size:11.5px"></div>
        <label id="modalForceOverrideWrap" style="display:none;align-items:center;gap:6px;margin-top:8px;padding:6px 8px;background:#fff;border:1px solid #dc262644;border-radius:8px;font-size:11.5px;color:#b91c1c;font-weight:600;cursor:pointer">
          <input type="checkbox" id="modalForceOverride">
          با آگاهی از هشدارهای بالا، ورود با مسئولیت خودم انجام شود (Override گارد Enforce)
        </label>
      </div>

      <div id="autopilotCard" class="autopilot-box active">
        <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px">
          <label style="display:flex;align-items:center;gap:10px;cursor:pointer;user-select:none">
            <input type="checkbox" id="modalSmartAutopilot" checked onchange="onToggleSmartAutopilot(this.checked)" style="width:17px;height:17px;accent-color:#16a34a;cursor:pointer">
            <div>
              <div style="font-size:13.5px;font-weight:700;display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                <span>🤖 تعیین اتوماتیک هوشمند (Smart Auto-Pilot)</span>
                <span style="font-size:10.5px;background:#16a34a;color:#fff;padding:2px 8px;border-radius:6px">پیشنهادی برای جلوگیری از پیچیدگی</span>
              </div>
              <div style="font-size:11.5px;color:#4b5563;margin-top:2px">
                محاسبهٔ خودکار بهترین نقطهٔ ورود، سیو سود منطبق با ارزش منصفانهٔ مدل کالیبره، حد ضرر پله‌ای و محافظ دمای فرودگاه (METAR)
              </div>
            </div>
          </label>
          <button type="button" id="btnSwitchManual" onclick="onToggleSmartAutopilot(false)" style="background:#fff;border:1px solid var(--border);border-radius:8px;padding:5px 10px;font-size:11px;font-weight:600;cursor:pointer;font-family:inherit">
            ⚙️ تغییر به تنظیم دستی
          </button>
        </div>

        <div id="autopilotPreviewGrid" class="modal-grid-4" style="margin-top:12px;padding-top:10px;border-top:1px solid #16a34a33;font-size:12px">
          <div style="background:rgba(255,255,255,0.92);border-radius:8px;padding:6px 10px;border:1px solid #16a34a33">
            <span id="apEntryLabel" style="color:var(--text-dim);display:block;font-size:10.5px">قیمت ورود بازار:</span>
            <b id="apEntryVal" class="ltr-inline" style="font-size:13.5px">-</b>
          </div>
          <div style="background:rgba(255,255,255,0.92);border-radius:8px;padding:6px 10px;border:1px solid #16a34a33">
            <span style="color:var(--text-dim);display:block;font-size:10.5px">🎯 حد سود هوشمند (TP):</span>
            <b id="apTpVal" class="ltr-inline" style="font-size:13.5px;color:var(--green)">-</b>
          </div>
          <div style="background:rgba(255,255,255,0.92);border-radius:8px;padding:6px 10px;border:1px solid #16a34a33">
            <span style="color:var(--text-dim);display:block;font-size:10.5px">🛑 حد ضرر پله‌ای (SL):</span>
            <b id="apSlVal" class="ltr-inline" style="font-size:13.5px;color:var(--red)">-</b>
          </div>
          <div style="background:rgba(255,255,255,0.92);border-radius:8px;padding:6px 10px;border:1px solid #16a34a33">
            <span style="color:var(--text-dim);display:block;font-size:10.5px">🛡️ محافظ‌های فعال:</span>
            <b style="font-size:11px;color:var(--blue)">METAR + قفل سود پلکانی + 99.5¢</b>
          </div>
        </div>
      </div>

      <div class="modal-grid-2" style="margin-top:12px">
        <div style="background:var(--surface-2);border:1px solid var(--border);border-radius:12px;padding:12px">
          <div style="font-size:12px;font-weight:700;margin-bottom:8px">۱. حالت اجرای ربات (Execution Mode)</div>
          <div class="modal-grid-3" style="gap:6px">
            <button type="button" id="execBtnPAPER" class="mode-btn" onclick="setModalExecMode('PAPER')">🧪 PAPER (تست)</button>
            <button type="button" id="execBtnSHADOW" class="mode-btn active-blue" onclick="setModalExecMode('SHADOW')">🛡️ SHADOW (پیشنهادی)</button>
            <button type="button" id="execBtnLIVE" class="mode-btn" onclick="setModalExecMode('LIVE')">🔥 LIVE (پول واقعی)</button>
          </div>
          <div id="execModeDesc" style="font-size:10.5px;color:var(--text-dim);margin-top:6px">
            در حالت SHADOW، ربات روی اوردربوک زنده پلی‌مارکت تصمیم می‌گیرد و شبیه‌سازی واقعی انجام می‌دهد (بدون کسر پول).
          </div>
        </div>

        <div style="background:var(--surface-2);border:1px solid var(--border);border-radius:12px;padding:12px">
          <div style="font-size:12px;font-weight:700;margin-bottom:8px">۲. نوع ورود به معامله (فوری یا خرید شرطی)</div>
          <div class="modal-grid-2" style="gap:6px">
            <button type="button" id="orderTypeImmediate" class="mode-btn active-blue" onclick="setModalOrderType('IMMEDIATE_MARKETABLE')">⚡ خرید فوری در قیمت بازار</button>
            <button type="button" id="orderTypeConditional" class="mode-btn" onclick="setModalOrderType('CONDITIONAL_LIMIT_GTC')">⏳ خرید شرطی (Limit Buy)</button>
          </div>
          <div id="orderTypeDesc" style="font-size:10.5px;color:var(--text-dim);margin-top:6px">
            همین لحظه در قیمت فعلی بازار خریداری شده و بلافاصله چتر TP/SL فعال می‌شود.
          </div>
        </div>
      </div>

      <div style="background:var(--surface-2);border:1px solid var(--border);border-radius:12px;padding:12px;margin-top:12px">
        <div class="modal-grid-3" style="align-items:end">
          <div>
            <label style="display:block;font-size:12px;font-weight:700;margin-bottom:4px">سمت معامله (Side)</label>
            <div class="modal-grid-2" style="gap:6px">
              <button type="button" id="sideBtnYES" class="mode-btn active-green" onclick="setModalSide('YES')">خرید YES</button>
              <button type="button" id="sideBtnNO" class="mode-btn" onclick="setModalSide('NO')">خرید NO</button>
            </div>
          </div>
          <div>
            <label for="modalEntryCents" id="entryInputLabel" style="display:block;font-size:12px;font-weight:700;margin-bottom:4px">قیمت مبنای ورود (سنت ¢)</label>
            <div style="display:flex;align-items:center;gap:6px">
              <input type="number" id="modalEntryCents" class="modal-input ltr-inline" step="0.1" min="0.5" max="99.5" oninput="onManualEntryCentsChange(this.value)">
              <span style="font-size:12px;font-weight:700;color:var(--text-dim)">¢</span>
            </div>
          </div>
          <div>
            <label for="modalUsdcAmount" style="display:block;font-size:12px;font-weight:700;margin-bottom:4px">مبلغ سرمایه‌گذاری ($USDC)</label>
            <div style="display:flex;align-items:center;gap:6px">
              <input type="number" id="modalUsdcAmount" class="modal-input ltr-inline" step="1" min="1" value="15" oninput="onModalUsdcChange(this.value)">
              <span style="font-size:12px;font-weight:700;color:var(--text-dim)">$</span>
            </div>
          </div>
        </div>

        <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin-top:10px;padding-top:10px;border-top:1px solid var(--border)">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <span style="font-size:11px;color:var(--text-dim)">انتخاب سریع مبلغ:</span>
            <button type="button" class="preset-btn" onclick="onModalUsdcChange(5)">$5</button>
            <button type="button" class="preset-btn" onclick="onModalUsdcChange(10)">$10</button>
            <button type="button" class="preset-btn active" onclick="onModalUsdcChange(15)">$15</button>
            <button type="button" class="preset-btn" onclick="onModalUsdcChange(25)">$25</button>
            <button type="button" class="preset-btn" onclick="onModalUsdcChange(50)">$50</button>
            <button type="button" class="preset-btn" onclick="onModalUsdcChange(100)">$100</button>
          </div>
          <div style="font-size:12px;background:#fff;border:1px solid var(--border);border-radius:8px;padding:4px 12px">
            تعداد سهام دریافتی: <b id="modalSharesDisplay" class="ltr-inline" style="color:var(--blue)">-</b>
          </div>
        </div>
      </div>

      <div id="manualTpSlSection" style="display:none;background:var(--surface-2);border:1px solid var(--border);border-radius:12px;padding:12px;margin-top:12px">
        <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding-bottom:8px;border-bottom:1px solid var(--border);margin-bottom:10px">
          <label style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:700;cursor:pointer">
            <input type="checkbox" id="modalAutoExitEnabled" checked onchange="recalcModalPreview()">
            فعال‌سازی موتور خروج خودکار (Auto-Exit TP / SL)
          </label>
          <button type="button" onclick="applyModelFairTp()" style="background:var(--blue-bg);color:var(--blue);border:1px solid #2563eb55;border-radius:8px;padding:4px 10px;font-size:11px;font-weight:700;cursor:pointer;font-family:inherit">
            🎯 تنظیم TP روی ارزش منصفانه مدل
          </button>
        </div>

        <div class="modal-grid-2">
          <div style="background:#fff;border:1px solid #16a34a55;border-radius:12px;padding:10px">
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">
              <label style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:700;color:var(--green);cursor:pointer">
                <input type="checkbox" id="modalTpEnabled" checked onchange="recalcModalPreview()">
                🎯 حد سیو سود (Take-Profit)
              </label>
              <span id="modalTpProfitLabel" class="ltr-inline" style="font-size:11px;font-weight:700;color:var(--green)">+$0.00</span>
            </div>
            <div class="modal-grid-2" style="gap:8px">
              <div>
                <span style="display:block;font-size:10.5px;color:var(--text-dim);margin-bottom:3px">قیمت هدف (سنت ¢)</span>
                <input type="number" id="modalTpCents" aria-label="قیمت هدف TP" class="modal-input ltr-inline" step="0.5" min="1" max="99.5" oninput="onManualTpCentsChange(this.value)">
              </div>
              <div>
                <span style="display:block;font-size:10.5px;color:var(--text-dim);margin-bottom:3px">درصد سود هدف (%)</span>
                <input type="number" id="modalTpPct" aria-label="درصد سود هدف" class="modal-input ltr-inline" step="1" min="1" max="900" oninput="onManualTpPctChange(this.value)">
              </div>
            </div>
            <div style="display:flex;gap:4px;flex-wrap:wrap;margin-top:8px">
              <button type="button" class="preset-btn" style="background:var(--green-bg);color:var(--green);border-color:#16a34a33" onclick="onManualTpPctChange(20)">+20%</button>
              <button type="button" class="preset-btn" style="background:var(--green-bg);color:var(--green);border-color:#16a34a33" onclick="onManualTpPctChange(35)">+35%</button>
              <button type="button" class="preset-btn" style="background:var(--green-bg);color:var(--green);border-color:#16a34a33" onclick="onManualTpPctChange(50)">+50%</button>
              <button type="button" class="preset-btn" style="background:var(--green-bg);color:var(--green);border-color:#16a34a33" onclick="onManualTpPctChange(75)">+75%</button>
              <button type="button" class="preset-btn" style="background:var(--green-bg);color:var(--green);border-color:#16a34a33" onclick="onManualTpPctChange(100)">+100%</button>
            </div>
          </div>

          <div style="background:#fff;border:1px solid #dc262655;border-radius:12px;padding:10px">
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">
              <label style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:700;color:var(--red);cursor:pointer">
                <input type="checkbox" id="modalSlEnabled" checked onchange="recalcModalPreview()">
                🛑 حد ضرر خودکار (Stop-Loss)
              </label>
              <span id="modalSlLossLabel" class="ltr-inline" style="font-size:11px;font-weight:700;color:var(--red)">-$0.00</span>
            </div>
            <div class="modal-grid-2" style="gap:8px">
              <div>
                <span style="display:block;font-size:10.5px;color:var(--text-dim);margin-bottom:3px">قیمت استاپ (سنت ¢)</span>
                <input type="number" id="modalSlCents" aria-label="قیمت استاپ SL" class="modal-input ltr-inline" step="0.5" min="0.5" max="98" oninput="onManualSlCentsChange(this.value)">
              </div>
              <div>
                <span style="display:block;font-size:10.5px;color:var(--text-dim);margin-bottom:3px">درصد افت مجاز (%)</span>
                <input type="number" id="modalSlPct" aria-label="درصد افت مجاز" class="modal-input ltr-inline" step="1" min="1" max="95" oninput="onManualSlPctChange(this.value)">
              </div>
            </div>
            <div style="display:flex;gap:4px;flex-wrap:wrap;margin-top:8px">
              <button type="button" class="preset-btn" style="background:var(--red-bg);color:var(--red);border-color:#dc262633" onclick="onManualSlPctChange(15)">-15%</button>
              <button type="button" class="preset-btn" style="background:var(--red-bg);color:var(--red);border-color:#dc262633" onclick="onManualSlPctChange(25)">-25%</button>
              <button type="button" class="preset-btn" style="background:var(--red-bg);color:var(--red);border-color:#dc262633" onclick="onManualSlPctChange(30)">-30%</button>
              <button type="button" class="preset-btn" style="background:var(--red-bg);color:var(--red);border-color:#dc262633" onclick="onManualSlPctChange(40)">-40%</button>
              <button type="button" class="preset-btn" style="background:var(--red-bg);color:var(--red);border-color:#dc262633" onclick="onManualSlPctChange(50)">-50%</button>
            </div>
          </div>
        </div>

        <div class="modal-grid-2" style="margin-top:10px">
          <div style="background:#fff;border:1px solid var(--border);border-radius:12px;padding:10px;font-size:12px">
            <div style="font-weight:700;margin-bottom:6px">🌡️ محافظ‌های هوشمند آب‌وهوا و ضد نوسان کاذب</div>
            <label style="display:flex;align-items:center;gap:6px;margin-bottom:6px;cursor:pointer">
              <input type="checkbox" id="modalMetarStop" checked>
              <span>خروج فوری در صورت عبور دمای واقعی فرودگاه (METAR) از باکت</span>
            </label>
            <label style="display:flex;align-items:center;gap:6px;margin-bottom:6px;cursor:pointer">
              <input type="checkbox" id="modalAutoSell99" checked>
              <span>فروش خودکار در 99.5¢ (نقد کردن سود قبل از تسویه UMA)</span>
            </label>
            <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:6px">
              <label style="display:flex;align-items:center;gap:6px;cursor:pointer">
                <input type="checkbox" id="modalProfitRatchet" checked>
                <span>🔒 قفل سود پلکانی و ریسک‌فری خودکار (Profit Ratchet)</span>
              </label>
              <div style="display:flex;align-items:center;gap:4px">
                <span style="font-size:10.5px;color:var(--text-dim)">ریسک‌فری در:</span>
                <input type="number" id="modalBreakEvenPct" aria-label="درصد ریسک‌فری" value="15" min="5" max="80" style="width:46px;border:1px solid var(--border);border-radius:6px;padding:2px;text-align:center;font-weight:700" class="ltr-inline">
                <span>%</span>
              </div>
            </div>
            <label style="display:flex;align-items:center;gap:6px;margin-bottom:6px;cursor:pointer">
              <input type="checkbox" id="modalSlConfirmModel" checked>
              <span>🛡️ محافظ ضد نوسان کاذب استاپ (تأیید با مدل + ۲ تیک متوالی)</span>
            </label>
            <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
              <label style="display:flex;align-items:center;gap:6px;cursor:pointer">
                <input type="checkbox" id="modalTrailingEnabled" checked>
                <span>📈 حد ضرر متحرک (Trailing) پس از +18% سود</span>
              </label>
              <div style="display:flex;align-items:center;gap:4px">
                <input type="number" id="modalTrailingPct" aria-label="درصد حد ضرر متحرک" value="8" min="2" max="50" style="width:52px;border:1px solid var(--border);border-radius:6px;padding:3px;text-align:center;font-weight:700" class="ltr-inline">
                <span>%</span>
              </div>
            </div>
          </div>

          <div style="background:#fff;border:1px solid var(--border);border-radius:12px;padding:10px;font-size:12px">
            <div style="font-weight:700;margin-bottom:6px">⚙️ سیاست ارسال سفارش فروش به CLOB</div>
            <select id="modalExitPolicy" aria-label="سیاست ارسال سفارش فروش" style="width:100%;border:1px solid var(--border);border-radius:8px;padding:6px;font-size:11.5px;font-weight:600;background:var(--surface-2);font-family:inherit;margin-bottom:8px">
              <option value="MARKETABLE_FAK">MARKETABLE_FAK (پیشنهادی - فروش فوری تا کف مجاز)</option>
              <option value="MARKETABLE_FOK">MARKETABLE_FOK (یا کل حجم یکجا یا لغو)</option>
              <option value="STRICT_LIMIT">STRICT_LIMIT (سفارش لیمیت GTC در اوردربوک)</option>
            </select>
            <div class="modal-grid-2" style="gap:8px">
              <div>
                <span style="display:block;font-size:10.5px;color:var(--text-dim)">حداکثر اسلیپیج (%)</span>
                <input type="number" id="modalSlippagePct" aria-label="حداکثر اسلیپیج" value="2.0" step="0.5" min="0.5" max="15" class="modal-input ltr-inline" style="padding:4px">
              </div>
              <div>
                <span style="display:block;font-size:10.5px;color:var(--text-dim)">گام قیمت (Tick Size)</span>
                <select id="modalTickSize" aria-label="گام قیمت" class="modal-input ltr-inline" style="padding:4px">
                  <option value="0.01">0.01 (1¢)</option>
                  <option value="0.001">0.001 (0.1¢)</option>
                </select>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div style="background:var(--surface-2);border:1px solid var(--border);border-radius:12px;padding:10px 14px;margin-top:12px">
        <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;font-size:12px;gap:6px">
          <span id="rrSlText" class="ltr-inline" style="font-weight:700;color:var(--red)">🛑 SL: -</span>
          <span id="rrEntryText" class="ltr-inline" style="font-weight:700;color:var(--text)">⚡ Entry: -</span>
          <span id="rrTpText" class="ltr-inline" style="font-weight:700;color:var(--green)">🎯 TP: -</span>
        </div>
        <div class="rr-bar">
          <div style="background:#dc2626;width:32%"></div>
          <div style="background:#2563eb;width:8%"></div>
          <div style="background:#16a34a;width:60%"></div>
        </div>
        <div id="rrRatioText" style="font-size:11px;color:var(--text-dim);text-align:center;margin-top:5px"></div>
      </div>

      <div id="modalTickSimulatorSection" style="display:none;background:#fffbeb;border:1px solid rgba(245,158,11,0.45);border-radius:12px;padding:12px 14px;margin-top:12px">
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:6px">
          <div style="font-size:12px;font-weight:700;color:#b45309">
            🧪 شبیه‌ساز زندهٔ تیک بازار و دمای فرودگاه (تست عملکرد موتور قبل از پول واقعی)
          </div>
          <span id="simStateBadge" class="ltr-inline" style="font-size:11px;background:#fff;border:1px solid rgba(245,158,11,0.35);color:#b45309;padding:2px 8px;border-radius:6px;font-weight:600">
            State: WATCHING
          </span>
        </div>
        <p id="simHelpText" style="font-size:11.5px;color:#78350f;margin:0 0 8px 0">
          یک قیمت Best Bid فرضی وارد کنید تا عملکرد موتور Auto-Exit (سیو سود، قفل سود پلکانی، محافظ ضد نوسان کاذب استاپ یا METAR) را در لحظه تست کنید:
        </p>
        <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px">
          <div style="display:flex;align-items:center;gap:4px;background:#fff;border:1px solid rgba(245,158,11,0.45);border-radius:8px;padding:5px 10px">
            <label for="simBidCents" id="simPriceLabel" style="font-size:12px;color:#78350f">Best Bid ¢:</label>
            <input type="number" id="simBidCents" step="0.5" min="0.5" max="99.9" value="35.0" class="ltr-inline" style="width:66px;font-weight:700;font-size:13.5px;text-align:center;border:none;outline:none">
            <span style="font-size:12px;font-weight:700;color:#78350f">¢</span>
          </div>
          <div style="display:flex;align-items:center;gap:4px;background:#fff;border:1px solid rgba(245,158,11,0.45);border-radius:8px;padding:5px 10px" title="برای تست گارد خلاء نقدینگی (Mid - Bid >= 8¢)، Ask بالاتر از Bid وارد کنید">
            <label for="simAskCents" style="font-size:12px;color:#78350f">Best Ask ¢ (اختیاری):</label>
            <input type="number" id="simAskCents" step="0.5" min="0.5" max="99.9" placeholder="اختیاری" class="ltr-inline" style="width:68px;font-weight:700;font-size:13px;text-align:center;border:none;outline:none">
          </div>
          <label style="display:flex;align-items:center;gap:6px;background:#fff;border:1px solid rgba(245,158,11,0.45);border-radius:8px;padding:6px 10px;font-size:12px;color:#78350f;cursor:pointer">
            <input type="checkbox" id="simMetarElim">
            🌡️ شبیه‌سازی عبور دمای METAR از سقف باکت
          </label>
          <button type="button" id="simRunBtn" onclick="runModalSimulateTick()" style="background:#d97706;color:#fff;border:none;border-radius:8px;padding:7px 14px;font-size:12px;font-weight:700;cursor:pointer;font-family:inherit">
            ⚡ ارسال تیک به موتور ربات
          </button>
        </div>
        <div id="simResultBox" style="display:none;margin-top:8px;padding:8px 12px;border-radius:8px;font-size:12px;font-weight:600"></div>
      </div>

      <div id="modalFeedbackBox" style="display:none;margin-top:10px;padding:10px 12px;border-radius:10px;font-size:12px;font-weight:600"></div>

      <div class="modal-footer">
        <button type="button" onclick="closeOrderModal()" style="background:#fff;color:#4b5563;border:1px solid var(--border);border-radius:10px;padding:9px 16px;font-size:12px;font-weight:600;cursor:pointer;font-family:inherit">انصراف</button>
        <button type="button" id="modalSubmitBtn" class="submit-order-btn" onclick="submitOrderModal()">⚡ ثبت سفارش خرید فوری + فعال‌سازی TP/SL</button>
      </div>
    </div>
  </div>
</div>

<script>
var GITHUB_REPO = '${escapeJsStr(GITHUB_REPO)}';
function isStaticGitHubPages() {
  if (window.__FORCE_STATIC_GH_PAGES__) return true;
  var host = (window.location && window.location.hostname) ? window.location.hostname.toLowerCase() : '';
  var proto = (window.location && window.location.protocol) ? window.location.protocol.toLowerCase() : '';
  return host.indexOf('github.io') !== -1 || proto === 'file:';
}
function safeParseJsonResponse(r) {
  return r.text().then(function(txt) {
    var ct = (r.headers && r.headers.get) ? (r.headers.get('content-type') || '') : '';
    var trimmed = (txt || '').trim();
    if (!trimmed) {
      throw new Error('EMPTY_NON_JSON_RESPONSE');
    }
    if (trimmed.charAt(0) === '<' || (ct.indexOf('application/json') === -1 && trimmed.charAt(0) !== '{' && trimmed.charAt(0) !== '[')) {
      var err = new Error('NON_JSON_RESPONSE');
      err.isNonJson = true;
      err.status = r.status;
      throw err;
    }
    return JSON.parse(trimmed);
  });
}
function buildGitHubIssueUrl(titleText, payloadObj, labelName) {
  var title = encodeURIComponent(titleText);
  var body = encodeURIComponent(JSON.stringify(payloadObj));
  var lbl = labelName ? ('&labels=' + encodeURIComponent(labelName)) : '';
  return 'https://github.com/' + GITHUB_REPO + '/issues/new?title=' + title + '&body=' + body + lbl;
}
function openExternalLinkSafely(url) {
  if (window.__TEST_NO_NAV__) return false;
  try {
    var a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function() { if (a.parentNode) a.parentNode.removeChild(a); }, 250);
    return true;
  } catch (e) {
    return false;
  }
}
function renderGitHubIssueActionBox(containerEl, url, actionLabel, hintText) {
  if (!containerEl) return;
  containerEl.style.display = 'block';
  containerEl.style.background = '#ecfdf5';
  containerEl.style.color = '#14532d';
  containerEl.style.border = '1px solid #16a34a66';
  containerEl.innerHTML = '';
  var msgDiv = document.createElement('div');
  msgDiv.style.marginBottom = '8px';
  msgDiv.textContent = hintText;
  var linkEl = document.createElement('a');
  linkEl.href = url;
  linkEl.target = '_blank';
  linkEl.rel = 'noopener noreferrer';
  linkEl.textContent = actionLabel;
  linkEl.style.cssText = 'display:inline-block;background:#16a34a;color:#fff;padding:8px 14px;border-radius:8px;font-weight:700;text-decoration:none;font-size:12px;';
  containerEl.appendChild(msgDiv);
  containerEl.appendChild(linkEl);
  if (containerEl.scrollIntoView) {
    try { containerEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (e) {}
  }
}
function renderInlineGitHubStatusLink(marketId, url, actionLabel, noteText) {
  var ids = ['lockstatus-' + marketId, 'lockstatus-' + marketId + '-active'];
  ids.forEach(function(id) {
    var el = document.getElementById(id);
    if (!el) return;
    el.innerHTML = '';
    el.style.color = '#b45309';
    var a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = actionLabel;
    a.style.cssText = 'display:inline-block;margin-top:4px;background:#16a34a;color:#fff;padding:4px 9px;border-radius:6px;font-weight:700;text-decoration:none;font-size:11px;';
    var note = document.createElement('div');
    note.style.cssText = 'font-size:10px;color:#b45309;margin-top:2px;';
    note.textContent = noteText;
    el.appendChild(a);
    el.appendChild(note);
  });
}
function switchTab(mode) {
  var vs = document.getElementById('view-simple');
  var va = document.getElementById('view-accuracy');
  var bs = document.getElementById('tabBtnSimple');
  var ba = document.getElementById('tabBtnAccuracy');
  var title = document.getElementById('mainPageTitle');
  vs.style.display = (mode === 'simple') ? '' : 'none';
  va.style.display = (mode === 'accuracy') ? '' : 'none';
  bs.className = (mode === 'simple') ? 'tab-btn active-blue' : 'tab-btn';
  ba.className = (mode === 'accuracy') ? 'tab-btn active-blue' : 'tab-btn';
  if (title) {
    title.textContent = (mode === 'accuracy')
      ? 'WeatherBet -- کالیبراسیون هوشمند و رتبه‌بندی دقت شهرها'
      : 'WeatherBet -- داشبورد ساده';
  }
}
function refreshDashboardNow() {
  var btn = document.getElementById('refreshBtn');
  if (btn) { btn.textContent = '⏳ در حال بروزرسانی...'; btn.disabled = true; }
  if (isStaticGitHubPages()) {
    var base = window.location.href.split('?')[0].split('#')[0];
    window.location.href = base + '?v=' + Date.now();
    return;
  }
  fetch('/api/refresh-prices', { method: 'POST' })
    .catch(function(){})
    .finally(function(){
      window.location.reload();
    });
}
function filterCities() {
  var q = (document.getElementById('citySearch').value || '').trim().toLowerCase();
  var onlyGood = document.getElementById('onlyGoodCitiesToggle') && document.getElementById('onlyGoodCitiesToggle').checked;
  var onlyUs = document.getElementById('onlyUsCitiesToggle') && document.getElementById('onlyUsCitiesToggle').checked;
  var useSmart = !document.getElementById('useSmartGateToggle') || document.getElementById('useSmartGateToggle').checked;
  document.querySelectorAll('.city-block[data-city-name]').forEach(function(block) {
    var name = (block.getAttribute('data-city-name') || '').toLowerCase();
    var slug = (block.getAttribute('data-city-slug') || '').toLowerCase();
    var hitPct = parseFloat(block.getAttribute('data-hit-pct') || '100');
    var isUs = block.getAttribute('data-is-us') === '1';
    var okName = !q || name.indexOf(q) !== -1 || slug.indexOf(q) !== -1;
    var okGood = !onlyGood || hitPct >= 50;
    var okUs = !onlyUs || isUs;
    block.style.display = (okName && okGood && okUs) ? '' : 'none';
  });
  document.querySelectorAll('.smart-val').forEach(function(el) {
    el.style.display = useSmart ? '' : 'none';
  });
  document.querySelectorAll('.legacy-val').forEach(function(el) {
    el.style.display = useSmart ? 'none' : '';
  });
}
function toggleLowPlausibilityBuckets() {
  var showAll = document.getElementById('showAllBucketsToggle') && document.getElementById('showAllBucketsToggle').checked;
  var hideFragile = document.getElementById('hideFragileBucketsToggle') && document.getElementById('hideFragileBucketsToggle').checked;
  document.querySelectorAll('tr[data-health-score]').forEach(function(row) {
    var isLow = row.classList.contains('low-plausibility-row');
    var isFragile = row.classList.contains('fragile-bucket-row');
    var visible = (!isLow || showAll) && (!hideFragile || !isFragile);
    row.style.display = visible ? '' : 'none';
  });
}
function toggleFragileBuckets() {
  toggleLowPlausibilityBuckets();
}
var currentSignalGuardMode = '${guardCfg.mode}';
function applySignalGuardModeLocal(mode, st) {
  currentSignalGuardMode = (mode === 'ENFORCE') ? 'ENFORCE' : 'ADVISORY';
  try { window.localStorage.setItem('wb_signal_guard_mode', currentSignalGuardMode); } catch (e) {}
  if (st) {
    st.textContent = currentSignalGuardMode === 'ENFORCE' ? '✔ مسدودسازی فعال شد' : '✔ حالت هشدار ایمن';
    st.style.color = currentSignalGuardMode === 'ENFORCE' ? 'var(--green)' : 'var(--amber)';
  }
}
function updateSignalGuardMode(newMode) {
  var st = document.getElementById('guardModeStatus');
  if (isStaticGitHubPages()) {
    applySignalGuardModeLocal(newMode, st);
    return;
  }
  if (st) st.textContent = '⏳ ذخیره...';
  fetch('/api/signal-guard/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: newMode })
  }).then(safeParseJsonResponse).then(function(res) {
    if (res && res.ok) {
      applySignalGuardModeLocal(res.config.mode, st);
    } else {
      applySignalGuardModeLocal(newMode, st);
    }
  }).catch(function() {
    applySignalGuardModeLocal(newMode, st);
  });
}
var currentAccType = 'max';
var currentAccRegion = 'all';
function setAccuracyFilter(kind, val) {
  if (kind === 'type') currentAccType = val;
  if (kind === 'region') currentAccRegion = val;
  document.querySelectorAll('[data-acc-type-btn]').forEach(function(b) {
    b.className = (b.getAttribute('data-acc-type-btn') === currentAccType) ? 'tab-btn active-blue' : 'tab-btn';
  });
  document.querySelectorAll('[data-acc-region-btn]').forEach(function(b) {
    b.className = (b.getAttribute('data-acc-region-btn') === currentAccRegion) ? 'tab-btn active-blue' : 'tab-btn';
  });
  filterAccuracyTable();
}
function filterAccuracyTable() {
  var qEl = document.getElementById('accCitySearch');
  var q = qEl ? (qEl.value || '').trim().toLowerCase() : '';
  var visibleRank = 0;
  document.querySelectorAll('#accuracyLeaderboardTable tbody tr').forEach(function(row) {
    var cname = (row.getAttribute('data-city-name') || '').toLowerCase();
    var mtype = row.getAttribute('data-mtype') || 'max';
    var isUs = row.getAttribute('data-is-us') === '1';
    var okQ = !q || cname.indexOf(q) !== -1;
    var okType = (currentAccType === 'all') || (mtype === currentAccType);
    var okReg = (currentAccRegion === 'all') || (currentAccRegion === 'us' && isUs) || (currentAccRegion === 'non_us' && !isUs);
    var visible = okQ && okType && okReg;
    row.style.display = visible ? '' : 'none';
    if (visible && row.cells && row.cells.length > 0) {
      visibleRank++;
      row.cells[0].textContent = String(visibleRank);
    }
  });
  document.querySelectorAll('#rawAccuracyTable tbody tr').forEach(function(row) {
    var cname = (row.getAttribute('data-city-name') || '').toLowerCase();
    row.style.display = (!q || cname.indexOf(q) !== -1) ? '' : 'none';
  });
}
function filterHistory() {
  var city = document.getElementById('historyCityFilter').value;
  var date = document.getElementById('historyDateFilter').value;
  var clearBtn = document.getElementById('clearHistoryFilterBtn');
  if (clearBtn) clearBtn.style.display = (city || date) ? '' : 'none';
  document.querySelectorAll('#historyTable tbody tr').forEach(function(row) {
    var okCity = !city || row.getAttribute('data-city') === city;
    var okDate = !date || row.getAttribute('data-date') === date;
    row.style.display = (okCity && okDate) ? '' : 'none';
  });
}
function clearHistoryFilters() {
  document.getElementById('historyCityFilter').value = '';
  document.getElementById('historyDateFilter').value = '';
  filterHistory();
}
function setLockStatus(marketId, text, color) {
  var el = document.getElementById("lockstatus-" + marketId);
  if (el) { el.textContent = text; el.style.color = color || "#9aa0a6"; }
  var elActive = document.getElementById("lockstatus-" + marketId + "-active");
  if (elActive) { elActive.textContent = text; elActive.style.color = color || "#9aa0a6"; }
}
var modalCtx = null;
var modalState = {
  mode: 'create',
  side: 'YES',
  executionMode: 'SHADOW',
  entryOrderType: 'IMMEDIATE_MARKETABLE',
  smartAutopilot: true,
  entryPrice: 0.25,
  usdcAmount: 15,
  quantityShares: 60,
  tpCents: 35,
  tpPct: 40,
  slCents: 18,
  slPct: 28
};
function computeSmartAutoPilotJS(marketPrice, modelProb, beliefProb, ev, entryOrderType, tickSize) {
  var tick = (tickSize && tickSize > 0) ? tickSize : 0.01;
  function roundDownTick(val) {
    var steps = Math.floor((val + 1e-9) / tick);
    var res = Number((steps * tick).toFixed(4));
    return Math.max(tick, Math.min(1 - tick, res));
  }
  var ask = roundDownTick(Math.max(0.01, Math.min(0.99, marketPrice || 0.25)));
  var mProb = (modelProb != null && modelProb > 0) ? modelProb : ask;
  var bProb = (beliefProb != null && beliefProb > 0) ? beliefProb : mProb;
  var evVal = ev != null ? ev : 0;

  var entryPrice = ask;
  if (entryOrderType === 'CONDITIONAL_LIMIT_GTC') {
    var cand1 = ask - 0.02;
    var cand2 = mProb * 0.82;
    var rawLimit = mProb > 0.03 ? Math.min(cand1, cand2) : cand1;
    entryPrice = roundDownTick(Math.max(tick, rawLimit));
    if (entryPrice >= ask && ask > tick) {
      entryPrice = roundDownTick(ask - tick);
    }
  }

  var minTp = Math.min(0.99, entryPrice + Math.max(0.03, tick * 3));
  var rawTp = entryPrice * 1.3;
  if (evVal >= 0.15 && mProb >= minTp) {
    rawTp = Math.max(mProb, bProb, entryPrice * 1.25);
  } else if (mProb > entryPrice + 0.04) {
    rawTp = Math.max(mProb, entryPrice * 1.25);
  }
  var tpPrice = roundDownTick(Math.min(0.99, Math.max(minTp, rawTp)));
  if (tpPrice <= entryPrice) {
    tpPrice = Math.min(0.999, Number((entryPrice + tick).toFixed(4)));
  }

  var maxSl = Math.max(tick, entryPrice - tick);
  var rawSl = entryPrice * 0.72;
  if (entryPrice < 0.15) rawSl = entryPrice * 0.58;
  else if (entryPrice < 0.35) rawSl = entryPrice * 0.70;
  else rawSl = entryPrice * 0.78;
  var slPrice = roundDownTick(Math.min(maxSl, Math.max(tick, rawSl)));
  if (slPrice >= entryPrice && entryPrice > 0.001) {
    slPrice = Math.max(0.001, Number((entryPrice - 0.001).toFixed(4)));
  }

  var tpPct = entryPrice > 0 ? Number((((tpPrice - entryPrice) / entryPrice) * 100).toFixed(1)) : 30.0;
  var slPct = entryPrice > 0 ? Number((((entryPrice - slPrice) / entryPrice) * 100).toFixed(1)) : 28.0;
  return { entryPrice: entryPrice, tpPrice: tpPrice, tpPct: tpPct, slPrice: slPrice, slPct: slPct };
}
function openOrderModal(ctx) {
  modalCtx = ctx;
  modalState.mode = ctx.mode || 'create';
  modalState.side = ctx.side || 'YES';
  modalState.executionMode = ctx.executionMode || 'SHADOW';
  modalState.entryOrderType = ctx.entryOrderType || 'IMMEDIATE_MARKETABLE';
  modalState.smartAutopilot = (ctx.smartAutopilot !== undefined) ? Boolean(ctx.smartAutopilot) : true;
  modalState.usdcAmount = ctx.usdcAmount || 15;

  document.getElementById('modalCityName').textContent = ctx.cityName || ctx.city;
  document.getElementById('modalDate').textContent = ctx.date;
  document.getElementById('modalBucketLabel').textContent = ctx.label;
  document.getElementById('modalTempTypeBadge').textContent = (ctx.marketType === 'min') ? '❄️ MIN TEMP' : '🔥 MAX TEMP';
  document.getElementById('modalHeaderTitle').textContent = (modalState.mode === 'edit')
    ? '⚙️ تنظیمات پوزیشن فعال و مدیریت خودکار TP / SL'
    : '⚡ ثبت سفارش هوشمند و تنظیم اتوماتیک سیو سود / حد ضرر';

  var yesCents = Math.round((ctx.yesPrice || 0.25) * 100);
  var noCents = Math.round((1 - (ctx.yesPrice || 0.25)) * 100);
  document.getElementById('sideBtnYES').textContent = 'خرید YES (' + yesCents + '¢)';
  document.getElementById('sideBtnNO').textContent = 'خرید NO (' + noCents + '¢)';
  document.getElementById('modalUsdcAmount').value = modalState.usdcAmount;

  var fb = document.getElementById('modalFeedbackBox');
  if (fb) fb.style.display = 'none';
  var simSec = document.getElementById('modalTickSimulatorSection');
  var simRes = document.getElementById('simResultBox');
  if (simRes) simRes.style.display = 'none';

  // Restore rule toggles & thresholds for both edit and create modes
  document.getElementById('modalAutoExitEnabled').checked = (ctx.autoExitEnabled !== undefined) ? Boolean(ctx.autoExitEnabled) : true;
  document.getElementById('modalTpEnabled').checked = (ctx.tpEnabled !== undefined) ? Boolean(ctx.tpEnabled) : true;
  document.getElementById('modalSlEnabled').checked = (ctx.slEnabled !== undefined) ? Boolean(ctx.slEnabled) : true;
  document.getElementById('modalProfitRatchet').checked = (ctx.profitRatchetEnabled !== undefined) ? Boolean(ctx.profitRatchetEnabled) : true;
  document.getElementById('modalBreakEvenPct').value = (ctx.breakEvenTriggerPct != null) ? ctx.breakEvenTriggerPct : 15;
  document.getElementById('modalTrailingEnabled').checked = (ctx.trailingStopEnabled !== undefined) ? Boolean(ctx.trailingStopEnabled) : true;
  document.getElementById('modalTrailingPct').value = (ctx.trailingOffsetPct != null) ? ctx.trailingOffsetPct : 8;
  document.getElementById('modalSlConfirmModel').checked = (ctx.slConfirmWithModel !== undefined) ? Boolean(ctx.slConfirmWithModel) : true;
  document.getElementById('modalMetarStop').checked = (ctx.metarAutoStop !== undefined) ? Boolean(ctx.metarAutoStop) : true;
  document.getElementById('modalAutoSell99').checked = (ctx.autoSell99c !== undefined) ? Boolean(ctx.autoSell99c) : true;
  document.getElementById('modalExitPolicy').value = ctx.exitPolicy || 'MARKETABLE_FAK';
  document.getElementById('modalSlippagePct').value = (ctx.maxSlippagePct != null) ? ctx.maxSlippagePct : 2.0;
  document.getElementById('modalTickSize').value = String(ctx.tickSize || 0.01);

  if (modalState.mode === 'edit') {
    if (simSec) simSec.style.display = 'block';
    if (ctx.existingTpPrice && ctx.existingSlPrice) {
      modalState.entryPrice = ctx.entryPrice || ctx.yesPrice || 0.25;
      modalState.tpCents = Number((ctx.existingTpPrice * 100).toFixed(1));
      modalState.slCents = Number((ctx.existingSlPrice * 100).toFixed(1));
      var ec = modalState.entryPrice * 100;
      modalState.tpPct = ec > 0 ? Number((((modalState.tpCents - ec) / ec) * 100).toFixed(1)) : 35;
      modalState.slPct = ec > 0 ? Number((((ec - modalState.slCents) / ec) * 100).toFixed(1)) : 28;
      document.getElementById('modalEntryCents').value = Number(ec.toFixed(1));
      document.getElementById('modalTpCents').value = modalState.tpCents;
      document.getElementById('modalTpPct').value = modalState.tpPct;
      document.getElementById('modalSlCents').value = modalState.slCents;
      document.getElementById('modalSlPct').value = modalState.slPct;
      var simInput = document.getElementById('simBidCents');
      if (simInput) simInput.value = modalState.tpCents;
    }
  } else {
    if (simSec) simSec.style.display = 'none';
  }

  var accStatusEl = document.getElementById('modalAccountStatusText');
  if (accStatusEl) {
    accStatusEl.textContent = isStaticGitHubPages()
      ? 'حالت GitHub Pages (ثبت امن پوزیشن از طریق GitHub Issue + پایش خودکار ربات)'
      : 'آماده اجرا در حالت SHADOW (پایش زندهٔ اوردربوک در سرور محلی)';
  }

  var hasSavedEditTargets = modalState.mode === 'edit' && Boolean(ctx.existingTpPrice && ctx.existingSlPrice);
  setModalExecMode(modalState.executionMode);
  setModalOrderType(modalState.entryOrderType, hasSavedEditTargets);
  setModalSide(modalState.side, hasSavedEditTargets);
  onToggleSmartAutopilot(modalState.smartAutopilot, hasSavedEditTargets);
  renderModalHealthPanel(ctx);
  document.getElementById('orderConfigModal').className = 'modal-backdrop open';
}
function renderModalHealthPanel(ctx) {
  var panel = document.getElementById('modalHealthPanel');
  var badge = document.getElementById('modalHealthBadge');
  var metrics = document.getElementById('modalHealthMetrics');
  var reasons = document.getElementById('modalHealthReasons');
  var l2Box = document.getElementById('modalL2MetricsBox');
  var ovWrap = document.getElementById('modalForceOverrideWrap');
  var ovChk = document.getElementById('modalForceOverride');
  if (!panel || !badge) return;
  if (l2Box) { l2Box.style.display = 'none'; l2Box.innerHTML = ''; }
  if (ovChk) ovChk.checked = false;

  var score = (ctx.healthScore != null) ? ctx.healthScore : 100;
  var tier = ctx.healthTier || 'STABLE';
  panel.className = 'health-panel ' + (tier === 'STABLE' ? 'stable' : (tier === 'DEGRADING' ? 'warn' : 'fragile'));
  badge.className = 'health-badge ' + (tier === 'STABLE' ? 'health-stable' : (tier === 'DEGRADING' ? 'health-warn' : 'health-fragile'));
  badge.textContent = (tier === 'STABLE' ? '🟢 ' : tier === 'DEGRADING' ? '🟡 ' : tier === 'NO_TRADE' ? '⛔ ' : '🔴 ') + score + '/100';

  var mParts = [];
  if (ctx.spreadCents != null) mParts.push('Spread: ' + ctx.spreadCents + '¢');
  if (ctx.modelEdgeCents != null) mParts.push('Model Edge: ' + (ctx.modelEdgeCents >= 0 ? '+' : '') + ctx.modelEdgeCents + '¢');
  if (ctx.boundaryZ != null) mParts.push('Boundary: ' + ctx.boundaryZ + 'σ');
  if (metrics) metrics.textContent = mParts.join('  •  ');

  if (reasons) {
    reasons.textContent = ctx.healthSummary
      ? '⚠️ ' + ctx.healthSummary
      : '✅ اسپرد، لبه مدل و حاشیه مرز باکت در محدودهٔ پایدار قرار دارند.';
  }
  if (ovWrap) {
    ovWrap.style.display = (currentSignalGuardMode === 'ENFORCE' && ctx.hardBlocked && modalState.mode === 'create') ? 'flex' : 'none';
  }
}
function renderL2OrderbookSummary(ob, l2Box) {
  var bidStr = ob.bestBid != null ? (ob.bestBid * 100).toFixed(1) + '¢' : '-';
  var askStr = ob.bestAsk != null ? (ob.bestAsk * 100).toFixed(1) + '¢' : '-';
  var sprStr = ob.spread != null ? (ob.spread * 100).toFixed(1) + '¢' : '-';
  var depthStr = (ob.top5BidUsd != null && ob.top5AskUsd != null)
    ? ('Top-5 Bid: $' + ob.top5BidUsd + ' | Top-5 Ask: $' + ob.top5AskUsd)
    : 'عمق L2 زنده در دسترس نیست (اسنپ‌شات محلی)';
  var obiStr = ob.obi != null ? (' | OBI: ' + (ob.obi >= 0 ? '+' : '') + Math.round(ob.obi * 100) + '%') : '';
  var pullStr = (ob.liquidityPullPct != null && ob.liquidityPullPct >= 30)
    ? (' | ⚠️ افت نقدینگی Bid: -' + ob.liquidityPullPct + '%')
    : '';
  var srcLabel = ob.source === 'live_clob_l2' ? '🟢 CLOB L2 زنده' : '📦 اسنپ‌شات بازار';
  l2Box.textContent = srcLabel + ' — Bid: ' + bidStr + ' / Ask: ' + askStr + ' (Spread: ' + sprStr + ') | ' + depthStr + obiStr + pullStr + (ob.note ? (' — ' + ob.note) : '');
}
function fetchDirectClobOrderbook(tokenId, l2Box) {
  return fetch('https://clob.polymarket.com/book?token_id=' + encodeURIComponent(tokenId))
    .then(safeParseJsonResponse)
    .then(function(book) {
      var bids = Array.isArray(book && book.bids) ? book.bids.map(function(b) {
        return { p: parseFloat(b.price), s: parseFloat(b.size) };
      }).filter(function(x) { return isFinite(x.p) && isFinite(x.s) && x.p > 0 && x.s > 0; }).sort(function(a, b) { return b.p - a.p; }) : [];
      var asks = Array.isArray(book && book.asks) ? book.asks.map(function(a) {
        return { p: parseFloat(a.price), s: parseFloat(a.size) };
      }).filter(function(x) { return isFinite(x.p) && isFinite(x.s) && x.p > 0 && x.s > 0; }).sort(function(a, b) { return a.p - b.p; }) : [];
      var bestBid = bids.length > 0 ? bids[0].p : null;
      var bestAsk = asks.length > 0 ? asks[0].p : null;
      var spread = (bestBid != null && bestAsk != null) ? Math.max(0, bestAsk - bestBid) : null;
      var top5BidUsd = Number(bids.slice(0, 5).reduce(function(acc, x) { return acc + x.p * x.s; }, 0).toFixed(2));
      var top5AskUsd = Number(asks.slice(0, 5).reduce(function(acc, x) { return acc + x.p * x.s; }, 0).toFixed(2));
      var tot = top5BidUsd + top5AskUsd;
      var obi = tot > 0 ? Number(((top5BidUsd - top5AskUsd) / tot).toFixed(3)) : null;
      renderL2OrderbookSummary({
        source: 'live_clob_l2',
        bestBid: bestBid,
        bestAsk: bestAsk,
        spread: spread,
        top5BidUsd: top5BidUsd,
        top5AskUsd: top5AskUsd,
        obi: obi,
        liquidityPullPct: null
      }, l2Box);
    });
}
function inspectLiveL2Orderbook() {
  if (!modalCtx) return;
  var tokenId = (modalState.side === 'NO' && modalCtx.noTokenId) ? modalCtx.noTokenId : modalCtx.tokenId;
  var l2Box = document.getElementById('modalL2MetricsBox');
  var btn = document.getElementById('btnInspectL2Book');
  if (!l2Box) return;
  l2Box.style.display = 'block';
  if (!tokenId) {
    l2Box.textContent = '⚠️ شناسه توکن CLOB برای این باکت ثبت نشده است.';
    return;
  }
  if (btn) { btn.disabled = true; btn.textContent = '⏳ دریافت عمق L2...'; }
  var promise = isStaticGitHubPages()
    ? fetchDirectClobOrderbook(tokenId, l2Box)
    : fetch('/api/orderbook/' + encodeURIComponent(tokenId))
        .then(safeParseJsonResponse)
        .then(function(d) {
          if (!d || !d.ok) {
            l2Box.textContent = '❌ ' + ((d && d.error) || 'خطا در دریافت اوردربوک');
            return;
          }
          renderL2OrderbookSummary(d.orderbook, l2Box);
          if (d.health) {
            var reasons = document.getElementById('modalHealthReasons');
            var badge = document.getElementById('modalHealthBadge');
            if (badge) badge.textContent = (d.health.tier === 'STABLE' ? '🟢 ' : d.health.tier === 'DEGRADING' ? '🟡 ' : '🔴 ') + d.health.score + '/100';
            if (reasons && d.health.flags && d.health.flags.length > 0) {
              reasons.textContent = '⚠️ ' + d.health.flags.map(function(f) { return f.message; }).join(' | ');
            }
          }
        })
        .catch(function() {
          return fetchDirectClobOrderbook(tokenId, l2Box);
        });
  promise.catch(function() {
    var sp = getSidePrices();
    l2Box.textContent = '📦 عمق زنده CLOB در این مرورگر در دسترس نیست — قیمت اسنپ‌شات فعلی: ' + (sp.marketPrice * 100).toFixed(1) + '¢';
  }).finally(function() {
    if (btn) { btn.disabled = false; btn.textContent = '🔍 بررسی عمق زنده CLOB (L2)'; }
  });
}
function closeOrderModal() {
  document.getElementById('orderConfigModal').className = 'modal-backdrop';
}
function getSidePrices() {
  if (!modalCtx) return { marketPrice: 0.25, modelProb: null, beliefProb: null, ev: null };
  var rawYes = Number(modalCtx.yesPrice || 0.25);
  var rawNo = Math.max(0.01, 1 - rawYes);
  var mp = modalState.side === 'YES' ? Math.max(0.01, Math.min(0.99, rawYes)) : Math.max(0.01, Math.min(0.99, rawNo));
  var modP = modalCtx.modelProb != null ? (modalState.side === 'YES' ? Number(modalCtx.modelProb) : 1 - Number(modalCtx.modelProb)) : null;
  var belP = modalCtx.beliefProb != null ? (modalState.side === 'YES' ? Number(modalCtx.beliefProb) : 1 - Number(modalCtx.beliefProb)) : modP;
  return { marketPrice: mp, modelProb: modP, beliefProb: belP, ev: modalCtx.ev };
}
function applyAutopilotValues() {
  var sp = getSidePrices();
  var smart = computeSmartAutoPilotJS(sp.marketPrice, sp.modelProb, sp.beliefProb, sp.ev, modalState.entryOrderType, 0.01);
  if (modalState.mode !== 'edit' || modalState.entryOrderType === 'CONDITIONAL_LIMIT_GTC') {
    modalState.entryPrice = smart.entryPrice;
  }
  modalState.tpCents = Number((smart.tpPrice * 100).toFixed(1));
  modalState.tpPct = smart.tpPct;
  modalState.slCents = Number((smart.slPrice * 100).toFixed(1));
  modalState.slPct = smart.slPct;
  document.getElementById('modalEntryCents').value = Number((modalState.entryPrice * 100).toFixed(1));
  document.getElementById('modalTpCents').value = modalState.tpCents;
  document.getElementById('modalTpPct').value = modalState.tpPct;
  document.getElementById('modalSlCents').value = modalState.slCents;
  document.getElementById('modalSlPct').value = modalState.slPct;
  recalcModalPreview();
}
function onToggleSmartAutopilot(checked, skipRecalc) {
  modalState.smartAutopilot = Boolean(checked);
  document.getElementById('modalSmartAutopilot').checked = modalState.smartAutopilot;
  var card = document.getElementById('autopilotCard');
  var grid = document.getElementById('autopilotPreviewGrid');
  var btnMan = document.getElementById('btnSwitchManual');
  var manSec = document.getElementById('manualTpSlSection');
  if (modalState.smartAutopilot) {
    card.className = 'autopilot-box active';
    grid.style.display = '';
    btnMan.style.display = '';
    manSec.style.display = 'none';
    if (skipRecalc) recalcModalPreview();
    else applyAutopilotValues();
  } else {
    card.className = 'autopilot-box';
    grid.style.display = 'none';
    btnMan.style.display = 'none';
    manSec.style.display = 'block';
    recalcModalPreview();
  }
}
function setModalExecMode(mode) {
  modalState.executionMode = mode;
  document.getElementById('execBtnPAPER').className = (mode === 'PAPER') ? 'mode-btn active-dark' : 'mode-btn';
  document.getElementById('execBtnSHADOW').className = (mode === 'SHADOW') ? 'mode-btn active-blue' : 'mode-btn';
  document.getElementById('execBtnLIVE').className = (mode === 'LIVE') ? 'mode-btn active-red' : 'mode-btn';
  var desc = document.getElementById('execModeDesc');
  if (mode === 'SHADOW') desc.textContent = 'در حالت SHADOW، ربات روی اوردربوک زنده پلی‌مارکت تصمیم می‌گیرد و شبیه‌سازی واقعی انجام می‌دهد (بدون کسر پول).';
  else if (mode === 'PAPER') desc.textContent = 'در حالت PAPER، سفارش و تست‌های تیک کاملاً در محیط شبیه‌ساز داخلی اجرا می‌شوند.';
  else desc.textContent = 'در حالت LIVE، سفارش‌ها مستقیماً با تنظیمات کلید کیف‌پول به صرافی پلی‌مارکت ارسال می‌شوند.';
}
function setModalOrderType(otype, skipRecalc) {
  modalState.entryOrderType = otype;
  document.getElementById('orderTypeImmediate').className = (otype === 'IMMEDIATE_MARKETABLE') ? 'mode-btn active-blue' : 'mode-btn';
  document.getElementById('orderTypeConditional').className = (otype === 'CONDITIONAL_LIMIT_GTC') ? 'mode-btn active-purple' : 'mode-btn';
  document.getElementById('entryInputLabel').textContent = (otype === 'CONDITIONAL_LIMIT_GTC')
    ? '⏳ قیمت شرطی خرید (سنت ¢)'
    : 'قیمت مبنای ورود (سنت ¢)';
  document.getElementById('apEntryLabel').textContent = (otype === 'CONDITIONAL_LIMIT_GTC')
    ? 'قیمت خرید شرطی اتوماتیک:'
    : 'قیمت ورود بازار:';
  document.getElementById('orderTypeDesc').textContent = (otype === 'IMMEDIATE_MARKETABLE')
    ? 'همین لحظه در قیمت فعلی بازار خریداری شده و بلافاصله چتر TP/SL فعال می‌شود.'
    : 'سفارش خرید در قیمت پایین‌تر منتظر می‌ماند؛ به محض رسیدن قیمت و پر شدن، چتر TP/SL خودکار فعال می‌شود.';
  if (skipRecalc) recalcModalPreview();
  else if (modalState.smartAutopilot) applyAutopilotValues();
  else recalcModalPreview();
}
function setModalSide(side, skipRecalc) {
  modalState.side = side;
  document.getElementById('sideBtnYES').className = (side === 'YES') ? 'mode-btn active-green' : 'mode-btn';
  document.getElementById('sideBtnNO').className = (side === 'NO') ? 'mode-btn active-red' : 'mode-btn';
  document.getElementById('statSideLabel').textContent = side;
  var sp = getSidePrices();
  if (modalState.mode !== 'edit') {
    modalState.entryPrice = sp.marketPrice;
    document.getElementById('modalEntryCents').value = Number((sp.marketPrice * 100).toFixed(1));
  }
  if (skipRecalc) recalcModalPreview();
  else if (modalState.smartAutopilot) applyAutopilotValues();
  else recalcModalPreview();
}
function onManualEntryCentsChange(val) {
  var c = Math.max(0.5, Math.min(99.5, parseFloat(val) || 25));
  modalState.entryPrice = Number((c / 100).toFixed(4));
  modalState.tpCents = Math.min(99.5, Number((c * (1 + modalState.tpPct / 100)).toFixed(1)));
  modalState.slCents = Math.max(0.5, Number((c * (1 - modalState.slPct / 100)).toFixed(1)));
  document.getElementById('modalTpCents').value = modalState.tpCents;
  document.getElementById('modalSlCents').value = modalState.slCents;
  onToggleSmartAutopilot(false);
}
function onModalUsdcChange(val) {
  var u = Math.max(1, parseFloat(val) || 15);
  modalState.usdcAmount = u;
  document.getElementById('modalUsdcAmount').value = u;
  recalcModalPreview();
}
function onManualTpCentsChange(val) {
  var c = Math.max(0.5, Math.min(99.9, parseFloat(val) || 35));
  modalState.tpCents = c;
  var ec = modalState.entryPrice * 100;
  if (ec > 0) {
    modalState.tpPct = Number((((c - ec) / ec) * 100).toFixed(1));
    document.getElementById('modalTpPct').value = modalState.tpPct;
  }
  recalcModalPreview();
}
function onManualTpPctChange(val) {
  var p = Math.max(1, parseFloat(val) || 35);
  modalState.tpPct = p;
  document.getElementById('modalTpPct').value = p;
  var ec = modalState.entryPrice * 100;
  modalState.tpCents = Math.min(99.5, Number((ec * (1 + p / 100)).toFixed(1)));
  document.getElementById('modalTpCents').value = modalState.tpCents;
  recalcModalPreview();
}
function onManualSlCentsChange(val) {
  var c = Math.max(0.1, Math.min(99.0, parseFloat(val) || 15));
  modalState.slCents = c;
  var ec = modalState.entryPrice * 100;
  if (ec > 0) {
    modalState.slPct = Number((((ec - c) / ec) * 100).toFixed(1));
    document.getElementById('modalSlPct').value = modalState.slPct;
  }
  recalcModalPreview();
}
function onManualSlPctChange(val) {
  var p = Math.max(1, Math.min(98, Math.abs(parseFloat(val) || 28)));
  modalState.slPct = p;
  document.getElementById('modalSlPct').value = p;
  var ec = modalState.entryPrice * 100;
  modalState.slCents = Math.max(0.1, Number((ec * (1 - p / 100)).toFixed(1)));
  document.getElementById('modalSlCents').value = modalState.slCents;
  recalcModalPreview();
}
function applyModelFairTp() {
  var sp = getSidePrices();
  if (sp.modelProb == null) return;
  var ec = modalState.entryPrice * 100;
  var fairC = Math.min(99.5, Math.max(ec + 2, Number((sp.modelProb * 100).toFixed(1))));
  modalState.tpCents = fairC;
  modalState.tpPct = ec > 0 ? Number((((fairC - ec) / ec) * 100).toFixed(1)) : 35;
  document.getElementById('modalTpCents').value = modalState.tpCents;
  document.getElementById('modalTpPct').value = modalState.tpPct;
  recalcModalPreview();
}
function recalcModalPreview() {
  var sp = getSidePrices();
  var mktCents = Number((sp.marketPrice * 100).toFixed(1));
  document.getElementById('statMarketPrice').textContent = mktCents + '¢ ($' + sp.marketPrice.toFixed(3) + ')';
  document.getElementById('statModelFair').textContent = sp.modelProb != null ? (sp.modelProb * 100).toFixed(1) + '¢ (' + (sp.modelProb * 100).toFixed(1) + '%)' : '-';
  document.getElementById('statBelief').textContent = sp.beliefProb != null ? (sp.beliefProb * 100).toFixed(1) + '%' : '-';
  if (sp.ev != null) {
    var evP = sp.ev * 100;
    var evEl = document.getElementById('statEv');
    evEl.textContent = (evP > 0 ? '+' : '') + evP.toFixed(1) + '%';
    evEl.style.color = evP > 0 ? 'var(--green)' : (evP < 0 ? 'var(--red)' : 'var(--text-dim)');
  } else {
    document.getElementById('statEv').textContent = '-';
  }

  var ep = Math.max(0.005, modalState.entryPrice || 0.25);
  var ec = Number((ep * 100).toFixed(1));
  var shares = Number((modalState.usdcAmount / ep).toFixed(2));
  modalState.quantityShares = shares;

  document.getElementById('modalSharesDisplay').textContent = shares.toFixed(2) + ' Shares (ارزش در صورت برد ۱۰۰¢: $' + shares.toFixed(2) + ')';
  document.getElementById('apEntryVal').textContent = ec + '¢';
  document.getElementById('apTpVal').textContent = modalState.tpCents + '¢ (+' + modalState.tpPct + '%)';
  document.getElementById('apSlVal').textContent = modalState.slCents + '¢ (-' + modalState.slPct + '%)';

  var tpDec = modalState.tpCents / 100.0;
  var slDec = modalState.slCents / 100.0;
  var estProfit = Math.max(0, shares * (tpDec - ep));
  var estLoss = Math.max(0, shares * (ep - slDec));
  document.getElementById('modalTpProfitLabel').textContent = 'سود خالص: +$' + estProfit.toFixed(2);
  document.getElementById('modalSlLossLabel').textContent = 'حداکثر ریسک: -$' + estLoss.toFixed(2);
  document.getElementById('rrSlText').textContent = '🛑 SL: ' + modalState.slCents + '¢ (-$' + estLoss.toFixed(2) + ')';
  document.getElementById('rrEntryText').textContent = (modalState.entryOrderType === 'CONDITIONAL_LIMIT_GTC' ? '⏳ Limit Buy: ' : '⚡ Entry: ') + ec + '¢ ($' + modalState.usdcAmount.toFixed(2) + ')';
  document.getElementById('rrTpText').textContent = '🎯 TP: ' + modalState.tpCents + '¢ (+$' + estProfit.toFixed(2) + ')';
  var rr = (estLoss > 0 && estProfit > 0) ? (estProfit / estLoss).toFixed(2) : null;
  document.getElementById('rrRatioText').textContent = rr ? ('نسبت ریسک به ریوارد (Risk / Reward): 1 : ' + rr) : '';

  var subBtn = document.getElementById('modalSubmitBtn');
  if (modalState.mode === 'edit') {
    subBtn.textContent = '💾 ذخیره تغییرات پوزیشن و بروزرسانی TP/SL';
    subBtn.className = 'submit-order-btn';
  } else if (modalState.entryOrderType === 'CONDITIONAL_LIMIT_GTC') {
    subBtn.textContent = '⏳ ثبت سفارش خرید شرطی در ' + ec + '¢ + مسلح‌سازی خودکار TP/SL';
    subBtn.className = 'submit-order-btn purple';
  } else {
    subBtn.textContent = '⚡ ثبت سفارش خرید فوری (' + ec + '¢) + فعال‌سازی TP/SL';
    subBtn.className = 'submit-order-btn';
  }
}
function submitOrderViaGitHubIssue(payload) {
  var isEdit = payload.mode === 'edit' || payload.update_existing === true;
  var actionPrefix = isEdit ? 'EDIT ' : 'LOCK ';
  var priceTag = (payload.entry_order_type === 'CONDITIONAL_LIMIT_GTC')
    ? ('LIMIT@' + payload.limit_buy_price)
    : ('@' + payload.price);
  var titleText = actionPrefix + (modalCtx.cityName || payload.city) + ' ' + payload.date + ' ' + (modalCtx.label || '') + ' ' + payload.side + ' ' + priceTag;
  var url = buildGitHubIssueUrl(titleText, payload, 'lock-request');
  var fb = document.getElementById('modalFeedbackBox');
  renderGitHubIssueActionBox(
    fb,
    url,
    isEdit ? '💾 باز کردن گیت‌هاب و ثبت ویرایش (Submit new issue) ↗' : '🚀 باز کردن گیت‌هاب و ثبت قفل (Submit new issue) ↗',
    '✅ درخواست آماده ثبت در گیت‌هاب است! اگر صفحه گیت‌هاب به‌صورت خودکار باز نشد روی دکمهٔ سبز زیر بزنید و سپس «Submit new issue» را کلیک کنید (ربات ظرف ~۳۰ ثانیه داشبورد را بروزرسانی می‌کند).'
  );
  renderInlineGitHubStatusLink(
    modalCtx.marketId,
    url,
    isEdit ? '💾 ثبت ویرایش در گیت‌هاب ↗' : '🚀 ثبت قفل در گیت‌هاب ↗',
    'در گیت‌هاب روی Submit new issue بزنید'
  );
  openExternalLinkSafely(url);
}
function submitOrderModal() {
  if (!modalCtx) return;
  var sp = getSidePrices();
  var tokenId = (modalState.side === 'NO' && modalCtx.noTokenId) ? modalCtx.noTokenId : modalCtx.tokenId;
  var tpDec = Number((modalState.tpCents / 100.0).toFixed(4));
  var slDec = Number((modalState.slCents / 100.0).toFixed(4));
  var autoExit = modalState.smartAutopilot ? true : document.getElementById('modalAutoExitEnabled').checked;
  var tpEn = modalState.smartAutopilot ? true : document.getElementById('modalTpEnabled').checked;
  var slEn = modalState.smartAutopilot ? true : document.getElementById('modalSlEnabled').checked;
  var metarStop = modalState.smartAutopilot ? true : document.getElementById('modalMetarStop').checked;
  var sell99 = modalState.smartAutopilot ? true : document.getElementById('modalAutoSell99').checked;
  var trailEn = modalState.smartAutopilot ? true : document.getElementById('modalTrailingEnabled').checked;
  var trailPct = parseFloat(document.getElementById('modalTrailingPct').value) || 8.0;
  var ratchetEn = modalState.smartAutopilot ? true : document.getElementById('modalProfitRatchet').checked;
  var bePct = parseFloat(document.getElementById('modalBreakEvenPct').value) || 15.0;
  var slConfModel = modalState.smartAutopilot ? true : document.getElementById('modalSlConfirmModel').checked;
  var exitPol = document.getElementById('modalExitPolicy').value || 'MARKETABLE_FAK';
  var slipPct = parseFloat(document.getElementById('modalSlippagePct').value) || 2.0;
  var tickSz = parseFloat(document.getElementById('modalTickSize').value) || 0.01;
  var forceOverride = Boolean(document.getElementById('modalForceOverride') && document.getElementById('modalForceOverride').checked);
  var effectivePrice = Number((modalState.entryPrice || sp.marketPrice || 0.25).toFixed(4));

  var fb = document.getElementById('modalFeedbackBox');
  if (autoExit) {
    if (tpEn && tpDec <= effectivePrice) {
      if (fb) {
        fb.style.display = 'block';
        fb.style.background = '#fdeceb';
        fb.style.color = '#dc2626';
        fb.style.border = '1px solid #dc262655';
        fb.textContent = '❌ قیمت هدف سود (TP) باید بزرگ‌تر از قیمت ورود باشد.';
      }
      return;
    }
    if (slEn && slDec >= effectivePrice) {
      if (fb) {
        fb.style.display = 'block';
        fb.style.background = '#fdeceb';
        fb.style.color = '#dc2626';
        fb.style.border = '1px solid #dc262655';
        fb.textContent = '❌ قیمت حد ضرر (SL) باید کوچک‌تر از قیمت ورود باشد.';
      }
      return;
    }
  }
  if (currentSignalGuardMode === 'ENFORCE' && modalState.mode === 'create' && modalCtx.hardBlocked && !forceOverride) {
    if (fb) {
      fb.style.display = 'block';
      fb.style.background = '#fdeceb';
      fb.style.color = '#dc2626';
      fb.style.border = '1px solid #dc262655';
      fb.textContent = '🛡️ گارد کیفیت سیگنال (Enforce) ورود را مسدود کرد. برای ورود اجباری تیک Override بالا را بزنید.';
    }
    return;
  }

  var apiEndpoint = (modalState.mode === 'edit') ? '/api/locks/rules' : '/api/locks';
  var apiMethod = (modalState.mode === 'edit') ? 'PATCH' : 'POST';
  var payload = {
    mode: modalState.mode,
    update_existing: (modalState.mode === 'edit'),
    city: modalCtx.city,
    date: modalCtx.date,
    market_id: modalCtx.marketId,
    token_id: tokenId,
    side: modalState.side,
    price: effectivePrice,
    limit_buy_price: (modalState.entryOrderType === 'CONDITIONAL_LIMIT_GTC') ? effectivePrice : null,
    entry_order_type: modalState.entryOrderType,
    smart_autopilot: modalState.smartAutopilot,
    market_type: (modalCtx.marketType || 'max'),
    execution_mode: modalState.executionMode,
    exit_policy: exitPol,
    quantity_shares: modalState.quantityShares,
    usdc_amount: modalState.usdcAmount,
    auto_exit_enabled: autoExit,
    tp_enabled: tpEn,
    tp_price: tpEn ? tpDec : null,
    tp_pct: tpEn ? modalState.tpPct : null,
    sl_enabled: slEn,
    sl_price: slEn ? slDec : null,
    sl_pct: slEn ? modalState.slPct : null,
    max_slippage_pct: slipPct,
    tick_size: tickSz,
    trailing_stop_enabled: trailEn,
    trailing_offset_pct: trailPct,
    trailing_activation_pct: 18.0,
    profit_ratchet_enabled: ratchetEn,
    break_even_trigger_pct: bePct,
    sl_confirm_with_model: slConfModel,
    sl_confirm_ticks: slConfModel ? 2 : 1,
    metar_auto_stop: metarStop,
    auto_sell_99c: sell99,
    force_override: forceOverride
  };

  if (isStaticGitHubPages()) {
    submitOrderViaGitHubIssue(payload);
    return;
  }

  fetch(apiEndpoint, {
    method: apiMethod,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  }).then(safeParseJsonResponse).then(function(res) {
    if (res && res.ok) {
      closeOrderModal();
      window.location.reload();
    } else if (fb) {
      fb.style.display = 'block';
      fb.style.background = '#fdeceb';
      fb.style.color = '#dc2626';
      fb.style.border = '1px solid #dc262655';
      fb.textContent = '❌ ' + ((res && res.error) || 'خطا در ثبت سفارش');
    }
  }).catch(function(err) {
    if (err && (err.isNonJson || err.message === 'NON_JSON_RESPONSE' || err.message === 'EMPTY_NON_JSON_RESPONSE')) {
      submitOrderViaGitHubIssue(payload);
      return;
    }
    if (fb) {
      fb.style.display = 'block';
      fb.style.background = '#fdeceb';
      fb.style.color = '#dc2626';
      fb.style.border = '1px solid #dc262655';
      fb.textContent = '❌ خطای ارتباط با سرور: ' + err.message;
    }
  });
}
function computeRatchetFloorJS(entry, peak, tpPrice, breakEvenTriggerPct, tickSize) {
  if (!peak || !entry || entry <= 0) return { floor: null, stage: null };
  var tick = tickSize || 0.01;
  var eps = 1e-6;
  var peakGainPct = ((peak - entry) / entry) * 100.0;
  var beTrigger = Math.max(5.0, Number(breakEvenTriggerPct || 15.0));
  if (peakGainPct + eps < beTrigger) return { floor: null, stage: null };
  var s2 = Math.max(beTrigger + 10.0, 28.0);
  var s3 = Math.max(s2 + 12.0, 42.0);
  var s4 = Math.max(s3 + 15.0, 60.0);
  var floor = null;
  var stage = null;
  if (peakGainPct + eps >= s4) {
    floor = entry + (peak - entry) * 0.65;
    stage = 'مرحله ۴ (قفل ۶۵٪ سود قله)';
  } else if (peakGainPct + eps >= s3) {
    floor = entry + (peak - entry) * 0.55;
    stage = 'مرحله ۳ (قفل ۵۵٪ سود قله)';
  } else if (peakGainPct + eps >= s2) {
    floor = entry + (peak - entry) * 0.35;
    stage = 'مرحله ۲ (قفل ۳۵٪ سود قله)';
  } else {
    floor = Math.min(peak - tick, entry + tick);
    stage = 'مرحله ۱ (ریسک‌فری کامل)';
  }
  if (tpPrice && tpPrice > entry + 0.02) {
    var progress = (peak - entry) / (tpPrice - entry);
    if (progress >= 0.8) {
      var nearFloor = entry + (peak - entry) * 0.72;
      if (nearFloor > floor) {
        floor = nearFloor;
        stage = 'محافظ نزدیکی TP (قفل ۷۲٪ سود)';
      }
    }
  }
  var steps = Math.floor((floor + 1e-9) / tick);
  var rounded = Math.max(entry, Math.min(peak - tick, Number((steps * tick).toFixed(4))));
  if (rounded >= peak) return { floor: null, stage: null };
  return { floor: rounded, stage: stage };
}
function evaluateTickClientSide(bidCents, askCentsRaw, metarElim, resBox) {
  var entry = Number(modalState.entryPrice || 0.25);
  var bid = Number((bidCents / 100.0).toFixed(4));
  var ask = (askCentsRaw != null && !isNaN(askCentsRaw) && askCentsRaw > bidCents && askCentsRaw < 100)
    ? Number((askCentsRaw / 100.0).toFixed(4))
    : bid;
  var mid = (ask > bid) ? Number(((bid + ask) / 2).toFixed(4)) : bid;
  var entryC = Number((entry * 100).toFixed(1));
  var pnlPct = entryC > 0 ? (((bidCents - entryC) / entryC) * 100).toFixed(1) : '0.0';
  var autoExit = modalState.smartAutopilot ? true : document.getElementById('modalAutoExitEnabled').checked;
  var tpEn = autoExit && (modalState.smartAutopilot ? true : document.getElementById('modalTpEnabled').checked);
  var slEn = autoExit && (modalState.smartAutopilot ? true : document.getElementById('modalSlEnabled').checked);
  var metarStop = autoExit && (modalState.smartAutopilot ? true : document.getElementById('modalMetarStop').checked);
  var sell99 = autoExit && (modalState.smartAutopilot ? true : document.getElementById('modalAutoSell99').checked);
  var ratchetEn = autoExit && (modalState.smartAutopilot ? true : document.getElementById('modalProfitRatchet').checked);
  var bePct = parseFloat(document.getElementById('modalBreakEvenPct').value) || 15.0;
  var trailEn = autoExit && (modalState.smartAutopilot ? true : document.getElementById('modalTrailingEnabled').checked);
  var trailPct = parseFloat(document.getElementById('modalTrailingPct').value) || 8.0;
  var tickSz = parseFloat(document.getElementById('modalTickSize').value) || 0.01;
  var tpDec = modalState.tpCents / 100.0;
  var slDec = modalState.slCents / 100.0;

  var prevPeak = (modalCtx && modalCtx.peakBid != null) ? Number(modalCtx.peakBid) : entry;
  var peakBid = Math.max(prevPeak, bid);
  if (modalCtx) modalCtx.peakBid = peakBid;

  var vacuumBlocked = (mid - bid) >= 0.08;
  var ratchet = ratchetEn ? computeRatchetFloorJS(entry, peakBid, tpEn ? tpDec : null, bePct, tickSz) : { floor: null, stage: null };

  if (metarElim && metarStop) {
    resBox.style.background = '#e8f8ee'; resBox.style.color = '#16a34a'; resBox.style.border = '1px solid #16a34a55';
    resBox.textContent = '🌡️ [شبیه‌ساز] عبور دمای METAR از سقف باکت تشخیص داده شد! خروج اضطراری در ' + bidCents + '¢ (' + pnlPct + '%) صادر می‌شود.';
    return;
  }
  if (sell99 && bid >= 0.995) {
    resBox.style.background = '#e8f8ee'; resBox.style.color = '#16a34a'; resBox.style.border = '1px solid #16a34a55';
    resBox.textContent = '🎯 [شبیه‌ساز] فروش خودکار 99.5¢ فعال شد (+' + pnlPct + '%).';
    return;
  }
  if (tpEn && bid >= tpDec) {
    resBox.style.background = '#e8f8ee'; resBox.style.color = '#16a34a'; resBox.style.border = '1px solid #16a34a55';
    resBox.textContent = '🎯 [شبیه‌ساز] سیو سود خودکار (TP) در ' + bidCents + '¢ (≥ هدف ' + modalState.tpCents + '¢) فعال شد (+' + pnlPct + '%).';
    return;
  }
  if (ratchet.floor != null && bid <= ratchet.floor) {
    if (vacuumBlocked) {
      resBox.style.background = '#fffbeb'; resBox.style.color = '#b45309'; resBox.style.border = '1px solid #d9770655';
      resBox.textContent = '🛡️ [گارد خلاء نقدینگی] شکاف Mid-Bid (' + ((mid - bid) * 100).toFixed(1) + '¢) ≥ 8¢ است؛ از فروش هیجانی قفل سود پلکانی جلوگیری شد.';
      return;
    }
    resBox.style.background = '#e8f8ee'; resBox.style.color = '#16a34a'; resBox.style.border = '1px solid #16a34a55';
    resBox.textContent = '🔒 [شبیه‌ساز] قفل سود پلکانی (' + ratchet.stage + ') در ' + bidCents + '¢ ≤ کف ' + (ratchet.floor * 100).toFixed(1) + '¢ فعال شد (' + pnlPct + '%).';
    return;
  }
  if (trailEn && ((peakBid - entry) / entry) * 100 >= 18) {
    var trailStop = Number((peakBid * (1 - trailPct / 100)).toFixed(4));
    if (bid <= trailStop) {
      resBox.style.background = '#e8f8ee'; resBox.style.color = '#16a34a'; resBox.style.border = '1px solid #16a34a55';
      resBox.textContent = '📈 [شبیه‌ساز] تریلینگ استاپ در ' + bidCents + '¢ ≤ ' + (trailStop * 100).toFixed(1) + '¢ فعال شد (' + pnlPct + '%).';
      return;
    }
  }
  if (slEn && bid <= slDec) {
    resBox.style.background = '#fdeceb'; resBox.style.color = '#dc2626'; resBox.style.border = '1px solid #dc262655';
    resBox.textContent = '🛑 [شبیه‌ساز] حد ضرر خودکار (SL) در ' + bidCents + '¢ ≤ ' + modalState.slCents + '¢ فعال شد (' + pnlPct + '%).';
    return;
  }
  var rNote = ratchet.floor != null
    ? (' | 🔒 قفل سود پلکانی مسلح است (قله: ' + (peakBid * 100).toFixed(1) + '¢ ← کف: ' + (ratchet.floor * 100).toFixed(1) + '¢ — ' + ratchet.stage + ')')
    : (ratchetEn ? (' | قله فعلی: ' + (peakBid * 100).toFixed(1) + '¢ (فعال‌سازی از +' + bePct + '%)') : '');
  resBox.style.background = '#eff6ff'; resBox.style.color = '#2563eb'; resBox.style.border = '1px solid #2563eb44';
  resBox.textContent = '👁️ [شبیه‌ساز] در قیمت ' + bidCents + '¢ (' + (Number(pnlPct) >= 0 ? '+' : '') + pnlPct + '%) پوزیشن در حالت پایش (WATCHING) باقی می‌ماند.' + rNote;
}
function runModalSimulateTick() {
  if (!modalCtx) return;
  var bidCents = parseFloat(document.getElementById('simBidCents').value || '0');
  var askInputEl = document.getElementById('simAskCents');
  var askCentsRaw = askInputEl && askInputEl.value !== '' ? parseFloat(askInputEl.value) : null;
  var metarElim = document.getElementById('simMetarElim').checked;
  var resBox = document.getElementById('simResultBox');
  resBox.style.display = 'block';
  if (isNaN(bidCents) || bidCents <= 0 || bidCents >= 100) {
    resBox.style.background = '#fdeceb';
    resBox.style.color = '#dc2626';
    resBox.style.border = '1px solid #dc262655';
    resBox.textContent = '❌ قیمت شبیه‌سازی باید بین 0.5 و 99.9 سنت باشد.';
    return;
  }
  if (isStaticGitHubPages()) {
    evaluateTickClientSide(bidCents, askCentsRaw, metarElim, resBox);
    return;
  }
  fetch('/api/locks/simulate-tick', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      city: modalCtx.city,
      date: modalCtx.date,
      market_id: modalCtx.marketId,
      simulated_bid: Number((bidCents / 100.0).toFixed(4)),
      simulated_ask: (askCentsRaw != null && !isNaN(askCentsRaw) && askCentsRaw > 0 && askCentsRaw < 100) ? Number((askCentsRaw / 100.0).toFixed(4)) : null,
      force_metar_eliminated: metarElim
    })
  }).then(safeParseJsonResponse).then(function(d) {
    if (d && d.ok) {
      resBox.style.background = d.triggered ? '#e8f8ee' : '#eff6ff';
      resBox.style.color = d.triggered ? '#16a34a' : '#2563eb';
      resBox.style.border = d.triggered ? '1px solid #16a34a55' : '1px solid #2563eb44';
      resBox.textContent = d.message;
    } else {
      resBox.style.background = '#fdeceb';
      resBox.style.color = '#dc2626';
      resBox.style.border = '1px solid #dc262655';
      resBox.textContent = '❌ ' + ((d && d.error) || 'خطا در شبیه‌سازی');
    }
  }).catch(function() {
    evaluateTickClientSide(bidCents, askCentsRaw, metarElim, resBox);
  });
}
function quickLockViaGitHubIssue(city, cityName, date, marketId, tokenId, side, price, label, marketType) {
  var payload = {
    city: city,
    date: date,
    market_id: marketId,
    token_id: tokenId,
    side: side,
    price: price,
    market_type: marketType || 'max',
    auto_exit_enabled: false,
    tp_enabled: false,
    sl_enabled: false,
    smart_autopilot: false,
    metar_auto_stop: false,
    auto_sell_99c: false,
    usdc_amount: null
  };
  var titleText = 'LOCK ' + (cityName || city) + ' ' + date + ' ' + (label || '') + ' ' + side + ' @' + price;
  var url = buildGitHubIssueUrl(titleText, payload, 'lock-request');
  renderInlineGitHubStatusLink(marketId, url, '🚀 ثبت قفل در گیت‌هاب ↗', 'در گیت‌هاب روی Submit new issue بزنید');
  openExternalLinkSafely(url);
}
function quickLockBucket(city, cityName, date, marketId, tokenId, side, price, label, marketType) {
  setLockStatus(marketId, '⏳ در حال ثبت قفل معمولی...', '#eab308');
  if (isStaticGitHubPages()) {
    quickLockViaGitHubIssue(city, cityName, date, marketId, tokenId, side, price, label, marketType);
    return;
  }
  fetch('/api/locks', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      city: city,
      date: date,
      market_id: marketId,
      token_id: tokenId,
      side: side,
      price: price,
      market_type: marketType || 'max',
      auto_exit_enabled: false,
      tp_enabled: false,
      sl_enabled: false,
      smart_autopilot: false,
      metar_auto_stop: false,
      auto_sell_99c: false,
      usdc_amount: null
    })
  }).then(safeParseJsonResponse).then(function(res) {
    if (res && res.ok) {
      setLockStatus(marketId, '✔ قفل معمولی با موفقیت ثبت شد!', '#16a34a');
      window.location.reload();
    } else {
      setLockStatus(marketId, '❌ ' + ((res && res.error) || 'خطا در ثبت قفل'), '#dc2626');
    }
  }).catch(function(err) {
    if (err && (err.isNonJson || err.message === 'NON_JSON_RESPONSE' || err.message === 'EMPTY_NON_JSON_RESPONSE')) {
      quickLockViaGitHubIssue(city, cityName, date, marketId, tokenId, side, price, label, marketType);
      return;
    }
    setLockStatus(marketId, '❌ خطای ارتباط با سرور', '#dc2626');
  });
}
function unlockViaGitHubIssue(city, cityName, date, marketId, label) {
  var payload = { city: city, date: date, market_id: marketId };
  var titleText = 'UNLOCK ' + (cityName || city) + ' ' + date + ' ' + (label || '');
  var url = buildGitHubIssueUrl(titleText, payload, 'unlock-request');
  renderInlineGitHubStatusLink(marketId, url, '🗑️ حذف قفل در گیت‌هاب ↗', 'در گیت‌هاب روی Submit new issue بزنید');
  openExternalLinkSafely(url);
}
function unlockBucket(city, cityName, date, marketId, label) {
  setLockStatus(marketId, '⏳ در حال حذف قفل...', '#eab308');
  if (isStaticGitHubPages()) {
    unlockViaGitHubIssue(city, cityName, date, marketId, label);
    return;
  }
  fetch('/api/locks/unlock', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ city: city, cityName: cityName, date: date, market_id: marketId, label: label, force_exit: true })
  }).then(safeParseJsonResponse).then(function(res) {
    if (res && res.ok) {
      setLockStatus(marketId, '✔ قفل با موفقیت حذف و بسته شد.', '#16a34a');
      window.location.reload();
    } else {
      setLockStatus(marketId, '❌ ' + ((res && res.error) || 'خطا در حذف قفل'), '#dc2626');
    }
  }).catch(function(err) {
    if (err && (err.isNonJson || err.message === 'NON_JSON_RESPONSE' || err.message === 'EMPTY_NON_JSON_RESPONSE')) {
      unlockViaGitHubIssue(city, cityName, date, marketId, label);
      return;
    }
    setLockStatus(marketId, '❌ خطای ارتباط با سرور', '#dc2626');
  });
}
function computeRelativeTimes() {
  var now = new Date();
  document.querySelectorAll('.relative-time').forEach(function(el) {
    var ts = el.getAttribute('data-ts');
    if (!ts) return;
    var then = new Date(ts);
    if (isNaN(then.getTime())) return;
    var diffMin = Math.round((now - then) / 60000);
    if (diffMin < 0) diffMin = 0;
    var h = Math.floor(diffMin / 60);
    var m = diffMin % 60;
    var kind = el.getAttribute('data-kind') || '';
    var relText = h > 0 ? (h + ' ساعت و ' + m + ' دقیقه پیش') : (m + ' دقیقه پیش');
    el.textContent = '(' + relText + (kind ? (' — ' + kind) : '') + ')';
  });
}
window.addEventListener('DOMContentLoaded', function() {
  computeRelativeTimes();
  filterAccuracyTable();
  if (isStaticGitHubPages()) {
    try {
      var savedMode = window.localStorage.getItem('wb_signal_guard_mode');
      if (savedMode === 'ENFORCE' || savedMode === 'ADVISORY') {
        currentSignalGuardMode = savedMode;
        var sel = document.getElementById('signalGuardModeSelect');
        if (sel) sel.value = savedMode;
      }
    } catch (e) {}
  }
});
</script>
</body>
</html>`;
}

export function renderStrategyLabPage(store: WeatherDataStore): string {
  const historyRows = store.getHistoryRows();
  const closedCount = historyRows.length;
  const wins = historyRows.filter((r) => (r.outcome_pct ?? 0) > 0).length;
  const winRate = closedCount > 0 ? ((wins / closedCount) * 100).toFixed(1) : '0.0';
  const avgPnl =
    closedCount > 0
      ? (historyRows.reduce((s, r) => s + (r.outcome_pct ?? 0), 0) / closedCount).toFixed(1)
      : '0.0';

  const summary = buildStrategyLabSummary({
    profiles: store.getProfiles(),
    historyRows,
    openMaxMarkets: store.getOpenMaxMarkets(),
    openMinMarkets: store.getOpenMinMarkets(),
  });

  const guardCfg = store.getSignalGuardConfig();
  const bt = store.getHistoricalGateBacktest();
  const fmtUnit = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}`;
  const fmtPct = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`;

  const modeToneClass = (mode: string) => {
    if (mode === 'SINGLE_SNIPER') return 'tone-sniper';
    if (mode === 'TWO_BUCKET_SHIELD') return 'tone-shield';
    return 'tone-metar';
  };

  const cityRowsHtml = summary.dossiers
    .map((d, idx) => {
      const weightsInline = d.activeWeights.map((w) => `${w.model} ${w.pct}%`).join(' · ');
      const shadowInlineHtml =
        d.shadowModels.length > 0
          ? d.shadowModels
              .map((s) => `<span class="mono-num">${escapeHtml(s.model)} (${s.cleanDays}/${s.targetDays})</span> روز`)
              .join(' · ')
          : 'ندارد';

      const tradeCellHtml =
        d.trades.tradeCount > 0 && d.trades.winRatePct != null && d.trades.avgPnlPct != null
          ? `<div class="mono-num ${d.trades.avgPnlPct >= 0 ? 'win' : 'loss'}">${d.trades.winRatePct}% (${d.trades.avgPnlPct >= 0 ? '+' : ''}${d.trades.avgPnlPct}%)</div>` +
            `<div class="cell-sub">${d.trades.tradeCount} معامله (${d.trades.wins} برد)</div>`
          : '<span class="muted">بدون معامله</span>';

      const within1Highlight = d.within1HitPct >= 85 ? 'win' : d.within1HitPct >= 75 ? 'tone-shield' : '';
      const exactHighlight = d.exactHitPct >= 50 ? 'win' : d.exactHitPct < 30 ? 'loss' : '';
      const hasLiveFlag = d.liveOpportunity.hasGolden || d.liveOpportunity.hasHighCertaintyTwoBucket;
      const liveHintCell = d.liveOpportunity.hasGolden
        ? '<span class="live-inline tone-gold">سیگنال طلایی فعال</span>'
        : d.liveOpportunity.hasHighCertaintyTwoBucket
          ? `<span class="live-inline tone-shield">۲-باکتی ${d.liveOpportunity.twoBucketProbPct}%</span>`
          : d.liveOpportunity.hasDivergence
            ? '<span class="live-inline tone-warn">واگرایی بازار</span>'
            : '';

      const minStatsHtml =
        d.minExactHitPct != null && d.minWithin1HitPct != null
          ? `بازار کمینه (MIN): باکت دقیق <b class="mono-num">${d.minExactHitPct}%</b> · پوشش ±۱ <b class="mono-num">${d.minWithin1HitPct}%</b>`
          : 'این شهر بازار کمینه (MIN) فعال ندارد';

      const detailId = `dossier-${escapeHtml(d.slug)}`;

      return (
        `<tr class="city-row" data-city="${escapeHtml(d.slug)}" data-search="${escapeHtml((d.cityName + ' ' + d.slug + ' ' + d.station + ' ' + d.climateLabelFa).toLowerCase())}" ` +
        `data-mode="${escapeHtml(d.strategyMode)}" data-elite2="${d.within1HitPct >= 85 ? '1' : '0'}" data-live="${hasLiveFlag ? '1' : '0'}" ` +
        `data-exact="${d.exactHitPct}" data-within1="${d.within1HitPct}" data-mae="${d.recentMae}" data-pnl="${d.trades.avgPnlPct ?? -999}" ` +
        `onclick="toggleDossier('${detailId}', this)">` +
        `<td class="mono-num muted">${idx + 1}</td>` +
        `<td class="text-right">` +
        `<div class="city-title-line"><b>${escapeHtml(d.cityName)}</b>${d.isUs ? ' <span class="us-tag">US</span>' : ''} ${liveHintCell}</div>` +
        `<div class="cell-sub">${escapeHtml(d.station)} · ${escapeHtml(d.resolveSourceLabel)} · ${escapeHtml(d.climateLabelFa)}</div>` +
        `</td>` +
        `<td class="text-right">` +
        `<div class="mode-text ${modeToneClass(d.strategyMode)}">${escapeHtml(d.strategyModeLabelFa)}</div>` +
        `<div class="cell-sub">${escapeHtml(d.peakWindowFa)}</div>` +
        `</td>` +
        `<td class="mono-num ${exactHighlight}"><b>${d.exactHitPct}%</b></td>` +
        `<td class="mono-num ${within1Highlight}"><b>${d.within1HitPct}%</b></td>` +
        `<td><div class="mono-num">${d.recentMae}°${d.unit}</div><div class="cell-sub">بایاس <span class="mono-num">${d.recentBias >= 0 ? '+' : ''}${d.recentBias}°</span></div></td>` +
        `<td class="text-right"><div class="mono-num models-line">${escapeHtml(weightsInline)}</div>` +
        `<div class="cell-sub">${d.cleanHistoryCount >= 14 ? `پنجره ۱۴ روزه تکمیل (<span class="mono-num">${d.cleanHistoryCount}</span> روز تمیز)` : `کالیبراسیون تمیز: <span class="mono-num">${d.cleanHistoryCount}/14</span> روز`}</div></td>` +
        `<td>${tradeCellHtml}</td>` +
        `<td><button type="button" class="expand-btn" aria-expanded="false" aria-controls="${detailId}">راهنمای شهر ▾</button></td>` +
        `</tr>` +
        `<tr id="${detailId}" class="dossier-row" data-parent-city="${escapeHtml(d.slug)}" style="display:none">` +
        `<td colspan="9" class="dossier-cell">` +
        `<div class="dossier-grid">` +
        `<section class="dossier-col">` +
        `<h3 class="dossier-heading">۱. تاکتیک معامله‌گری اختصاصی ${escapeHtml(d.cityName)}</h3>` +
        `<dl class="playbook-list">` +
        `<dt>قانون ورود پیشنهادی</dt><dd>${escapeHtml(d.playbook.entryRuleFa)}</dd>` +
        `<dt>بهترین پنجرهٔ زمانی معامله</dt><dd>${escapeHtml(d.playbook.timingWindowFa)}</dd>` +
        `<dt>تلهٔ اختصاصی این ایستگاه</dt><dd class="trap-text">${escapeHtml(d.playbook.stationTrapFa)}</dd>` +
        `<dt>مدیریت حجم و ریسک</dt><dd>${escapeHtml(d.playbook.riskSizingFa)}</dd>` +
        `</dl>` +
        `</section>` +
        `<section class="dossier-col">` +
        `<h3 class="dossier-heading">۲. پروفایل اقلیمی و وضعیت مدل‌ها</h3>` +
        `<div class="meta-line"><span>ایستگاه رسمی:</span> <b class="mono-num">${escapeHtml(d.station)}</b> (${escapeHtml(d.resolveSourceLabel)})</div>` +
        `<div class="meta-line"><span>اقلیم ایستگاه:</span> ${escapeHtml(d.climateLabelFa)}</div>` +
        `<div class="meta-line"><span>وزن زیرمدل‌های فعال:</span> <span class="mono-num">${escapeHtml(weightsInline)}</span></div>` +
        `<div class="meta-line"><span>ردیابی مدل سایه (ارتقا پس از ۷ روز برتر):</span> ${shadowInlineHtml}</div>` +
        `<div class="meta-line"><span>وضعیت گیت:</span> ${escapeHtml(d.gateReason)}</div>` +
        `<div class="meta-line">${minStatsHtml}</div>` +
        `</section>` +
        `<section class="dossier-col">` +
        `<h3 class="dossier-heading">۳. آمار واقعی معاملات شما و فرصت امروز</h3>` +
        `<div class="meta-line"><span>کارنامهٔ شما در این شهر:</span> ${d.trades.tradeCount > 0 ? `<b class="mono-num ${Number(d.trades.avgPnlPct) >= 0 ? 'win' : 'loss'}">${d.trades.winRatePct}%</b> برد · میانگین <b class="mono-num ${Number(d.trades.avgPnlPct) >= 0 ? 'win' : 'loss'}">${Number(d.trades.avgPnlPct) >= 0 ? '+' : ''}${d.trades.avgPnlPct}%</b> (${d.trades.tradeCount} معامله)` : 'هنوز معامله‌ای ثبت نشده است'}</div>` +
        `<div class="meta-line"><span>بهترین بازهٔ قیمتی ورود شما:</span> ${escapeHtml(d.trades.bestEntryZoneFa)}</div>` +
        `<div class="meta-line"><span>روند فرم اخیر نسبت به گذشته:</span> ${d.oldHitPct != null && d.hitDelta != null ? `<span class="mono-num">${d.exactHitPct}%</span> در برابر <span class="mono-num">${d.oldHitPct}%</span> (<span class="mono-num">${d.hitDelta >= 0 ? '+' : ''}${d.hitDelta}%</span>)` : escapeHtml(d.formLabel)}</div>` +
        `<div class="live-box">` +
        `<div class="live-box-title">وضعیت بازار زنده${d.liveOpportunity.date ? ` (${escapeHtml(d.liveOpportunity.date)})` : ''}</div>` +
        `<div>${escapeHtml(d.liveOpportunity.summaryFa)}</div>` +
        `<a href="simple.html#max-section" class="inline-action-link">مشاهدهٔ باکت‌ها در داشبورد ساده ←</a>` +
        `</div>` +
        `</section>` +
        `</div>` +
        `</td>` +
        `</tr>`
      );
    })
    .join('');

  return `<!DOCTYPE html>
<html lang="fa" dir="rtl">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>WeatherBet -- آزمایشگاه کمّی و استراتژی شهرها</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@500;600;700&family=Plus+Jakarta+Sans:wght@500;600;700&family=Vazirmatn:wght@400;500;600;700;800&display=swap" rel="stylesheet">
<style>
* { box-sizing: border-box; }
:root{
  --canvas:#f8fafc;
  --surface:#ffffff;
  --surface-subtle:#f1f5f9;
  --border:#e2e8f0;
  --border-strong:#cbd5e1;
  --ink:#0f172a;
  --ink-secondary:#334155;
  --ink-muted:#64748b;
  --accent:#0f766e;
  --accent-bg:#f0fdfa;
  --blue:#1d4ed8;
  --green:#15803d;
  --amber:#b45309;
  --red:#dc2626;
}
body{
  background:var(--canvas);
  color:var(--ink);
  font-family:"Vazirmatn","Plus Jakarta Sans",Tahoma,Arial,sans-serif;
  margin:0;
  padding:0;
  font-size:14px;
  line-height:1.65;
  -webkit-font-smoothing:antialiased;
}
.mono-num{
  font-family:"JetBrains Mono","Plus Jakarta Sans",monospace;
  font-variant-numeric:tabular-nums;
  direction:ltr;
  unicode-bidi:isolate;
}
.kpi-unit{
  font-family:"Vazirmatn","Plus Jakarta Sans",Tahoma,Arial,sans-serif;
  font-size:13px;
  font-weight:600;
  color:var(--ink-muted);
}
.page-shell{max-width:1360px;margin:0 auto;padding:20px 24px 48px}

/* Clean 3-zone top navigation bar */
.top-bar{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:24px;
  padding-bottom:16px;
  margin-bottom:24px;
  border-bottom:1px solid var(--border);
}
.brand-title{
  font-size:20px;
  font-weight:800;
  color:var(--ink);
  margin:0;
  white-space:nowrap;
}
.top-nav{
  display:flex;
  align-items:center;
  gap:20px;
}
.nav-link{
  color:var(--ink-secondary);
  text-decoration:none;
  font-size:13.5px;
  font-weight:600;
  white-space:nowrap;
  padding:4px 0;
  border-bottom:2px solid transparent;
  transition:color .15s,border-color .15s;
}
.nav-link:hover{color:var(--ink);border-bottom-color:var(--accent)}
.primary-link{
  background:var(--ink);
  color:#fff;
  text-decoration:none;
  padding:8px 16px;
  border-radius:8px;
  font-size:13px;
  font-weight:600;
  white-space:nowrap;
  transition:opacity .15s;
}
.primary-link:hover{opacity:.88}

/* Executive KPI strip: single flat surface with hairline dividers */
.kpi-strip{
  display:grid;
  grid-template-columns:repeat(4,minmax(0,1fr));
  background:var(--surface);
  border:1px solid var(--border);
  border-radius:12px;
  margin-bottom:24px;
}
.kpi-cell{
  padding:18px 20px;
  border-left:1px solid var(--border);
}
.kpi-cell:last-child{border-left:none}
.kpi-label{font-size:12px;font-weight:600;color:var(--ink-muted);margin-bottom:6px}
.kpi-figure{font-size:22px;font-weight:800;line-height:1.25;color:var(--ink)}
.kpi-note{font-size:12px;color:var(--ink-muted);margin-top:6px;line-height:1.5}

/* Filter & control toolbar */
.controls-bar{
  display:flex;
  flex-wrap:wrap;
  align-items:center;
  justify-content:space-between;
  gap:12px;
  margin-bottom:14px;
}
.segmented-tabs{
  display:inline-flex;
  flex-wrap:wrap;
  align-items:center;
  gap:4px;
  background:var(--surface-subtle);
  padding:4px;
  border-radius:10px;
  border:1px solid var(--border);
}
.seg-btn{
  border:none;
  background:transparent;
  color:var(--ink-secondary);
  font-family:inherit;
  font-size:12.5px;
  font-weight:600;
  padding:6px 12px;
  border-radius:7px;
  cursor:pointer;
  white-space:nowrap;
  transition:background .15s,color .15s;
}
.seg-btn:hover{color:var(--ink)}
.seg-btn.active{background:var(--surface);color:var(--ink);box-shadow:0 1px 2px rgba(15,23,42,0.08)}

.controls-right{
  display:flex;
  align-items:center;
  gap:10px;
  flex-wrap:wrap;
}
.search-input,.sort-select{
  background:var(--surface);
  border:1px solid var(--border-strong);
  border-radius:8px;
  padding:7px 12px;
  font-family:inherit;
  font-size:13px;
  color:var(--ink);
}
.search-input{min-width:220px}
.search-input:focus,.sort-select:focus{outline:2px solid rgba(15,118,110,0.25);border-color:var(--accent)}
.ghost-btn{
  background:var(--surface);
  border:1px solid var(--border-strong);
  color:var(--ink-secondary);
  border-radius:8px;
  padding:7px 12px;
  font-family:inherit;
  font-size:12.5px;
  font-weight:600;
  cursor:pointer;
  white-space:nowrap;
}
.ghost-btn:hover{border-color:var(--ink);color:var(--ink)}

/* Main Data Surface */
.panel{
  background:var(--surface);
  border:1px solid var(--border);
  border-radius:12px;
  overflow:hidden;
  margin-bottom:24px;
}
.panel-head{
  display:flex;
  flex-wrap:wrap;
  align-items:baseline;
  justify-content:space-between;
  gap:8px;
  padding:16px 20px;
  border-bottom:1px solid var(--border);
}
.panel-title{font-size:16px;font-weight:700;margin:0;color:var(--ink)}
.panel-sub{font-size:12.5px;color:var(--ink-muted)}
.table-wrap{overflow-x:auto}
table{width:100%;min-width:920px;border-collapse:collapse;font-size:13px}
th,td{padding:12px 12px;text-align:center;border-bottom:1px solid var(--border);vertical-align:middle}
th{
  background:var(--canvas);
  color:var(--ink-muted);
  font-size:12px;
  font-weight:600;
  white-space:nowrap;
}
.text-right{text-align:right}
.city-row{cursor:pointer;transition:background .12s}
.city-row:hover td{background:#f8fafc}
.city-row.is-open td{background:var(--accent-bg)}
.city-title-line{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:14px}
.cell-sub{font-size:11.5px;color:var(--ink-muted);margin-top:2px;line-height:1.4}
.us-tag{font-family:"JetBrains Mono",monospace;font-size:10.5px;font-weight:700;color:var(--ink-muted)}
.models-line{font-size:12px;color:var(--ink-secondary)}
.muted{color:var(--ink-muted)}
.win{color:var(--green)}
.loss{color:var(--red)}
.tone-sniper{color:var(--green);font-weight:700}
.tone-shield{color:var(--accent);font-weight:700}
.tone-metar{color:var(--amber);font-weight:700}
.tone-gold{color:#a16207;font-weight:700}
.tone-warn{color:#c2410c;font-weight:700}
.mode-text{font-size:13px}
.live-inline{font-size:11.5px}

.expand-btn{
  background:transparent;
  border:1px solid var(--border-strong);
  color:var(--ink-secondary);
  border-radius:7px;
  padding:5px 10px;
  font-family:inherit;
  font-size:12px;
  font-weight:600;
  cursor:pointer;
  white-space:nowrap;
}
.city-row.is-open .expand-btn{background:var(--accent);border-color:var(--accent);color:#fff}

/* Expandable Per-City Dossier Drawer */
.dossier-cell{padding:0!important;background:#fbfdff;text-align:right!important}
.dossier-grid{
  display:grid;
  grid-template-columns:1.35fr 1fr 1fr;
  gap:0;
}
.dossier-col{
  padding:18px 22px;
  border-left:1px solid var(--border);
}
.dossier-col:last-child{border-left:none}
.dossier-heading{
  font-size:13.5px;
  font-weight:700;
  color:var(--ink);
  margin:0 0 12px 0;
  padding-bottom:8px;
  border-bottom:1px solid var(--border);
}
.playbook-list{margin:0;padding:0}
.playbook-list dt{font-size:11.5px;font-weight:700;color:var(--ink-muted);margin-top:9px}
.playbook-list dt:first-child{margin-top:0}
.playbook-list dd{margin:2px 0 0 0;font-size:13px;color:var(--ink-secondary);line-height:1.6}
.trap-text{color:#9a3412!important;font-weight:500}
.meta-line{font-size:12.5px;color:var(--ink-secondary);margin-bottom:8px;line-height:1.55}
.meta-line span:first-child{color:var(--ink-muted)}
.live-box{
  margin-top:12px;
  padding-top:12px;
  border-top:1px solid var(--border);
  font-size:12.5px;
  color:var(--ink);
}
.live-box-title{font-size:11.5px;font-weight:700;color:var(--accent);margin-bottom:4px}
.inline-action-link{
  display:inline-block;
  margin-top:8px;
  color:var(--blue);
  font-weight:700;
  font-size:12.5px;
  text-decoration:none;
}
.inline-action-link:hover{text-decoration:underline}

/* Compact Signal Guard Proof Footer */
.guard-summary-row td{font-size:13px;padding:10px 12px}
.guard-pass td{background:#f0fdf4}
.guard-block td{background:#fef2f2}
.footnote-bar{
  padding:12px 20px;
  font-size:12px;
  color:var(--ink-muted);
  border-top:1px solid var(--border);
  background:var(--canvas);
}

@media (max-width: 1024px){
  .kpi-strip{grid-template-columns:repeat(2,minmax(0,1fr))}
  .kpi-cell{border-bottom:1px solid var(--border)}
  .dossier-grid{grid-template-columns:1fr}
  .dossier-col{border-left:none;border-bottom:1px solid var(--border)}
  .dossier-col:last-child{border-bottom:none}
}
@media (max-width: 640px){
  .page-shell{padding:14px 14px 32px}
  .kpi-strip{grid-template-columns:1fr}
  .top-bar{flex-direction:column;align-items:flex-start;gap:12px}
}
</style>
</head>
<body>
<div class="page-shell">
  <header class="top-bar">
    <h1 class="brand-title">آزمایشگاه استراتژی و کتابچهٔ معامله‌گری شهرها</h1>
    <nav class="top-nav" aria-label="ناوبری آزمایشگاه">
      <a href="#city-matrix" class="nav-link">کتابچهٔ ۲۸ شهر</a>
      <a href="#guard-proof" class="nav-link">آزمون گارد کیفیت</a>
      <a id="strategyDailyReportLink" href="/api/daily-report" class="nav-link">گزارش روزانه (JSON)</a>
    </nav>
    <a href="simple.html" class="primary-link">بازگشت به داشبورد ساده ←</a>
  </header>

  <main>
    <section class="kpi-strip" aria-label="خلاصه عملکرد سیستم">
      <div class="kpi-cell">
        <div class="kpi-label">شهرهای آمادهٔ معامله (از ${summary.totalCities} شهر)</div>
        <div class="kpi-figure"><span class="mono-num">${summary.sniperCitiesCount}</span> <span class="kpi-unit">تک‌باکت</span> · <span class="mono-num tone-shield">${summary.twoBucketEliteCount}</span> <span class="kpi-unit" style="color:var(--accent)">۲-باکتی ≥۸۵٪</span></div>
        <div class="kpi-note">میانگین دقت باکت دقیق: <span class="mono-num">${summary.avgExactHitPct}%</span> · پوشش ±۱ باکت: <span class="mono-num">${summary.avgWithin1HitPct}%</span></div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-label">کارنامهٔ واقعی معاملات بسته‌شده</div>
        <div class="kpi-figure"><span class="mono-num ${Number(avgPnl) >= 0 ? 'win' : ''}">${winRate}%</span> <span class="kpi-unit">نرخ برد</span></div>
        <div class="kpi-note">مجموع <span class="mono-num">${closedCount}</span> معامله · میانگین برآیند: <span class="mono-num ${Number(avgPnl) >= 0 ? 'win' : 'loss'}">${Number(avgPnl) >= 0 ? '+' : ''}${avgPnl}%</span></div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-label">اثر واقعی گارد کیفیت سیگنال (${bt.sampleSize} معامله)</div>
        <div class="kpi-figure"><span class="mono-num win">${fmtPct(bt.passed.avgPnlPct)}</span> <span class="kpi-unit">در برابر</span> <span class="mono-num loss">${fmtPct(bt.blocked.avgPnlPct)}</span></div>
        <div class="kpi-note">حالت فعلی: <b>${guardCfg.mode === 'ENFORCE' ? 'مسدودسازی (ENFORCE)' : 'هشدار ایمن (ADVISORY)'}</b> · حداکثر اسپرد <span class="mono-num">${guardCfg.maxSpreadCents}¢</span></div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-label">فرصت‌های فعال امروز و کالیبراسیون</div>
        <div class="kpi-figure"><span class="mono-num tone-shield">${summary.liveOpportunityCount}</span> <span class="kpi-unit">شهر با سیگنال طلایی یا ۲-باکتی</span></div>
        <div class="kpi-note">حذف مدل‌های مخرب: فوری · چرخش فصلی: ۴ تا ۵ روز · مدل سایه: ۷ روز</div>
      </div>
    </section>

    <section id="city-matrix">
      <div class="controls-bar">
        <div class="segmented-tabs" role="tablist" aria-label="فیلتر استراتژی شهرها">
          <button type="button" class="seg-btn active" data-filter="all" onclick="setStrategyFilter('all', this)">همه (${summary.totalCities})</button>
          <button type="button" class="seg-btn" data-filter="sniper" onclick="setStrategyFilter('sniper', this)">تک‌باکت مطمئن (${summary.sniperCitiesCount})</button>
          <button type="button" class="seg-btn" data-filter="elite2" onclick="setStrategyFilter('elite2', this)">۲-باکتی ≥۸۵٪ (${summary.twoBucketEliteCount})</button>
          <button type="button" class="seg-btn" data-filter="metar" onclick="setStrategyFilter('metar', this)">فقط D0 + METAR (${summary.metarHunterCount})</button>
          <button type="button" class="seg-btn" data-filter="live" onclick="setStrategyFilter('live', this)">فرصت زنده امروز (${summary.liveOpportunityCount})</button>
        </div>
        <div class="controls-right">
          <input type="search" id="labCitySearch" class="search-input" placeholder="جستجوی شهر، ایستگاه یا اقلیم..." aria-label="جستجوی شهر" oninput="applyLabFilters()">
          <select id="labSortSelect" class="sort-select" aria-label="مرتب‌سازی شهرها" onchange="sortLabRows()">
            <option value="within1">مرتب‌سازی: بهترین پوشش ۲-باکتی (±۱)</option>
            <option value="exact" selected>مرتب‌سازی: بهترین دقت باکت دقیق</option>
            <option value="pnl">مرتب‌سازی: بهترین سود معاملات شما</option>
            <option value="mae">مرتب‌سازی: کمترین خطا (MAE)</option>
          </select>
          <button type="button" id="toggleAllBtn" class="ghost-btn" onclick="toggleAllDossiers()">باز کردن همه راهنماها</button>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head">
          <h2 class="panel-title">ماتریس تخصصی و راهنمای معامله‌گری اختصاصی هر شهر</h2>
          <span class="panel-sub">روی هر شهر کلیک کنید تا تاکتیک ورود، پنجرهٔ زمانی، تلهٔ ایستگاه و کارنامهٔ واقعی معاملات شما باز شود</span>
        </div>
        <div class="table-wrap">
          <table id="strategyCityTable">
            <thead>
              <tr>
                <th>#</th>
                <th class="text-right">شهر و ایستگاه رسمی</th>
                <th class="text-right">استراتژی پیشنهادی</th>
                <th>باکت دقیق</th>
                <th>پوشش ۲-باکتی (±۱)</th>
                <th>خطا (MAE)</th>
                <th class="text-right">زیرمدل‌های فعال</th>
                <th>معاملات شما</th>
                <th>کتابچهٔ شهر</th>
              </tr>
            </thead>
            <tbody id="strategyCityBody">${cityRowsHtml}</tbody>
          </table>
        </div>
        <div id="labEmptyState" class="footnote-bar" style="display:none;text-align:center">هیچ شهری با فیلتر فعلی مطابقت ندارد.</div>
      </div>
    </section>

    <section id="guard-proof" class="panel">
      <div class="panel-head">
        <h2 class="panel-title">اثبات تجربی گارد کیفیت سیگنال روی تاریخچهٔ معاملات شما</h2>
        <span class="panel-sub">${bt.sampleSize} معاملهٔ بسته‌شده دارای دادهٔ Bid و ارزش منصفانه مدل</span>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th class="text-right">دستهٔ معاملات</th>
              <th>تعداد</th>
              <th>برد / باخت</th>
              <th>نرخ برد</th>
              <th>میانگین PnL</th>
              <th>برآیند تجمعی ($1/معامله)</th>
              <th>ضرر سنگین (≤ -50%)</th>
            </tr>
          </thead>
          <tbody>
            <tr class="guard-summary-row">
              <td class="text-right"><b>کل معاملات بدون فیلتر (Baseline)</b></td>
              <td class="mono-num">${bt.baseline.count}</td>
              <td class="mono-num">${bt.baseline.wins} / ${bt.baseline.losses}</td>
              <td class="mono-num">${bt.baseline.winRatePct}%</td>
              <td class="mono-num ${bt.baseline.avgPnlPct >= 0 ? 'win' : 'loss'}">${fmtPct(bt.baseline.avgPnlPct)}</td>
              <td class="mono-num ${bt.baseline.totalUnitPnl >= 0 ? 'win' : 'loss'}">${fmtUnit(bt.baseline.totalUnitPnl)}</td>
              <td class="mono-num">${bt.baseline.severeLossCount}</td>
            </tr>
            <tr class="guard-summary-row guard-pass">
              <td class="text-right"><b>معاملات تاییدشده توسط گارد کیفیت</b></td>
              <td class="mono-num">${bt.passed.count}</td>
              <td class="mono-num">${bt.passed.wins} / ${bt.passed.losses}</td>
              <td class="mono-num win"><b>${bt.passed.winRatePct}%</b></td>
              <td class="mono-num ${bt.passed.avgPnlPct >= 0 ? 'win' : 'loss'}"><b>${fmtPct(bt.passed.avgPnlPct)}</b></td>
              <td class="mono-num ${bt.passed.totalUnitPnl >= 0 ? 'win' : 'loss'}"><b>${fmtUnit(bt.passed.totalUnitPnl)}</b></td>
              <td class="mono-num win">${bt.passed.severeLossCount}</td>
            </tr>
            <tr class="guard-summary-row guard-block">
              <td class="text-right"><b>معاملات شکننده / مسدودشده توسط گارد</b></td>
              <td class="mono-num">${bt.blocked.count}</td>
              <td class="mono-num">${bt.blocked.wins} / ${bt.blocked.losses}</td>
              <td class="mono-num">${bt.blocked.winRatePct}%</td>
              <td class="mono-num ${bt.blocked.avgPnlPct >= 0 ? 'win' : 'loss'}">${fmtPct(bt.blocked.avgPnlPct)}</td>
              <td class="mono-num ${bt.blocked.totalUnitPnl >= 0 ? 'win' : 'loss'}">${fmtUnit(bt.blocked.totalUnitPnl)}</td>
              <td class="mono-num loss">${bt.blocked.severeLossCount}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="footnote-bar">
        معاملات با ارزش منصفانهٔ صفر (0¢): <b class="mono-num">${bt.zeroFairCount}</b> مورد با میانگین <b class="mono-num">${fmtPct(bt.zeroFairAvgPnlPct)}</b>
        &nbsp;·&nbsp;
        خروج‌های گرفتار در خلاء نقدینگی (شکاف Mid-Bid ≥ ${guardCfg.liquidityVacuumGapCents}¢): <b class="mono-num">${bt.vacuumExitsCount}</b> مورد
      </div>
    </section>
  </main>
</div>
<script>
var activeLabFilter = 'all';
var allDossiersExpanded = false;

function toggleDossier(detailId, rowEl) {
  var detailRow = document.getElementById(detailId);
  if (!detailRow) return;
  var isOpen = detailRow.style.display !== 'none';
  detailRow.style.display = isOpen ? 'none' : '';
  if (rowEl) {
    rowEl.classList.toggle('is-open', !isOpen);
    var btn = rowEl.querySelector('.expand-btn');
    if (btn) {
      btn.setAttribute('aria-expanded', String(!isOpen));
      btn.textContent = isOpen ? 'راهنمای شهر ▾' : 'بستن راهنما ▴';
    }
  }
}

function toggleAllDossiers() {
  allDossiersExpanded = !allDossiersExpanded;
  var rows = document.querySelectorAll('#strategyCityBody tr.city-row');
  rows.forEach(function(row) {
    if (row.style.display === 'none') return;
    var city = row.getAttribute('data-city');
    var dRow = document.getElementById('dossier-' + city);
    if (!dRow) return;
    dRow.style.display = allDossiersExpanded ? '' : 'none';
    row.classList.toggle('is-open', allDossiersExpanded);
    var btn = row.querySelector('.expand-btn');
    if (btn) {
      btn.setAttribute('aria-expanded', String(allDossiersExpanded));
      btn.textContent = allDossiersExpanded ? 'بستن راهنما ▴' : 'راهنمای شهر ▾';
    }
  });
  var tBtn = document.getElementById('toggleAllBtn');
  if (tBtn) tBtn.textContent = allDossiersExpanded ? 'بستن همه راهنماها' : 'باز کردن همه راهنماها';
}

function setStrategyFilter(filterName, btnEl) {
  activeLabFilter = filterName;
  document.querySelectorAll('.seg-btn').forEach(function(b) { b.classList.remove('active'); });
  if (btnEl) btnEl.classList.add('active');
  applyLabFilters();
}

function applyLabFilters() {
  var q = (document.getElementById('labCitySearch')?.value || '').trim().toLowerCase();
  var rows = document.querySelectorAll('#strategyCityBody tr.city-row');
  var visibleCount = 0;
  rows.forEach(function(row) {
    var searchHay = row.getAttribute('data-search') || '';
    var mode = row.getAttribute('data-mode') || '';
    var isElite2 = row.getAttribute('data-elite2') === '1';
    var isLive = row.getAttribute('data-live') === '1';
    var matchesFilter =
      activeLabFilter === 'all' ||
      (activeLabFilter === 'sniper' && mode === 'SINGLE_SNIPER') ||
      (activeLabFilter === 'elite2' && isElite2) ||
      (activeLabFilter === 'metar' && mode === 'INTRADAY_METAR_HUNTER') ||
      (activeLabFilter === 'live' && isLive);
    var matchesQuery = !q || searchHay.indexOf(q) !== -1;
    var show = matchesFilter && matchesQuery;
    row.style.display = show ? '' : 'none';
    var city = row.getAttribute('data-city');
    var dRow = document.getElementById('dossier-' + city);
    if (dRow && !show) {
      dRow.style.display = 'none';
      row.classList.remove('is-open');
    }
    if (show) {
      visibleCount++;
      var idxCell = row.querySelector('td');
      if (idxCell) idxCell.textContent = String(visibleCount);
    }
  });
  var emptyEl = document.getElementById('labEmptyState');
  if (emptyEl) emptyEl.style.display = visibleCount === 0 ? '' : 'none';
}

function sortLabRows() {
  var metric = document.getElementById('labSortSelect')?.value || 'exact';
  var tbody = document.getElementById('strategyCityBody');
  if (!tbody) return;
  var pairs = [];
  tbody.querySelectorAll('tr.city-row').forEach(function(row) {
    var city = row.getAttribute('data-city');
    var dRow = document.getElementById('dossier-' + city);
    pairs.push({ row: row, dRow: dRow });
  });
  pairs.sort(function(a, b) {
    if (metric === 'within1') {
      return (Number(b.row.getAttribute('data-within1')) - Number(a.row.getAttribute('data-within1'))) ||
             (Number(b.row.getAttribute('data-exact')) - Number(a.row.getAttribute('data-exact')));
    }
    if (metric === 'pnl') {
      return Number(b.row.getAttribute('data-pnl')) - Number(a.row.getAttribute('data-pnl'));
    }
    if (metric === 'mae') {
      return Number(a.row.getAttribute('data-mae')) - Number(b.row.getAttribute('data-mae'));
    }
    return (Number(b.row.getAttribute('data-exact')) - Number(a.row.getAttribute('data-exact'))) ||
           (Number(b.row.getAttribute('data-within1')) - Number(a.row.getAttribute('data-within1')));
  });
  pairs.forEach(function(p) {
    tbody.appendChild(p.row);
    if (p.dRow) tbody.appendChild(p.dRow);
  });
  applyLabFilters();
}

(function() {
  var host = (window.location && window.location.hostname) ? window.location.hostname.toLowerCase() : '';
  var proto = (window.location && window.location.protocol) ? window.location.protocol.toLowerCase() : '';
  if (host.indexOf('github.io') !== -1 || proto === 'file:') {
    var link = document.getElementById('strategyDailyReportLink');
    if (link) {
      link.href = 'lock_history.csv';
      link.setAttribute('download', 'lock_history.csv');
      link.textContent = 'دانلود تاریخچه معاملات (CSV)';
    }
  }
})();
</script>
</body>
</html>`;
}
