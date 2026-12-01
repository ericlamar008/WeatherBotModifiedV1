import fs from 'node:fs';
import express, { type NextFunction, type Request, type Response } from 'express';
import { getAccountStatus } from './src/lib/autoExitEngine';
import { fetchLiveOrderbookL2, isValidClobTokenId } from './src/lib/clobOrderbookService';
import { renderSimpleDashboard, renderStrategyLabPage } from './src/lib/dashboardRenderer';
import { dataStore } from './src/lib/dataStore';
import { evaluateBucketSignalHealth } from './src/lib/signalQualityEngine';

const app = express();
const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';

app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

// Warm up market and calibration datasets on startup
dataStore.ensureLoaded();

function sendHtml(res: Response, html: string): void {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.status(200).send(html);
}

app.get(['/', '/simple.html', '/index.html'], (_req: Request, res: Response) => {
  sendHtml(res, renderSimpleDashboard(dataStore));
});

app.get(['/strategy-lab', '/strategy-lab.html'], (_req: Request, res: Response) => {
  sendHtml(res, renderStrategyLabPage(dataStore));
});

app.get('/api/health', (_req: Request, res: Response) => {
  const openMax = dataStore.getOpenMaxMarkets().length;
  const openMin = dataStore.getOpenMinMarkets().length;
  const openLocks = dataStore.getLocks().filter((l) => l.status === 'open').length;
  res.json({
    ok: true,
    openMarkets: openMax + openMin,
    openMaxMarkets: openMax,
    openMinMarkets: openMin,
    openLocks,
  });
});

app.get('/api/account-status', (_req: Request, res: Response) => {
  res.json(getAccountStatus());
});

app.get('/api/daily-report', (req: Request, res: Response) => {
  const dateParam = typeof req.query.date === 'string' ? req.query.date.trim() : undefined;
  res.json({
    ok: true,
    report: dataStore.buildDailyReportText(dateParam),
  });
});

app.post('/api/locks', (req: Request, res: Response) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const result = dataStore.createLock(body);
  res.status(result.ok ? 200 : 400).json(result);
});

app.patch('/api/locks/rules', (req: Request, res: Response) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const result = dataStore.updateLockRules(body);
  res.status(result.ok ? 200 : 400).json(result);
});

app.post('/api/locks/unlock', (req: Request, res: Response) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const result = dataStore.unlockPosition(body);
  res.status(result.ok ? 200 : 400).json(result);
});

app.post('/api/locks/simulate-tick', (req: Request, res: Response) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const result = dataStore.simulateTick(body);
  res.status(result.ok ? 200 : 400).json(result);
});

app.post('/api/refresh-prices', (_req: Request, res: Response) => {
  dataStore.reload();
  res.json({ ok: true });
});

app.get('/api/signal-guard/config', (_req: Request, res: Response) => {
  res.json({ ok: true, config: dataStore.getSignalGuardConfig() });
});

app.post('/api/signal-guard/config', (req: Request, res: Response) => {
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const updated = dataStore.updateSignalGuardConfig(body);
  res.json({ ok: true, config: updated });
});

app.get('/api/signal-guard/backtest', (_req: Request, res: Response) => {
  res.json({
    ok: true,
    config: dataStore.getSignalGuardConfig(),
    backtest: dataStore.getHistoricalGateBacktest(),
  });
});

app.get('/api/orderbook/:tokenId', async (req: Request, res: Response) => {
  const tokenId = String(req.params.tokenId || '').trim();
  if (!isValidClobTokenId(tokenId)) {
    res.status(400).json({ ok: false, error: 'شناسه توکن CLOB معتبر نیست.' });
    return;
  }
  const match = dataStore.findBucketByTokenId(tokenId);
  const fallback = match
    ? {
        bestBid: match.bucket.best_bid ?? null,
        bestAsk: match.bucket.best_ask ?? null,
        yesPrice: match.bucket.yes_price ?? null,
      }
    : undefined;
  const orderbook = await fetchLiveOrderbookL2(tokenId, fallback);
  const health = match
    ? evaluateBucketSignalHealth(
        match.market,
        match.bucket,
        match.market.city_form ?? null,
        dataStore.getSignalGuardConfig(),
        match.side,
        orderbook,
      )
    : null;
  res.json({ ok: true, orderbook, health });
});

app.get(['/lock_history.csv', '/data/lock_history.csv'], (_req: Request, res: Response) => {
  const csv = dataStore.buildHistoryCsv();
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="lock_history.csv"');
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).send(csv);
});

app.get(['/accuracy_report.csv', '/data/accuracy_report.csv'], (_req: Request, res: Response) => {
  const csvPath = dataStore.getAccuracyCsvPath();
  if (!fs.existsSync(csvPath)) {
    res.status(404).json({ ok: false, error: 'accuracy_report.csv not found' });
    return;
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(csvPath);
});

// Malformed JSON or unhandled API errors
app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  const status = err instanceof SyntaxError ? 400 : 500;
  res.status(status).json({ ok: false, error: err.message || 'Internal server error' });
});

app.listen(PORT, HOST, () => {
  console.log(`WeatherBet Dashboard server listening on http://${HOST}:${PORT}`);
});
