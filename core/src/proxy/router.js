import { detectProvider, estimateTokens } from '../models/catalog.js';

export class UpstreamError extends Error {
  constructor(message, statusCode = 502) {
    super(message);
    this.name = 'UpstreamError';
    this.statusCode = statusCode;
  }
}

/**
 * TokenArmor Universal Protocol Router
 * Translates OpenAI-standard chat completion requests to OpenAI, Anthropic, Gemini, Ollama, or vLLM APIs.
 */
export async function forwardUpstream(payload, headers = {}) {
  const model = payload.model || 'gpt-4o-mini';
  const provider = detectProvider(model);

  const authHeader = headers['authorization'] || '';
  const incomingApiKey = authHeader.replace(/^Bearer\s+/i, '').trim();

  const openaiKey = process.env.OPENAI_API_KEY || incomingApiKey;
  const anthropicKey = process.env.ANTHROPIC_API_KEY || headers['x-api-key'] || incomingApiKey;
  const geminiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || incomingApiKey;

  if (provider === 'anthropic') {
    return await handleAnthropic(payload, anthropicKey, model);
  }

  if (provider === 'gemini') {
    return await handleGemini(payload, geminiKey, model);
  }

  if (provider === 'ollama') {
    return await handleOpenAICompatibleLocal(
      payload,
      model,
      process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434',
      /^ollama\//i,
      'Ollama',
    );
  }

  if (provider === 'vllm') {
    return await handleOpenAICompatibleLocal(
      payload,
      model,
      process.env.VLLM_BASE_URL || 'http://127.0.0.1:8000',
      /^vllm\//i,
      'vLLM',
    );
  }

  return await handleOpenAI(payload, openaiKey);
}

async function handleOpenAICompatibleLocal(payload, model, baseUrl, prefixRegex, label) {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const endpoint = `${normalizedBase}/v1/chat/completions`;
  const cleanModel = model.replace(prefixRegex, '');

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, model: cleanModel }),
      signal: AbortSignal.timeout(15_000),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new UpstreamError(`${label} upstream error (${response.status}): ${errorText}`, response.status);
    }

    return await response.json();
  } catch (err) {
    if (err instanceof UpstreamError) {
      throw err;
    }
    throw new UpstreamError(
      `Failed to connect to ${label} at ${normalizedBase}: ${err.message}`,
      502,
    );
  }
}

async function handleOpenAI(payload, apiKey) {
  if (!apiKey) {
    throw new UpstreamError(
      'Missing OpenAI API key. Set OPENAI_API_KEY or pass Authorization: Bearer <key>.',
      401,
    );
  }

  const base = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const endpoint = `${base}/chat/completions`;

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new UpstreamError(`OpenAI upstream error (${response.status}): ${errorText}`, response.status);
  }

  return await response.json();
}

async function handleAnthropic(payload, apiKey, model) {
  if (!apiKey) {
    throw new UpstreamError(
      'Missing Anthropic API key. Set ANTHROPIC_API_KEY or pass x-api-key header.',
      401,
    );
  }

  let systemPrompt = '';
  const anthropicMessages = [];

  for (const msg of payload.messages || []) {
    if (msg.role === 'system') {
      systemPrompt = msg.content;
    } else {
      anthropicMessages.push({
        role: msg.role === 'assistant' ? 'assistant' : 'user',
        content: msg.content,
      });
    }
  }

  const anthropicPayload = {
    model,
    messages: anthropicMessages,
    max_tokens: payload.max_tokens || 1024,
    temperature: payload.temperature ?? 0.7,
  };
  if (systemPrompt) {
    anthropicPayload.system = systemPrompt;
  }

  const base = (process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '');
  const response = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(anthropicPayload),
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new UpstreamError(`Anthropic upstream error (${response.status}): ${errorText}`, response.status);
  }

  const data = await response.json();
  const content = data.content?.[0]?.text || '';
  const promptTokens = data.usage?.input_tokens || estimateTokens(payload.messages);
  const completionTokens = data.usage?.output_tokens || estimateTokens(content);

  return {
    id: 'chatcmpl-' + (data.id || 'anthropic'),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content },
        finish_reason: data.stop_reason === 'end_turn' ? 'stop' : data.stop_reason || 'stop',
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}

async function handleGemini(payload, apiKey, model) {
  if (!apiKey) {
    throw new UpstreamError(
      'Missing Gemini API key. Set GEMINI_API_KEY or pass Authorization: Bearer <key>.',
      401,
    );
  }

  const geminiModel = model.startsWith('gemini-') ? model : 'gemini-1.5-flash';
  const base = (process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
  const endpoint = `${base}/v1beta/models/${geminiModel}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const contents = (payload.messages || []).map((msg) => ({
    role: msg.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content) }],
  }));

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents,
      generationConfig: {
        temperature: payload.temperature ?? 0.7,
        maxOutputTokens: payload.max_tokens || 1024,
      },
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new UpstreamError(`Gemini upstream error (${response.status}): ${errorText}`, response.status);
  }

  const data = await response.json();
  const content = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
  const promptTokens = data.usageMetadata?.promptTokenCount || estimateTokens(payload.messages);
  const completionTokens = data.usageMetadata?.candidatesTokenCount || estimateTokens(content);

  return {
    id: 'chatcmpl-gemini-' + Date.now(),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content },
        finish_reason: 'stop',
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}
