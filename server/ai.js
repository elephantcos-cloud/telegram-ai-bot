// AI API কল। দুটো আলাদা কোম্পানির কী দেওয়া যায়:
// একটার লিমিট শেষ হলে অন্যটায় যায়, সেটা শেষ হলে আবার আগেরটায় ফেরে।

// প্রতিটা কোম্পানির একটার বেশি মডেল আছে, একটার লিমিট শেষ হলে পরেরটা ব্যবহার হয়
const PROVIDERS = {
  groq: {
    baseUrl: 'https://api.groq.com/openai/v1',
    models: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'],
  },
  gemini: {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    models: ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'],
  },
  xai: {
    baseUrl: 'https://api.x.ai/v1',
    models: ['grok-4.3'],
  },
};

export class AIError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind; // 'rate_limit' | 'auth' | 'other'
  }
}

function detect(key) {
  if (key.startsWith('gsk_')) return 'groq';
  if (key.startsWith('xai-')) return 'xai';
  if (key.startsWith('AIza') || key.startsWith('AQ.')) return 'gemini';
  return null;
}

function makeProvider(label, rawKey, rawModels, baseUrl) {
  const key = (rawKey || '').trim();
  const name = detect(key);
  if (!name) {
    throw new Error(`${label} নেই বা ভুল। Groq (gsk_), Gemini (AIza / AQ.) অথবা Grok (xai-) কী দিন।`);
  }
  const custom = (rawModels || '').split(',').map((m) => m.trim()).filter(Boolean);
  return {
    name,
    key,
    baseUrl: baseUrl || PROVIDERS[name].baseUrl,
    models: custom.length ? custom : PROVIDERS[name].models,
  };
}

export function resolveProviders(env, warn = console.warn) {
  const first = makeProvider('AI_API_KEY', env.AI_API_KEY, env.AI_MODEL, env.AI_BASE_URL);
  if (!(env.AI_API_KEY_2 || '').trim()) return [first];

  const second = makeProvider('AI_API_KEY_2', env.AI_API_KEY_2, env.AI_MODEL_2, env.AI_BASE_URL_2);
  if (second.name === first.name) {
    // লিমিট অ্যাকাউন্ট ভিত্তিক, আর লিমিট এড়াতে একাধিক অ্যাকাউন্ট খোলা নিয়মবিরুদ্ধ
    warn(`AI_API_KEY_2 বাদ দেওয়া হলো: দুটোই ${first.name}। দ্বিতীয় কী অন্য কোম্পানির দিন।`);
    return [first];
  }
  return [first, second];
}

// কিছু মডেল ভেতরের চিন্তা <think> ট্যাগে পাঠায়, সেটা বাদ দেওয়া হয়
export function cleanReply(text) {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(/<think>[\s\S]*$/, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .trim();
}

// Gemini-র নিজস্ব API (নতুন AQ. কী এখানে ঠিকভাবে চলে)
function geminiRequest(provider, model, messages) {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
  const body = {
    contents: messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
  };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  if (model.startsWith('gemini-3')) body.generationConfig = { thinkingConfig: { thinkingLevel: 'low' } };
  return {
    url: `${provider.baseUrl}/models/${model}:generateContent`,
    headers: { 'x-goog-api-key': provider.key },
    body,
    read: (data) => data?.candidates?.[0]?.content?.parts
      ?.filter((p) => !p.thought)
      .map((p) => p.text || '')
      .join(''),
  };
}

// Groq ও Grok
function openaiRequest(provider, model, messages) {
  const body = { model, messages, max_completion_tokens: 2000 };
  if (/gpt-oss|grok-4\.3/.test(model)) body.reasoning_effort = 'low';
  return {
    url: `${provider.baseUrl}/chat/completions`,
    headers: { authorization: `Bearer ${provider.key}` },
    body,
    read: (data) => data?.choices?.[0]?.message?.content,
  };
}

export function createAI(providers, { fetchImpl = fetch, log = console.log } = {}) {
  let active = 0; // এখন কোন কী চলছে

  async function askModel(provider, model, messages) {
    const build = provider.name === 'gemini' ? geminiRequest : openaiRequest;
    const { url, headers, body, read } = build(provider, model, messages);

    let res;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(45_000),
      });
    } catch (err) {
      throw new AIError('other', `${model}: সংযোগ ব্যর্থ (${err.name})`);
    }

    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 300);
      const badKey = res.status === 401 || res.status === 403
        || (res.status === 400 && /API_KEY_INVALID|API key not valid/i.test(detail));
      const kind = res.status === 429 ? 'rate_limit' : badKey ? 'auth' : 'other';
      throw new AIError(kind, `${model}: HTTP ${res.status} ${detail}`);
    }

    const reply = cleanReply(read(await res.json()));
    if (!reply) throw new AIError('other', `${model}: খালি উত্তর`);
    return reply;
  }

  return async function ask(messages) {
    const errors = [];
    const start = active;
    for (let step = 0; step < providers.length; step += 1) {
      const index = (start + step) % providers.length;
      const provider = providers[index];
      for (const model of provider.models) {
        try {
          const reply = await askModel(provider, model, messages);
          if (index !== start) {
            active = index;
            log(`AI সুইচ: ${providers[start].name} -> ${provider.name}`);
          }
          return reply;
        } catch (err) {
          errors.push(err);
          if (err.kind === 'auth') break; // ভুল কী হলে ওই কোম্পানির অন্য মডেলেও হবে না
        }
      }
    }
    const main = errors.find((e) => e.kind === 'rate_limit')
      || errors.find((e) => e.kind === 'auth')
      || errors.at(-1);
    throw new AIError(main.kind || 'other', errors.map((e) => e.message).join(' | '));
  };
}
