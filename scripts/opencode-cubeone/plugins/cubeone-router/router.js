import { createHash } from 'node:crypto';

const SESSION = /^ses_[A-Za-z0-9_-]{1,121}$/;
const SUBJECT = /^[A-Za-z0-9][A-Za-z0-9_-]{21,79}$/;
const FIELDS = new Set([
  'model', 'messages', 'stream', 'stream_options', 'n', 'max_tokens', 'max_completion_tokens',
  'temperature', 'top_p', 'top_k', 'frequency_penalty', 'presence_penalty', 'seed', 'stop',
  'tools', 'tool_choice', 'parallel_tool_calls', 'response_format', 'reasoning',
  'reasoning_effort', 'user', 'usage',
]);
const FINISH_REASONS = new Set(['stop', 'end', 'length', 'tool_calls']);
const MAX_TOOLS = 100;
// The router knows the auto model and one default model per subagent; the orchestrator uses the auto model.
export const MODELS = new Set(['cubeone/auto-eu', ...['architect', 'developer', 'explore', 'general', 'quick',
  'researcher', 'reviewer'].map((role) => `cubeone/${role}`)]);
const REASONING_EFFORT = 'low';
export const CONTEXT_LIMIT_HEADER = 'x-cubeone-context-limit';
export const CONTEXT_LIMIT_DEFAULT = 200000;
const NEW_TURN_HEADER = 'x-cubeone-new-turn';

/**
 * Turn the router context window header into a safe limit.
 *
 * A missing or invalid value (non-numeric, zero, negative, fractional) falls back to the default.
 * Valid values are used as sent by the router.
 *
 * @param {string|null|undefined} value - Raw header value.
 * @returns {number} Context limit in tokens, a positive integer.
 * @author Marvin Fenßel
 * @created 07.12.2026
 * @changelog 07.12.2026 - Initial implementation.
 */
export function parseContextLimit(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!/^[1-9][0-9]{0,14}$/.test(text)) return CONTEXT_LIMIT_DEFAULT;
  return Number(text);
}
const fail = () => { throw new Error('Router operation unavailable'); };
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// The router answers 422 when history carries reasoning_text or reasoning_opaque.
const cleanMessage = (message) => {
  if (!isRecord(message) || !('reasoning_text' in message || 'reasoning_opaque' in message)) {
    return message;
  }
  const { reasoning_text: readable, reasoning_opaque: opaque, ...rest } = message;
  if (typeof readable === 'string' && readable && rest.reasoning_content === undefined) {
    rest.reasoning_content = readable;
  }
  return rest;
};
const optional = (value, predicate) => value === undefined || value === null || predicate(value);
const keysAllowed = (value, keys) => Object.keys(value).every((key) => keys.includes(key));
const nonnegativeInteger = (value) => Number.isSafeInteger(value) && value >= 0;
const text = (value) => typeof value === 'string';
const nonnegativeNumber = (value) => typeof value === 'number'
  && Number.isFinite(value) && value >= 0;

const validateReasoningDetails = (details) => {
  if (details === undefined || details === null) return;
  if (!Array.isArray(details)) fail();
  for (const detail of details) {
    if (!isRecord(detail) || !keysAllowed(detail,
      ['type', 'text', 'summary', 'data', 'encrypted', 'id', 'format', 'index', 'signature'])) fail();
    if (!optional(detail.id, text) || !optional(detail.signature, text)
      || (detail.format !== undefined && !text(detail.format))
      || (detail.index !== undefined && !nonnegativeInteger(detail.index))) fail();
    const fields = {
      'reasoning.text': ['text', false], 'reasoning.summary': ['summary', false],
      'reasoning.encrypted': ['data', true], summary: ['summary', true],
      encrypted: ['encrypted', true],
    };
    const spec = Object.hasOwn(fields, detail.type) ? fields[detail.type] : undefined;
    if (!spec || (spec[1] ? !text(detail[spec[0]])
      : (detail[spec[0]] !== undefined && !text(detail[spec[0]])))) fail();
    if (['summary', 'encrypted'].includes(detail.type)
      && !keysAllowed(detail, ['type', spec[0], 'index'])) fail();
    for (const key of ['text', 'summary', 'data', 'encrypted']) {
      if (key !== spec[0] && detail[key] !== undefined) fail();
    }
  }
};

const validateUsage = (usage) => {
  if (usage === undefined || usage === null) return;
  const counts = ['prompt_tokens', 'completion_tokens', 'total_tokens', 'cached_tokens',
    'prompt_cache_hit_tokens', 'cache_read_input_tokens', 'cache_created_input_tokens',
    'reasoning_tokens'];
  const details = {
    prompt_tokens_details: ['cached_tokens', 'cache_write_tokens'],
    completion_tokens_details: ['reasoning_tokens', 'accepted_prediction_tokens', 'rejected_prediction_tokens',
      'image_tokens', 'audio_tokens'],
  };
  // OpenRouter adds is_byok and cost_details to the usage of the final chunk.
  if (!isRecord(usage) || !keysAllowed(usage, [...counts, ...Object.keys(details), 'cost', 'is_byok',
    'cost_details'])) fail();
  if (counts.some((key) => !optional(usage[key], nonnegativeInteger))
    || !optional(usage.cost, nonnegativeNumber)
    || !optional(usage.is_byok, (value) => typeof value === 'boolean')) fail();
  if (usage.cost_details !== undefined && usage.cost_details !== null) {
    if (!isRecord(usage.cost_details) || !keysAllowed(usage.cost_details, ['upstream_inference_cost',
      'upstream_inference_prompt_cost', 'upstream_inference_completions_cost'])
      || Object.values(usage.cost_details).some((cost) => !optional(cost, nonnegativeNumber))) fail();
  }
  for (const [key, allowed] of Object.entries(details)) {
    const value = usage[key];
    if (value === undefined || value === null) continue;
    if (!isRecord(value)) fail();
    if (key !== 'prompt_tokens_details' && !keysAllowed(value, allowed)) fail();
    if (Object.entries(value).some(([field, count]) => (
      ['__proto__', 'prototype', 'constructor'].includes(field)
      || !optional(count, nonnegativeInteger)
    ))) fail();
  }
};

// Only the common OpenAI Chat subset is accepted; unknown extensions fail closed.
const validateChunk = (previous, value) => {
  const rootKeys = ['id', 'object', 'created', 'model', 'system_fingerprint', 'service_tier',
    'provider', 'choices', 'usage', 'error'];
  if (!isRecord(value) || !keysAllowed(value, rootKeys)
    || (value.error !== undefined && value.error !== null)) fail();
  for (const key of ['id', 'object', 'model', 'system_fingerprint', 'service_tier', 'provider']) {
    if (!optional(value[key], text)) fail();
  }
  if (!optional(value.created, nonnegativeInteger)) fail();
  validateUsage(value.usage);
  const choices = value.choices ?? (isRecord(value.usage) ? [] : undefined);
  if (!Array.isArray(choices) || choices.length > 1) fail();
  const state = { ...previous, tools: new Map(previous.tools) };
  if (!choices.length) return { state };
  const [choice] = choices;
  if (state.finished) {
    // Some providers repeat the final choice once, typically together with usage.
    const delta = choice?.delta ?? {};
    if (!isRecord(choice) || !keysAllowed(choice, ['index', 'delta', 'finish_reason',
      'native_finish_reason', 'usage', 'logprobs']) || state.repeated
      || (choice.index !== undefined && choice.index !== 0)
      || choice.finish_reason !== state.reason || choice.logprobs != null
      || !optional(choice.native_finish_reason, text)
      || !isRecord(delta) || !keysAllowed(delta, ['role', 'content'])
      || !optional(delta.role, (role) => role === 'assistant')
      || !optional(delta.content, (content) => content === '')) fail();
    validateUsage(choice.usage);
    return { state: { ...state, repeated: true } };
  }
  if (!isRecord(choice) || !keysAllowed(choice, ['index', 'delta', 'finish_reason',
    'native_finish_reason', 'usage', 'logprobs'])
    || (choice.index !== undefined && choice.index !== 0)
    || !optional(choice.native_finish_reason, text) || choice.logprobs != null) fail();
  validateUsage(choice.usage);
  const delta = choice.delta ?? {};
  if (!isRecord(delta) || !keysAllowed(delta, ['role', 'content', 'refusal', 'reasoning',
    'reasoning_content', 'reasoning_text', 'reasoning_details', 'reasoning_opaque',
    'tool_calls'])) fail();
  if (!optional(delta.role, (role) => role === 'assistant')) fail();
  validateReasoningDetails(delta.reasoning_details);
  for (const key of ['content', 'refusal', 'reasoning', 'reasoning_content', 'reasoning_text',
    'reasoning_opaque']) {
    if (!optional(delta[key], text)) fail();
  }
  if (delta.tool_calls !== undefined && delta.tool_calls !== null) {
    if (!Array.isArray(delta.tool_calls)) fail();
    for (const item of delta.tool_calls) {
      if (!isRecord(item) || !keysAllowed(item, ['index', 'id', 'type', 'function', 'extra_content'])
        || !Number.isSafeInteger(item.index) || item.index < 0 || item.index > 127
        || !optional(item.id, text) || !optional(item.type, (type) => type === 'function')) fail();
      const fn = item.function ?? {};
      if (!isRecord(fn) || !keysAllowed(fn, ['name', 'arguments'])
        || !optional(fn.name, text) || !optional(fn.arguments, text)) fail();
      const extra = item.extra_content;
      if (extra != null && (!isRecord(extra) || !keysAllowed(extra, ['google'])
        || !isRecord(extra.google) || !keysAllowed(extra.google, ['thought_signature'])
        || !text(extra.google.thought_signature))) fail();
      const current = state.tools.get(item.index);
      if (current && ((item.id && current.id && current.id !== item.id)
        || (fn.name && current.name && current.name !== fn.name))) fail();
      const signature = extra?.google.thought_signature;
      if (current?.signature !== undefined && signature !== undefined
        && current.signature !== signature) fail();
      // Native tool accumulation may discard metadata on an empty later delta.
      if (signature !== undefined && current?.id && current?.name
        && current.signature === undefined && !fn.arguments) fail();
      const tool = { id: current?.id || item.id, name: current?.name || fn.name,
        signature: current?.signature ?? signature,
        arguments: `${current?.arguments ?? ''}${fn.arguments ?? ''}` };
      state.tools.set(item.index, tool);
    }
  }
  const reason = choice.finish_reason;
  if (reason !== undefined && reason !== null) {
    if (!FINISH_REASONS.has(reason)) fail();
    if ((reason === 'tool_calls') !== (state.tools.size > 0)) fail();
    const ids = new Set();
    for (const tool of state.tools.values()) {
      if (!tool.id || !tool.name || ids.has(tool.id)) fail();
      ids.add(tool.id);
      if (!isRecord(JSON.parse(tool.arguments))) fail();
    }
    state.finished = true;
    state.reason = reason;
  }
  return { state };
};

/**
 * Create the router boundary with injected network and credential suppliers.
 *
 * @param {Object} options - Router origin, fetch and credential suppliers.
 * @returns {Object} Request, response and pin operations.
 * @author Marvin Fenßel
 * @created 04.12.2026
 * @changelog 04.12.2026 - Stream text and validate a conservative completion subset.
 */
export function createRouter({ baseURL, fetch, token, subject, streamIdleTimeout = 150000 }) {
  let base;
  try {
    base = new URL(baseURL);
    if (typeof baseURL !== 'string' || /[\s\\]/.test(baseURL)
      || !['https:', 'http:'].includes(base.protocol) || base.username || base.password
      || base.pathname !== '/' || base.search || base.hash
      || (base.protocol === 'http:' && !/^http:\/\/127\.0\.0\.1(?::[0-9]+)?\/?$/.test(baseURL))
      || base.hostname === 'openrouter.ai' || base.hostname.endsWith('.openrouter.ai')
      || typeof fetch !== 'function' || typeof token !== 'function'
      || typeof subject !== 'function' || !Number.isSafeInteger(streamIdleTimeout)
      || streamIdleTimeout < 1) fail();
  } catch { fail(); }
  const origin = base.origin;
  const chatURL = `${origin}/v1/chat/completions`;
  const conversation = (sessionID, kind = 'primary') => {
    if (typeof sessionID !== 'string' || !SESSION.test(sessionID)) fail();
    if (!['primary', 'compaction', 'generate', 'title'].includes(kind)) fail();
    if (kind !== 'title') return sessionID;
    if (sessionID.length <= 122) return `title_${sessionID}`;
    return `title_${createHash('sha256').update(sessionID).digest('hex')}`;
  };
  const credentials = async () => {
    const secret = token();
    const principal = await subject();
    if (typeof secret !== 'string' || !secret || /[^\x21-\x7e]/.test(secret)
      || typeof principal !== 'string' || !SUBJECT.test(principal)) fail();
    return { authorization: `Bearer ${secret}`, 'x-cubeone-subject': principal };
  };

  async function prepare(id, request, kind = 'primary', options = {}) {
    const name = conversation(id, kind);
    if (!(request instanceof Request) || request.url !== chatURL || request.method !== 'POST') fail();
    let input;
    try { input = await request.clone().json(); } catch { fail(); }
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || !MODELS.has(input.model) || !Array.isArray(input.messages)
      || input.stream !== true) fail();
    const output = Object.fromEntries(Object.entries(input).filter(([key]) => FIELDS.has(key)));
    if (output.n !== undefined && output.n !== 1) fail();
    if (output.max_tokens !== undefined && output.max_completion_tokens !== undefined) fail();
    for (const field of ['max_tokens', 'max_completion_tokens']) {
      if (output[field] !== undefined) {
        if (!Number.isInteger(output[field]) || output[field] < 1) fail();
        output[field] = Math.min(65536, output[field]);
      }
    }
    if (output.stream_options !== undefined) {
      if (!output.stream_options || typeof output.stream_options.include_usage !== 'boolean') fail();
      output.stream_options = { include_usage: output.stream_options.include_usage };
    }
    if (output.tools !== undefined) {
      if (!Array.isArray(output.tools)) fail();
      if (output.tools.length > MAX_TOOLS) {
        throw Object.assign(new Error(`Router supports at most ${MAX_TOOLS} tools, `
          + `this request has ${output.tools.length}. Disable MCP servers or tools.`), { expose: true });
      }
      // The router rejects tool schemas that carry a JSON Schema dialect marker.
      output.tools = output.tools.map((tool) => {
        const parameters = tool?.function?.parameters;
        if (!parameters || typeof parameters !== 'object' || !('$schema' in parameters)) return tool;
        const { $schema, ...rest } = parameters;
        return { ...tool, function: { ...tool.function, parameters: rest } };
      });
    }
    if (output.response_format !== undefined
      && !['text', 'json_object'].includes(output.response_format?.type)) fail();
    if (output.reasoning !== undefined && output.reasoning_effort !== undefined) fail();
    // Only this effort makes the router stream readable thinking; every variant maps to it.
    delete output.reasoning;
    output.reasoning_effort = REASONING_EFFORT;
    output.messages = output.messages.map(cleanMessage);
    if (output.usage !== undefined) {
      if (!output.usage || typeof output.usage.include !== 'boolean') fail();
      output.usage = { include: output.usage.include };
    }
    const headers = new Headers(request.headers);
    const existing = headers.get('x-cubeone-conversation');
    if (existing !== null && existing !== name) fail();
    const auth = await credentials();
    headers.set('authorization', auth.authorization);
    headers.set('x-cubeone-subject', auth['x-cubeone-subject']);
    headers.set('x-cubeone-conversation', name);
    if (kind === 'primary' && options.newTurn === true) {
      headers.set(NEW_TURN_HEADER, 'true');
    } else {
      headers.delete(NEW_TURN_HEADER);
    }
    headers.delete('content-length');
    return new Request(request.url, { method: 'POST', headers, body: JSON.stringify(output),
      signal: request.signal, redirect: 'error' });
  }

  async function getPin(id) {
    const name = conversation(id);
    const url = `${origin}/v1/conversations/${name}/pin`;
    try {
      const result = await fetch(url, { method: 'GET', headers: await credentials(),
        redirect: 'error', signal: AbortSignal.timeout(10000) });
      if (!result || !result.ok || result.redirected || (result.url && result.url !== url)) fail();
      if (!result.body) fail();
      const reader = result.body.getReader();
      const chunks = [];
      let size = 0;
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > 16384) fail();
          chunks.push(part.value);
        }
      } finally { await reader.cancel().catch(() => {}); }
      const content = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { content.set(chunk, offset); offset += chunk.byteLength; }
      const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(content));
      if (!value || typeof value !== 'object' || Array.isArray(value) || !('pin' in value)) fail();
      if (value.pin === null) return null;
      if (!value.pin || typeof value.pin.model !== 'string' || !value.pin.model
        || value.pin.model.length > 256 || /[\x00-\x1f\x7f]/.test(value.pin.model)
        || typeof value.pin.tag !== 'string' || !value.pin.tag || value.pin.tag.length > 4096
        || /[\x00-\x1f\x7f]/.test(value.pin.tag)) fail();
      return { model: value.pin.model, tag: value.pin.tag };
    } catch { fail(); }
  }

  function wrap(id, response, onComplete, onFailure = () => {}) {
    conversation(id);
    if (!(response instanceof Response)) fail();
    if (response.url && response.url !== chatURL) fail();
    if (response.status !== 200) {
      const headers = new Headers({ 'content-type': 'application/json' });
      const retryAfter = response.headers.get('retry-after');
      const retryMillis = response.headers.get('retry-after-ms');
      if (retryAfter && (/^\d{1,9}(?:\.\d{1,3})?$/.test(retryAfter)
        || (/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(retryAfter)
          && Number.isFinite(Date.parse(retryAfter))))) headers.set('retry-after', retryAfter);
      if (retryMillis && /^\d{1,9}$/.test(retryMillis)) headers.set('retry-after-ms', retryMillis);
      if (response.status === 503) headers.set('x-should-retry', 'false');
      if (response.body) void response.body.cancel().catch(() => {});
      const body = [204, 205, 304].includes(response.status) ? null
        : `{"error":{"message":"Router request failed (HTTP ${response.status})"}}`;
      return new Response(body, { status: response.status, headers });
    }
    if (!response.body || !response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream')) fail();
    const reader = response.body.getReader();
    let cancelled = false;
    const readChunk = async () => {
      let timer;
      try {
        return await Promise.race([
          reader.read(),
          new Promise((resolve, reject) => {
            timer = setTimeout(() => reject(new Error('Router stream stalled')), streamIdleTimeout);
          }),
        ]);
      } finally { clearTimeout(timer); }
    };
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const encoder = new TextEncoder();
    let size = 0;
    let input = '';
    let offset = 0;
    let line = '';
    let skipLF = false;
    let eventName = '';
    let data = [];
    let state = { finished: false, tools: new Map() };
    let holding = false;
    let done = false;
    let notified = false;
    const held = [];
    const notify = (callback) => {
      if (notified) return;
      notified = true;
      void Promise.resolve().then(callback).catch(() => {});
    };
    const dispatch = () => {
      const payload = data.join('\n');
      const name = eventName;
      data = [];
      eventName = '';
      if (name === 'error' || (name && name !== 'message')) fail();
      if (!payload) return undefined;
      if (payload === '[DONE]') {
        if (!state.finished) fail();
        done = true;
        held.push('data: [DONE]\n\n');
        return undefined;
      }
      const value = JSON.parse(payload);
      const result = validateChunk(state, value);
      state = result.state;
      const choice = value.choices?.[0];
      if (choice?.delta?.tool_calls?.length || choice?.finish_reason != null) holding = true;
      const output = `data: ${JSON.stringify(value)}\n\n`;
      if (!holding) return output;
      held.push(output);
      return undefined;
    };
    const consumeLine = () => {
      let output;
      if (!line) {
        output = dispatch();
      } else if (!line.startsWith(':')) {
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'data') data.push(value);
        if (field === 'event') eventName = value;
      }
      line = '';
      return output;
    };
    const body = new ReadableStream({
      async pull(controller) {
        try {
          while (!cancelled) {
            while (offset < input.length) {
              const char = input[offset];
              offset += 1;
              if (done) {
                if (!/^[\r\n\t ]$/.test(char)) fail();
                skipLF = false;
              } else if (char === '\n' && skipLF) {
                skipLF = false;
              } else if (char === '\r' || char === '\n') {
                const output = consumeLine();
                skipLF = char === '\r';
                if (output !== undefined) {
                  controller.enqueue(encoder.encode(output));
                  return;
                }
              } else {
                skipLF = false;
                line += char;
              }
            }
            input = '';
            offset = 0;
            if (done) {
              decoder.decode();
              controller.enqueue(encoder.encode(held.join('')));
              controller.close();
              void reader.cancel().catch(() => {});
              notify(onComplete);
              return;
            }
            const next = await readChunk();
            if (cancelled) return;
            if (next.done) {
              if (!done) fail();
              skipLF = false;
              continue;
            }
            size += next.value.byteLength;
            if (size > 16 * 1024 * 1024) fail();
            input = decoder.decode(next.value, { stream: true });
          }
        } catch {
          if (!cancelled) {
            controller.error(new Error('Router stream incomplete'));
            notify(onFailure);
          }
          void reader.cancel().catch(() => {});
        }
      },
      async cancel(reason) {
        cancelled = true;
        notify(onFailure);
        await reader.cancel(reason);
      },
    });
    return new Response(body, { status: 200, statusText: 'OK', headers: {
      'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no',
    } });
  }
  return { prepare, getPin, wrap };
}
