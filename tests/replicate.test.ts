import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { compatibleCatalog } from '../shared/compatible-capabilities.ts';
import { compatibleVideoProtocol, requiresCompatibleKey } from '../shared/compatible-provider.ts';
import { syncDestination } from '../shared/sync-lipsync.ts';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { generateCompatibleImage, listCompatibleModels, testCompatibleConnection } from '../server/providers/compatible.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { makeValidPng, makeValidWav, VALID_MP4_BUFFER } from './fixtures/media.ts';

const providerId = 'replicate-studio';
const apiKey = 'replicate-test-secret';
const baseUrl = 'https://api.replicate.com';
const api = baseUrl + '/v1';
const opts = { providerId, baseUrl, apiKey };
const flux = 'black-forest-labs/flux-schnell';
const seedance = 'bytedance/seedance-1-lite';
const lip = 'sync/lipsync-2';
const output = 'https://replicate.delivery/abc/result?signature=private';
const png = makeValidPng();

test('Replicate model discovery is local and an explicit test checks just the account', async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(url);
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + apiKey);
    return Response.json({ username: 'private-handle' });
  });
  for (const endpoint of [baseUrl, api + '/']) {
    const channel = { ...opts, baseUrl: endpoint };
    assert.equal(requiresCompatibleKey(providerId, endpoint), true);
    const models = await listCompatibleModels(channel);
    assert.deepEqual(models.map(m => m.id), [flux, seedance, lip]);
    assert.deepEqual(models.map(m => m.supportedModes), [['text-to-image'], ['text-to-video', 'image-to-video'], ['lipsync']]);
    assert.deepEqual(models[1].capabilities?.durations, [4, 5, 6, 7, 8, 9, 10, 11, 12]);
    assert.ok((await listCompatibleModels({ ...channel, apiKey: '' })).every(m => m.available === false));
    const result = await testCompatibleConnection(channel);
    assert.equal(result.ok, true);
    assert.doesNotMatch(JSON.stringify(result), /private-handle|replicate-test-secret/);
  }
  assert.deepEqual(calls, [api + '/account', api + '/account']);
});

test('wrong Replicate routes, model IDs and protocol overrides cannot fall back to a generic API', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  for (const url of ['http://api.replicate.com', baseUrl + ':8443', api + '/predictions', baseUrl + '/v2', api + '?a=1',
    'https://user@api.replicate.com', api + '#']) {
    const channel = { ...opts, baseUrl: url };
    assert.equal((await testCompatibleConnection(channel)).ok, false);
    assert.equal(compatibleVideoProtocol(providerId, url, seedance), 'unsupported');
    await assert.rejects(generateCompatibleImage({ ...channel, model: flux, prompt: 'day' }));
  }
  assert.equal(compatibleVideoProtocol(providerId, baseUrl, 'unknown'), 'unsupported');
  assert.equal(compatibleVideoProtocol(providerId, baseUrl, seedance, 'openai-videos'), 'unsupported');
  assert.equal(compatibleVideoProtocol(providerId, 'https://gateway.invalid', seedance, 'replicate-video'), 'unsupported');
  const catalog = compatibleCatalog(opts, new Map([['untrusted', { protocol: 'openai-videos' }]]));
  assert.deepEqual(catalog.map(m => m.id), [flux, seedance, lip]);
  assert.equal(fetch.mock.callCount(), 0);
});

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'replicate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = new ProviderService(join(dir, 'config.json'));
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  const provider = await service.upsertProvider({ id: providerId, name: 'My channel', baseUrl, apiKey });
  const calls: string[] = [];
  const uploads: File[] = [];
  const predictions: unknown[] = [];
  const state = { status: 'succeeded', output: output as unknown, id: 'job_1', http: 201, file: '', bytes: VALID_MP4_BUFFER };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const method = init.method ?? 'GET';
    const headers = new Headers(init.headers);
    assert.equal(init.redirect, 'error');
    calls.push(method + ' ' + url);
    if (url === output) {
      assert.equal(headers.has('authorization'), false);
      return new Response(new Uint8Array(state.bytes));
    }
    assert.ok(url.startsWith(api + '/'));
    assert.equal(headers.get('authorization'), 'Bearer ' + apiKey);
    if (url === api + '/files' && method === 'POST') {
      const data = init.body as FormData;
      assert.deepEqual([...data.keys()], ['content']);
      uploads.push(data.get('content') as File);
      const id = 'file_' + uploads.length;
      return Response.json({ id, urls: { get: state.file || api + '/files/' + id } }, { status: 201 });
    }
    if (url.startsWith(api + '/files/') && method === 'DELETE') return new Response(null, { status: 204 });
    if (method === 'POST') {
      assert.equal(headers.get('content-type'), 'application/json');
      predictions.push(JSON.parse(init.body as string));
      return Response.json({ id: state.id, status: 'starting', urls: { get: 'https://other.invalid' },
        detail: apiKey }, { status: state.http });
    }
    assert.equal(url, api + '/predictions/job_1');
    return Response.json({ id: state.id, status: state.status, output: state.output,
      error: state.status === 'failed' ? 'private ' + apiKey : null });
  });
  return { service, dir, provider, calls, uploads, predictions, state };
}

test('FLUX uses the official endpoint, preserves the ratio and validates the PNG without sending credentials to delivery', async t => {
  const { service, state, calls, predictions } = await fixture(t);
  state.output = [output];
  state.bytes = Buffer.from(png);
  const beforeDispatch = t.mock.fn(async () => {});
  const req = { model: flux, providerId, prompt: 'clouds', aspectRatio: '4:5', mode: 'text-to-image', beforeDispatch };
  const result = await service.generateImage(req);
  assert.deepEqual(result.outputs[0].buffer, png);
  assert.equal(result.outputs[0].mimeType, 'image/png');
  assert.deepEqual(predictions, [{ input: { prompt: 'clouds', num_outputs: 1, aspect_ratio: '4:5', output_format: 'png', megapixels: '1' } }]);
  assert.deepEqual(calls, ['POST ' + api + '/models/' + flux + '/predictions', 'GET ' + api + '/predictions/job_1', 'GET ' + output]);
  assert.equal(beforeDispatch.mock.callCount(), 1);
  for (const bad of [{ aspectRatio: '5:1' }, { resolution: '4K' }, { referenceImages: [png] }, { background: 'transparent' as const }]) {
    await assert.rejects(service.generateImage({ ...req, ...bad }));
  }
  assert.equal(beforeDispatch.mock.callCount(), 1);
  assert.equal(calls.length, 3);
});

test('malformed outputs, failed jobs and HTTP errors never forward private service details or download arbitrary URLs', async t => {
  const { calls, state } = await fixture(t);
  for (const iteration of [{ output: ['https://replicate.delivery.invalid/res'] }, { output: ['https://user@replicate.delivery/abc'] },
    { output: [output, output] }, { output: [] }, { output: [output], status: 'failed' }, { http: 401 }]) {
    Object.assign(state, iteration);
    await assert.rejects(generateCompatibleImage({ ...opts, model: flux, prompt: 'test' }), error => {
      assert.doesNotMatch(String(error), /private|replicate-test-secret|signature/);
      return true;
    });
  }
  assert.ok(calls.every(call => call.includes(api + '/')));
});

test('Seedance uploads a first frame once, then retries by prediction ID and persists acceptance before download', async t => {
  const { service, uploads, calls, predictions } = await fixture(t);
  const receipts: string[] = [];
  const req = { providerId, model: seedance, prompt: 'dawn', image: png, mode: 'image-to-video',
    duration: 4, resolution: '720p', idempotencyKey: 'one',
    onReceipt: async (receipt: { status: string }) => { receipts.push(receipt.status); } };
  const result = await service.generateVideo(req);
  assert.equal(result.predictionId, 'job_1');
  assert.deepEqual(receipts, ['pending', 'succeeded']);
  await service.generateVideo(req);
  assert.equal(uploads.length, 1);
  assert.deepEqual(Buffer.from(await uploads[0].arrayBuffer()), png);
  assert.deepEqual(predictions, [{ input: { prompt: 'dawn', image: api + '/files/file_1', duration: 4, resolution: '720p', fps: 24 } }]);
  assert.equal(calls[1], 'POST ' + api + '/models/' + seedance + '/predictions');
  assert.ok(calls.includes('DELETE ' + api + '/files/file_1'));
  await assert.rejects(service.generateVideo({ ...req, prompt: 'sunset' }), /different request/);
  assert.equal(uploads.length, 1);
});

test('Seedance accepts text only and rejects incompatible options before submission', async t => {
  const { service, calls, predictions } = await fixture(t);
  const req = { providerId, model: seedance, prompt: 'sky', mode: 'text-to-video', aspectRatio: '9:16', duration: 6 };
  for (const invalid of [{ duration: 2 }, { lastImage: png }, { image: png }, { aspectRatio: '3:2' },
    { resolution: '4K' }, { generateAudio: true }, { referenceImages: [png] }]) {
    await assert.rejects(service.generateVideo({ ...req, ...invalid }));
  }
  assert.deepEqual(calls, []);
  await service.generateVideo(req);
  assert.deepEqual(predictions, [{ input: { prompt: 'sky', duration: 6, resolution: '720p', aspect_ratio: '9:16', fps: 24 } }]);
});

test('uncertain video submissions never repeat a charge and invalid uploads never reach prediction', async t => {
  const { service, calls, state, predictions } = await fixture(t);
  const req = { providerId, model: seedance, prompt: 'wind', image: png, mode: 'image-to-video', idempotencyKey: 'try' };
  state.file = 'https://example.invalid/input';
  await assert.rejects(service.generateVideo(req));
  assert.equal(predictions.length, 0);
  state.file = '';
  state.http = 503;
  await assert.rejects(service.generateVideo(req));
  await assert.rejects(service.generateVideo(req), /outcome unknown/);
  assert.equal(predictions.length, 1);
  assert.ok(!calls.includes('DELETE ' + api + '/files/file_2'));
});

test('lip sync requires fresh destination consent and verified MP4 + WAV files before either upload', async t => {
  const { service, provider, dir, calls, state, predictions, uploads } = await fixture(t);
  const video = join(dir, 'private-video.mp4');
  const audio = join(dir, 'private-voice.wav');
  const { ffmpeg } = await resolveMediaBinaries();
  assert.ok(ffmpeg);
  state.bytes = execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=128x128:d=1',
    '-f', 'lavfi', '-i', 'sine=d=1', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', '-']);
  await writeFile(video, state.bytes);
  const req = { providerId, model: lip, prompt: '', mode: 'lipsync', video, audio, idempotencyKey: 'sync' };
  const descriptor = (await listCompatibleModels(opts)).find(m => m.id === lip);
  const destination = syncDestination(provider, descriptor);
  assert.equal(destination?.host, 'api.replicate.com');
  const syncBinding = destination!.binding;
  await writeFile(audio, makeValidWav(1));
  await assert.rejects(service.generateVideo(req), /Confirm/);
  await assert.rejects(service.generateVideo({ ...req, syncBinding: 'old' }));
  await writeFile(audio, 'invalid');
  await assert.rejects(service.generateVideo({ ...req, syncBinding }));
  assert.equal(calls.length, 0);
  await writeFile(audio, makeValidWav(1));
  const result = await service.generateVideo({ ...req, syncBinding });
  assert.deepEqual(result.outputs[0].buffer, state.bytes);
  assert.deepEqual(uploads.map(f => f.name), ['video.mp4', 'audio.wav']);
  assert.deepEqual(predictions, [{ input: { video: api + '/files/file_1', audio: api + '/files/file_2', sync_mode: 'cut_off' } }]);
  assert.equal(calls[2], 'POST ' + api + '/models/' + lip + '/predictions');
  assert.equal(calls.filter(c => c.startsWith('DELETE')).length, 2);
});

test('a canvas FLUX output can be sent to Seedance as a first frame without an extra reference upload', async t => {
  const { service, dir, calls, state, predictions, uploads } = await fixture(t);
  const store = new ProjectStore(dir);
  const { project, canvas } = await store.createProject({ name: 'First frame' });
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  const { node: still } = await store.addNode(project.id, canvas.id, { type: 'image', data: {
    label: 'Still', providerId, model: flux, prompt: 'light', seed: 0, aspectRatio: '16:9', resolution: '1K', mode: 'text-to-image',
  } });
  state.output = [output];
  state.bytes = Buffer.from(png);
  const result = await executor.runNode(project.id, canvas.id, still.id);
  const frame = result.node.data.outputAssets?.[0];
  assert.ok(frame);
  const { node: motion } = await store.addNode(project.id, canvas.id, { type: 'video', data: {
    label: 'Motion', providerId, model: seedance, mode: 'image-to-video', prompt: 'wind', seed: 0,
    durationSec: 5, resolution: '720p', aspectRatio: '16:9', inputAssets: [frame],
  } });
  state.output = output;
  state.bytes = VALID_MP4_BUFFER;
  const clip = await executor.runNode(project.id, canvas.id, motion.id);
  assert.equal(clip.node.data.outputAssets?.[0]?.kind, 'video');
  assert.equal((await store.getProject(project.id)).videoOrders?.[0]?.status, 'saved');
  assert.equal(uploads.length, 1);
  assert.equal(calls.filter(c => c.endsWith('/predictions')).length, 2);
  assert.deepEqual(predictions[1], { input: { image: api + '/files/file_1', prompt: 'wind', seed: 0, fps: 24,
    duration: 5, resolution: '720p' } });
});
