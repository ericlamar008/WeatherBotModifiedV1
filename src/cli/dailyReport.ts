import { dataStore } from '../lib/dataStore';

async function sendTelegramMessage(token: string, chatId: string, text: string): Promise<void> {
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Telegram sendMessage failed (${res.status}): ${body.slice(0, 200)}`);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const dateArg = args.find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a)) || process.env.REPORT_DATE || undefined;

  dataStore.reload();
  const reportText = dataStore.buildDailyReportText(dateArg);
  console.log(reportText);

  if (dryRun) {
    console.log('[dailyReport] Dry-run enabled; skipped Telegram delivery.');
    return;
  }

  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim();
  if (!token || !chatId) {
    console.log('[dailyReport] TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID not set; printed report only.');
    return;
  }

  await sendTelegramMessage(token, chatId, reportText);
  console.log('[dailyReport] Daily report sent to Telegram successfully.');
}

main().catch((err) => {
  console.error('[dailyReport] Fatal error:', err);
  process.exit(1);
});
