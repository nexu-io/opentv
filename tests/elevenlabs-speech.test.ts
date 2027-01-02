import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  generateCompatibleSpeech, listCompatibleModels, testCompatibleConnection,
} from '../server/providers/compatible.ts';
import { requiresCompatibleKey } from '../shared/compatible-provider.ts';
import { speechVoiceState } from '../shared/speech-voices.ts';

const baseUrl = 'https://api.elevenlabs.io';
const model = 'eleven_multilingual_v2';
const providerId = 'cast';
const channel = { providerId, baseUrl, apiKey: 'cast-test-only' };
const catalog = [
  { model_id: model, can_do_text_to_speech: true },
  { model_id: 'scribe_v1', can_do_text_to_speech: false },
  { model_id: 'unverified' },
  { model_id: 'unknown', can_do_text_to_speech: 'false' },
];

test('direct discovery only offers speech models and requires an explicit voice', async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    calls.push(url);
    const headers = new Headers(options.headers);
    assert.equal(headers.get('xi-api-key'), channel.apiKey);
    assert.equal(headers.has('authorization'), false);
    assert.equal(options.redirect, 'error');
    return Response.json(catalog);
  });
  for (const url of [baseUrl, baseUrl + '/v1/']) {
    const opts = { ...channel, baseUrl: url, forceRefresh: true };
    assert.equal(requiresCompatibleKey(providerId, url), true);
    assert.equal((await testCompatibleConnection(opts)).modelCount, 1);
    const models = await listCompatibleModels(opts);
    assert.deepEqual(models.map(m => m.id), [model]);
    const [speech] = models;
    assert.equal(speech.compatible?.protocol, 'elevenlabs-speech');
    assert.deepEqual(speech.categories, ['TEXT-TO-SPEECH']);
    assert.equal(speech.available === false, false);
    assert.equal(speechVoiceState(speech, {}).blocked, true);
    assert.equal(speechVoiceState(speech, { voiceId: 'my-voice' }).voice, 'my-voice');
    assert.equal(speechVoiceState(speech, { voiceId: 'old', previousVoice: {
      providerId: 'other', model, voiceId: 'old', source: 'selected',
    } }).blocked, true);
  }
  assert.deepEqual(calls, Array(4).fill(baseUrl + '/v1/models'));
});

test('no direct request for missing credentials or a noncanonical ElevenLabs endpoint', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(catalog));
  for (const url of ['http://api.elevenlabs.io', baseUrl + ':8888', baseUrl + '/v2', baseUrl + '?test',
    baseUrl + '#fragment', 'https://me@api.elevenlabs.io/v1']) {
    assert.equal((await testCompatibleConnection({ ...channel, baseUrl: url })).ok, false);
  }
  assert.equal((await testCompatibleConnection({ ...channel, apiKey: ' ' })).ok, false);
  assert.equal(fetch.mock.callCount(), 0);
});

test('a gateway declaring the native protocol cannot receive a direct voice or key', async t => {
  const gateway = baseUrl + '.example/v1';
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === baseUrl + '/v1/models') return Response.json(catalog);
    assert.equal(url, gateway + '/models');
    assert.equal(new Headers(init.headers).has('xi-api-key'), false);
    return Response.json({ data: [{ id: model, protocol: 'elevenlabs-speech', modality: 'audio' }] });
  });
  const [speech] = await listCompatibleModels({ ...channel, forceRefresh: true });
  const [foreign] = await listCompatibleModels({ ...channel, baseUrl: gateway, apiKey: 'gateway-test-only' });
  assert.equal(foreign.available, false);
  await assert.rejects(generateCompatibleSpeech({
    ...channel, baseUrl: gateway, model: speech, input: 'Private', voice: 'v1',
  }));
  assert.equal(fetch.mock.callCount(), 2);
});

test('error replies cannot echo text or credentials and failures never retry a paid request', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/models')) return Response.json(catalog);
    return Response.json({ detail: 'Private ' + channel.apiKey }, { status: 401 });
  });
  const [speech] = await listCompatibleModels({ ...channel, forceRefresh: true });
  const opts = { ...channel, model: speech, input: 'Private', voice: 'v1' };
  const beforeDispatch = t.mock.fn(async () => {});
  await assert.rejects(generateCompatibleSpeech({ ...opts, apiKey: '', beforeDispatch }));
  await assert.rejects(generateCompatibleSpeech({ ...opts, responseFormat: 'wav', beforeDispatch }));
  assert.equal(beforeDispatch.mock.callCount(), 0);
  await assert.rejects(generateCompatibleSpeech(opts), (error: Error) => {
    assert.match(error.message, /HTTP 401/);
    assert.doesNotMatch(error.message, /Private|cast-test-only/);
    return true;
  });
  assert.equal(fetch.mock.callCount(), 2);
});

test('invalid catalogs and disabled models do not enable a saved speech declaration', async t => {
  let reply = Response.json(catalog);
  t.mock.method(globalThis, 'fetch', async () => reply);
  const opts = { ...channel, forceRefresh: true };
  const [speech] = await listCompatibleModels(opts);
  assert.ok(speech);
  const disabled = { ...speech, available: false, compatible: undefined };
  reply = Response.json(catalog);
  const [off] = await listCompatibleModels({ ...opts, customModels: [disabled] });
  assert.equal(off.available, false);
  for (const body of [{ data: [{ id: model }] }, null, []]) {
    reply = Response.json(body);
    const [saved] = await listCompatibleModels({ ...opts, preview: true, customModels: [speech] });
    assert.equal(saved.available, false);
    assert.equal(saved.compatible?.protocol, 'unsupported');
  }
});

test('cancelling at the dispatch boundary sends no speech request', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(catalog));
  const [speech] = await listCompatibleModels({ ...channel, forceRefresh: true });
  const controller = new AbortController();
  await assert.rejects(generateCompatibleSpeech({
    ...channel, model: speech, input: 'Line', voice: 'v1', signal: controller.signal,
    beforeDispatch: async () => controller.abort(),
  }), { name: 'AbortError' });
  assert.equal(fetch.mock.callCount(), 1);
});
