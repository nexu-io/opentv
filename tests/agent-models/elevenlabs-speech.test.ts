import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ProviderService } from '../../server/providers/store.ts';
import { VALID_MP3_BUFFER } from '../fixtures/media.ts';

const baseUrl = 'https://api.elevenlabs.io';
const model = 'eleven_multilingual_v2';
const catalog = [{ model_id: model, can_do_text_to_speech: true }];

test('two cast members use their own voices and only their selected channel key', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-cast-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = new ProviderService(path.join(root, 'config.json'));
  const beforeDispatch = t.mock.fn(async () => {});
  const takes: Array<{ url: string; body: unknown; key: string | null }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    assert.equal(headers.has('authorization'), false);
    assert.equal(init.redirect, 'error');
    if (url === baseUrl + '/v1/models') return Response.json(catalog);
    assert.equal(init.method, 'POST');
    assert.equal(headers.get('content-type'), 'application/json');
    takes.push({ url, body: JSON.parse(String(init.body)), key: headers.get('xi-api-key') });
    return new Response(new Uint8Array(VALID_MP3_BUFFER), { headers: { 'Content-Type': 'audio/mpeg' } });
  });
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  for (const id of ['one', 'two']) {
    await service.upsertProvider({ id, baseUrl, apiKey: id + '-test-only', defaultAudioModel: model });
  }
  const request = { model, prompt: ' A line. ', beforeDispatch };
  for (const voice of [undefined, 'a/b', '..', 'id?user=1']) {
    await assert.rejects(service.generateAudio({ ...request, providerId: 'one', voice }), /voice/i);
  }
  assert.equal(beforeDispatch.mock.callCount(), 0);
  for (const id of ['one', 'two']) {
    const result = await service.generateAudio({ ...request, providerId: id, voice: 'speaker-' + id });
    assert.equal(result.providerId, id);
    assert.equal(result.voiceId, 'speaker-' + id);
    assert.deepEqual(result.outputs[0].buffer, VALID_MP3_BUFFER);
  }
  assert.equal(beforeDispatch.mock.callCount(), 2);
  assert.deepEqual(takes, ['one', 'two'].map(id => ({
    url: baseUrl + '/v1/text-to-speech/speaker-' + id + '?output_format=mp3_44100_128',
    key: id + '-test-only', body: { text: request.prompt, model_id: model },
  })));
});

test('a pinned speech channel cannot borrow a key or reuse one after changing hosts', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-cast-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = new ProviderService(path.join(root, 'config.json'));
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get('xi-api-key'), 'other-test-only');
    calls.push(url);
    return Response.json(catalog);
  });
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider({ id: 'other', baseUrl, apiKey: 'other-test-only' });
  await service.upsertProvider({ id: 'locked', baseUrl });
  const route = (id: string) => service.resolveModel(model, 'audio', id, undefined, { requireProvider: true });
  await assert.rejects(route('locked'), /credentials|key/i);
  assert.equal((await route('other')).model.compatible?.protocol, 'elevenlabs-speech');
  await assert.rejects(service.upsertProvider({ id: 'other', baseUrl: 'https://other.example/v1' }), /key/i);
  assert.deepEqual([...new Set(calls)], [baseUrl + '/v1/models']);
});
