import type { OrderbookMicrostructure } from './signalQualityEngine';

const CLOB_BASE_URL = 'https://clob.polymarket.com';
const CACHE_TTL_MS = 15_000;
const FETCH_TIMEOUT_MS = 4_000;
const TOKEN_ID_REGEX = /^[A-Za-z0-9_-]{4,128}$/;

interface CachedBookEntry {
  fetchedAtMs: number;
  snapshot: OrderbookMicrostructure;
}

const bookCache = new Map<string, CachedBookEntry>();
const prevBidDepthUsd = new Map<string, number>();

export interface RawClobBookResponse {
  bids?: Array<{ price: string | number; size: string | number }>;
  asks?: Array<{ price: string | number; size: string | number }>;
}

/**
 * Pure calculation of L2 orderbook microstructure metrics (Top-5 depth, OBI, Spread, Liquidity Pull).
 */
export function computeOrderbookMetrics(
  tokenId: string,
  rawBook: RawClobBookResponse,
  previousTop5BidUsd: number | null = null,
  fetchedAtIso: string = new Date().toISOString(),
): OrderbookMicrostructure {
  const parseLevels = (arr: RawClobBookResponse['bids'], desc: boolean) =>
    (arr || [])
      .map((l) => ({ price: Number(l.price), size: Number(l.size) }))
      .filter((l) => Number.isFinite(l.price) && Number.isFinite(l.size) && l.price > 0 && l.price < 1 && l.size > 0)
      .sort((a, b) => (desc ? b.price - a.price : a.price - b.price));

  const bids = parseLevels(rawBook.bids, true);
  const asks = parseLevels(rawBook.asks, false);

  const top5Bids = bids.slice(0, 5);
  const top5Asks = asks.slice(0, 5);

  const bestBid = top5Bids.length > 0 ? Number(top5Bids[0].price.toFixed(4)) : null;
  const bestAsk = top5Asks.length > 0 ? Number(top5Asks[0].price.toFixed(4)) : null;
  const midPrice =
    bestBid != null && bestAsk != null
      ? Number(((bestBid + bestAsk) / 2).toFixed(4))
      : bestBid ?? bestAsk;
  const spread =
    bestBid != null && bestAsk != null
      ? Number(Math.max(0, bestAsk - bestBid).toFixed(4))
      : null;

  const top5BidUsd = Number(top5Bids.reduce((s, l) => s + l.price * l.size, 0).toFixed(2));
  const top5AskUsd = Number(top5Asks.reduce((s, l) => s + l.price * l.size, 0).toFixed(2));

  const denom = top5BidUsd + top5AskUsd;
  const obi = denom > 0 ? Number(((top5BidUsd - top5AskUsd) / denom).toFixed(3)) : null;

  let liquidityPullPct: number | null = null;
  if (previousTop5BidUsd != null && previousTop5BidUsd > 10) {
    const drop = ((previousTop5BidUsd - top5BidUsd) / previousTop5BidUsd) * 100;
    liquidityPullPct = Number(drop.toFixed(1));
  }

  return {
    source: 'live_clob_l2',
    tokenId,
    fetchedAtIso,
    bestBid,
    bestAsk,
    midPrice,
    spread,
    top5BidUsd,
    top5AskUsd,
    obi,
    liquidityPullPct,
    bidLevels: top5Bids,
    askLevels: top5Asks,
  };
}

export function buildFallbackOrderbookSnapshot(
  tokenId: string,
  bestBid: number | null,
  bestAsk: number | null,
  yesPrice: number | null,
  note = 'داده‌های زنده L2 CLOB در دسترس نبود؛ نمایش بر اساس آخرین اسنپ‌شات بازار.',
): OrderbookMicrostructure {
  const b = bestBid != null && Number.isFinite(bestBid) ? Number(bestBid.toFixed(4)) : null;
  const a = bestAsk != null && Number.isFinite(bestAsk) ? Number(bestAsk.toFixed(4)) : yesPrice != null ? Number(yesPrice.toFixed(4)) : null;
  const mid = b != null && a != null ? Number(((b + a) / 2).toFixed(4)) : a ?? b;
  const spread = b != null && a != null ? Number(Math.max(0, a - b).toFixed(4)) : null;
  return {
    source: 'cached_market_snapshot',
    tokenId,
    fetchedAtIso: new Date().toISOString(),
    bestBid: b,
    bestAsk: a,
    midPrice: mid,
    spread,
    top5BidUsd: null,
    top5AskUsd: null,
    obi: null,
    liquidityPullPct: null,
    bidLevels: b != null ? [{ price: b, size: 0 }] : [],
    askLevels: a != null ? [{ price: a, size: 0 }] : [],
    note,
  };
}

export function isValidClobTokenId(tokenId: string): boolean {
  return TOKEN_ID_REGEX.test(tokenId);
}

/**
 * Fetches live L2 orderbook from Polymarket CLOB (read-only, advisory) with TTL cache & graceful fallback.
 */
export async function fetchLiveOrderbookL2(
  tokenId: string,
  fallback?: { bestBid?: number | null; bestAsk?: number | null; yesPrice?: number | null },
): Promise<OrderbookMicrostructure> {
  const cleanId = (tokenId || '').trim();
  if (!isValidClobTokenId(cleanId)) {
    return buildFallbackOrderbookSnapshot(
      cleanId,
      fallback?.bestBid ?? null,
      fallback?.bestAsk ?? null,
      fallback?.yesPrice ?? null,
      'شناسه توکن CLOB معتبر نیست؛ نمایش بر اساس اسنپ‌شات محلی.',
    );
  }

  const nowMs = Date.now();
  const cached = bookCache.get(cleanId);
  if (cached && nowMs - cached.fetchedAtMs < CACHE_TTL_MS) {
    return cached.snapshot;
  }

  try {
    const url = `${CLOB_BASE_URL}/book?token_id=${encodeURIComponent(cleanId)}`;
    const resp = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    const raw = (await resp.json()) as RawClobBookResponse;
    const prevDepth = prevBidDepthUsd.get(cleanId) ?? null;
    const metrics = computeOrderbookMetrics(cleanId, raw, prevDepth, new Date(nowMs).toISOString());

    if (metrics.top5BidUsd != null && metrics.top5BidUsd > 0) {
      prevBidDepthUsd.set(cleanId, metrics.top5BidUsd);
    }
    bookCache.set(cleanId, { fetchedAtMs: nowMs, snapshot: metrics });
    return metrics;
  } catch {
    return buildFallbackOrderbookSnapshot(
      cleanId,
      fallback?.bestBid ?? null,
      fallback?.bestAsk ?? null,
      fallback?.yesPrice ?? null,
    );
  }
}
