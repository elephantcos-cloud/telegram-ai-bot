// বটের মূল লজিক: কমান্ড, কথোপকথনের স্মৃতি, স্প্যাম আটকানো

const DEFAULT_PROMPT =
  'তুমি একজন বন্ধুসুলভ ও সহায়ক AI সহকারী। ব্যবহারকারী যে ভাষায় লেখে সেই ভাষাতেই উত্তর দাও। ' +
  'উত্তর পরিষ্কার ও সংক্ষিপ্ত রাখো। Markdown, টেবিল বা ** চিহ্ন ব্যবহার করবে না, সাধারণ লেখা দাও। ' +
  'কোনো কিছু নিশ্চিতভাবে না জানলে সেটা স্বীকার করো।';

const HELP =
  'আমাকে যেকোনো প্রশ্ন লিখে পাঠান।\n\n' +
  '/reset - আগের কথা ভুলে নতুন করে শুরু\n' +
  '/id - আপনার টেলিগ্রাম আইডি\n' +
  '/help - সাহায্য';

// Chat Automation: মালিকের হয়ে অন্যদের উত্তর দেওয়ার সময়কার নির্দেশ
const businessPrompt = (name) =>
  `তুমি ${name}-এর AI সহকারী। ${name}-এর টেলিগ্রাম অ্যাকাউন্টে আসা মেসেজের উত্তর দিচ্ছ। ` +
  `তুমি ${name} নও এবং নিজেকে ${name} বলে দাবি করবে না। তাঁর হয়ে কোনো প্রতিশ্রুতি, সময়, টাকার কথা ` +
  `বা ব্যক্তিগত তথ্য দেবে না। ব্যক্তিগত বা জরুরি বিষয় হলে বলবে ${name} নিজে এসে উত্তর দেবেন। ` +
  'যে ভাষায় লেখা হয়েছে সেই ভাষায় ছোট ও ভদ্র উত্তর দাও। Markdown ব্যবহার করবে না।';

const OWNER_PAUSE_MS = 10 * 60_000; // মালিক নিজে লিখলে বট এতক্ষণ চুপ থাকে
const TELEGRAM_SERVICE_ID = 777000; // লগইন কোড আসে এখান থেকে, কখনো ধরা হয় না

const MAX_HISTORY_MESSAGES = 8;
const MAX_HISTORY_CHARS = 4000;
const MAX_INPUT_CHARS = 3000;
const MAX_CHATS = 500;
const PER_MINUTE = 6;

export function splitMessage(text, limit = 4000) {
  const parts = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < limit / 2) cut = rest.lastIndexOf(' ', limit);
    if (cut < limit / 2) cut = limit;
    // ইমোজির মাঝখানে যেন না কাটে
    const code = rest.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

export function createBot({
  telegram, ask, systemPrompt, allowedIds = [], ownerIds = [], ownerPrompt, now = Date.now,
}) {
  const connections = new Map();
  const pausedUntil = new Map();
  const disclosed = new Set();
  const notified = new Set();
  const histories = new Map();
  const queues = new Map();
  const hits = new Map();
  const seen = new Set();

  const send = async (chatId, text) => {
    for (const part of splitMessage(text)) {
      await telegram('sendMessage', { chat_id: chatId, text: part });
    }
  };

  function tooFast(chatId) {
    const recent = (hits.get(chatId) || []).filter((t) => now() - t < 60_000);
    const blocked = recent.length >= PER_MINUTE;
    if (!blocked) recent.push(now());
    hits.set(chatId, recent);
    return blocked;
  }

  function remember(chatId, history) {
    let trimmed = history.slice(-MAX_HISTORY_MESSAGES);
    const size = () => trimmed.reduce((n, m) => n + m.content.length, 0);
    while (trimmed.length > 2 && size() > MAX_HISTORY_CHARS) trimmed = trimmed.slice(2);
    histories.delete(chatId);
    histories.set(chatId, trimmed);
    if (histories.size > MAX_CHATS) histories.delete(histories.keys().next().value);
  }

  async function reply(message) {
    const chatId = message.chat.id;
    const userId = String(message.from?.id ?? '');
    const text = (message.text || '').trim();
    const command = text.startsWith('/') ? text.split(/[\s@]/)[0].toLowerCase() : '';

    if (command === '/id') return send(chatId, `আপনার আইডি: ${userId}`);
    if (allowedIds.length && !allowedIds.includes(userId)) {
      return send(chatId, 'দুঃখিত, এটি একটি ব্যক্তিগত বট।');
    }
    if (!text) return send(chatId, 'আমি এখন শুধু লেখা বুঝতে পারি। প্রশ্নটা লিখে পাঠান।');
    if (command === '/start') return send(chatId, `আসসালামু আলাইকুম! আমি আপনার AI সহকারী।\n\n${HELP}`);
    if (command === '/help') return send(chatId, HELP);
    if (command === '/reset') {
      histories.delete(chatId);
      return send(chatId, 'আগের কথা মুছে ফেলেছি। নতুন করে শুরু করুন।');
    }
    if (text.length > MAX_INPUT_CHARS) {
      return send(chatId, `মেসেজটা বেশি বড়। ${MAX_INPUT_CHARS} অক্ষরের মধ্যে ভাগ করে পাঠান।`);
    }
    if (tooFast(chatId)) return send(chatId, 'একটু ধীরে! এক মিনিট পরে আবার পাঠান।');

    await telegram('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
    const history = histories.get(chatId) || [];
    const question = { role: 'user', content: text };
    let answer;
    try {
      answer = await ask([
        { role: 'system', content: systemPrompt || DEFAULT_PROMPT },
        ...history,
        question,
      ]);
    } catch (err) {
      console.error('AI error:', err.message);
      const friendly = err.kind === 'rate_limit'
        ? 'এই মুহূর্তে ফ্রি লিমিট শেষ। কিছুক্ষণ পরে আবার চেষ্টা করুন।'
        : err.kind === 'auth'
          ? 'AI কী বা ব্যালেন্সে সমস্যা আছে। বটের মালিককে জানান।'
          : 'উত্তর আনতে পারিনি। আবার চেষ্টা করুন।';
      return send(chatId, friendly);
    }
    remember(chatId, [...history, question, { role: 'assistant', content: answer }]);
    return send(chatId, answer);
  }

  // ---------- Chat Automation (business_message) ----------

  const connectionInfo = (c) => ({
    id: c.id,
    ownerId: String(c.user.id),
    ownerChatId: c.user_chat_id,
    name: c.user.first_name || 'অ্যাকাউন্টের মালিক',
    canReply: c.is_enabled !== false && Boolean(c.rights ? c.rights.can_reply : c.can_reply),
  });

  // সার্ভার restart হলে তথ্যটা Telegram থেকে আবার আনা হয়
  function getConnection(id) {
    if (!connections.has(id)) {
      const request = telegram('getBusinessConnection', { business_connection_id: id })
        .then(connectionInfo);
      connections.set(id, request);
      request.catch(() => connections.delete(id));
    }
    return connections.get(id);
  }

  const paused = (key) => (pausedUntil.get(key) || 0) > now();

  async function replyAsAssistant(message, connection, key) {
    const text = (message.text || '').trim();
    // ছবি/স্টিকার, কমান্ড বা খুব বড় মেসেজে চুপ থাকা
    if (!text || text.startsWith('/') || text.length > MAX_INPUT_CHARS) return;
    if (paused(key) || tooFast(key)) return;

    const target = { business_connection_id: connection.id, chat_id: message.chat.id };
    await telegram('sendChatAction', { ...target, action: 'typing' }).catch(() => {});
    const history = histories.get(key) || [];
    const question = { role: 'user', content: text };
    let answer;
    try {
      answer = await ask([
        { role: 'system', content: ownerPrompt || businessPrompt(connection.name) },
        ...history,
        question,
      ]);
    } catch (err) {
      // মালিকের নামে কখনো error মেসেজ পাঠানো হয় না
      console.error('AI error (automation):', err.message);
      return;
    }
    if (paused(key)) return; // এর মধ্যে মালিক নিজে উত্তর দিয়েছেন
    remember(key, [...history, question, { role: 'assistant', content: answer }]);

    // প্রথম উত্তরে জানিয়ে দেওয়া যে এটা AI, মালিক নিজে নন
    const out = disclosed.has(key)
      ? answer
      : `🤖 ${connection.name}-এর AI সহকারীর অটো-রিপ্লাই:\n\n${answer}`;
    for (const part of splitMessage(out)) {
      await telegram('sendMessage', { ...target, text: part });
    }
    disclosed.add(key);
  }

  function enqueue(key, job) {
    // একই চ্যাটের মেসেজ একটার পর একটা উত্তর পায়
    const task = (queues.get(key) || Promise.resolve())
      .then(job)
      .catch((err) => console.error('Bot error:', err.message))
      .finally(() => {
        if (queues.get(key) === task) queues.delete(key);
      });
    queues.set(key, task);
    return task;
  }

  async function handleBusiness(message) {
    if (message.sender_business_bot) return; // বটের নিজের পাঠানো উত্তর
    if (message.chat?.type !== 'private' || message.chat.id === TELEGRAM_SERVICE_ID) return;

    const connection = await getConnection(message.business_connection_id);
    if (!ownerIds.includes(connection.ownerId)) {
      // অচেনা কেউ বটটা নিজের অ্যাকাউন্টে যুক্ত করলে সে যেন ব্যবহার করতে না পারে
      console.warn(`অটোমেশন বন্ধ: OWNER_ID-তে ${connection.ownerId} নেই।`);
      if (!notified.has(connection.id)) {
        notified.add(connection.id);
        await telegram('sendMessage', {
          chat_id: connection.ownerChatId,
          text: `অটোমেশন এখনো চালু নয়। এই বট আপনার হলে Render-এর Environment-এ OWNER_ID = ${connection.ownerId} বসান।`,
        });
      }
      return;
    }

    const key = `${connection.id}:${message.chat.id}`;
    if (String(message.from?.id) === connection.ownerId) {
      // মালিক নিজে লিখছেন (স্বয়ংক্রিয় away/greeting বাদে)
      if (!message.is_from_offline) pausedUntil.set(key, now() + OWNER_PAUSE_MS);
      return;
    }
    if (message.from?.is_bot) return;
    if (!connection.canReply) {
      console.warn('অটোমেশনে বটকে মেসেজের উত্তর দেওয়ার অনুমতি দেওয়া নেই।');
      return;
    }
    // অপেক্ষা করা হয় না, যাতে মালিকের মেসেজ সাথে সাথে ধরা যায়
    await enqueue(key, () => replyAsAssistant(message, connection, key));
  }

  return function handleUpdate(update) {
    const connection = update?.business_connection;
    if (connection) {
      connections.set(connection.id, Promise.resolve(connectionInfo(connection)));
      return Promise.resolve();
    }

    const message = update?.business_message || update?.message;
    // শুধু ব্যক্তিগত চ্যাট, যাতে গ্রুপে ফ্রি লিমিট শেষ না হয়
    if (!message || message.chat?.type !== 'private') return Promise.resolve();
    if (seen.has(update.update_id)) return Promise.resolve();
    seen.add(update.update_id);
    if (seen.size > 1000) seen.delete(seen.values().next().value);

    if (update.business_message) {
      return handleBusiness(message).catch((err) => console.error('Bot error:', err.message));
    }
    return enqueue(message.chat.id, () => reply(message));
  };
}
