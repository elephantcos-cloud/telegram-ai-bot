import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { AIError, cleanReply, createAI, resolveProviders } from '../server/ai.js';
import { createBot, splitMessage } from '../server/bot.js';

const msg = (id, text, extra = {}) => ({
  update_id: id,
  message: { chat: { id: 1, type: 'private' }, from: { id: 42 }, text, ...extra },
});

function fakeTelegram() {
  const sent = [];
  const fn = async (method, payload) => {
    if (method === 'sendMessage') sent.push(payload.text);
  };
  return { fn, sent };
}

const names = (env) => resolveProviders(env, () => {}).map((p) => p.name);

test('কী দেখে কোম্পানি চেনে, একই কোম্পানির দ্বিতীয় কী বাদ', () => {
  assert.deepEqual(names({ AI_API_KEY: 'gsk_abc' }), ['groq']);
  assert.deepEqual(names({ AI_API_KEY: ' xai-abc ' }), ['xai']);
  assert.deepEqual(names({ AI_API_KEY: 'gsk_a', AI_API_KEY_2: 'AQ.b' }), ['groq', 'gemini']);
  assert.deepEqual(names({ AI_API_KEY: 'AIzaA', AI_API_KEY_2: 'gsk_b' }), ['gemini', 'groq']);
  assert.deepEqual(names({ AI_API_KEY: 'gsk_a', AI_API_KEY_2: 'gsk_b' }), ['groq']);
  assert.throws(() => resolveProviders({ AI_API_KEY: 'abc' }));
  assert.throws(() => resolveProviders({ AI_API_KEY: 'gsk_a', AI_API_KEY_2: 'abc' }));
  assert.throws(() => resolveProviders({}));
});

test('প্রথমটার লিমিট শেষে দ্বিতীয়টা, সেটা শেষে আবার প্রথমটা', async () => {
  const limited = { groq: false, gemini: false };
  const hits = [];
  const fetchImpl = async (url, opts) => {
    const who = url.includes('generateContent') ? 'gemini' : 'groq';
    hits.push(who);
    if (limited[who]) return new Response('limit', { status: 429 });
    if (who === 'groq') return Response.json({ choices: [{ message: { content: 'G' } }] });
    assert.equal(opts.headers['x-goog-api-key'], 'AQ.b');
    const body = JSON.parse(opts.body);
    assert.equal(body.systemInstruction.parts[0].text, 's');
    assert.deepEqual(body.contents.map((c) => c.role), ['user', 'model', 'user']);
    return Response.json({ candidates: [{ content: { parts: [{ text: 'চিন্তা', thought: true }, { text: 'M' }] } }] });
  };
  const ask = createAI(resolveProviders({ AI_API_KEY: 'gsk_a', AI_API_KEY_2: 'AQ.b' }), { fetchImpl, log: () => {} });
  const chat = [
    { role: 'system', content: 's' },
    { role: 'user', content: '1' },
    { role: 'assistant', content: '2' },
    { role: 'user', content: '3' },
  ];
  assert.equal(await ask(chat), 'G');
  limited.groq = true;
  assert.equal(await ask(chat), 'M');
  limited.groq = false;
  hits.length = 0;
  assert.equal(await ask(chat), 'M'); // দ্বিতীয়টা চলতে থাকে
  assert.deepEqual(hits, ['gemini']);
  limited.gemini = true;
  assert.equal(await ask(chat), 'G'); // আবার প্রথমটায়
  limited.groq = true;
  await assert.rejects(ask(chat), (e) => e.kind === 'rate_limit');
});

test('প্রথম কী ভুল হলেও দ্বিতীয়টা দিয়ে চলে', async () => {
  const fetchImpl = async (url) => (url.includes('generateContent')
    ? Response.json({ candidates: [{ content: { parts: [{ text: 'M' }] } }] })
    : new Response('no', { status: 401 }));
  const ask = createAI(resolveProviders({ AI_API_KEY: 'gsk_a', AI_API_KEY_2: 'AIzaB' }), { fetchImpl, log: () => {} });
  assert.equal(await ask([{ role: 'user', content: 'hi' }]), 'M');
});

test('think ট্যাগ ও markdown পরিষ্কার হয়', () => {
  assert.equal(cleanReply('<think>x</think>## Title\n**bold**'), 'Title\nbold');
  assert.equal(cleanReply('<think>unfinished'), '');
});

test('429 হলে পরের মডেল', async () => {
  const tried = [];
  const fetchImpl = async (url, opts) => {
    const { model } = JSON.parse(opts.body);
    tried.push(model);
    return tried.length === 1
      ? new Response('limit', { status: 429 })
      : Response.json({ choices: [{ message: { content: 'হ্যালো' } }] });
  };
  const ask = createAI(resolveProviders({ AI_API_KEY: 'gsk_x' }), { fetchImpl });
  assert.equal(await ask([{ role: 'user', content: 'hi' }]), 'হ্যালো');
  assert.equal(tried.length, 2);
});

test('ভুল কী হলে সাথে সাথে থামে', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return new Response('no', { status: 401 }); };
  const ask = createAI(resolveProviders({ AI_API_KEY: 'gsk_x' }), { fetchImpl });
  await assert.rejects(ask([]), (e) => e.kind === 'auth');
  assert.equal(calls, 1);
});

test('আগের কথা মনে রাখে, reset করলে ভোলে, একই update দুবার ধরে না', async () => {
  const tg = fakeTelegram();
  const seenByAI = [];
  const handle = createBot({
    telegram: tg.fn,
    ask: async (m) => { seenByAI.push(m); return 'উত্তর'; },
  });
  await handle(msg(1, 'এক'));
  await handle(msg(2, 'দুই'));
  await handle(msg(2, 'দুই'));
  assert.equal(seenByAI.length, 2);
  assert.equal(seenByAI[1].length, 4);
  await handle(msg(3, '/reset'));
  await handle(msg(4, 'তিন'));
  assert.equal(seenByAI[2].length, 2);
});

test('ব্যক্তিগত বট, রেট লিমিট, গ্রুপ উপেক্ষা, লিমিট বার্তা', async () => {
  const tg = fakeTelegram();
  let calls = 0;
  const locked = createBot({ telegram: tg.fn, ask: async () => { calls += 1; return 'x'; }, allowedIds: ['7'] });
  await locked(msg(1, 'hi'));
  assert.equal(calls, 0);
  assert.match(tg.sent.at(-1), /ব্যক্তিগত/);

  const open = createBot({ telegram: tg.fn, ask: async () => { calls += 1; return 'x'; }, now: () => 1000 });
  for (let i = 0; i < 8; i += 1) await open(msg(10 + i, 'hi'));
  assert.equal(calls, 6);
  await open({ update_id: 99, message: { chat: { id: -5, type: 'group' }, text: 'hi' } });
  assert.equal(calls, 6);

  const limited = createBot({ telegram: tg.fn, ask: async () => { throw new AIError('rate_limit', 'x'); } });
  await limited(msg(1, 'hi'));
  assert.match(tg.sent.at(-1), /লিমিট/);
});

function business(overrides = {}) {
  const calls = [];
  const clock = { t: 1_000_000 };
  const connection = {
    id: 'c1', user: { id: 42, first_name: 'Shohan' }, user_chat_id: 42, is_enabled: true, rights: { can_reply: true },
    ...overrides.connection,
  };
  const telegram = async (method, payload) => {
    calls.push({ method, payload });
    return method === 'getBusinessConnection' ? connection : true;
  };
  const handle = createBot({
    telegram,
    ask: overrides.ask || (async () => 'উত্তর'),
    ownerIds: overrides.ownerIds || ['42'],
    now: () => clock.t,
  });
  let id = 0;
  const incoming = (text, extra = {}) => handle({
    update_id: (id += 1),
    business_message: {
      business_connection_id: 'c1', chat: { id: 9, type: 'private' }, from: { id: 9 }, text, ...extra,
    },
  });
  const sent = () => calls.filter((c) => c.method === 'sendMessage').map((c) => c.payload);
  return { incoming, sent, clock };
}

test('অটোমেশন: অ্যাকাউন্টের হয়ে উত্তর, প্রথমবার AI বলে জানায়', async () => {
  const b = business();
  await b.incoming('হাই');
  await b.incoming('কেমন আছো');
  assert.equal(b.sent().length, 2);
  assert.equal(b.sent()[0].business_connection_id, 'c1');
  assert.equal(b.sent()[0].chat_id, 9);
  assert.match(b.sent()[0].text, /Shohan-এর AI সহকারী/);
  assert.equal(b.sent()[1].text, 'উত্তর');
});

test('অটোমেশন: মালিক লিখলে ১০ মিনিট চুপ, বটের নিজের মেসেজ উপেক্ষা', async () => {
  const b = business();
  await b.incoming('আমি আসছি', { from: { id: 42 } });
  await b.incoming('ঠিক আছে');
  assert.equal(b.sent().length, 0);
  b.clock.t += 11 * 60_000;
  await b.incoming('x', { from: { id: 42 }, sender_business_bot: { id: 1 } });
  await b.incoming('আছেন?');
  assert.equal(b.sent().length, 1);
});

test('অটোমেশন: উত্তর তৈরির সময় মালিক লিখলে বট পাঠায় না', async () => {
  let release;
  let started;
  const asked = new Promise((r) => { started = r; });
  const b = business({ ask: () => new Promise((r) => { release = r; started(); }) });
  const pending = b.incoming('প্রশ্ন');
  await asked;
  await b.incoming('আমি দেখছি', { from: { id: 42 } });
  release('দেরিতে আসা উত্তর');
  await pending;
  assert.equal(b.sent().length, 0);
});

test('অটোমেশন: অচেনা অ্যাকাউন্ট, অনুমতি নেই, error, লগইন কোড', async () => {
  const stranger = business({ ownerIds: ['7'] });
  await stranger.incoming('হাই');
  await stranger.incoming('হাই');
  assert.equal(stranger.sent().length, 1); // শুধু একবার নির্দেশনা, মালিকের চ্যাটে
  assert.equal(stranger.sent()[0].chat_id, 42);
  assert.equal(stranger.sent()[0].business_connection_id, undefined);

  const noRight = business({ connection: { rights: {} } });
  await noRight.incoming('হাই');
  assert.equal(noRight.sent().length, 0);

  const failing = business({ ask: async () => { throw new AIError('rate_limit', 'x'); } });
  await failing.incoming('হাই');
  assert.equal(failing.sent().length, 0);

  const service = business();
  await service.incoming('code', { chat: { id: 777000, type: 'private' }, from: { id: 777000 } });
  assert.equal(service.sent().length, 0);
});

test('বড় উত্তর ভাগ হয়, ইমোজি ভাঙে না', () => {
  const parts = splitMessage('😀'.repeat(3000), 4001);
  assert.ok(parts.every((p) => p.length <= 4001 && p.isWellFormed()));
  assert.equal(parts.join(''), '😀'.repeat(3000));
});

test('পুরো সার্ভার: /ping, webhook সুরক্ষা, মেসেজ থেকে উত্তর', async (t) => {
  const calls = [];
  let gotReply;
  const replied = new Promise((resolve) => { gotReply = resolve; });
  // নকল Telegram ও নকল AI
  const fake = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      calls.push({ url: req.url, body });
      res.setHeader('content-type', 'application/json');
      if (req.url.endsWith('/chat/completions')) {
        return res.end(JSON.stringify({ choices: [{ message: { content: 'ঢাকা' } }] }));
      }
      res.end(JSON.stringify({ ok: true, result: true }));
      if (req.url.endsWith('/sendMessage')) gotReply(body);
    });
  });
  fake.listen(0, '127.0.0.1');
  await once(fake, 'listening');
  const fakeUrl = `http://127.0.0.1:${fake.address().port}`;

  const port = 34000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, [fileURLToPath(new URL('../server/index.js', import.meta.url))], {
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      BOT_TOKEN: '1:test',
      AI_API_KEY: 'gsk_test',
      AI_BASE_URL: fakeUrl,
      TELEGRAM_API_BASE: fakeUrl,
      WEBHOOK_SECRET: 's3cret',
      RENDER_EXTERNAL_URL: 'https://example.onrender.com',
      NO_PROXY: '127.0.0.1',
    },
  });
  t.after(() => { child.kill(); fake.close(); });
  await new Promise((resolve) => child.stdout.on('data', (d) => { if (String(d).includes('webhook set')) resolve(); }));

  const base = `http://127.0.0.1:${port}`;
  const ping = await fetch(`${base}/ping`);
  assert.equal(ping.status, 200);
  assert.equal(await ping.text(), 'ok');

  const denied = await fetch(`${base}/webhook`, { method: 'POST', body: '{}' });
  assert.equal(denied.status, 403);

  const accepted = await fetch(`${base}/webhook`, {
    method: 'POST',
    headers: { 'x-telegram-bot-api-secret-token': 's3cret' },
    body: JSON.stringify(msg(1, 'বাংলাদেশের রাজধানী?')),
  });
  assert.equal(accepted.status, 200);
  assert.equal((await replied).text, 'ঢাকা');
  assert.equal(calls[0].body.url, 'https://example.onrender.com/webhook');
  assert.ok(calls[0].body.allowed_updates.includes('business_message'));
});
