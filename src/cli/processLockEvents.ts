import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { dataStore } from '../lib/dataStore';

interface GitHubIssue {
  number: number;
  title: string;
  body: string | null;
  state: string;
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

  for (const issue of issues) {
    const title = (issue.title || '').trim();
    const upperTitle = title.toUpperCase();
    const isUnlock = upperTitle.startsWith('UNLOCK') || upperTitle.includes('[UNLOCK]');
    const isEdit = upperTitle.startsWith('EDIT') || upperTitle.startsWith('UPDATE_RULES') || upperTitle.includes('[EDIT]');
    const isLock = !isUnlock && !isEdit && (upperTitle.startsWith('LOCK') || upperTitle.includes('[LOCK]'));

    if (!isLock && !isUnlock && !isEdit) continue;

    const payload = parseIssuePayload(issue.body || '');
    try {
      if (isUnlock) {
        const result = dataStore.unlockPosition({
          city: String(payload.city || ''),
          date: String(payload.date || ''),
          market_id: String(payload.market_id || ''),
          market_type: payload.market_type ? String(payload.market_type) : undefined,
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
        const result = dataStore.createLock(payload);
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
