import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { generateLocalImage, generateLocalVideo, preflightLocalImage } from '../server/providers/local-video.ts';
import { VALID_PNG_BUFFER } from './fixtures/media.ts';

const base = {
  baseUrl: 'http://127.0.0.1:8188', model: 'local/minimax-h3-fl2va', prompt: '马良在小院画画',
  aspectRatio: '16:9', resolution: '480p', duration: 2,
};

type Graph = Record<string, { class_type: string; inputs: Record<string, unknown> }>;

function captureVideo(t: TestContext, info: Record<string, unknown>, capabilities?: Record<string, unknown>) {
  let graph: Graph | undefined;
  const uploads: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === '/object_info') return Response.json(info);
    if (path === '/freevideo/capabilities') return Response.json(capabilities ?? { status: 'ready' });
    if (path === '/upload/image') {
      const name = `ref_${uploads.length + 1}.png`;
      uploads.push(name);
      return Response.json({ name, subfolder: '', type: 'input' });
    }
    if (path === '/prompt') {
      graph = JSON.parse(String(init.body)).prompt;
      return new Response(JSON.stringify({ error: 'captured', node_errors: {} }), { status: 422 });
    }
    throw new Error('unexpected ' + url);
  });
  return { graph: () => graph, uploads };
}

async function dispatchVideo(
  t: TestContext, info: Record<string, unknown>, capabilities?: Record<string, unknown>,
  notes: string | undefined = 'engine=freevideo',
) {
  const capture = captureVideo(t, info, capabilities);
  await assert.rejects(generateLocalVideo({
    ...base, notes, mode: 'reference-to-video',
    referenceImages: [VALID_PNG_BUFFER, VALID_PNG_BUFFER],
  }, {}), { code: 'local_video_invalid_request' });
  const graph = capture.graph();
  assert.ok(graph, 'graph was submitted');
  assert.deepEqual(capture.uploads, ['ref_1.png', 'ref_2.png']);
  return graph;
}

const nativeInfo = {
  LoadImage: {},
  FreeVideoGenerate: {
    input: { required: { text: ['STRING'], seconds: ['FLOAT'], width: ['INT'], height: ['INT'], seed: ['INT'] } },
  },
};

const legacyInfo = {
  LoadImage: {},
  SaveVideo: {},
  FreeVideoMiniMaxH3: {
    input: { required: { model: [['MiniMax-H3-Ref2VA']], prompt: ['STRING'], width: ['INT'], height: ['INT'], num_frames: ['INT'], fps: ['FLOAT'], seed: ['INT'] } },
    output: ['IMAGE'],
  },
};

test('standalone FreeVideo uses FreeVideoMedia assets and 32-multiple dimensions', async t => {
  const graph = await dispatchVideo(t, {}, { status: 'ready', machine: { gpu_name: 'RTX' } });
  const media = Object.values(graph).find(node => node.class_type === 'FreeVideoMedia');
  const generate = Object.values(graph).find(node => node.class_type === 'FreeVideoGenerate');
  assert.ok(media && generate);
  const assets = JSON.parse(String(media.inputs.assets)) as Array<{ role: string; file: string }>;
  assert.equal(assets.length, 2);
  assert.ok(assets.every(asset => asset.role === 'reference'));
  assert.deepEqual(assets.map(asset => asset.file).sort(), ['ref_1.png', 'ref_2.png']);
  assert.equal(generate.inputs.width, 832);
  assert.equal(generate.inputs.height, 480);
  assert.equal(generate.inputs.seconds, 2);
  assert.equal(generate.inputs.text, base.prompt);
  assert.deepEqual(generate.inputs.media, [Object.keys(graph).find(id => graph[id] === media), 0]);
});

for (const notes of [undefined, 'engine=FreeVideo', 'engine=freevideo']) {
  test('native FreeVideo connects both references with notes ' + (notes ?? 'missing'), async t => {
    const graph = await dispatchVideo(t, nativeInfo, undefined, notes);
    const refs = Object.values(graph).filter(node => node.class_type === 'FreeVideoReference');
    const generate = Object.values(graph).find(node => node.class_type === 'FreeVideoGenerate');
    assert.equal(refs.length, 2);
    assert.equal(refs.filter(ref => ref.inputs.previous).length, 1);
    const linked = refs.map(ref => {
      const loader = ref.inputs.image as [string, number];
      return graph[loader[0]].inputs.image;
    });
    assert.deepEqual(linked.sort(), ['ref_1.png', 'ref_2.png']);
    assert.ok(generate?.inputs.references);
    assert.equal(generate?.inputs.width, 832);
    assert.equal(generate?.inputs.height, 480);
    assert.equal(generate?.inputs.seconds, 2);
  });
}

test('legacy FreeVideo graphs reject two references before uploading or dispatching', async t => {
  const calls: string[] = [];
  let dispatched = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path === '/object_info') return Response.json(legacyInfo);
    assert.fail('unexpected request ' + path);
  });
  await assert.rejects(generateLocalVideo({
    ...base, model: 'local/minimax-h3-ref2va', notes: 'engine=freevideo', mode: 'reference-to-video',
    referenceImages: [VALID_PNG_BUFFER, VALID_PNG_BUFFER],
    beforeDispatch: async () => { dispatched++; },
  }, {}), { code: 'video_ref_single_image' });
  assert.deepEqual(calls, ['/object_info']);
  assert.equal(dispatched, 0);
});

test('standalone FreeVideo image preflight and generation share native discovery', async t => {
  const calls: Array<{ method: string; path: string; headers: Record<string, string>; body?: string }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit = {}) => {
    const parsed = new URL(url);
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    calls.push({
      method: init.method ?? 'GET', path: parsed.pathname, headers,
      body: typeof init.body === 'string' ? init.body : undefined,
    });
    if (parsed.pathname === '/freevideo/image-gen') return Response.json({ ready: true, token: 'native-token' });
    if (parsed.pathname === '/freevideo/image-gen/generate') return Response.json({ job: 'job-1' });
    if (parsed.pathname === '/freevideo/image-gen/status') return Response.json({ phase: 'complete', file: 'freevideo-image/final.png' });
    if (parsed.pathname === '/view') return new Response(new Uint8Array(VALID_PNG_BUFFER), { headers: { 'content-type': 'image/png' } });
    assert.fail('unexpected ' + parsed.pathname);
  });
  const model = 'local/minimax-h3-image';
  const options = { notes: 'engine=freevideo', baseUrl: 'http://127.0.0.1:8188', model };
  await preflightLocalImage(options, { referenceCount: 0 });
  assert.deepEqual(calls.map(call => call.path), ['/freevideo/image-gen']);
  calls.length = 0;
  const result = await generateLocalImage({ ...options, prompt: 'draw' }, {});
  assert.deepEqual(result.outputs[0].buffer, Buffer.from(VALID_PNG_BUFFER));
  assert.equal(result.predictionId, 'job-1');
  const start = calls.find(call => call.path === '/freevideo/image-gen/generate');
  assert.ok(start);
  assert.equal(start.method, 'POST');
  assert.equal(start.headers['x-freevideo-image'], 'native-token');
  assert.equal(JSON.parse(String(start.body)).prompt, 'draw');
  assert.ok(!calls.some(call => call.path === '/object_info/MiniMaxH3ImageGenerate' || call.path === '/prompt'));
});

test('missing native image discovery rejects instead of posting a node-less graph', async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path === '/freevideo/image-gen') return new Response(null, { status: 404 });
    if (path === '/system_stats') return Response.json({ ready: true });
    if (path === '/object_info/MiniMaxH3ImageGenerate') return new Response(null, { status: 404 });
    assert.fail('unexpected ' + path);
  });
  const options = { notes: 'engine=freevideo', baseUrl: 'http://127.0.0.1:8188', model: 'local/minimax-h3-image' };
  await assert.rejects(preflightLocalImage(options, { referenceCount: 0 }), { code: 'local_image_endpoint_unsupported' });
  assert.equal(calls.at(-1), '/object_info/MiniMaxH3ImageGenerate');
  calls.length = 0;
  await assert.rejects(generateLocalImage({ ...options, prompt: 'draw' }, {}), { code: 'local_image_endpoint_unsupported' });
  assert.equal(calls.at(-1), '/object_info/MiniMaxH3ImageGenerate');
  assert.ok(!calls.includes('/prompt'));
});
