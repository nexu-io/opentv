import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { generateBailianVideo, type BailianVideoOptions } from '../server/providers/bailian.ts';
import { listCompatibleModels } from '../server/providers/compatible.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { bailianVideoDescriptor, bailianVideoSpec, isBailianBaseUrl } from '../shared/bailian.ts';
import { getAllowedDurations, reconcileNodeParamsForModel } from '../shared/model-capabilities.ts';
import { compatibleVideoResolution, requiresCompatibleKey } from '../shared/compatible-provider.ts';
import { normalizeVideoMode, validateResolvedNodeInputs } from '../shared/node-validation.ts';
import { reviewModel } from '../shared/run-review.ts';
import { needsProviderSetupForNode } from '../web/src/utils/providerReadiness.ts';
import { makeValidPng, makeValidWav } from './fixtures/media.ts';

const apiBase = 'https://token-plan.cn-beijing.maas.aliyuncs.com';
const baseUrl = `${apiBase}/compatible-mode/v1`;
const key = 'sk-sp-hardening-key';
const submitUrl = `${apiBase}/api/v1/services/aigc/video-generation/video-synthesis`;
const taskUrl = `${apiBase}/api/v1/tasks/task-1`;
const clip = 'https://media.example/generated.mp4';
const mp4 = execFileSync((await resolveMediaBinaries()).ffmpeg!, [
  '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:d=1', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', '-',
]);

async function makeService(t: TestContext, options: { apiKey?: string } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-bailian-hardening-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = new ProviderService(path.join(root, 'config.json'));
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider({ id: 'atlascloud', enabled: false });
  await service.upsertProvider({
    id: 'bailian', kind: 'openai-compatible', enabled: true, baseUrl, ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : { apiKey: key }),
  });
  return service;
}

test('Bailian generateVideo calls beforeDispatch before running state and submit; guards and validation can reject with 0 POSTs', async (t) => {
  const service = await makeService(t);
  const events: string[] = [];
  let submits = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url === `${baseUrl}/models`) return Response.json({ data: [{ id: 'happywan' }, { id: 'happyhorse-1.1-t2v' }] });
    if (url === submitUrl && init.method === 'POST') {
      submits++;
      events.push('submit');
      return Response.json({ output: { task_id: 'task-1', task_status: 'PENDING' } });
    }
    if (url === taskUrl) return Response.json({ output: { task_id: 'task-1', task_status: 'SUCCEEDED', video_url: clip } });
    if (url === clip) return new Response(mp4, { headers: { 'content-type': 'video/mp4' } });
    throw new Error(`Unexpected fetch ${url}`);
  });

  const result = await service.generateVideo({
    model: 'happywan',
    providerId: 'bailian',
    prompt: 'fox',
    mode: 'text-to-video',
    duration: 2,
    resolution: '480p',
    beforeDispatch: async () => { events.push('guard'); },
    onQueueState: (state) => { events.push(`queue:${state.status}`); },
  });
  assert.equal(result.predictionId, 'task-1');
  assert.deepEqual(events, ['guard', 'queue:running', 'submit']);
  assert.equal(submits, 1);

  await assert.rejects(
    service.generateVideo({
      model: 'happywan',
      providerId: 'bailian',
      prompt: 'fox',
      mode: 'text-to-video',
      beforeDispatch: async () => { throw new Error('guard rejected: canvas revision changed'); },
    }),
    /guard rejected/,
  );
  assert.equal(submits, 1);

  const before = submits;
  let queueState;
  await assert.rejects(
    service.generateVideo({
      model: 'happyhorse-1.1-t2v',
      providerId: 'bailian',
      prompt: 'invalid media for a text-only model',
      mode: 'text-to-video',
      image: makeValidPng(),
      onQueueState: (state) => { queueState = state; },
    }),
    /uses text-to-video, so no media input may be supplied/,
  );
  assert.equal(submits, before);
  assert.equal(queueState, undefined);
});

test('Bailian idempotencyKey deduplicates concurrent and later retries', async (t) => {
  const service = await makeService(t);
  let submits = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url === `${baseUrl}/models`) return Response.json({ data: [{ id: 'happywan' }] });
    if (url === submitUrl && init.method === 'POST') {
      submits++;
      return Response.json({ output: { task_id: 'task-1', task_status: 'PENDING' } });
    }
    if (url === taskUrl) return Response.json({ output: { task_id: 'task-1', task_status: 'SUCCEEDED', video_url: clip } });
    if (url === clip) return new Response(mp4, { headers: { 'content-type': 'video/mp4' } });
    throw new Error(`Unexpected fetch ${url}`);
  });
  const request = (idempotencyKey: string) => service.generateVideo({
    model: 'happywan', providerId: 'bailian', prompt: 'fox', mode: 'text-to-video', idempotencyKey,
  });
  const [first, second] = await Promise.all([request('idem-1'), request('idem-1')]);
  assert.equal(submits, 1);
  assert.equal(first.predictionId, 'task-1');
  assert.equal(second.predictionId, 'task-1');
  const retry = await request('idem-1');
  assert.equal(retry.predictionId, 'task-1');
  assert.equal(submits, 1);
  await request('idem-2');
  assert.equal(submits, 2);
});

test('Bailian polling retries transient network/HTTP failures, then succeeds', async (t) => {
  let submits = 0;
  let polls = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = String(input);
    if (url === submitUrl) {
      submits++;
      return Response.json({ output: { task_id: 'task-1', task_status: 'PENDING' } });
    }
    if (url === taskUrl) {
      polls++;
      if (polls === 1) throw new Error('fetch failed: ECONNRESET');
      if (polls === 2) return Response.json({ code: 'Throttling', message: 'flow control' }, { status: 429 });
      if (polls === 3) return Response.json({ output: { task_id: 'task-1', task_status: 'SUCCEEDED', video_url: clip } });
    }
    if (url === clip) return new Response(mp4, { headers: { 'content-type': 'video/mp4' } });
    throw new Error(`Unexpected fetch ${url}`);
  });
  const result = await generateBailianVideo(
    { baseUrl, apiKey: key, model: 'happywan', prompt: 'fox', mode: 'text-to-video' },
    { pollIntervalMs: 1, retryBaseDelayMs: 1, maxWaitMs: 5_000 },
  );
  assert.equal(result.predictionId, 'task-1');
  assert.equal(submits, 1);
  assert.equal(polls, 3);
});

test('Bailian polling exhaustion includes task id; transient download failure retries', async (t) => {
  let polls = 0;
  let downloads = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = String(input);
    if (url === submitUrl) return Response.json({ output: { task_id: 'task-1', task_status: 'PENDING' } });
    if (url === taskUrl) {
      polls++;
      if (polls <= 2) return Response.json({ code: 'Throttling', message: 'flow control' }, { status: 503 });
      return Response.json({ output: { task_id: 'task-1', task_status: 'SUCCEEDED', video_url: clip } });
    }
    if (url === clip) {
      downloads++;
      if (downloads === 1) return new Response('bad gateway', { status: 503 });
      return new Response(mp4, { headers: { 'content-type': 'video/mp4' } });
    }
    throw new Error(`Unexpected fetch ${url}`);
  });
  const result = await generateBailianVideo(
    { baseUrl, apiKey: key, model: 'happywan', prompt: 'fox', mode: 'text-to-video' },
    { pollIntervalMs: 1, retryBaseDelayMs: 1, maxWaitMs: 5_000, maxDownloadAttempts: 3 },
  );
  assert.equal(result.predictionId, 'task-1');
  assert.equal(polls, 3);
  assert.equal(downloads, 2);

  polls = 100;
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = String(input);
    if (url === submitUrl) return Response.json({ output: { task_id: 'task-1', task_status: 'PENDING' } });
    if (url === taskUrl) return Response.json({ code: 'Throttling', message: 'flow control' }, { status: 503 });
    throw new Error(`Unexpected fetch ${url}`);
  });
  await assert.rejects(
    generateBailianVideo(
      { baseUrl, apiKey: key, model: 'happywan', prompt: 'fox', mode: 'text-to-video' },
      { pollIntervalMs: 1, retryBaseDelayMs: 1, maxWaitMs: 10 },
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /task-1/);
      return true;
    },
  );
});

test('Bailian abort error keeps the remote task id', async (t) => {
  const controller = new AbortController();
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = String(input);
    if (url === submitUrl) return Response.json({ output: { task_id: 'task-1', task_status: 'PENDING' } });
    if (url === taskUrl) return Response.json({ output: { task_id: 'task-1', task_status: 'PENDING' } });
    throw new Error(`Unexpected fetch ${url}`);
  });
  await assert.rejects(
    generateBailianVideo(
      {
        baseUrl, apiKey: key, model: 'happywan', prompt: 'fox', mode: 'text-to-video', signal: controller.signal,
        onProgress: (status) => { if (status === 'pending') controller.abort(); },
      },
      { pollIntervalMs: 1, retryBaseDelayMs: 1, maxWaitMs: 5_000 },
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, 'AbortError');
      assert.match(error.message, /task-1/);
      assert.equal((error as Error & { taskId?: string }).taskId, 'task-1');
      return true;
    },
  );
});

test('Bailian payload fixes: audio flag, defaults, last-frame-only, ratios, seed scope', async (t) => {
  const bodies: Array<Record<string, any>> = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url === submitUrl) {
      bodies.push(JSON.parse(String(init.body)));
      return Response.json({ output: { task_id: 'task-1', task_status: 'PENDING' } });
    }
    if (url === taskUrl) return Response.json({ output: { task_id: 'task-1', task_status: 'SUCCEEDED', video_url: clip } });
    if (url === clip) return new Response(mp4, { headers: { 'content-type': 'video/mp4' } });
    throw new Error(`Unexpected fetch ${url}`);
  });
  const run = (
    opts: Omit<BailianVideoOptions, 'baseUrl' | 'apiKey' | 'prompt'> & Partial<Pick<BailianVideoOptions, 'prompt'>>,
  ) => generateBailianVideo({ baseUrl, apiKey: key, prompt: 'fox', ...opts });

  await run({ model: 'happywan', mode: 'text-to-video', generateAudio: false, duration: 2, resolution: '480p', aspectRatio: '16:9' });
  assert.deepEqual(bodies.at(-1)?.parameters, {
    reference_task_type: 'auto', resolution: '480P', ratio: '16:9', duration: 2, audio: false, watermark: false,
  });

  await run({ model: 'happywan', mode: 'reference-to-video', referenceImages: [makeValidPng()], generateAudio: false, aspectRatio: '16:9' });
  assert.equal(bodies.at(-1)?.parameters.reference_task_type, 'reference');
  assert.equal(bodies.at(-1)?.parameters.audio, false);

  await run({ model: 'happywan', mode: 'text-to-video' });
  assert.equal(bodies.at(-1)?.parameters.resolution, '1080P');
  assert.equal(bodies.at(-1)?.parameters.duration, 5);

  await run({ model: 'happywan', mode: 'first-last-frame', lastImage: makeValidPng(0, 255, 0) });
  assert.deepEqual(bodies.at(-1)?.input.media.map((entry: { type: string }) => entry.type), ['last_frame']);
  assert.equal(bodies.at(-1)?.parameters.reference_task_type, 'auto');

  await run({ model: 'happyhorse-1.1-t2v', mode: 'text-to-video', aspectRatio: '4:5', extraParams: { seed: 42 } });
  assert.equal(bodies.at(-1)?.parameters.ratio, '4:5');
  assert.equal(bodies.at(-1)?.parameters.seed, 42);

  await run({ model: 'wan3.0-video', mode: 'text-to-video', aspectRatio: '21:9' });
  assert.equal(bodies.at(-1)?.parameters.ratio, '21:9');

  await run({ model: 'happywan', mode: 'text-to-video', extraParams: { seed: 42 } });
  assert.equal(bodies.at(-1)?.parameters.seed, undefined);
});

test('Bailian model metadata follows docs and does not fabricate models or resolutions', () => {
  assert.deepEqual(bailianVideoSpec('happyhorse-1.0-r2v')?.resolutions, ['720p', '1080p']);
  assert.equal(bailianVideoSpec('happywan-t2v'), undefined);
  assert.equal(bailianVideoSpec('happywan-ref'), undefined);
  assert.equal(bailianVideoSpec('happywan-prime')?.id, 'happywan-prime');
  assert.notEqual(bailianVideoSpec('happywan-prime')?.displayName, bailianVideoSpec('happywan')?.displayName);
  assert.ok(bailianVideoSpec('happyhorse-1.1-t2v')?.aspectRatios.includes('4:5'));
  assert.ok(bailianVideoSpec('happyhorse-1.1-r2v')?.aspectRatios.includes('9:21'));
  const happywan = bailianVideoSpec('happywan');
  assert.deepEqual(happywan?.supportedModes, ['text-to-video', 'image-to-video', 'first-last-frame', 'reference-to-video']);
  assert.equal(happywan?.defaultResolution, '1080p');
  assert.ok(happywan?.durations.includes(7));
  const happywanDescriptor = bailianVideoDescriptor(happywan!, 'bailian');
  assert.ok(getAllowedDurations(happywanDescriptor).includes(7));
  assert.equal(reconcileNodeParamsForModel('video', { durationSec: 7 }, happywanDescriptor).durationSec, undefined);
  assert.ok(bailianVideoSpec('happyhorse-1.1-t2v')?.durations.includes(7));
  assert.ok(bailianVideoSpec('wan3.0-video')?.durations.includes(7));
  assert.ok(bailianVideoSpec('happywan-prime')?.resolutions.includes('4k'));
  assert.equal(happywan?.supportsTailFrameOnly, true);
  assert.equal(bailianVideoSpec('wan3.0-video')?.supportsTailFrameOnly, false);
  assert.equal(normalizeVideoMode(undefined, 'happywan'), 'text-to-video');
  assert.equal(normalizeVideoMode('first-last-frame', 'wan2.7-i2v'), 'first-last-frame');
  assert.equal(isBailianBaseUrl('https://coding.dashscope.aliyuncs.com/v1'), false);
  assert.equal(requiresCompatibleKey('bailian', baseUrl), true);
});

test('Bailian catalog marks seeded video models unavailable when /models rejects auth; keyless provider requires key', async (t) => {
  const service = await makeService(t, { apiKey: '' });
  const providers = await service.listProviders();
  const bailian = providers.find((p) => p.id === 'bailian');
  assert.equal(bailian && requiresCompatibleKey(bailian.id, bailian.baseUrl ?? ''), true);

  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = String(input);
    if (url === `${baseUrl}/models`) return Response.json({ code: 'InvalidApiKey', message: 'bad key' }, { status: 401 });
    throw new Error(`Unexpected fetch ${url}`);
  });
  const models = await listCompatibleModels({ providerId: 'bailian-401', baseUrl, apiKey: 'bad-key', forceRefresh: true });
  for (const id of ['happywan', 'happyhorse-1.1-t2v', 'wan3.0-video']) {
    const model = models.find((entry) => entry.id === id);
    assert.equal(model?.available, false, `${id} should be unavailable after 401`);
    assert.match(model?.disabledReason ?? '', /401/);
  }
});


test('Bailian rejects incompatible media modes and forwards OSS references unchanged', async (t) => {
  let submits = 0;
  let captured: Record<string, any> | undefined;
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url === submitUrl) {
      submits++;
      captured = JSON.parse(String(init.body));
      return Response.json({ code: 'FixtureStop', message: 'captured' }, { status: 400 });
    }
    throw new Error(`Unexpected fetch ${url}`);
  });
  const request = (opts: Partial<BailianVideoOptions>) => generateBailianVideo({
    baseUrl, apiKey: key, prompt: 'test', model: 'happywan', mode: 'text-to-video', ...opts,
  });

  await assert.rejects(request({ model: 'happyhorse-1.1-i2v', mode: 'first-last-frame', image: makeValidPng(), lastImage: makeValidPng(0, 255, 0) }),
    /does not accept a last-frame image/);
  await assert.rejects(request({ model: 'happyhorse-1.1-i2v', mode: 'image-to-video', image: makeValidPng(), referenceImages: [makeValidPng(0, 255, 0)] }),
    /cannot mix reference images/);
  await assert.rejects(request({ model: 'wan3.0-video', mode: 'first-last-frame', lastImage: makeValidPng(0, 255, 0) }),
    /requires a first-frame image/);
  await assert.rejects(request({ model: 'wan3.0-video', mode: 'image-to-video', image: makeValidPng(), referenceImages: [makeValidPng(0, 255, 0)] }),
    /cannot mix reference images/);
  await assert.rejects(request({ model: 'happyhorse-1.1-r2v', mode: 'reference-to-video', referenceImages: [makeValidPng()], video: 'https://media.example/ref.mp4' }),
    /does not accept reference videos/);
  assert.equal(submits, 0);

  await assert.rejects(request({
    mode: 'reference-to-video',
    referenceImages: ['oss://dashscope-instant/ref.png'],
    video: 'oss://dashscope-instant/ref.mp4',
    audio: 'oss://dashscope-instant/ref.mp3',
  }), /HTTP 400/);
  assert.deepEqual(captured?.input.media, [
    { type: 'reference_image', url: 'oss://dashscope-instant/ref.png' },
    { type: 'reference_video', url: 'oss://dashscope-instant/ref.mp4' },
    { type: 'reference_audio', url: 'oss://dashscope-instant/ref.mp3' },
  ]);
});

test('Bailian polling retries when the response body disconnects after headers', async (t) => {
  let polls = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = String(input);
    if (url === submitUrl) return Response.json({ output: { task_id: 'task-1', task_status: 'PENDING' } });
    if (url === taskUrl) {
      polls++;
      if (polls === 1) {
        return new Response(new ReadableStream({
          start(controller) { controller.error(new Error('socket reset while reading poll body')); },
        }), { status: 200 });
      }
      return Response.json({ output: { task_id: 'task-1', task_status: 'SUCCEEDED', video_url: clip } });
    }
    if (url === clip) return new Response(mp4, { headers: { 'content-type': 'video/mp4' } });
    throw new Error(`Unexpected fetch ${url}`);
  });
  const result = await generateBailianVideo(
    { baseUrl, apiKey: key, model: 'happywan', prompt: 'fox', mode: 'text-to-video' },
    { pollIntervalMs: 1, retryBaseDelayMs: 1, maxWaitMs: 5_000 },
  );
  assert.equal(result.predictionId, 'task-1');
  assert.equal(polls, 2);
});

test('Bailian error sanitizer trims keys and redacts OSS and data URLs', async (t) => {
  const secret = `${key}-trimmed`;
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    code: 'InvalidParameter',
    message: `Incorrect key ${secret}; bad media oss://bucket/video.mp4?Signature=secret-token; data:image/png;base64,SECRET`,
  }, { status: 400 }));
  await assert.rejects(
    generateBailianVideo({ baseUrl, apiKey: `${secret}   `, model: 'happywan', prompt: 'fox', mode: 'text-to-video' }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, new RegExp(secret));
      assert.doesNotMatch(error.message, /oss:\/\/|Signature=|data:image|SECRET/);
      assert.match(error.message, /\*\*\*/);
      return true;
    },
  );
});

test('Bailian base64 MIME types match documented image and audio formats', async (t) => {
  let captured: Record<string, any> | undefined;
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    if (String(input) === submitUrl) {
      captured = JSON.parse(String(init.body));
      return Response.json({ code: 'FixtureStop', message: 'captured' }, { status: 400 });
    }
    throw new Error(`Unexpected fetch ${String(input)}`);
  });
  const bmp = Buffer.from('BM' + '0'.repeat(60), 'ascii');
  const gif = Buffer.from('GIF89a' + '0'.repeat(60), 'ascii');
  await assert.rejects(generateBailianVideo({
    baseUrl, apiKey: key, model: 'happywan', prompt: 'animate', mode: 'reference-to-video',
    referenceImages: [bmp, gif], audio: makeValidWav(),
  }), /HTTP 400/);
  const media = captured?.input.media as Array<{ type: string; url: string }>;
  assert.equal(media[0].url.startsWith('data:image/bmp;base64,'), true);
  assert.equal(media[1].url.startsWith('data:image/gif;base64,'), true);
  assert.equal(media[2].type, 'reference_audio');
  assert.equal(media[2].url.startsWith('data:audio/wav;base64,'), true);
});

test('Bailian HappyWan Prime accepts documented 4K for text-to-video and rejects it for image-to-video', async (t) => {
  let captured: Record<string, any> | undefined;
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    if (String(input) === submitUrl) {
      captured = JSON.parse(String(init.body));
      return Response.json({ code: 'FixtureStop', message: 'captured' }, { status: 400 });
    }
    throw new Error(`Unexpected fetch ${String(input)}`);
  });
  await assert.rejects(generateBailianVideo({
    baseUrl, apiKey: key, model: 'happywan-prime', prompt: 'fox', mode: 'text-to-video', resolution: '4K',
  }), /HTTP 400/);
  assert.equal(captured?.parameters?.resolution, '4K');
  await assert.rejects(generateBailianVideo({
    baseUrl, apiKey: key, model: 'happywan-prime', prompt: 'fox', mode: 'image-to-video',
    image: makeValidPng(), resolution: '4K',
  }), /4K resolution is not supported/);
});

async function workflowHarness(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-bailian-workflow-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = new ProviderService(path.join(root, 'config.json'));
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider({ id: 'atlascloud', enabled: false });
  await service.upsertProvider({ id: 'bailian', kind: 'openai-compatible', enabled: true, baseUrl, apiKey: key });
  const store = new ProjectStore(root);
  const submits: Array<Record<string, any>> = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url === `${baseUrl}/models`) return Response.json({ data: [{ id: 'happywan' }, { id: 'happywan-prime' }] });
    if (url === submitUrl && init.method === 'POST') {
      submits.push(JSON.parse(String(init.body)));
      return Response.json({ output: { task_id: 'task-1', task_status: 'PENDING' } });
    }
    if (url === taskUrl) return Response.json({ output: { task_id: 'task-1', task_status: 'SUCCEEDED', video_url: clip } });
    if (url === clip) return new Response(mp4, { headers: { 'content-type': 'video/mp4' } });
    throw new Error(`Unexpected fetch ${url}`);
  });
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  return { service, store, executor, submits };
}

test('Workflow adapter submits first-frame, frame-pair and tail-only Bailian inputs without mixing references', async (t) => {
  const { store, executor, submits } = await workflowHarness(t);
  const scenarios = [
    { mode: 'image-to-video', frames: ['first'], expected: ['first_frame'] },
    { mode: 'first-last-frame', frames: ['first', 'last'], expected: ['first_frame', 'last_frame'] },
    { mode: 'first-last-frame', frames: ['last'], expected: ['last_frame'] },
  ] as const;
  for (const [index, scenario] of scenarios.entries()) {
    const { project, canvas } = await store.createProject({ name: `frame-${index}`, kind: 'video' });
    const target = await store.addNode(project.id, canvas.id, {
      type: 'video',
      data: {
        model: 'happywan', providerId: 'bailian', mode: scenario.mode, prompt: 'animate the scene',
        aspectRatio: '16:9', durationSec: 2, resolution: '480p',
      },
    });
    for (const frame of scenario.frames) {
      const asset = await store.saveAssetBuffer(project.id, {
        filename: `${frame}.png`, buffer: makeValidPng(frame === 'first' ? 10 : 200, 20, 30), kind: 'image',
      });
      const source = await store.addNode(project.id, canvas.id, { type: 'image', data: { model: 'mock-image', outputAssets: [asset] } });
      await store.connectNodes(project.id, canvas.id, {
        source: source.node.id, target: target.node.id, sourceHandle: 'out_image', targetHandle: frame === 'first' ? 'first_frame' : 'last_frame',
      });
    }
    const before = submits.length;
    await executor.runNode(project.id, canvas.id, target.node.id);
    assert.equal(submits.length, before + 1, `one submission for ${scenario.mode}/${scenario.frames.join('+')}`);
    const media = submits.at(-1)!.input.media as Array<{ type: string }>;
    assert.deepEqual(media.map((entry) => entry.type), scenario.expected, `media types for ${scenario.mode}/${scenario.frames.join('+')}`);
  }
});

test('Bailian workflow forwards a reference audio track through compatible preflight', async (t) => {
  const { store, executor, submits } = await workflowHarness(t);
  const { project, canvas } = await store.createProject({ name: 'Reference audio', kind: 'video' });
  const audio = await store.saveAssetBuffer(project.id, { filename: 'ref.wav', buffer: makeValidWav(), kind: 'audio' });
  const source = await store.addNode(project.id, canvas.id, { type: 'audio', data: { outputAssets: [audio] } });
  const { node } = await store.addNode(project.id, canvas.id, {
    type: 'video', data: { model: 'happywan', providerId: 'bailian', mode: 'reference-to-video', prompt: 'fox' },
  });
  await store.connectNodes(project.id, canvas.id, {
    source: source.node.id, target: node.id, sourceHandle: 'out_audio', targetHandle: 'ref_audio',
  });
  await executor.runNode(project.id, canvas.id, node.id);
  assert.equal(submits[0].input.media[0].type, 'reference_audio');
});

test('Bailian checks confirmed settings and recovers an accepted order without resubmitting', async (t) => {
  const { service, store, executor, submits } = await workflowHarness(t);
  const { project, canvas } = await store.createProject({ name: 'Bailian recovery', kind: 'video' });
  const { node } = await store.addNode(project.id, canvas.id, {
    type: 'video', data: { model: 'happywan', providerId: 'bailian', mode: 'text-to-video', prompt: 'fox' },
  });
  const run = (resolution: string) => executor.runNode(project.id, canvas.id, node.id, {
    expectedVideoSpecs: { [node.id]: { durationSec: 5, resolution } },
  });
  await assert.rejects(run('720p'), /Video settings changed/);
  assert.equal(submits.length, 0);
  const controller = new AbortController();
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const response = await fetch(input, init);
    if (String(input) === submitUrl) controller.abort();
    return response;
  });
  await assert.rejects(executor.runNode(project.id, canvas.id, node.id, {
    signal: controller.signal, expectedVideoSpecs: { [node.id]: { durationSec: 5, resolution: '1080p' } },
  }));
  const order = (await store.getProject(project.id)).videoOrders![0];
  assert.equal(order.taskId, 'task-1');
  assert.equal(order.status, 'pending');
  assert.equal(order.take.resolution, '1080p');
  assert.deepEqual(order.compatible, { providerId: 'bailian', protocol: 'bailian-video' });
  const resumed = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  assert.equal((await resumed.recoverVideoOrder(project.id, order.id)).status, 'saved');
  assert.equal(submits.length, 1);
});

test('Bailian still rejects genuine extra references in frame modes and accepts a repeated selected frame', async (t) => {
  let submits = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = String(input);
    if (url === submitUrl) {
      submits += 1;
      return Response.json({ output: { task_id: 'task-1', task_status: 'PENDING' } });
    }
    if (url === taskUrl) return Response.json({ output: { task_id: 'task-1', task_status: 'SUCCEEDED', video_url: clip } });
    if (url === clip) return new Response(mp4, { headers: { 'content-type': 'video/mp4' } });
    throw new Error(`Unexpected fetch ${url}`);
  });
  const first = makeValidPng(255, 0, 0);
  const extra = makeValidPng(0, 255, 0);
  await assert.rejects(
    generateBailianVideo({
      baseUrl, apiKey: key, model: 'happywan', prompt: 'animate', mode: 'image-to-video',
      image: first, referenceImages: [first, extra],
    }),
    /cannot mix reference images/,
  );
  assert.equal(submits, 0);
  const body = await generateBailianVideo(
    { baseUrl, apiKey: key, model: 'happywan', prompt: 'animate', mode: 'image-to-video', image: first, referenceImages: [first] },
    { pollIntervalMs: 1 },
  );
  assert.equal(body.predictionId, 'task-1');
  assert.equal(submits, 1);
});

test('Bailian checks FFmpeg before dispatch and submits nothing when it is missing', async (t) => {
  let posts = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    if (String(input) === submitUrl) posts += 1;
    throw new Error(`Unexpected fetch ${String(input)}`);
  });
  let guards = 0;
  await assert.rejects(
    generateBailianVideo(
      {
        baseUrl, apiKey: key, model: 'happywan', prompt: 'fox', mode: 'text-to-video',
        beforeDispatch: async () => { guards += 1; },
      },
      { resolveBinaries: async () => ({ ffmpeg: undefined, ffprobe: undefined }) },
    ),
    /FFmpeg before generating Bailian videos/,
  );
  assert.equal(posts, 0);
  assert.equal(guards, 0);
});

test('Bailian catalog keeps a 401-rejected key unavailable during backoff and recovers on a successful retry', async (t) => {
  let gets = 0;
  let authorized = false;
  let posts = 0;
  const token = `Bearer ${key}-reject-401`;
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url === `${baseUrl}/models`) {
      gets += 1;
      return authorized
        ? Response.json({ data: [{ id: 'happywan' }, { id: 'qwen3.8-max' }] })
        : Response.json({ code: 'InvalidApiKey', message: 'Invalid API-key provided.' }, { status: 401 });
    }
    if (url === submitUrl && init.method === 'POST') {
      posts += 1;
      return Response.json({ output: { task_id: 'task-1', task_status: 'PENDING' } });
    }
    if (url === taskUrl) return Response.json({ output: { task_id: 'task-1', task_status: 'SUCCEEDED', video_url: clip } });
    if (url === clip) return new Response(mp4, { headers: { 'content-type': 'video/mp4' } });
    throw new Error(`Unexpected fetch ${url}`);
  });
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-bailian-reject-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = new ProviderService(path.join(root, 'config.json'));
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider({ id: 'atlascloud', enabled: false });
  const providerId = 'bailian-reject-401';
  await service.upsertProvider({ id: providerId, kind: 'openai-compatible', enabled: true, baseUrl, apiKey: `${key}-reject-401` });

  const first = await listCompatibleModels({ providerId, baseUrl, apiKey: `${key}-reject-401`, forceRefresh: true });
  assert.equal(gets, 1);
  for (const id of ['happywan', 'wan3.0-video', 'happyhorse-1.1-t2v']) {
    assert.equal(first.find((entry) => entry.id === id)?.available, false, `${id} unavailable after 401`);
    assert.match(first.find((entry) => entry.id === id)?.disabledReason ?? '', /401/);
  }
  assert.equal(token.length > 0, true);

  // Immediate repeat lookup falls inside backoff: no second GET, yet models stay rejected.
  const second = await listCompatibleModels({ providerId, baseUrl, apiKey: `${key}-reject-401`, forceRefresh: true });
  assert.equal(gets, 1);
  assert.equal(second.find((entry) => entry.id === 'happywan')?.available, false);
  assert.match(second.find((entry) => entry.id === 'happywan')?.disabledReason ?? '', /401/);

  await assert.rejects(
    service.generateVideo({ providerId, model: 'happywan', prompt: 'fox', mode: 'text-to-video' }),
    /currently unavailable|unavailable/,
  );
  assert.equal(posts, 0);

  const providers = await service.listProviders();
  const account = { mode: 'byok' as const, signedIn: false, connectorInstalled: false, checkedAt: '' };
  const node = {
    id: 'clip', type: 'video' as const, position: { x: 0, y: 0 },
    data: {
      label: 'Clip', nodeType: 'video' as const, title: 'Clip', status: 'idle' as const,
      model: 'happywan', providerId, mode: 'text-to-video',
    },
  };
  assert.equal(needsProviderSetupForNode(node, account, providers, true, second), true);
  assert.equal(needsProviderSetupForNode(node, account, providers, true, []), false);
  assert.equal(compatibleVideoResolution(undefined, providers.find(p => p.id === providerId), node.data.model), '1080p');

  authorized = true;
  const recovered = await listCompatibleModels({ providerId, baseUrl, apiKey: `${key}-reject-401`, forceRefresh: true, retry: 'manual' });
  assert.equal(gets, 2);
  assert.notEqual(recovered.find((entry) => entry.id === 'happywan')?.available, false);
  assert.equal(needsProviderSetupForNode(node, account, providers, true, recovered), false);
  const result = await service.generateVideo({ providerId, model: 'happywan', prompt: 'fox', mode: 'text-to-video' });
  assert.equal(result.predictionId, 'task-1');
  assert.equal(posts, 1);
});

test('Bailian catalog keeps a 403-rejected key unavailable during backoff', async (t) => {
  let gets = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = String(input);
    if (url === `${baseUrl}/models`) {
      gets += 1;
      return Response.json({ code: 'AccessDenied', message: 'forbidden' }, { status: 403 });
    }
    throw new Error(`Unexpected fetch ${url}`);
  });
  const providerId = 'bailian-reject-403';
  const opts = { providerId, baseUrl, apiKey: `${key}-reject-403`, forceRefresh: true };
  const first = await listCompatibleModels(opts);
  assert.equal(gets, 1);
  assert.equal(first.find((entry) => entry.id === 'happywan')?.available, false);
  assert.match(first.find((entry) => entry.id === 'happywan')?.disabledReason ?? '', /403/);
  const second = await listCompatibleModels(opts);
  assert.equal(gets, 1);
  assert.equal(second.find((entry) => entry.id === 'happywan')?.available, false);
});

test('unpinned happywan-prime stays on AtlasCloud even when Bailian advertises Prime', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-bailian-alias-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = new ProviderService(path.join(root, 'config.json'));
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider({ id: 'atlascloud', kind: 'atlascloud', enabled: true, apiKey: 'atlas-key' });
  await service.upsertProvider({ id: 'bailian', kind: 'openai-compatible', enabled: true, baseUrl, apiKey: key });
  let bailianCatalog = ['happywan'];
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = String(input);
    if (url === 'https://api.atlascloud.ai/api/v1/models') return Response.json({ data: [] });
    if (url === `${baseUrl}/models`) return Response.json({ data: bailianCatalog.map((id) => ({ id })) });
    throw new Error(`Unexpected fetch ${url}`);
  });
  const atlas = await service.resolveModel('happywan-prime', 'video');
  assert.equal(atlas.provider.id, 'atlascloud');
  assert.equal(atlas.model.id, 'alibaba/happywan-prime/image-to-video');

  bailianCatalog = ['happywan', 'happywan-prime'];
  await service.listModels({ refresh: true });
  assert.equal((await service.resolveModel('happywan-prime', 'video')).provider.id, 'atlascloud');
  const bailian = await service.resolveModel('happywan-prime', 'video', 'bailian');
  assert.equal(bailian.provider.id, 'bailian');
  assert.equal(bailian.model.id, 'happywan-prime');
});

test('Bailian-pinned validation exceptions do not leak to AtlasCloud-pinned happywan', () => {
  const node = (providerId: string) => ({
    id: 'clip', type: 'video' as const, position: { x: 0, y: 0 },
    data: {
      label: 'Clip', nodeType: 'video' as const, title: 'Clip', status: 'idle' as const,
      model: 'happywan', providerId, mode: 'first-last-frame',
    },
  });
  const catalog = [bailianVideoDescriptor(bailianVideoSpec('happywan')!, 'bailian')];
  assert.equal(reviewModel(node('bailian'), catalog)?.providerId, 'bailian');
  assert.equal(reviewModel(node(''), catalog)?.providerId, 'atlascloud');
  const tailOnly = {
    combinedPrompt: 'test', directImageCount: 1, hasDirectFirstFrame: false, hasDirectLastFrame: true,
    directVideoCount: 0, directAudioCount: 0,
  };
  assert.equal(validateResolvedNodeInputs({ ...tailOnly, node: node('atlascloud') })?.code, 'video_flf_missing_first_frame');
  assert.equal(validateResolvedNodeInputs({ ...tailOnly, node: node('bailian') }), null);
  // A loaded catalog that knows only AtlasCloud models must not treat happywan as Bailian.
  const atlasModels = [{
    id: 'alibaba/happywan/image-to-video', name: 'HappyWan', displayName: 'HappyWan',
    providerId: 'atlascloud', providerKind: 'atlascloud' as const, modality: 'video' as const,
    categories: ['IMAGE-TO-VIDEO'], costTier: 'standard' as const,
  }];
  assert.equal(
    validateResolvedNodeInputs({ ...tailOnly, node: node(''), models: atlasModels })?.code,
    'video_flf_missing_first_frame',
  );
});
