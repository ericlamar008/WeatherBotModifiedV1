import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fetchLiveOrderbookL2 } from '../lib/clobOrderbookService';
import { dataStore } from '../lib/dataStore';

import { EntryOrderType } from '../lib/autoExitEngine';

export interface GitHubIssue {
  id?: number;
  number: number;
  title: string;
  body: string | null;
  state: string;
  pull_request?: unknown;
  author_association?: string;
  user?: { login?: string };
}

const AUTHORIZED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

/**
 * Security gate matching original lock_manager.py (`_is_authorized_issue_author`):
 * On public repositories, ONLY the repository owner, collaborators/members, or explicitly
 * allow-listed GitHub usernames can create/edit/unlock trading positions via Issues.
 */
export function isAuthorizedIssueAuthor(
  issue: Pick<GitHubIssue, 'user' | 'author_association' | 'pull_request'>,
  repo: string,
  extraAuthorizedUsersEnv = '',
): boolean {
  if (issue.pull_request) return false;
  const assoc = String(issue.author_association || '').trim().toUpperCase();
  if (AUTHORIZED_ASSOCIATIONS.has(assoc)) return true;

  const login = String(issue.user?.login || '').trim().toLowerCase();
  if (!login) return false;

  const repoOwner = String(repo || '').split('/')[0]?.trim().toLowerCase() || '';
  if (repoOwner && login === repoOwner) return true;

  const extraSet = new Set(
    extraAuthorizedUsersEnv
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  return extraSet.has(login);
}

/**
 * Validates lock identifiers against strict whitelists to prevent malformed/injected payloads.
 */
export function validateLockIdentifiers(
  city: string,
  date: string,
  marketId: string,
): { valid: boolean; error?: string } {
  if (!/^[a-z0-9-]{2,40}$/.test(city)) {
    return { valid: false, error: `شناسه شهر نامعتبر است: ${city || '(خالی)'}` };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return { valid: false, error: `فرمت تاریخ نامعتبر است: ${date || '(خالی)'}` };
  }
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(marketId)) {
    return { valid: false, error: `شناسه بازار نامعتبر است: ${marketId || '(خالی)'}` };
  }
  return { valid: true };
}

export function parseIssuePayload(body: string): Record<string, unknown> {
  const trimmed = body.trim();
  // Support fenced JSON block or raw JSON object
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;
  if (candidate.startsWith('{')) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
    } catch {
      // fall through to key=value parser
    }
  }

  const kv: Record<string, unknown> = {};
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const sepIdx = line.includes(':') ? line.indexOf(':') : line.indexOf('=');
    if (sepIdx <= 0) continue;
    const key = line.slice(0, sepIdx).trim().toLowerCase().replace(/\s+/g, '_');
    const valStr = line.slice(sepIdx + 1).trim();
    if (valStr === 'true') kv[key] = true;
    else if (valStr === 'false') kv[key] = false;
    else if (valStr === 'null') kv[key] = null;
    else if (valStr !== '' && !Number.isNaN(Number(valStr)) && key !== 'market_id' && key !== 'token_id' && key !== 'date') {
      kv[key] = Number(valStr);
    } else {
      kv[key] = valStr;
    }
  }
  return kv;
}

async function githubFetch(url: string, token: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, {
    ...init,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'WeatherBet-LockProcessor/3.0',
      ...(init.headers || {}),
    },
  });
}

async function commentAndCloseIssue(
  repo: string,
  issueNumber: number,
  token: string,
  commentBody: string,
): Promise<void> {
  await githubFetch(`https://api.github.com/repos/${repo}/issues/${issueNumber}/comments`, token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: commentBody }),
  });
  await githubFetch(`https://api.github.com/repos/${repo}/issues/${issueNumber}`, token, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ state: 'closed' }),
  });
}

export async function processLockIssuesMain(): Promise<void> {
  const token = (process.env.GITHUB_TOKEN || '').trim();
  const repo = (process.env.GITHUB_REPOSITORY || '').trim();

  if (!token || !repo) {
    console.log('[processLockEvents] GITHUB_TOKEN or GITHUB_REPOSITORY not set; skipping issue polling.');
    return;
  }

  dataStore.reload();

  const res = await githubFetch(
    `https://api.github.com/repos/${repo}/issues?state=open&per_page=50&sort=created&direction=asc`,
    token,
  );
  if (!res.ok) {
    throw new Error(`Failed to fetch GitHub issues (${res.status}): ${await res.text()}`);
  }
  const issues = (await res.json()) as GitHubIssue[];
  let processed = 0;

  const processedIssueIds = new Set<number>(
    dataStore
      .getLocks()
      .map((l) => Number(l.issue_id || 0))
      .filter((id) => Number.isFinite(id) && id > 0),
  );
  const extraAuthUsers = process.env.EXTRA_AUTHORIZED_USERS || '';

  for (const issue of issues) {
    // GitHub's /issues endpoint also returns Pull Requests — always skip PRs!
    if (issue.pull_request) continue;

    const title = (issue.title || '').trim();
    const upperTitle = title.toUpperCase();
    const isUnlock = upperTitle.startsWith('UNLOCK') || upperTitle.includes('[UNLOCK]');
    const isEdit = upperTitle.startsWith('EDIT') || upperTitle.startsWith('UPDATE_RULES') || upperTitle.includes('[EDIT]');
    const isLock = !isUnlock && !isEdit && (upperTitle.startsWith('LOCK') || upperTitle.includes('[LOCK]'));

    if (!isLock && !isUnlock && !isEdit) continue;

    // Security check: prevent strangers on a public repo from injecting/closing locks
    if (!isAuthorizedIssueAuthor(issue, repo, extraAuthUsers)) {
      await commentAndCloseIssue(
        repo,
        issue.number,
        token,
        '⛔ درخواست رد شد: فقط مالک مخزن یا همکاران مجاز می‌توانند قفل‌ها را ثبت یا تغییر دهند.',
      );
      continue;
    }

    if (issue.id != null && processedIssueIds.has(issue.id)) {
      await commentAndCloseIssue(repo, issue.number, token, 'ℹ️ این درخواست قبلاً پردازش شده است.');
      continue;
    }

    const payload = parseIssuePayload(issue.body || '');
    const cityStr = String(payload.city || '').trim();
    const dateStr = String(payload.date || '').trim();
    const rawMid = String(payload.market_id || '').trim();
    const marketIdStr = rawMid.includes('|') ? rawMid.split('|')[0] : rawMid;

    const idCheck = validateLockIdentifiers(cityStr, dateStr, marketIdStr);
    if (!idCheck.valid) {
      await commentAndCloseIssue(repo, issue.number, token, `⚠️ ${idCheck.error}`);
      continue;
    }

    try {
      if (isUnlock) {
        let liveExitPrice: number | undefined =
          payload.exit_price != null && Number.isFinite(Number(payload.exit_price))
            ? Number(payload.exit_price)
            : undefined;

        if (liveExitPrice == null) {
          const openTarget = dataStore
            .getLocks()
            .find(
              (l) =>
                l.status === 'open' &&
                l.city === cityStr &&
                l.date === dateStr &&
                String(l.market_id) === marketIdStr,
            );
          if (openTarget) {
            const mtype: 'max' | 'min' = openTarget.market_type === 'min' ? 'min' : 'max';
            const mkt = dataStore.getMarketByKey(cityStr, dateStr, mtype);
            const bucket = mkt?.full_distribution?.find((b) => String(b.market_id) === marketIdStr);
            const side: 'YES' | 'NO' = openTarget.side === 'NO' ? 'NO' : 'YES';
            const tokenId = String(
              openTarget.token_id || (side === 'NO' ? bucket?.no_token_id : bucket?.yes_token_id) || '',
            ).trim();
            const fallbackSidePrice =
              bucket?.yes_price != null
                ? side === 'NO'
                  ? Number((1 - bucket.yes_price).toFixed(4))
                  : bucket.yes_price
                : (openTarget.last_price ?? openTarget.entry_price);
            if (tokenId) {
              try {
                const ob = await fetchLiveOrderbookL2(tokenId, {
                  bestBid: side === 'YES' ? (bucket?.best_bid ?? null) : null,
                  bestAsk: side === 'YES' ? (bucket?.best_ask ?? null) : null,
                  yesPrice: fallbackSidePrice,
                });
                const liveBid = ob.bestBid ?? ob.midPrice;
                if (liveBid != null && Number.isFinite(liveBid)) {
                  liveExitPrice = Number(liveBid.toFixed(4));
                }
              } catch {
                // fall back to stored snapshot price inside unlockPosition
              }
            }
          }
        }

        const result = dataStore.unlockPosition({
          city: cityStr,
          date: dateStr,
          market_id: marketIdStr,
          market_type: payload.market_type ? String(payload.market_type) : undefined,
          exit_price: liveExitPrice,
        });
        await commentAndCloseIssue(
          repo,
          issue.number,
          token,
          result.ok ? '✅ قفل با موفقیت بسته شد و در تاریخچه ثبت گردید.' : `⚠️ ${result.error || 'قفل یافت نشد'}`,
        );
        processed += 1;
      } else if (isEdit || payload.update_existing === true) {
        const result = dataStore.updateLockRules(payload);
        await commentAndCloseIssue(
          repo,
          issue.number,
          token,
          result.ok ? '✅ تنظیمات خروج خودکار و قفل سود پلکانی با موفقیت بروزرسانی شد.' : `⚠️ ${result.error || 'خطا در ویرایش قوانین'}`,
        );
        processed += 1;
      } else if (isLock) {
        // Enrich IMMEDIATE_MARKETABLE locks with live CLOB entry quote (matching original lock_manager.py)
        const side: 'YES' | 'NO' = String(payload.side || 'YES').toUpperCase() === 'NO' ? 'NO' : 'YES';
        const mtype: 'max' | 'min' = payload.market_type === 'min' ? 'min' : 'max';
        const mkt = dataStore.getMarketByKey(cityStr, dateStr, mtype);
        const bucket = mkt?.full_distribution?.find((b) => String(b.market_id) === marketIdStr);
        const tokenId = String(
          payload.token_id ||
            (rawMid.includes('|') ? rawMid.split('|')[1] : '') ||
            (side === 'NO' ? bucket?.no_token_id : bucket?.yes_token_id) ||
            '',
        ).trim();

        const enrichedPayload: Record<string, unknown> = {
          ...payload,
          token_id: tokenId || payload.token_id,
          issue_number: issue.number,
          issue_id: issue.id,
          repo,
        };

        const isConditionalLimit = payload.entry_order_type === EntryOrderType.CONDITIONAL_LIMIT_GTC;
        if (!isConditionalLimit && tokenId) {
          try {
            const fallbackSidePrice =
              bucket?.yes_price != null
                ? side === 'NO'
                  ? Number((1 - bucket.yes_price).toFixed(4))
                  : bucket.yes_price
                : Number(payload.price ?? 0.25);
            const ob = await fetchLiveOrderbookL2(tokenId, {
              bestBid: side === 'YES' ? (bucket?.best_bid ?? null) : null,
              bestAsk: side === 'YES' ? (bucket?.best_ask ?? null) : null,
              yesPrice: fallbackSidePrice,
            });
            if (ob.source === 'live_clob_l2') {
              const liveEntry = ob.bestAsk ?? ob.midPrice;
              if (liveEntry != null && Number.isFinite(liveEntry) && liveEntry > 0 && liveEntry < 1) {
                // Only replace snapshot price if live quote is within reasonable bounds
                if (payload.price == null || Math.abs(liveEntry - Number(payload.price)) <= 0.15) {
                  enrichedPayload.price = Number(liveEntry.toFixed(4));
                }
              }
              if (ob.midPrice != null) enrichedPayload.entry_mid = Number(ob.midPrice.toFixed(4));
              if (ob.bestBid != null) enrichedPayload.entry_bid = Number(ob.bestBid.toFixed(4));
            }
          } catch {
            // Non-fatal: keep payload.price from dashboard
          }
        }

        const result = dataStore.createLock(enrichedPayload);
        if (result.ok && issue.id != null) {
          processedIssueIds.add(issue.id);
        }
        await commentAndCloseIssue(
          repo,
          issue.number,
          token,
          result.ok ? '✅ سیگنال با موفقیت قفل و فعال شد.' : `⚠️ ${result.error || 'خطا در ثبت قفل'}`,
        );
        processed += 1;
      }
    } catch (err) {
      await commentAndCloseIssue(
        repo,
        issue.number,
        token,
        `❌ خطای پردازش درخواست: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // Keep lock_history.csv in sync immediately after processing lock events
  try {
    const historyCsvPath = path.join(process.cwd(), 'data', 'lock_history.csv');
    fs.writeFileSync(historyCsvPath, dataStore.buildHistoryCsv(), 'utf-8');
  } catch (err) {
    console.warn('[processLockEvents] Could not write data/lock_history.csv:', err);
  }

  console.log(`[processLockEvents] Processed ${processed} lock event issue(s).`);
}

const isDirectCli =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectCli) {
  processLockIssuesMain().catch((err) => {
    console.error('[processLockEvents] Fatal error:', err);
    process.exit(1);
  });
}
