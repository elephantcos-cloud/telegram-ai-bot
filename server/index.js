// সার্ভার চালু হয় এখান থেকে
import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { createAI, resolveProviders } from './ai.js';
import { createBot } from './bot.js';

const env = process.env;
const BOT_TOKEN = (env.BOT_TOKEN || '').trim();
if (!BOT_TOKEN) {
  console.error('BOT_TOKEN নেই। Render-এর Environment অংশে বসান।');
  process.exit(1);
}

let providers;
try {
  providers = resolveProviders(env);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

const TELEGRAM_BASE = env.TELEGRAM_API_BASE || 'https://api.telegram.org';
const WEBHOOK_SECRET = env.WEBHOOK_SECRET
  || createHash('sha256').update(`webhook:${BOT_TOKEN}`).digest('hex');

async function telegram(method, payload) {
  const res = await fetch(`${TELEGRAM_BASE}/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(`Telegram ${method}: ${data.description || res.status}`);
  return data.result;
}

const idList = (value) => (value || '').split(',').map((s) => s.trim()).filter(Boolean);

const handleUpdate = createBot({
  telegram,
  ask: createAI(providers),
  systemPrompt: env.SYSTEM_PROMPT,
  allowedIds: idList(env.ALLOWED_USER_IDS),
  // Chat Automation শুধু এই আইডিগুলোর অ্যাকাউন্টে চলবে
  ownerIds: idList(env.OWNER_ID || env.ALLOWED_USER_IDS),
  ownerPrompt: env.BUSINESS_PROMPT,
});

function validSecret(header) {
  const a = Buffer.from(String(header || ''));
  const b = Buffer.from(WEBHOOK_SECRET);
  return a.length === b.length && timingSafeEqual(a, b);
}

function text(res, status, body) {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const path = req.url.split('?')[0];

  // Apps Script এই ঠিকানায় প্রতি ৫ মিনিটে পিং করে
  if ((req.method === 'GET' || req.method === 'HEAD') && (path === '/ping' || path === '/')) {
    return text(res, 200, 'ok');
  }

  if (req.method === 'POST' && path === '/webhook') {
    if (!validSecret(req.headers['x-telegram-bot-api-secret-token'])) {
      return text(res, 403, 'forbidden');
    }
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) req.destroy();
      else chunks.push(chunk);
    });
    req.on('end', () => {
      let update;
      try {
        update = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return text(res, 400, 'bad request');
      }
      text(res, 200, 'ok'); // আগে Telegram-কে ok বলা, তারপর উত্তর তৈরি
      handleUpdate(update);
    });
    return undefined;
  }

  return text(res, 404, 'not found');
});

async function registerWebhook(attempt = 1) {
  const base = (env.WEBHOOK_URL || env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
  if (!base) {
    console.warn('RENDER_EXTERNAL_URL/WEBHOOK_URL নেই, webhook সেট হয়নি।');
    return;
  }
  try {
    await telegram('setWebhook', {
      url: `${base}/webhook`,
      secret_token: WEBHOOK_SECRET,
      allowed_updates: ['message', 'business_connection', 'business_message'],
    });
    console.log('webhook set:', `${base}/webhook`);
  } catch (err) {
    console.error(`webhook ব্যর্থ (চেষ্টা ${attempt}):`, err.message);
    if (attempt < 5) setTimeout(() => registerWebhook(attempt + 1), attempt * 5000);
  }
}

server.listen(Number(env.PORT) || 3000, '0.0.0.0', () => {
  console.log(`server চালু, port ${server.address().port}, AI: ${providers.map((x) => x.name).join(' <-> ')}`);
  registerWebhook();
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));
