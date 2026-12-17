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

export function createBot({ telegram, ask, systemPrompt, allowedIds = [], now = Date.now }) {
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

  return function handleUpdate(update) {
    const message = update?.message;
    // শুধু ব্যক্তিগত চ্যাট, যাতে গ্রুপে ফ্রি লিমিট শেষ না হয়
    if (!message || message.chat?.type !== 'private') return Promise.resolve();
    if (seen.has(update.update_id)) return Promise.resolve();
    seen.add(update.update_id);
    if (seen.size > 1000) seen.delete(seen.values().next().value);

    const chatId = message.chat.id;
    // একই চ্যাটের মেসেজ একটার পর একটা উত্তর পায়
    const task = (queues.get(chatId) || Promise.resolve())
      .then(() => reply(message))
      .catch((err) => console.error('Bot error:', err.message))
      .finally(() => {
        if (queues.get(chatId) === task) queues.delete(chatId);
      });
    queues.set(chatId, task);
    return task;
  };
}
