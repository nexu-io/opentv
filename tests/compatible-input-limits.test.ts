import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { checkCompatibleLimits } from '../server/providers/provider-support.ts';
import { compatibleCatalog } from '../shared/compatible-capabilities.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { createWorkflowProviderAdapter, ModelUnavailableError } from '../server/providers/store.ts';
import { createServer } from './fixtures/server.ts';
import { makeValidPng, VALID_MP4_BUFFER } from './fixtures/media.ts';

test('frame references count once and the declared boundary is inclusive', () => {
  const [model] = compatibleCatalog({ providerId: 'studio', baseUrl: 'https://studio.invalid/v1' },
    new Map([['clip', { modality: 'video', maxInputImages: 2 }]]));
  const frames = { image: 'start.png', lastImage: 'end.png' };
  checkCompatibleLimits(model, { ...frames, referenceImages: ['start.png', 'end.png'] });
  assert.throws(() => checkCompatibleLimits(model, { ...frames, referenceImages: ['extra.png'] }),
    { name: 'ModelUnavailableError', modelId: 'clip', message: /at most 2 input images/ });
});

async function setup(t: TestContext, limit: number | null = 1) {
  const root = await mkdtemp(join(tmpdir(), 'opentv-compatible-limit-'));
  const studio = await createServer({
    configPath: join(root, 'config.json'), projectsDir: join(root, 'projects'), templatesPath: join(root, 'templates.json'),
    enableWatcher: false, tracking: { spmA: null }, prismCatalog: { env: 'off' },
  });
  t.after(async () => {
    await studio.close();
    await rm(root, { recursive: true, force: true });
  });
  const providerId = 'studio';
  const model = 'gpt-image-2';
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(String(url));
    if (!String(url).endsWith('/models')) throw new Error('Unexpected media submission');
    return Response.json({ data: [
      { id: model },
      { id: 'clip', type: 'video', capabilities: {
        max_reference_images: limit ?? undefined, supported_modes: ['image-to-video', 'reference-to-video'],
      } },
    ] });
  });
  await studio.providers.upsertProvider({ id: 'opendesign-account', enabled: false });
  await studio.providers.upsertProvider({ id: providerId, baseUrl: 'https://studio.invalid/v1', apiKey: 'fixture',
    customModels: [{
      id: model, name: model, displayName: model, modality: 'image', providerId, providerKind: 'openai-compatible',
      costTier: 'standard', categories: [], compatible: { source: 'manual', protocol: 'openai-images-edit',
        declared: { protocol: 'openai-images-edit', maxInputImages: 1 } },
    }, {
      id: 'clip', name: 'clip', displayName: 'clip', modality: 'video', providerId, providerKind: 'openai-compatible',
      costTier: 'standard', categories: [], compatible: { source: 'manual', protocol: 'openai-videos',
        declared: { protocol: 'openai-videos', maxInputImages: limit === null ? undefined : 4 } },
    }],
  });
  const { project, canvas } = await studio.store.createProject({ name: 'Reference limits' });
  const inputAssets = await Promise.all([1, 2].map(i => studio.store.saveAssetBuffer(project.id, {
    buffer: makeValidPng(i), filename: i + '.png', kind: 'image', role: 'reference',
  })));
  return { studio, providerId, model, calls, project, canvas, inputAssets };
}

test('gateway and manual limits use the tightest declaration without inventing defaults', () => {
  const [model, plain] = compatibleCatalog({
    providerId: 'studio', baseUrl: 'https://studio.invalid/v1', customModels: [{
      id: 'clip', name: 'clip', displayName: 'clip', providerId: 'studio', providerKind: 'openai-compatible',
      categories: [], modality: 'video', costTier: 'standard', compatible: {
        source: 'manual', protocol: 'openai-videos', declared: { maxInputImages: 4, maxInputVideos: 5 },
      },
    }],
  }, new Map([['clip', { modality: 'video', maxInputImages: 1, maxInputVideos: 2 }], ['plain', { modality: 'video' }]]));
  assert.equal(model.compatible?.declared.maxInputImages, 1);
  assert.equal(model.compatible?.declared.maxInputVideos, 2);
  assert.equal(plain.compatible?.declared.maxInputImages, undefined);
  assert.equal(plain.compatible?.declared.maxInputVideos, undefined);
});

for (const type of ['image', 'video'] as const) {
  test(`${type} reference limits return HTTP 400 model_unavailable before submission`, async t => {
    const { studio, providerId, model: image, calls, project, canvas, inputAssets } = await setup(t);
    const model = type === 'image' ? image : 'clip';
    const mode = type === 'image' ? 'image-to-image' : 'reference-to-video';
    const { node } = await studio.store.addNode(project.id, canvas.id, {
      type, data: { providerId, model, prompt: 'Rain', mode, inputAssets },
    });
    const response = await studio.app.request(`/api/projects/${project.id}/canvases/${canvas.id}/nodes/${node.id}/run?wait=1`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const body = await response.json() as { code: string; modelId: string; error: string };
    assert.equal(response.status, 400);
    assert.equal(body.code, 'model_unavailable');
    assert.equal(body.modelId, model);
    assert.match(body.error, /at most 1 input images/);
    await assert.rejects(studio.executor.runWorkflow(project.id, canvas.id, { all: true }), ModelUnavailableError);
    assert.ok(calls.every(url => url.endsWith('/models')));
  });
}

test('video preflight counts planned references before upstream image submission', async t => {
  const { studio, providerId, model, calls, project, canvas, inputAssets } = await setup(t);
  const ids = [project.id, canvas.id] as const;
  const { node: source } = await studio.store.addNode(...ids, { type: 'image', data: { providerId, model, prompt: 'Still' } });
  const { node } = await studio.store.addNode(...ids, { type: 'video', data: {
    providerId, model: 'clip', prompt: 'Rain', mode: 'reference-to-video', inputAssets: inputAssets.slice(0, 1),
  } });
  await studio.store.connectNodes(...ids, { source: source.id, target: node.id, targetHandle: 'ref_image' });
  await assert.rejects(studio.executor.runWorkflow(...ids, { all: true, concurrency: 1 }),
    { name: 'ModelUnavailableError', modelId: 'clip', message: /at most 1 input images/ });
  assert.ok(calls.every(url => url.endsWith('/models')));
});

async function frameWorkflow(t: TestContext, limit: number | null) {
  const { studio, providerId, model, project, canvas, inputAssets } = await setup(t, limit);
  const ids = [project.id, canvas.id] as const;
  const adapter = createWorkflowProviderAdapter(studio.providers);
  const calls: string[] = [];
  t.mock.method(adapter, 'generateImage', async ({ prompt }: { prompt: string }) => {
    calls.push(prompt);
    return { outputs: [{ buffer: makeValidPng(calls.length), mimeType: 'image/png' }], model };
  });
  const references: string[][] = [];
  t.mock.method(adapter, 'generateVideo', async ({ mode, referenceImagePaths }: { mode: string; referenceImagePaths: string[] }) => {
    calls.push(mode);
    references.push(referenceImagePaths);
    return { outputs: [{ buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4' }], model: 'clip' };
  });
  const executor = new WorkflowExecutor(studio.store, adapter);
  const image = async (prompt: string, batchCount: number, mode = 'text-to-image') => (await studio.store.addNode(...ids, {
    type: 'image', data: { providerId, model, prompt, batchCount, mode },
  })).node.id;
  const video = async (source: string, mode: string) => {
    const { node } = await studio.store.addNode(...ids, { type: 'video', data: {
      providerId, model: 'clip', prompt: 'Rain', mode,
    } });
    await studio.store.connectNodes(...ids, { source, target: node.id,
      targetHandle: mode === 'image-to-video' ? 'first_frame' : 'ref_image' });
    return node.id;
  };
  const lock = async (refAssetPath?: string, refNodeId?: string) => {
    await studio.store.updateProject(project.id, { entities: [{ id: 'hero', name: 'Hero', kind: 'character',
      description: '', visualPrompt: '', refAssetPath, refNodeId }] });
    await studio.store.updateCanvas(...ids, { consistencyLock: { locked: true, characterIds: ['hero'] } });
  };
  return { calls, references, image, video, lock, inputAssets, store: studio.store, ids, providerId, run: (stopOnError: boolean) =>
    executor.runWorkflow(...ids, { all: true, stopOnError, concurrency: 1 }) };
}

const frameError = /Supply one first frame or a separate set of reference images/;
for (const stop of [true, false]) {
  test(`distinct locked character conflicts before first frame generation (stopOnError=${stop})`, async t => {
    const { calls, image, video, lock, inputAssets, run } = await frameWorkflow(t, 4);
    await video(await image('Still', 1), 'image-to-video');
    await lock(inputAssets[0].relativePath);
    if (stop) await assert.rejects(run(stop), frameError);
    else assert.match((await run(stop)).job.error ?? '', frameError);
    assert.deepEqual(calls, []);
  });

  test(`a locked character used as the first frame counts once (stopOnError=${stop})`, async t => {
    const { calls, references, store, ids, providerId, lock, inputAssets, run } = await frameWorkflow(t, 4);
    await store.addNode(...ids, { type: 'video', data: {
      providerId, model: 'clip', prompt: 'Rain', mode: 'image-to-video', inputAssets: [inputAssets[0]],
    } });
    await lock(inputAssets[0].relativePath);
    const { job } = await run(stop);
    assert.equal(job.status, 'completed', job.error);
    assert.deepEqual(calls, ['image-to-video']);
    assert.equal(references[0].length, 1);
    assert.ok(references[0][0].endsWith(inputAssets[0].relativePath));
  });

  for (const limit of [4, null]) {
    test(`compatible first frame rejects a batch before generation (limit=${limit}, stopOnError=${stop})`, async t => {
      const { calls, image, video, run } = await frameWorkflow(t, limit);
      const id = await video(await image('Batch', 2), 'image-to-video');
      if (stop) {
        await assert.rejects(run(stop), frameError);
      } else {
        const { job, canvas } = await run(stop);
        assert.equal(job.status, 'error');
        assert.match(job.error ?? '', frameError);
        assert.match(canvas.nodes.find(n => n.id === id)?.data.errorMessage ?? '', frameError);
      }
      assert.deepEqual(calls, []);
    });
  }
  test(`compatible single frame and reference batch complete (stopOnError=${stop})`, async t => {
    const { calls, image, video, run } = await frameWorkflow(t, 4);
    await video(await image('Still', 1), 'image-to-video');
    await video(await image('Batch', 2), 'reference-to-video');
    const { job } = await run(stop);
    assert.equal(job.status, 'completed', job.error);
    assert.deepEqual(calls.sort(), ['Batch', 'Batch', 'Still', 'image-to-video', 'reference-to-video']);
  });
}

test('a failed first-frame rerun saves the error alongside the previous video take', async t => {
  const { calls, image, video, lock, store, ids, run } = await frameWorkflow(t, 4);
  const sheet = await image('Sheet', 1);
  const shot = await video(sheet, 'image-to-video');
  await lock(undefined, sheet);
  const savedShot = async () => (await store.getCanvas(...ids)).nodes.find(n => n.id === shot)!.data;
  assert.equal((await run(false)).job.status, 'completed');
  const previous = await savedShot();
  assert.equal(previous.status, 'completed');
  assert.equal(previous.outputAssets?.length, 1);

  await store.updateNode(...ids, sheet, { data: { batchCount: 2 } });
  const { job } = await run(false);
  assert.equal(job.status, 'error');
  assert.match(job.error ?? '', frameError);
  assert.deepEqual(calls, ['Sheet', 'image-to-video', 'Sheet', 'Sheet']);
  const failed = await savedShot();
  assert.equal(failed.status, 'error');
  assert.match(failed.errorMessage ?? '', frameError);
  assert.deepEqual(failed.outputAssets, previous.outputAssets);
});

test('a surviving reference video keeps its locked sheet when the wired first frame fails', async t => {
  const { calls, references, image, video, lock, store, ids, providerId, run } = await frameWorkflow(t, 4);
  const sheet = await image('Sheet', 2);
  await video(sheet, 'image-to-video');
  await lock(undefined, sheet);
  await store.addNode(...ids, { type: 'video', data: {
    providerId, model: 'clip', prompt: 'Rain', mode: 'reference-to-video',
  } });
  const { job, canvas } = await run(false);
  assert.match(job.error ?? '', frameError);
  assert.deepEqual(calls, ['Sheet', 'Sheet', 'reference-to-video']);
  const outputs = canvas.nodes.find(n => n.id === sheet)!.data.outputAssets!;
  assert.equal(references[0].length, 2);
  for (const output of outputs) assert.ok(references[0].some(path => path.endsWith(output.relativePath)));
});

test('continuing skips the entire image chain feeding only an invalid first frame', async t => {
  const { calls, image, video, store, ids, run } = await frameWorkflow(t, 4);
  const source = await image('Source', 1);
  const target = await image('Batch', 2, 'image-to-image');
  await store.connectNodes(...ids, { source, target });
  await video(target, 'image-to-video');
  assert.match((await run(false)).job.error ?? '', frameError);
  assert.deepEqual(calls, []);
});

test('continuing preserves independent and shared images while skipping unused batches', async t => {
  const { calls, image, video, run } = await frameWorkflow(t, 4);
  await video(await image('Unused', 2), 'image-to-video');
  const shared = await image('Shared', 2);
  await video(shared, 'image-to-video');
  await video(shared, 'reference-to-video');
  await image('Independent', 1);
  const { job } = await run(false);
  assert.match(job.error ?? '', frameError);
  assert.deepEqual(calls.sort(), ['Independent', 'Shared', 'Shared', 'reference-to-video']);
});
