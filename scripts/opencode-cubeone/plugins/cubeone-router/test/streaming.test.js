import test from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../router.js';

const sessionID = 'ses_streaming';
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const tick = () => new Promise((resolve) => setImmediate(resolve));
const frame = (value) => `data: ${JSON.stringify(value)}\n\n`;
const textFrame = (text) => frame({ choices: [{ index: 0, delta: { content: text } }] });
const toolFrame = frame({ choices: [{ index: 0, delta: { tool_calls: [{
  index: 0, id: 'call_1', type: 'function', function: { name: 'sample', arguments: '{}' },
}] } }] });
const finish = frame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
const done = 'data: [DONE]\n\n';

const fixture = () => {
  let source;
  const stream = new ReadableStream({ start(controller) { source = controller; } });
  const router = createRouter({ baseURL: 'https://router.example', fetch: async () => {},
    token: () => 'fake-key', subject: async () => 'synthetic_principal_123456789' });
  let completed = 0;
  let failed = 0;
  const response = router.wrap(sessionID, new Response(stream, {
    headers: { 'content-type': 'text/event-stream' },
  }), () => { completed += 1; }, () => { failed += 1; });
  return { source, response, counts: () => ({ completed, failed }) };
};

test('safe text arrives before DONE while tool and finish stay held until completion', async () => {
  const env = fixture();
  const reader = env.response.body.getReader();
  const first = reader.read();
  env.source.enqueue(encoder.encode(textFrame('synthetic text')));
  const early = await Promise.race([first, tick().then(() => null)]);
  if (!early) {
    await reader.cancel();
    assert.fail('text was not emitted before DONE');
  }
  assert.match(decoder.decode(early.value), /synthetic text/);
  env.source.enqueue(encoder.encode(`${toolFrame}${finish}`));
  const pending = reader.read();
  assert.equal(await Promise.race([pending.then(() => true), tick().then(() => false)]), false);
  assert.deepEqual(env.counts(), { completed: 0, failed: 0 });
  env.source.enqueue(encoder.encode(done));
  const held = await pending;
  assert.match(decoder.decode(held.value), /tool_calls/);
  assert.equal((await reader.read()).done, true);
  await tick();
  assert.deepEqual(env.counts(), { completed: 1, failed: 0 });
});

test('multi-line SSE JSON is reconstructed into one safe text event', async () => {
  const env = fixture();
  const reader = env.response.body.getReader();
  const pending = reader.read();
  env.source.enqueue(encoder.encode('data: {"choices":[\ndata: {"delta":{"content":"hi"}}]}\n\n'));
  const first = decoder.decode((await pending).value);
  assert.deepEqual(JSON.parse(first.slice(6).trim()), { choices: [{ delta: { content: 'hi' } }] });
  await reader.cancel();
});

test('reasoning streams before a tool and all later frames retain their order', async () => {
  const env = fixture();
  const reader = env.response.body.getReader();
  const mixed = frame({ choices: [{ index: 0, delta: { content: 'mixed', tool_calls: [{
    index: 0, id: 'call_1', type: 'function', function: { name: 'sample', arguments: '{}' },
  }] } }] });
  env.source.enqueue(encoder.encode(frame({ choices: [{ index: 0, delta: {
    reasoning_content: 'thinking',
  } }] })));
  assert.match(decoder.decode((await reader.read()).value), /thinking/);
  env.source.enqueue(encoder.encode(`${mixed}${textFrame('after tool')}${finish}`));
  const pending = reader.read();
  const early = await Promise.race([pending.then(() => true), tick().then(() => false)]);
  if (early) {
    await reader.cancel();
    assert.fail('a mixed tool frame was emitted before DONE');
  }
  env.source.enqueue(encoder.encode(done));
  const result = decoder.decode((await pending).value);
  assert.ok(result.indexOf('mixed') < result.indexOf('after tool'));
  assert.ok(result.indexOf('tool_calls') < result.indexOf('after tool'));
  assert.ok(result.indexOf('after tool') < result.indexOf('finish_reason'));
  assert.equal((await reader.read()).done, true);
});

test('CR-only and fragmented CRLF DONE terminate without upstream EOF', async () => {
  for (const ending of ['\r', '\r\n']) {
    const env = fixture();
    const reader = env.response.body.getReader();
    const pending = reader.read();
    const input = `${toolFrame}${finish}${done}`.replaceAll('\n', ending);
    for (const byte of encoder.encode(input)) env.source.enqueue(Uint8Array.of(byte));
    const result = await Promise.race([pending, tick().then(() => null)]);
    if (!result) {
      await reader.cancel();
      assert.fail('a complete DONE event waited for more upstream bytes');
    }
    assert.match(decoder.decode(result.value), /\[DONE\]/);
    assert.equal((await reader.read()).done, true);
    await tick();
    assert.deepEqual(env.counts(), { completed: 1, failed: 0 });
  }
});

test('an empty tool call array does not delay following text', async () => {
  const env = fixture();
  const reader = env.response.body.getReader();
  const pending = reader.read();
  env.source.enqueue(encoder.encode(frame({ choices: [{ delta: { tool_calls: [] } }] })));
  const first = await Promise.race([pending, tick().then(() => null)]);
  if (!first) {
    await reader.cancel();
    assert.fail('an empty tool array held the stream');
  }
  assert.match(decoder.decode(first.value), /tool_calls/);
  env.source.enqueue(encoder.encode(textFrame('visible')));
  assert.match(decoder.decode((await reader.read()).value), /visible/);
  await reader.cancel();
});

test('opaque reasoning and usage-only events preserve native-compatible fields', async () => {
  const env = fixture();
  const reader = env.response.body.getReader();
  const opaque = frame({ choices: [{ delta: { reasoning_opaque: 'opaque-synthetic' } }] });
  const usage = frame({ usage: { prompt_tokens: 10, prompt_tokens_details: {
    cached_tokens: 2, audio_tokens: 3, image_tokens: 1, text_tokens: 4,
  } } });
  env.source.enqueue(encoder.encode(opaque));
  assert.equal(decoder.decode((await reader.read()).value), opaque);
  env.source.enqueue(encoder.encode(`${toolFrame}${textFrame('later')}${finish}${usage}${done}`));
  const output = decoder.decode((await reader.read()).value);
  assert.ok(output.indexOf('tool_calls') < output.indexOf('later'));
  assert.ok(output.indexOf('later') < output.indexOf('finish_reason'));
  assert.ok(output.indexOf('finish_reason') < output.indexOf('audio_tokens'));
  assert.match(output, /"image_tokens":1/);
  assert.equal((await reader.read()).done, true);
});

test('usage with absent or null choices remains in order around text', async () => {
  const env = fixture();
  const reader = env.response.body.getReader();
  const usage = frame({ usage: { prompt_tokens_details: { audio_tokens: 2 } } });
  env.source.enqueue(encoder.encode(`${usage}${textFrame('before tool')}`));
  assert.equal(decoder.decode((await reader.read()).value), usage);
  assert.match(decoder.decode((await reader.read()).value), /before tool/);
  const laterUsage = frame({ choices: null, usage: { total_tokens: 3 } });
  env.source.enqueue(encoder.encode(`${toolFrame}${laterUsage}${finish}${done}`));
  const output = decoder.decode((await reader.read()).value);
  assert.ok(output.indexOf('tool_calls') < output.indexOf('total_tokens'));
  assert.ok(output.indexOf('total_tokens') < output.indexOf('finish_reason'));
  assert.equal((await reader.read()).done, true);
});

test('EOF after a tool discards subsequent text and all held tool data', async () => {
  const env = fixture();
  const reader = env.response.body.getReader();
  env.source.enqueue(encoder.encode(`${toolFrame}${textFrame('hidden')}${finish}`));
  env.source.close();
  await assert.rejects(reader.read(), { message: 'Router stream incomplete' });
  await tick();
  assert.deepEqual(env.counts(), { completed: 0, failed: 1 });
});

test('cancellation after a tool discards subsequent text and held tool data', async () => {
  const env = fixture();
  const reader = env.response.body.getReader();
  const pending = reader.read();
  env.source.enqueue(encoder.encode(`${toolFrame}${textFrame('hidden')}`));
  const early = await Promise.race([pending.then(() => true), tick().then(() => false)]);
  if (early) {
    await reader.cancel();
    assert.fail('a frame following the tool was emitted before cancellation');
  }
  await reader.cancel();
  assert.equal((await pending).done, true);
  await tick();
  assert.deepEqual(env.counts(), { completed: 0, failed: 1 });
});

test('invalid opaque reasoning and usage-only events fail closed', async () => {
  for (const event of [
    { choices: [{ delta: { reasoning_opaque: 4 } }] },
    { usage: 'bad' }, { usage: null }, {},
    { usage: { prompt_tokens_details: { audio_tokens: 'bad' } } },
  ]) {
    const env = fixture();
    const output = env.response.text();
    env.source.enqueue(encoder.encode(`${toolFrame}${finish}${frame(event)}${done}`));
    env.source.close();
    await assert.rejects(output, { message: 'Router stream incomplete' });
  }
});

test('data null and fake keepalive after a tool finish fail even across fragments', async () => {
  for (const invalid of ['data: null\n\n', 'data: : keepalive\n\n']) {
    const env = fixture();
    const output = env.response.text();
    const input = encoder.encode(`${toolFrame}${finish}${invalid}${done}`);
    for (const byte of input) env.source.enqueue(Uint8Array.of(byte));
    env.source.close();
    await assert.rejects(output, { message: 'Router stream incomplete' });
    await tick();
    assert.deepEqual(env.counts(), { completed: 0, failed: 1 });
  }
});

test('reasoning details, thought signature, fragmented identity and cost are preserved', async () => {
  const env = fixture();
  const output = env.response.text();
  const detail = { type: 'reasoning.encrypted', data: 'opaque', index: 0 };
  const signature = { google: { thought_signature: 'signature' } };
  const chunks = [
    frame({ choices: [{ index: 0, delta: { reasoning_details: [detail] } }] }),
    frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1',
      extra_content: signature }] } }] }),
    frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0,
      function: { name: 'sample', arguments: '{}' } }] } }] }),
    finish, frame({ choices: [], usage: { total_tokens: 5, cost: 0.0002 } }), done,
  ].join('');
  const bytes = encoder.encode(chunks);
  for (let index = 0; index < bytes.length; index += 3) {
    env.source.enqueue(bytes.subarray(index, index + 3));
  }
  env.source.close();
  const text = await output;
  assert.match(text, /reasoning.encrypted/);
  assert.match(text, /thought_signature/);
  assert.match(text, /"cost":0.0002/);
  await tick();
  assert.deepEqual(env.counts(), { completed: 1, failed: 0 });
});

test('parallel fragmented tool identities remain ordered and hidden until DONE', async () => {
  const env = fixture();
  const reader = env.response.body.getReader();
  const calls = (items) => frame({ choices: [{ index: 0, delta: { tool_calls: items } }] });
  const first = calls([{ index: 0, id: 'a' }, { index: 1, id: 'b' }]);
  const second = calls([
    { index: 0, function: { name: 'one', arguments: '{}' } },
    { index: 1, function: { name: 'two', arguments: '{}' } },
  ]);
  env.source.enqueue(encoder.encode(`${first}${textFrame('visible')}${second}${finish}`));
  const pending = reader.read();
  const early = await Promise.race([pending.then(() => true), tick().then(() => false)]);
  if (early) {
    await reader.cancel();
    assert.fail('a frame following the tool was emitted before DONE');
  }
  env.source.enqueue(encoder.encode(done));
  const output = decoder.decode((await pending).value);
  assert.ok(output.indexOf('"id":"b"') < output.indexOf('visible'));
  assert.ok(output.indexOf('visible') < output.indexOf('"name":"one"'));
  assert.ok(output.indexOf('"id":"a"') < output.indexOf('"name":"one"'));
  assert.ok(output.indexOf('"id":"b"') < output.indexOf('"name":"two"'));
  assert.ok(output.indexOf('"name":"two"') < output.indexOf('"finish_reason"'));
  assert.equal((await reader.read()).done, true);
});

test('malformed reasoning details, signatures and usage cost fail closed', async () => {
  const invalid = [
    frame({ choices: [{ delta: { reasoning_details: [{ type: 'reasoning.encrypted', data: 2 }] } }] }),
    frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1',
      function: { name: 'sample', arguments: '{}' }, extra_content: { google: {
        thought_signature: 9,
      } } }] } }] }),
    `${toolFrame}${finish}${frame({ choices: [], usage: { cost: 'bad' } })}`,
  ];
  for (const input of invalid) {
    const env = fixture();
    const output = env.response.text();
    env.source.enqueue(encoder.encode(`${input}${input.includes('finish_reason') ? '' : finish}${done}`));
    env.source.close();
    await assert.rejects(output, { message: 'Router stream incomplete' });
  }
});

test('an error after a tool withholds both tool and subsequent text', async () => {
  const env = fixture();
  const reader = env.response.body.getReader();
  const pending = reader.read();
  env.source.enqueue(encoder.encode(`${toolFrame}${textFrame('after tool')}${finish}`));
  const early = await Promise.race([pending.then(() => true), tick().then(() => false)]);
  if (early) {
    await reader.cancel();
    assert.fail('a frame following the tool was emitted before DONE');
  }
  env.source.enqueue(encoder.encode('data: null\n\n'));
  await assert.rejects(pending, { message: 'Router stream incomplete' });
  await tick();
  assert.deepEqual(env.counts(), { completed: 0, failed: 1 });
});

test('invalid trailing usage must prevent tool frames from reaching the consumer', async () => {
  const env = fixture();
  const output = env.response.text();
  env.source.enqueue(encoder.encode([
    toolFrame,
    finish,
    frame({ choices: [], usage: 'bad' }),
    done,
  ].join('')));
  env.source.close();
  await assert.rejects(output, { message: 'Router stream incomplete' });
  await tick();
  assert.deepEqual(env.counts(), { completed: 0, failed: 1 });
});

test('ambiguous or invalid tool streams and usage never release a tool', async () => {
  const invalid = [
    frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: {
      name: 'sample', arguments: '{}',
    } }] } }] }),
    frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1',
      function: { name: 'sample', arguments: '{' } }] } }] }),
    `${toolFrame}${frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0,
      id: 'different', function: { arguments: '' } }] } }] })}`,
    `${toolFrame}${frame({ choices: [{ delta: { tool_calls: [{ index: 0,
      extra_content: { google: { thought_signature: 'late' } } }] } }] })}`,
  ];
  for (const input of invalid) {
    const env = fixture();
    const output = env.response.text();
    env.source.enqueue(encoder.encode(`${input}${finish}${done}`));
    env.source.close();
    await assert.rejects(output, { message: 'Router stream incomplete' });
    await tick();
    assert.deepEqual(env.counts(), { completed: 0, failed: 1 });
  }
});

test('valid fragmented tool arguments with OpenAI or DeepSeek usage complete', async () => {
  for (const example of [
    { model: 'openai/gpt-synthetic', usage: { prompt_tokens: 20, completion_tokens: 3,
      total_tokens: 23, prompt_tokens_details: { cached_tokens: 4 },
      completion_tokens_details: { reasoning_tokens: 1 } } },
    { model: 'deepseek/synthetic', usage: { prompt_tokens: 20, completion_tokens: 3,
      total_tokens: 23, prompt_cache_hit_tokens: 4 } },
  ]) {
    const env = fixture();
    const output = env.response.text();
    const first = frame({ id: 'synthetic', model: example.model, choices: [{ index: 0,
      delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function',
        function: { name: 'sample', arguments: '{"value":' } }] } }] });
    const second = frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0,
      function: { arguments: '1}' } }] } }] });
    const usage = frame({ choices: [], usage: example.usage });
    env.source.enqueue(encoder.encode(`${first}${second}${finish}${usage}${done}`));
    env.source.close();
    assert.match(await output, /tool_calls/);
    await tick();
    assert.deepEqual(env.counts(), { completed: 1, failed: 0 });
  }
});

test('a later error leaves provisional text visible and suppresses tool data', async () => {
  const env = fixture();
  const reader = env.response.body.getReader();
  const first = reader.read();
  env.source.enqueue(encoder.encode(textFrame('provisional')));
  assert.match(decoder.decode((await first).value), /provisional/);
  const pending = reader.read();
  env.source.enqueue(encoder.encode(`${toolFrame}${finish}${frame({
    error: { message: 'synthetic-secret' },
  })}${done}`));
  await assert.rejects(pending, { message: 'Router stream incomplete' });
  await tick();
  assert.deepEqual(env.counts(), { completed: 0, failed: 1 });
});

test('invalid UTF-8 after provisional text fails without completing', async () => {
  const env = fixture();
  const reader = env.response.body.getReader();
  const first = reader.read();
  env.source.enqueue(encoder.encode(textFrame('provisional')));
  assert.match(decoder.decode((await first).value), /provisional/);
  const pending = reader.read();
  env.source.enqueue(Uint8Array.of(0xff));
  await assert.rejects(pending, { message: 'Router stream incomplete' });
  await tick();
  assert.deepEqual(env.counts(), { completed: 0, failed: 1 });
});

test('invalid usage and unsupported extensions fail closed', async () => {
  for (const usage of [
    'bad', { total_tokens: -1 }, { prompt_tokens: 1.5 },
    { completion_tokens_details: { reasoning_tokens: 'bad' } }, { unknown: 1 },
  ]) {
    const env = fixture();
    const output = env.response.text();
    env.source.enqueue(encoder.encode(`${toolFrame}${finish}${frame({ choices: [], usage })}${done}`));
    env.source.close();
    await assert.rejects(output, { message: 'Router stream incomplete' });
  }
  const env = fixture();
  const output = env.response.text();
  env.source.enqueue(encoder.encode(`${toolFrame}${finish}${frame({ choices: [], custom: 1 })}${done}`));
  env.source.close();
  await assert.rejects(output, { message: 'Router stream incomplete' });
});

test('stream size limit fails without leaking buffered tool data', async () => {
  const env = fixture();
  const output = env.response.text();
  env.source.enqueue(new Uint8Array(16 * 1024 * 1024 + 1));
  await assert.rejects(output, { message: 'Router stream incomplete' });
  await tick();
  assert.deepEqual(env.counts(), { completed: 0, failed: 1 });
});

test('a slow consumer limits upstream reads through backpressure', async () => {
  let reads = 0;
  const stream = new ReadableStream({
    pull(controller) {
      reads += 1;
      controller.enqueue(encoder.encode(textFrame(`piece ${reads}`)));
    },
  }, { highWaterMark: 0 });
  const router = createRouter({ baseURL: 'https://router.example', fetch: async () => {},
    token: () => 'fake-key', subject: async () => 'synthetic_principal_123456789' });
  const guarded = router.wrap(sessionID, new Response(stream, {
    headers: { 'content-type': 'text/event-stream' },
  }), () => {});
  const reader = guarded.body.getReader();
  assert.match(decoder.decode((await reader.read()).value), /piece 1/);
  await tick();
  assert.ok(reads <= 2);
  await reader.cancel();
});

test('cancellation stops the source and notifies failure once', async () => {
  let cancelled = 0;
  const stream = new ReadableStream({ cancel() { cancelled += 1; } });
  const router = createRouter({ baseURL: 'https://router.example', fetch: async () => {},
    token: () => 'fake-key', subject: async () => 'synthetic_principal_123456789' });
  let failed = 0;
  const guarded = router.wrap(sessionID, new Response(stream, {
    headers: { 'content-type': 'text/event-stream' },
  }), () => assert.fail('unexpected completion'), () => { failed += 1; });
  await guarded.body.cancel();
  await tick();
  assert.equal(cancelled, 1);
  assert.equal(failed, 1);
});

test('EOF after provisional text fails without exposing held tool bytes', async () => {
  const env = fixture();
  const reader = env.response.body.getReader();
  const first = reader.read();
  env.source.enqueue(encoder.encode(textFrame('provisional')));
  const early = await Promise.race([first, tick().then(() => null)]);
  if (!early) {
    await reader.cancel();
    assert.fail('text was not emitted before EOF');
  }
  assert.match(decoder.decode(early.value), /provisional/);
  env.source.enqueue(encoder.encode(`${toolFrame}${finish}`));
  env.source.close();
  await assert.rejects(reader.read(), { message: 'Router stream incomplete' });
  await tick();
  assert.deepEqual(env.counts(), { completed: 0, failed: 1 });
});

test('one repeated empty final choice with usage completes in order', async () => {
  const env = fixture();
  const stop = frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  const repeat = frame({ choices: [{ index: 0, delta: { role: 'assistant', content: '' },
    finish_reason: 'stop', native_finish_reason: 'stop' }],
  usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } });
  const input = `${textFrame('answer')}${stop}${repeat}${done}`;
  env.source.enqueue(encoder.encode(input));
  assert.equal(await env.response.text(), input);
  await tick();
  assert.deepEqual(env.counts(), { completed: 1, failed: 0 });

  const tool = fixture();
  const toolRepeat = frame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
  tool.source.enqueue(encoder.encode(`${toolFrame}${finish}${toolRepeat}${done}`));
  assert.match(await tool.response.text(), /tool_calls/);
});

test('the OpenRouter final chunk shape with provider, BYOK flag and cost details completes', async () => {
  const env = fixture();
  const meta = { id: 'gen-1', object: 'chat.completion.chunk', created: 1, model: 'openai/gpt-4.1-mini',
    provider: 'Azure' };
  const choice = { index: 0, delta: { content: '', role: 'assistant' }, finish_reason: 'stop',
    native_finish_reason: 'completed' };
  const input = [
    frame({ ...meta, choices: [{ index: 0, delta: { content: 'ok', role: 'assistant' } }] }),
    frame({ ...meta, choices: [choice] }),
    frame({ ...meta, service_tier: 'default', choices: [choice], usage: { prompt_tokens: 16,
      completion_tokens: 2, total_tokens: 18, cost: 0.00001056, is_byok: false,
      prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0, audio_tokens: 0, video_tokens: 0 },
      cost_details: { upstream_inference_cost: 0.00001056, upstream_inference_prompt_cost: 0.00000704,
        upstream_inference_completions_cost: 0.00000352 },
      completion_tokens_details: { reasoning_tokens: 0, image_tokens: 0, audio_tokens: 0 } } }),
    done,
  ].join('');
  env.source.enqueue(encoder.encode(input));
  assert.equal(await env.response.text(), input);
  await tick();
  assert.deepEqual(env.counts(), { completed: 1, failed: 0 });

  for (const bad of [{ provider: 1 }, { usage: { is_byok: 'no' } }, { usage: { cost_details: { other: 1 } } },
    { usage: { cost_details: { upstream_inference_cost: -1 } } }]) {
    const failing = fixture();
    failing.source.enqueue(encoder.encode(`${textFrame('answer')}${frame({ choices: [choice], ...bad })}${done}`));
    await assert.rejects(failing.response.text(), { message: 'Router stream incomplete' });
  }
});

test('a final choice with content, tools, another reason or a third repeat fails', async () => {
  const stop = frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  for (const tail of [
    frame({ choices: [{ index: 0, delta: { content: 'late' }, finish_reason: 'stop' }] }),
    frame({ choices: [{ index: 0, delta: {}, finish_reason: 'length' }] }),
    frame({ choices: [{ index: 0, delta: {} }] }),
    frame({ choices: [{ index: 0, delta: { tool_calls: [] }, finish_reason: 'stop' }] }),
    `${stop}${stop}`,
  ]) {
    const env = fixture();
    env.source.enqueue(encoder.encode(`${textFrame('answer')}${stop}${tail}${done}`));
    await assert.rejects(env.response.text(), { message: 'Router stream incomplete' });
    await tick();
    assert.deepEqual(env.counts(), { completed: 0, failed: 1 });
  }
});
