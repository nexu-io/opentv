import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { generateBailianVideo } from '../server/providers/bailian.ts';
import { listCompatibleModels } from '../server/providers/compatible.ts';
import { ProviderService } from '../server/providers/store.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { BAILIAN_VIDEO_SPECS, isBailianBaseUrl } from '../shared/bailian.ts';
import { normalizeVideoMode, validateCanvasNodeInputs, validateResolvedNodeInputs } from '../shared/node-validation.ts';
import { needsProviderSetupForNode } from '../web/src/utils/providerReadiness.ts';
import { makeValidPng, makeValidWav } from './fixtures/media.ts';

const apiBase = 'https://token-plan.cn-beijing.maas.aliyuncs.com';
const baseUrl = `${apiBase}/compatible-mode/v1`;
const key = 'sk-sp-mock-secret-value';
const submitUrl = `${apiBase}/api/v1/services/aigc/video-generation/video-synthesis`;
const taskUrl = `${apiBase}/api/v1/tasks/task-1`;
const clip = 'https://media.example/generated.mp4';
const mp4 = execFileSync((await resolveMediaBinaries()).ffmpeg!, [
  '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:d=1', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', '-',
]);

interface RecordedCall {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
}

async function setup(t: TestContext, options: {
  catalogIds?: string[];
  submitStatus?: number;
  submitBody?: unknown;
  taskStatus?: string;
} = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-bailian-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = new ProviderService(path.join(root, 'config.json'));
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider({ id: 'atlascloud', enabled: false });
  await service.upsertProvider({ id: 'bailian', kind: 'openai-compatible', enabled: true, baseUrl, apiKey: key });
  const calls: RecordedCall[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    const headers = new Headers(init.headers);
    let body: unknown;
    if (init.body) {
      try {
        body = JSON.parse(String(init.body));
      } catch {
        body = String(init.body);
      }
    }
    calls.push({ url, method, headers, body });
    if (url === `${baseUrl}/models`) {
      return Response.json({ data: (options.catalogIds ?? ['qwen3.8-max', 'happywan', 'happyhorse-1.1-t2v']).map((id) => ({ id })) });
    }
    if (url === 'https://api.atlascloud.ai/api/v1/models') return Response.json({ data: [] });
    if (url === submitUrl && method === 'POST') {
      if (options.submitStatus && options.submitStatus >= 400) {
        return Response.json(options.submitBody ?? { code: 'InvalidApiKey', message: 'Invalid API-key provided.' }, { status: options.submitStatus });
      }
      return Response.json({ output: { task_id: 'task-1', task_status: 'PENDING' }, request_id: 'req-submit' });
    }
    if (url === taskUrl) {
      const status = options.taskStatus ?? 'SUCCEEDED';
      if (status === 'FAILED') {
        return Response.json({
          output: { task_id: 'task-1', task_status: 'FAILED', code: 'InvalidParameter', message: 'bad prompt' },
          request_id: 'req-task',
        });
      }
      return Response.json({
        output: { task_id: 'task-1', task_status: status, ...(status === 'SUCCEEDED' ? { video_url: clip } : {}) },
        request_id: 'req-task',
      });
    }
    if (url === clip) return new Response(mp4, { headers: { 'content-type': 'video/mp4' } });
    throw new Error(`Unexpected fetch ${method} ${url}`);
  });
  return { service, calls };
}

test('Bailian catalog exposes Token Plan video models as video even if /models echoes their IDs', async (t) => {
  const { service } = await setup(t);
  const models = await service.listModels({ providerId: 'bailian' });
  assert.equal(new Set(models.map((model) => model.id)).size, models.length);
  const text = models.find((model) => model.id === 'qwen3.8-max');
  assert.equal(text?.modality, 'text');
  for (const spec of BAILIAN_VIDEO_SPECS) {
    const model = models.find((entry) => entry.id === spec.id);
    assert.equal(model?.modality, 'video', `${spec.id} should be video`);
    assert.equal(model?.providerKind, 'openai-compatible');
    assert.deepEqual(model?.supportedModes, spec.supportedModes);
  }
  const happywan = models.find((model) => model.id === 'happywan');
  assert.equal(happywan?.supportsFirstLastFrame, true);
  assert.equal(happywan?.supportsReferenceImages, true);
  assert.equal(happywan?.supportsAudioOutput, true);

  const tested = await service.testProvider('bailian');
  assert.equal(tested.ok, true);
  const catalog = await service.testProvider('bailian', { catalogOnly: true });
  assert.equal(catalog.ok, true);
  assert.equal(catalog.models?.find((model) => model.id === 'happywan')?.modality, 'video');
});

test('Bailian HappyWan resolves as video and submits the native DashScope async task', async (t) => {
  const { service, calls } = await setup(t);
  const resolved = await service.resolveModel('happywan', 'video', 'bailian', undefined, { requireProvider: true });
  assert.equal(resolved.provider.id, 'bailian');
  assert.equal(resolved.model.id, 'happywan');
  assert.equal(resolved.model.modality, 'video');
  await assert.rejects(service.resolveModel('happywan', 'video'));
  await assert.rejects(service.resolveModel('wan3.0-video', 'video'));

  const result = await service.generateVideo({
    model: 'happywan',
    providerId: 'bailian',
    prompt: 'A fox runs across snow',
    mode: 'text-to-video',
    duration: 5,
    resolution: '720p',
    aspectRatio: '9:16',
  });
  assert.equal(result.predictionId, 'task-1');
  assert.equal(result.outputs[0].mimeType, 'video/mp4');
  assert.ok(result.outputs[0].buffer.equals(mp4));

  const submit = calls.find((call) => call.url === submitUrl);
  assert.ok(submit);
  assert.equal(submit.method, 'POST');
  assert.equal(submit.headers.get('authorization'), `Bearer ${key}`);
  assert.equal(submit.headers.get('x-dashscope-async'), 'enable');
  assert.deepEqual(submit.body, {
    model: 'happywan',
    input: { prompt: 'A fox runs across snow' },
    parameters: { reference_task_type: 'auto', resolution: '720P', ratio: '9:16', duration: 5, watermark: false },
  });
  const poll = calls.find((call) => call.url === taskUrl);
  assert.ok(poll);
  assert.equal(poll.method, 'GET');
  assert.equal(poll.headers.get('authorization'), `Bearer ${key}`);
});

test('unpinned happywan retains the AtlasCloud alias and explicit Bailian prompt-only defaults to t2v', async (t) => {
  const { service, calls } = await setup(t);
  await service.upsertProvider({ id: 'atlascloud', kind: 'atlascloud', enabled: true, apiKey: 'atlas-key' });
  const resolved = await service.resolveModel('happywan', 'video', undefined, undefined, { mode: 'text-to-video' });
  assert.equal(resolved.provider.id, 'atlascloud');
  assert.equal(resolved.model.id, 'alibaba/happywan/image-to-video');

  const result = await service.generateVideo({ model: 'happywan', providerId: 'bailian', prompt: 'A fox in snow' });
  assert.equal(result.predictionId, 'task-1');
  const submit = calls.filter((call) => call.url === submitUrl).at(-1)?.body as {
    input: { prompt: string };
    parameters: Record<string, unknown>;
  };
  assert.equal(submit.input.prompt, 'A fox in snow');
  assert.equal(submit.parameters.reference_task_type, 'auto');
});

test('pinned happywan stays routed to Bailian when another compatible catalog fails', async (t) => {
  const { service } = await setup(t);
  await service.upsertProvider({
    id: 'failing-relay',
    kind: 'openai-compatible',
    enabled: true,
    baseUrl: 'https://failing-relay.example/v1',
    apiKey: 'relay-key',
  });
  const resolved = await service.resolveModel('happywan', 'video', 'bailian');
  assert.equal(resolved.provider.id, 'bailian');
  assert.equal(resolved.model.id, 'happywan');
});

test('Bailian media modes map first/last frames and references to the DashScope schema', async (t) => {
  const { service, calls } = await setup(t);
  await service.generateVideo({
    model: 'happywan',
    providerId: 'bailian',
    prompt: 'Morph between these two frames',
    mode: 'first-last-frame',
    image: makeValidPng(255, 0, 0),
    lastImage: makeValidPng(0, 255, 0),
    duration: 4,
    resolution: '480p',
    aspectRatio: 'auto',
  });
  const first = calls.find((call) => call.url === submitUrl)?.body as {
    input: { prompt: string; media: Array<{ type: string; url: string }> };
    parameters: Record<string, unknown>;
  };
  assert.deepEqual(first.input.media.map((entry) => entry.type), ['first_frame', 'last_frame']);
  assert.match(first.input.media[0].url, /^data:image\/png;base64,/);
  assert.equal(first.parameters.reference_task_type, 'auto');
  assert.equal(first.parameters.resolution, '480P');
  assert.equal(first.parameters.ratio, 'adaptive');
  assert.equal(first.parameters.duration, 4);

  await service.generateVideo({
    model: 'happywan',
    providerId: 'bailian',
    prompt: 'Use 图1 and 图2 together',
    mode: 'reference-to-video',
    referenceImages: [makeValidPng(10, 20, 30), makeValidPng(40, 50, 60)],
    aspectRatio: '16:9',
  });
  const second = calls.filter((call) => call.url === submitUrl).at(-1)?.body as {
    input: { media: Array<{ type: string; url: string }> };
    parameters: Record<string, unknown>;
  };
  assert.deepEqual(second.input.media.map((entry) => entry.type), ['reference_image', 'reference_image']);
  assert.equal(second.parameters.reference_task_type, 'reference');
  assert.equal(second.parameters.ratio, '16:9');

  await service.generateVideo({
    model: 'happyhorse-1.1-i2v',
    providerId: 'bailian',
    prompt: 'Animate this frame',
    image: makeValidPng(1, 2, 3),
    aspectRatio: '9:16',
    duration: 5,
    resolution: '720p',
  });
  const horse = calls.filter((call) => call.url === submitUrl).at(-1)?.body as {
    model: string;
    input: { media: Array<{ type: string }> };
    parameters: Record<string, unknown>;
  };
  assert.equal(horse.model, 'happyhorse-1.1-i2v');
  assert.deepEqual(horse.input.media.map((entry) => entry.type), ['first_frame']);
  assert.equal(horse.parameters.ratio, undefined);
  assert.equal(horse.parameters.reference_task_type, undefined);
  assert.equal(horse.parameters.resolution, '720P');
});

test('Bailian video edit/extend modes are not advertised; reference videos still require a public URL', async (t) => {
  const { calls } = await setup(t);
  await assert.rejects(
    generateBailianVideo({
      baseUrl,
      apiKey: key,
      model: 'happywan',
      prompt: 'Make it cinematic',
      mode: 'video-to-video',
      video: Buffer.from('not-a-url'),
    }),
    /does not support "video-to-video"/,
  );
  assert.equal(calls.filter((call) => call.url === submitUrl).length, 0);

  await assert.rejects(
    generateBailianVideo({
      baseUrl,
      apiKey: key,
      model: 'happywan',
      prompt: 'Use the reference video',
      mode: 'reference-to-video',
      referenceImages: [makeValidPng(1, 2, 3)],
      video: Buffer.from('not-a-url'),
    }),
    /reference_video requires a public http\(s\) URL/,
  );

  await generateBailianVideo({
    baseUrl,
    apiKey: key,
    model: 'happywan',
    prompt: 'Use the reference video',
    mode: 'reference-to-video',
    referenceImages: [makeValidPng(1, 2, 3)],
    video: 'https://media.example/source.mp4',
    aspectRatio: '16:9',
  });
  const reference = calls.find((call) => call.url === submitUrl)?.body as {
    input: { media: Array<{ type: string; url: string }> };
    parameters: Record<string, unknown>;
  };
  assert.equal(reference.input.media.length, 2);
  assert.equal(reference.input.media[0].type, 'reference_image');
  assert.match(reference.input.media[0].url, /^data:image\/png;base64,/);
  assert.deepEqual(reference.input.media[1], { type: 'reference_video', url: 'https://media.example/source.mp4' });
  assert.equal(reference.parameters.reference_task_type, 'reference');
  assert.equal(reference.parameters.ratio, '16:9');
});

test('compatible providers other than Bailian and Ark still reject video; Bailian errors redact the API key', async (t) => {
  const { service } = await setup(t, {
    submitStatus: 400,
    submitBody: { code: 'InvalidApiKey', message: `Invalid API-key provided: ${key}` },
  });
  await service.upsertProvider({ id: 'other-relay', kind: 'openai-compatible', baseUrl: 'https://api.example.invalid/v1', apiKey: 'other-key' });
  await assert.rejects(
    service.resolveModel('happywan', 'video', 'other-relay', undefined, { requireProvider: true }),
    /does not support video/,
  );
  await assert.rejects(
    service.generateVideo({ model: 'happywan', providerId: 'bailian', prompt: 'fox', mode: 'text-to-video' }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Bailian video submission failed \(HTTP 400\)/);
      assert.doesNotMatch(error.message, new RegExp(key));
      return true;
    },
  );
});

test('Bailian base URL detection and dedicated t2v/i2v/r2v video modes stay scoped', () => {
  assert.equal(isBailianBaseUrl('https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'), true);
  assert.equal(isBailianBaseUrl('https://ws123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'), true);
  assert.equal(isBailianBaseUrl('https://dashscope.aliyuncs.com/compatible-mode/v1'), false);
  assert.equal(isBailianBaseUrl('https://coding.dashscope.aliyuncs.com/v1'), false);
  assert.equal(isBailianBaseUrl('https://ark.cn-beijing.volces.com/api/v3'), false);
  assert.equal(isBailianBaseUrl('http://token-plan.cn-beijing.maas.aliyuncs.com'), false);

  assert.equal(normalizeVideoMode('image-to-video', 'happyhorse-1.1-t2v'), 'text-to-video');
  assert.equal(normalizeVideoMode('text-to-video', 'happyhorse-1.1-i2v'), 'image-to-video');
  assert.equal(normalizeVideoMode(undefined, 'happyhorse-1.1-r2v'), 'reference-to-video');
  assert.equal(normalizeVideoMode('first-last-frame', 'happywan'), 'first-last-frame');
  assert.equal(normalizeVideoMode(undefined, 'happywan'), 'text-to-video');
  assert.equal(normalizeVideoMode('first-last-frame', 'wan2.7-i2v'), 'first-last-frame');
});

test('Bailian node validation enforces model-specific frame and reference combinations', () => {
  const check = (model: string, mode: string, input: Partial<Parameters<typeof validateResolvedNodeInputs>[0]>) =>
    validateResolvedNodeInputs({
      node: {
        id: 'clip', type: 'video', position: { x: 0, y: 0 },
        data: { label: 'Clip', nodeType: 'video', title: 'Clip', status: 'idle', model, providerId: 'bailian', mode },
      },
      combinedPrompt: 'test', directImageCount: 0, hasDirectFirstFrame: false, hasDirectLastFrame: false,
      directVideoCount: 0, directAudioCount: 0, ...input,
    });
  assert.equal(check('wan3.0-video', 'first-last-frame', { hasDirectLastFrame: true })?.code, 'video_flf_missing_first_frame');
  assert.equal(check('happyhorse-1.1-i2v', 'image-to-video', {
    directImageCount: 2, hasDirectFirstFrame: true, hasDirectLastFrame: true,
  })?.code, 'video_last_frame_unsupported');
  assert.equal(check('wan3.0-video', 'image-to-video', {
    directImageCount: 2, hasDirectFirstFrame: true, hasExtraReference: true,
  })?.code, 'video_frame_reference_conflict');
  assert.equal(check('happyhorse-1.1-r2v', 'reference-to-video', {
    directImageCount: 1, directVideoCount: 1,
  })?.code, 'video_ref_media_unsupported');
  assert.equal(check('happywan', 'reference-to-video', {
    directImageCount: 1, directVideoCount: 1, directAudioCount: 1,
  })?.code, 'video_ref_video_url_required');
  assert.equal(check('happywan', 'reference-to-video', {
    directImageCount: 1, directAudioCount: 1,
  }), null);
});

test('Bailian OSS image, video and audio references survive service validation', async (t) => {
  const { service, calls } = await setup(t);
  const result = await service.generateVideo({
    model: 'happywan', providerId: 'bailian', prompt: 'Use all references', mode: 'reference-to-video',
    referenceImages: ['oss://dashscope-instant/ref.png'],
    video: 'oss://dashscope-instant/ref.mp4',
    audio: 'oss://dashscope-instant/ref.mp3',
  });
  assert.equal(result.predictionId, 'task-1');
  const submit = calls.find((call) => call.url === submitUrl)?.body as {
    input: { media: Array<{ type: string; url: string }> };
  };
  assert.deepEqual(submit.input.media, [
    { type: 'reference_image', url: 'oss://dashscope-instant/ref.png' },
    { type: 'reference_video', url: 'oss://dashscope-instant/ref.mp4' },
    { type: 'reference_audio', url: 'oss://dashscope-instant/ref.mp3' },
  ]);
});

test('explicit happywan selection requires a credential-ready Bailian provider', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bailian-routing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = new ProviderService(path.join(root, 'config.json'));
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider({ id: 'deepseek', enabled: false });
  await service.upsertProvider({ id: 'atlascloud', kind: 'atlascloud', enabled: true, apiKey: 'atlas-key' });
  await service.upsertProvider({ id: 'bailian', kind: 'openai-compatible', enabled: true, baseUrl });
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = String(input);
    if (url === 'https://api.atlascloud.ai/api/v1/models') return Response.json({ data: [] });
    if (url === `${baseUrl}/models`) return Response.json({ data: [{ id: 'happywan' }] });
    throw new Error(`Unexpected fetch ${url}`);
  });
  const atlas = await service.resolveModel('happywan', 'video');
  assert.equal(atlas.provider.id, 'atlascloud');
  await service.upsertProvider({ id: 'bailian-ready', kind: 'openai-compatible', enabled: true, baseUrl, apiKey: 'sk-ready' });
  assert.equal((await service.resolveModel('happywan', 'video')).provider.id, 'atlascloud');
  await assert.rejects(service.resolveModel('happywan', 'video', 'bailian'));
  const bailian = await service.resolveModel('happywan', 'video', 'bailian-ready');
  assert.equal(bailian.provider.id, 'bailian-ready');
  assert.equal(bailian.model.id, 'happywan');
});

test('Bailian custom models cannot keep known video IDs as text or advertise unsupported video IDs', async (t) => {
  const { service } = await setup(t);
  const models = await listCompatibleModels({
    providerId: 'bailian', baseUrl, apiKey: key, forceRefresh: true,
    customModels: [{ id: 'happywan', name: 'happywan', displayName: 'happywan', providerId: 'bailian', providerKind: 'openai-compatible', modality: 'text', categories: ['LLM'], costTier: 'standard' }],
  });
  assert.equal(models.find((model) => model.id === 'happywan')?.modality, 'video');
  await service.upsertProvider({
    id: 'bailian', customModels: [
      { id: 'happywan-enterprise', name: 'x', displayName: 'x', providerId: 'bailian', providerKind: 'openai-compatible', modality: 'video', categories: [], costTier: 'standard' },
    ],
  });
  const providers = await service.listProviders();
  const account = { mode: 'byok' as const, signedIn: false, connectorInstalled: false, checkedAt: '' };
  const node = {
    id: 'clip', type: 'video' as const, position: { x: 0, y: 0 },
    data: { label: 'Clip', nodeType: 'video' as const, title: 'Clip', status: 'idle' as const,
      model: 'happywan-enterprise', providerId: 'bailian', mode: 'text-to-video' },
  };
  assert.equal(needsProviderSetupForNode(node, account, providers, true, []), true);
  await assert.rejects(
    service.resolveModel('happywan-enterprise', 'video', 'bailian', undefined, { requireProvider: true }),
    /does not support video|ModelUnavailableError/,
  );
});

test('Bailian local reference video is flagged by canvas validation; reference audio paths still reach the workflow provider', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bailian-workflow-ref-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Reference video', kind: 'video' });
  const image = await store.saveAssetBuffer(project.id, { filename: 'ref.png', buffer: makeValidPng(), kind: 'image' });
  const video = await store.saveAssetBuffer(project.id, { filename: 'ref.mp4', buffer: mp4, kind: 'video', mimeType: 'video/mp4' });
  const audio = await store.saveAssetBuffer(project.id, { filename: 'ref.wav', buffer: makeValidWav(), kind: 'audio', mimeType: 'audio/wav' });
  const imageSource = await store.addNode(project.id, canvas.id, { type: 'image', data: { model: 'mock-image', outputAssets: [image] } });
  const videoSource = await store.addNode(project.id, canvas.id, { type: 'video', data: { model: 'mock-video', outputAssets: [video] } });
  const audioSource = await store.addNode(project.id, canvas.id, { type: 'audio', data: { model: 'mock-audio', outputAssets: [audio] } });
  const target = await store.addNode(project.id, canvas.id, {
    type: 'video', data: { model: 'happywan', providerId: 'bailian', mode: 'reference-to-video', prompt: 'Use all references' },
  });
  await store.connectNodes(project.id, canvas.id, { source: imageSource.node.id, target: target.node.id, sourceHandle: 'out_image', targetHandle: 'ref_image' });
  await store.connectNodes(project.id, canvas.id, { source: videoSource.node.id, target: target.node.id, sourceHandle: 'out_video', targetHandle: 'ref_video' });
  await store.connectNodes(project.id, canvas.id, { source: audioSource.node.id, target: target.node.id, sourceHandle: 'out_audio', targetHandle: 'ref_audio' });

  const withLocalVideo = await store.getCanvas(project.id, canvas.id);
  const localIssue = validateCanvasNodeInputs(withLocalVideo, withLocalVideo.nodes.find((node) => node.id === target.node.id)!, { models: [] });
  assert.equal(localIssue?.code, 'video_ref_video_url_required');

  let captured: Record<string, any> | undefined;
  let submissions = 0;
  const executor = new WorkflowExecutor(store, {
    async generateText() { throw new Error('unexpected'); },
    async generateImage() { throw new Error('unexpected'); },
    async generateAudio() { throw new Error('unexpected'); },
    async generateVideo(input: any) {
      submissions += 1;
      captured = input;
      return { outputs: [{ buffer: mp4, mimeType: 'video/mp4' }], model: 'happywan', providerId: 'bailian' };
    },
  });
  await assert.rejects(executor.runNode(project.id, canvas.id, target.node.id), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'video_ref_video_url_required');
    return true;
  });
  assert.equal(submissions, 0);

  await store.disconnectNodes(project.id, canvas.id, { source: videoSource.node.id, target: target.node.id });
  const withoutVideo = await store.getCanvas(project.id, canvas.id);
  assert.equal(validateCanvasNodeInputs(withoutVideo, withoutVideo.nodes.find((node) => node.id === target.node.id)!, { models: [] }), null);
  await executor.runNode(project.id, canvas.id, target.node.id);
  assert.equal(submissions, 1);
  assert.equal(captured?.mode, 'reference-to-video');
  assert.ok(captured?.referenceImagePaths?.length);
  assert.equal(captured?.videoPath, undefined);
  assert.ok(captured?.audioPath);
});

test('a configured Bailian HappyWan video node passes the provider setup gate', () => {
  const account = { mode: 'byok' as const, signedIn: false, connectorInstalled: false, checkedAt: '' };
  const node = {
    id: 'clip',
    type: 'video' as const,
    position: { x: 0, y: 0 },
    data: {
      label: 'Clip', nodeType: 'video' as const, title: 'Clip', status: 'idle' as const,
      model: 'happywan', providerId: 'bailian', mode: 'text-to-video',
    },
  };
  const providers = [{ id: 'bailian', kind: 'openai-compatible' as const, name: 'Bailian', enabled: true, baseUrl, hasApiKey: true }];
  assert.equal(needsProviderSetupForNode(node, account, providers, true, []), false);
  assert.equal(needsProviderSetupForNode(node, account, [{ ...providers[0], hasApiKey: false }], true, []), true);
  assert.equal(needsProviderSetupForNode({ ...node, data: { ...node.data, model: 'qwen3.8-max' } }, account, providers, true, []), true);
  assert.equal(needsProviderSetupForNode({ ...node, data: { ...node.data, providerId: 'atlascloud' } }, account, providers, true, []), true);
});
