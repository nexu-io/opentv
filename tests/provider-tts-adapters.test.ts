import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateCompatibleSpeech } from '../server/providers/compatible.ts';
import type { ModelDescriptor } from '../shared/types.ts';
import { VALID_MP3_BUFFER } from './fixtures/media.ts';

function speechModel(id: string, providerId: string, voice: string): ModelDescriptor {
  return {
    id, name: id, displayName: id, providerId, providerKind: 'openai-compatible', modality: 'audio',
    categories: ['TEXT-TO-SPEECH'], supportedModes: ['text-to-speech'], costTier: 'standard',
    capabilities: { voices: [voice], defaultVoice: voice },
    compatible: { source: 'manual', protocol: 'openai-speech', declared: {} },
    available: true,
  };
}

function streamResponse(text: string, sliceSize = 13) {
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += sliceSize) {
        controller.enqueue(bytes.slice(offset, offset + sliceSize));
      }
      controller.close();
    },
  });
  return new Response(body, { status: 200 });
}

function arkStream(recording: Buffer, sizes: number[]) {
  const frames: string[] = [];
  let offset = 0;
  for (const size of sizes) {
    const data = recording.subarray(offset, offset + size);
    offset += size;
    frames.push(JSON.stringify({ code: 0, data: data.toString('base64') }));
  }
  if (offset < recording.length) {
    frames.push(JSON.stringify({ code: 0, data: recording.subarray(offset).toString('base64') }));
  }
  frames.push(JSON.stringify({ code: 20000000, message: 'Success' }));
  return frames.join('\n') + '\n';
}

// A 48,528-byte recording whose frame-aligned split points produce padded and
// unpadded base64 chunks respectively.
const recording = Buffer.concat(Array.from({ length: Math.ceil(48528 / VALID_MP3_BUFFER.length) }, () => VALID_MP3_BUFFER))
  .subarray(0, 48528);

for (const [label, sizes] of [
  ['padded', [1000, 1001]],
  ['unpadded', [1251, 1251]],
] as const) {
  test(`Ark Plan TTS preserves every audio chunk for ${label} base64 splits`, async t => {
    const stream = arkStream(recording, [...sizes]);
    const encoded = stream.split('\n').filter(Boolean).slice(0, -1).map(line => JSON.parse(line).data as string);
    if (label === 'padded') assert.ok(encoded.some(data => data.endsWith('=')));
    else assert.ok(encoded.every(data => !data.includes('=')));
    const calls: Array<{ url: string; init: RequestInit }> = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return streamResponse(stream, 17);
    });
    const model = speechModel('doubao-seed-tts-2.0', 'ark', 'zh_female_vv_uranus_bigtts');
    const result = await generateCompatibleSpeech({
      baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3',
      apiKey: 'ark-test-key', model, input: '你好',
    });
    assert.equal(result.buffer.length, 48528);
    assert.equal(Buffer.compare(result.buffer, recording), 0);
    assert.equal(result.mimeType, 'audio/mpeg');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://openspeech.bytedance.com/api/v3/plan/tts/unidirectional');
    const headers = calls[0].init.headers as Record<string, string>;
    assert.equal(headers['X-Api-Key'], 'ark-test-key');
    assert.equal(headers['X-Api-Resource-Id'], 'seed-tts-2.0');
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
      req_params: {
        text: '你好', speaker: 'zh_female_vv_uranus_bigtts',
        audio_params: { format: 'mp3', sample_rate: 24000 },
      },
    });
  });
}

test('Ark Plan TTS rejects streams without a success frame and hides upstream messages', async t => {
  t.mock.method(globalThis, 'fetch', async () => streamResponse(
    JSON.stringify({ code: 3000, message: 'quota sk-dummy-secret' }) + '\n'));
  const model = speechModel('doubao-seed-tts-2.0', 'ark', 'zh_female_vv_uranus_bigtts');
  await assert.rejects(generateCompatibleSpeech({
    baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3', apiKey: 'ark-test-key', model, input: '你好',
  }), error => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, 'Ark TTS failed.');
    return true;
  });
});

test('Ark Plan TTS rejects oversized responses before buffering audio', async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url);
    return new Response(new ReadableStream({ start(controller) { controller.close(); } }), {
      status: 200, headers: { 'content-length': String(200 * 1024 * 1024) },
    });
  });
  const model = speechModel('doubao-seed-tts-2.0', 'ark', 'zh_female_vv_uranus_bigtts');
  await assert.rejects(generateCompatibleSpeech({
    baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3', apiKey: 'ark-test-key', model, input: '你好',
  }), /exceeds the audio size limit/);
  assert.equal(calls.length, 1);
});

for (const [label, baseUrl] of [
  ['custom gateway', 'https://gateway.example/v1'],
  ['non-Plan Ark endpoint', 'https://ark.cn-beijing.volces.com/api/v3'],
] as const) {
  test(`Ark provider with a ${label} never forwards speech or its key to OpenSpeech`, async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('no request is allowed'));
    const model = speechModel('doubao-seed-tts-2.0', 'ark', 'zh_female_vv_uranus_bigtts');
    await assert.rejects(generateCompatibleSpeech({
      baseUrl, apiKey: 'gateway-key', model, input: '你好',
    }), /does not support compatible TTS/);
    assert.equal(fetch.mock.callCount(), 0);
  });
}

test('Qwen Audio TTS requests SpeechSynthesizer and downloads the returned audio URL', async t => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url.endsWith('/SpeechSynthesizer')) {
      return Response.json({ output: { audio: { url: 'https://audio.example/result.mp3' } } });
    }
    return new Response(new Uint8Array(VALID_MP3_BUFFER), { headers: { 'Content-Type': 'audio/mpeg' } });
  });
  const model = speechModel('qwen-audio-3.1-tts-flash', 'qwen-ai', 'longanhuan_v3.1');
  const result = await generateCompatibleSpeech({
    baseUrl: 'https://cn-beijing.maas.qianwenaiapi.com/api/v1',
    apiKey: 'qwen-test-key', model, input: '你好，千问',
  });
  assert.deepEqual(result.buffer, Buffer.from(VALID_MP3_BUFFER));
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://cn-beijing.maas.qianwenaiapi.com/api/v1/services/audio/tts/SpeechSynthesizer');
  assert.equal((calls[0].init.headers as Record<string, string>).Authorization, 'Bearer qwen-test-key');
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
    model: 'qwen-audio-3.1-tts-flash',
    input: { text: '你好，千问', voice: 'longanhuan_v3.1', format: 'mp3', sample_rate: 24000 },
  });
  assert.equal(calls[1].url, 'https://audio.example/result.mp3');
});

test('Qwen speech keeps generic and keyless gateways on the standard speech endpoint', async t => {
  for (const apiKey of ['relay-key', undefined]) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(new Uint8Array(VALID_MP3_BUFFER), { headers: { 'Content-Type': 'audio/mpeg' } });
    });
    const model = speechModel('qwen-audio-3.1-tts-flash', 'qwen-ai', 'longanhuan_v3.1');
    const result = await generateCompatibleSpeech({
      baseUrl: 'https://gateway.example/v1', apiKey, model, input: '你好',
    });
    assert.deepEqual(result.buffer, Buffer.from(VALID_MP3_BUFFER));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://gateway.example/v1/audio/speech');
    const headers = calls[0].init.headers as Record<string, string>;
    assert.equal(headers.Authorization, apiKey ? `Bearer ${apiKey}` : undefined);
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
      model: 'qwen-audio-3.1-tts-flash', input: '你好', voice: 'longanhuan_v3.1', response_format: 'mp3',
    });
    t.mock.restoreAll();
  }
});

test('Qwen TTS failures and oversized metadata hide upstream details', async t => {
  const model = speechModel('qwen-audio-3.1-tts-flash', 'qwen-ai', 'longanhuan_v3.1');
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return new Response('failed for sk-dummy-secret', { status: 500 });
  });
  await assert.rejects(generateCompatibleSpeech({
    baseUrl: 'https://cn-beijing.maas.qianwenaiapi.com/api/v1', apiKey: 'qwen-test-key', model, input: '你好',
  }), error => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, 'Qwen TTS failed (HTTP 500).');
    return true;
  });
  assert.equal(calls, 1);
  t.mock.restoreAll();

  const metadataCalls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    metadataCalls.push(String(url));
    return new Response(
      '{"output":{"audio":{"url":"https://audio.example/result.mp3"}},"pad":"' + 'x'.repeat(1_100_000) + '"}',
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  });
  await assert.rejects(generateCompatibleSpeech({
    baseUrl: 'https://cn-beijing.maas.qianwenaiapi.com/api/v1', apiKey: 'qwen-test-key', model, input: '你好',
  }), /Qwen TTS failed \(HTTP 200\)\./);
  assert.equal(metadataCalls.length, 1);
});

test('Ark Plan TTS cancels the response stream on early rejection', async t => {
  let cancelled = false;
  t.mock.method(globalThis, 'fetch', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"code":3000}\n'));
      },
      cancel() {
        cancelled = true;
      },
    });
    return new Response(body, { status: 200 });
  });
  const model = speechModel('doubao-seed-tts-2.0', 'ark', 'zh_female_vv_uranus_bigtts');
  await assert.rejects(generateCompatibleSpeech({
    baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3', apiKey: 'ark-test-key', model, input: '你好',
  }), /Ark TTS failed\./);
  assert.equal(cancelled, true);
});

test('Qwen TTS propagates aborts while reading metadata and audio', async t => {
  const model = speechModel('qwen-audio-3.1-tts-flash', 'qwen-ai', 'longanhuan_v3.1');
  for (const stage of ['metadata', 'audio']) {
    const controller = new AbortController();
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      if (stage === 'audio' && !url.startsWith('https://audio.example/')) {
        return Response.json({ output: { audio: { url: 'https://audio.example/result.mp3' } } });
      }
      const body = new ReadableStream<Uint8Array>({
        start(stream) {
          setTimeout(() => controller.abort(new DOMException('stopped', 'AbortError')), 5);
          init?.signal?.addEventListener('abort', () => stream.error(init.signal?.reason));
        },
      });
      return new Response(body, {
        status: 200, headers: { 'content-type': stage === 'audio' ? 'audio/mpeg' : 'application/json' },
      });
    });
    await assert.rejects(generateCompatibleSpeech({
      baseUrl: 'https://cn-beijing.maas.qianwenaiapi.com/api/v1',
      apiKey: 'qwen-test-key', model, input: '你好', signal: controller.signal,
    }), (error: unknown) => error instanceof Error && error.name === 'AbortError');
    t.mock.restoreAll();
  }
});
