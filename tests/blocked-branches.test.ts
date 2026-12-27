import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { ModelUnavailableError } from '../server/providers/errors.ts';
import { checkCompatibleLimits } from '../server/providers/provider-support.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor, type ProviderGatewayLike } from '../server/workflows/executor.ts';
import { withoutBlockedBranches } from '../server/workflows/blocked-branches.ts';
import { compatibleCatalog } from '../shared/compatible-capabilities.ts';
import type { CanvasDocument, CanvasNode, CanvasNodeData, NodeType } from '../shared/types.ts';
import { makeValidPng, VALID_MP4_BUFFER } from './fixtures/media.ts';

const MINIMAX = 'minimax/h3-fast/reference-to-video';
type Link = readonly [source: string, target: string];
interface Setup { nodes: Record<string, [NodeType, Partial<CanvasNodeData>?]>; links?: Link[]; locked?: string[]; existing?: boolean; discovered?: boolean; savedFrame?: string }

/** `clip` is a video model that accepts one image. Calls record exactly what each provider received. */
async function setup(t: TestContext, { nodes, links = [], locked = [], existing, discovered, savedFrame }: Setup) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-blocked-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Blocked branches' });
  const ids = [project.id, canvas.id] as const;
  const [clip] = compatibleCatalog({ providerId: 'studio', baseUrl: 'https://studio.invalid/v1' },
    new Map([['clip', { modality: 'video', supportsReferenceImages: true, maxInputImages: discovered ? undefined : 1 }]]));
  assert.equal(clip.compatible?.declared.maxInputImages, discovered ? undefined : 1);
  assert.equal(clip.capabilities?.maxInputImages, 1);

  const old = new Map<string, string>();
  for (const [id, [type, data]] of Object.entries(nodes)) {
    const outputAssets = existing && locked.includes(id)
      ? [await store.saveAssetBuffer(project.id, { filename: 'old.png', kind: 'image', buffer: makeValidPng(200) })] : undefined;
    for (const asset of outputAssets ?? []) old.set(id, await store.resolveAssetAbsolutePath(project.id, asset.relativePath));
    const inputAssets = id === savedFrame
      ? [await store.saveAssetBuffer(project.id, { filename: 'frame.png', kind: 'image', buffer: makeValidPng(100) })]
      : data?.model === 'editor' ? [await store.saveAssetBuffer(project.id, { filename: 'source.mp4', kind: 'video', buffer: VALID_MP4_BUFFER })] : undefined;
    await store.addNode(...ids, { id, type, data: { label: id, prompt: id, outputAssets, inputAssets, ...data } });
  }
  await store.updateProject(project.id, { entities: locked.map(id => ({
    id: 'hero-' + id, kind: 'character' as const, name: id, description: '', visualPrompt: '', refNodeId: id,
  })) });
  await store.updateCanvas(...ids, {
    edges: links.map(([source, target]) => ({ id: `${source}-${target}`, source, target })),
    consistencyLock: { locked: locked.length > 0, characterIds: locked.map(id => 'hero-' + id) },
  });

  const images: { id: string; refs: string[] }[] = [];
  const videos = new Map<string, string[]>();
  const nameOf = (prompt: string) => Object.keys(nodes).find(id => prompt.startsWith(id))!;
  const slow = new Set<string>();
  const failing = new Set<string>();
  const providers: ProviderGatewayLike = {
    generateAudio: async () => { throw new Error('Unexpected audio'); },
    generateText: async () => ({ text: 'brief', model: 'mock' }),
    validateMediaBindings: async (checked, _signal, contexts) => {
      const edits = checked.filter(node => node.data.model === 'editor');
      for (const node of checked) {
        const inputs = contexts?.get(node.id)?.videoInputs;
        if (node.data.model === 'offline') throw new ModelUnavailableError('offline', 'Offline');
        if (inputs && node.data.model === 'clip') checkCompatibleLimits(clip, inputs);
      }
      return new Map(edits.map(node => [node.id, clip]));
    },
    generateImage: async ({ prompt, imagePaths, consistencyImagePaths }) => {
      const id = nameOf(prompt);
      images.push({ id, refs: [...(imagePaths ?? []), ...(consistencyImagePaths ?? [])] });
      if (slow.has(id)) await new Promise(resolve => setTimeout(resolve, 40));
      if (failing.has(id)) throw new Error(id + ' failed');
      return { model: 'mock', outputs: [{ buffer: makeValidPng(images.length), mimeType: 'image/png' }] };
    },
    generateVideo: async ({ prompt, firstFramePath, referenceImagePaths }) => {
      videos.set(nameOf(prompt), [...new Set([...(firstFramePath ? [firstFramePath] : []), ...(referenceImagePaths ?? [])])]);
      return { model: 'mock', outputs: [{ buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4' }] };
    },
  };
  const executor = new WorkflowExecutor(store, providers);
  const run = async (concurrency = 3) => {
    const { canvas: result, job } = await executor.runWorkflow(...ids, { all: true, stopOnError: false, concurrency });
    const data = (id: string) => result.nodes.find(node => node.id === id)!.data;
    const outputs = (id: string) => Promise.all((data(id).outputAssets ?? [])
      .map(asset => store.resolveAssetAbsolutePath(project.id, asset.relativePath)));
    return { job, data, outputs };
  };
  const count = (id: string) => images.filter(call => call.id === id).length;
  /** Every request from `reader` contains the sheet made in this run, never the earlier one. */
  const assertFresh = async (reader: string[], id: string, outputs: (id: string) => Promise<string[]>) => {
    const sheet = await outputs(id);
    assert.equal(sheet.length, nodes[id][1]?.batchCount);
    for (const file of sheet) assert.ok(reader.includes(file), 'missing a fresh character image');
    assert.ok(!reader.includes(old.get(id) ?? ''), 'used an outdated character image');
  };
  return { run, count, images, videos, slow, failing, assertFresh };
}

const clipNode: [NodeType, Partial<CanvasNodeData>] = ['video', { model: 'clip', providerId: 'studio', mode: 'reference-to-video' }];
const image = (batchCount = 1, data: Partial<CanvasNodeData> = {}): [NodeType, Partial<CanvasNodeData>] => ['image', { batchCount, ...data }];
const limit = /clip supports at most 1 input images/;

for (const discovered of [false, true]) {
  test(`skips images only an incompatible video needs (${discovered ? 'discovered' : 'declared'} limit)`, async t => {
    const s = await setup(t, { discovered, nodes: { sheet: image(4), extra: image(), clip: clipNode, other: image(), next: ['video', { mode: 'video-to-video' }] },
      links: [['sheet', 'clip'], ['extra', 'clip'], ['clip', 'next']] });
    const { job, data } = await s.run();
    assert.deepEqual(s.images.map(call => call.id), ['other']);
    assert.equal(s.videos.size, 0);
    assert.equal(job.status, 'error');
    assert.match(job.error ?? '', limit);
    assert.match(data('clip').errorMessage ?? '', limit);
    assert.equal(data('clip').status, 'error');
    assert.equal(data('other').status, 'completed');
    const failures = new Map(job.nodeFailures?.map(failure => [failure.nodeId, failure.reason]));
    assert.deepEqual([...failures].sort(), [['clip', 'other'], ['extra', 'skipped'], ['next', 'skipped'], ['sheet', 'skipped']]);
  });
}

test('one image still reaches a video that accepts one', async t => {
  const s = await setup(t, { nodes: { sheet: image(), clip: clipNode }, links: [['sheet', 'clip']] });
  assert.equal((await s.run()).job.status, 'completed');
  assert.equal(s.videos.get('clip')?.length, 1);
});

test('keeps images shared with a valid video, and shots beside the blocked one', async t => {
  const wide: [NodeType, Partial<CanvasNodeData>] = ['video', { model: 'wide', mode: 'reference-to-video' }];
  const s = await setup(t, { nodes: { sheet: image(4), solo: image(), clip: clipNode, wide, final: ['editor'] },
    links: [['sheet', 'clip'], ['solo', 'clip'], ['sheet', 'wide'], ['clip', 'final'], ['wide', 'final']] });
  const { job, outputs } = await s.run();
  await s.assertFresh(s.videos.get('wide')!, 'sheet', outputs);
  assert.equal(s.count('solo'), 0);
  assert.equal(job.nodeFailures?.find(failure => failure.nodeId === 'final')?.reason, 'skipped');
});

test('an unavailable model does not hold back its images', async t => {
  const s = await setup(t, { nodes: { sheet: image(4), offline: ['video', { model: 'offline', mode: 'reference-to-video' }] },
    links: [['sheet', 'offline']] });
  assert.match((await s.run()).job.error ?? '', /Offline/);
  assert.equal(s.count('sheet'), 4);
});

for (const [name, node] of [
  ['upscale', image(1, { mode: 'upscale', model: 'upscaler' })],
  ['text video', ['video', { mode: 'text-to-video' }]],
  ['video upscale without a source', ['video', { mode: 'upscale', model: 'upscaler' }]],
  ['compatible edit', ['video', { mode: 'video-to-video', model: 'editor' }]],
] as [string, [NodeType, Partial<CanvasNodeData>]][]) {
  test(`skips a locked sheet that an independent ${name} never receives`, async t => {
    const s = await setup(t, { nodes: { sheet: image(4), clip: clipNode, other: node }, links: [['sheet', 'clip']], locked: ['sheet'] });
    await s.run();
    assert.equal(s.count('sheet'), 0);
  });
}

test('still collects an image that is already paid for', () => {
  const node = (id: string, type: NodeType) => ({ id, type, data: {} }) as CanvasNode;
  const [source, ordered, video] = [node('source', 'image'), node('ordered', 'image'), node('video', 'video')];
  const canvas = { nodes: [source, ordered, video], edges: [
    { id: 'a', source: 'source', target: 'ordered' }, { id: 'b', source: 'ordered', target: 'video' }] } as CanvasDocument;
  const plan = withoutBlockedBranches([[source], [ordered], [video]], canvas, [], { blocked: new Map([['video', new Error('limit')]]), tooManyWithSheets: new Set(), readsSheets: () => true }, n => n === ordered);
  assert.deepEqual(plan.levels.flat().map(n => n.id), ['ordered']);
  assert.deepEqual(plan.unused.map(n => n.id), ['source']);
});

test('skips a locked sheet that only videos behind the blocked one could read', async t => {
  const s = await setup(t, { nodes: { sheet: image(4), clip: clipNode, next: ['video', { mode: 'video-to-video' }] },
    links: [['sheet', 'clip'], ['clip', 'next']], locked: ['sheet'] });
  await s.run();
  assert.equal(s.count('sheet'), 0);
});

const framed: [NodeType, Partial<CanvasNodeData>] = ['video', { model: 'clip', providerId: 'studio', mode: 'image-to-video' }];
for (const concurrency of [1, 2, 3]) for (const other of [false, true]) {
  test(`a video keeps its frame when an optional sheet fails (concurrency ${concurrency}, blocked sibling ${other})`, async t => {
    const s = await setup(t, { nodes: { frame: image(), sheet: image(4), shot: framed, ...(other && { extra: image(2), clip: clipNode }) },
      links: [['frame', 'shot'], ...(other ? [['extra', 'clip'] as const] : [])], locked: ['sheet'] });
    s.failing.add('sheet');
    const { data, outputs } = await s.run(concurrency);
    assert.equal(data('shot').status, 'completed', data('shot').errorMessage);
    assert.deepEqual(s.videos.get('shot'), await outputs('frame'));
    assert.equal(s.count('extra'), 0);
  });
}

for (const other of [false, true]) {
  test(`a video with a saved frame does not wait for an optional sheet that would not fit (blocked sibling ${other})`, async t => {
    const s = await setup(t, { nodes: { quick: image(), sheet: image(4), shot: framed, ...(other && { extra: image(2), clip: clipNode }) },
      links: other ? [['extra', 'clip']] : [], locked: ['sheet'], savedFrame: 'shot' });
    s.slow.add('sheet');
    const { data } = await s.run(2);
    assert.equal(data('shot').status, 'completed', data('shot').errorMessage);
    assert.equal(s.videos.get('shot')?.length, 1);
    assert.equal(s.count('sheet'), 4);
  });
}

for (const concurrency of [1, 2, 3]) for (const failing of ['first', 'second']) for (const other of [false, true]) {
  test(`a video uses the surviving sheet when the ${failing} one fails (concurrency ${concurrency}, blocked sibling ${other})`, async t => {
    const s = await setup(t, { nodes: { first: image(), second: image(), shot: clipNode, ...(other && { extra: image(2), clip: clipNode }) },
      links: other ? [['extra', 'clip']] : [], locked: ['first', 'second'] });
    s.failing.add(failing);
    const { data, outputs } = await s.run(concurrency);
    assert.equal(data('shot').status, 'completed', data('shot').errorMessage);
    assert.deepEqual(s.videos.get('shot'), await outputs(failing === 'first' ? 'second' : 'first'));
    assert.equal(s.count('extra'), 0);
  });
}

test('optional sheets that are each too large still block the video', async t => {
  const s = await setup(t, { nodes: { first: image(2), second: image(3), shot: clipNode }, locked: ['first', 'second'] });
  assert.match((await s.run()).job.error ?? '', limit);
  assert.equal(s.images.length, 0);
});

for (const concurrency of [2, 3]) for (const sheetFirst of [true, false]) {
  test(`a saved-frame video still runs beside a slow sheet (concurrency ${concurrency}, sheet first ${sheetFirst})`, async t => {
    const pair = sheetFirst ? { sheet: image(), shot: framed } : { shot: framed, sheet: image() };
    const s = await setup(t, { nodes: { ...pair, extra: image(2), clip: clipNode },
      links: [['extra', 'clip']], locked: ['sheet'], savedFrame: 'shot' });
    s.slow.add('sheet');
    const { data } = await s.run(concurrency);
    assert.equal(data('shot').status, 'completed', data('shot').errorMessage);
    assert.equal(s.videos.get('shot')?.length, 1);
    assert.equal(s.count('extra'), 0);
  });
}

test('a failed optional sheet does not stop its readers', async t => {
  const s = await setup(t, { nodes: { sheet: image(4), clip: clipNode, scene: image() }, links: [['sheet', 'clip']], locked: ['sheet'] });
  s.failing.add('sheet');
  assert.equal((await s.run(2)).data('scene').status, 'completed');
});

for (const concurrency of [1, 2, 3]) for (const existing of [false, true]) {
  const label = `concurrency ${concurrency}, ${existing ? 'with' : 'without'} an earlier sheet`;

  test(`a later image receives the fresh locked sheet (${label})`, async t => {
    // On main, the slow image that only the blocked video uses is what keeps `scene` waiting for the sheet.
    const s = await setup(t, { existing, nodes: { unused: image(), sheet: image(4), scene: image(), clip: clipNode },
      links: [['unused', 'clip'], ['sheet', 'clip']], locked: ['sheet'] });
    s.slow.add('sheet');
    const { outputs } = await s.run(concurrency);
    assert.equal(s.count('unused'), 0);
    await s.assertFresh(s.images.find(call => call.id === 'scene')!.refs, 'sheet', outputs);
  });

  for (const mode of [undefined, 'image-to-video']) {
    test(`a delayed MiniMax video receives the fresh locked sheet (mode ${mode}, ${label})`, async t => {
      const s = await setup(t, { existing, nodes: { sheet: image(4), brief: ['text', { mode: 'llm' }], clip: clipNode, shot: ['video', { model: MINIMAX, mode }] },
        links: [['sheet', 'clip'], ['brief', 'shot']], locked: ['sheet'] });
      s.slow.add('sheet');
      const { outputs } = await s.run(concurrency);
      await s.assertFresh(s.videos.get('shot')!, 'sheet', outputs);
    });
  }

  test(`a delayed locked portrait receives another character's fresh image (${label})`, async t => {
    const s = await setup(t, { existing, nodes: { first: image(2), brief: ['text', { mode: 'llm' }], second: image(), clip: clipNode, poster: image() },
      links: [['first', 'clip'], ['brief', 'second'], ['second', 'poster']], locked: ['first', 'second'] });
    s.slow.add('first');
    const { outputs } = await s.run(concurrency);
    await s.assertFresh(s.images.find(call => call.id === 'second')!.refs, 'first', outputs);
  });
}
