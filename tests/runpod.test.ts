import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { compatibleVideoProtocol, requiresCompatibleKey } from '../shared/compatible-provider.ts';
import { generateCompatibleImage, listCompatibleModels, testCompatibleConnection } from '../server/providers/compatible.ts';
import { ProviderService, rawProcessEnv } from '../server/providers/store.ts';
import { makeValidPng } from './fixtures/media.ts';

const providerId = 'my-gpu';
const baseUrl = 'https://api.runpod.ai/v2/studio123';
const apiKey = 'test-only-key';
const model = 'runpod-comfyui';
const channel = { providerId, baseUrl, apiKey };
const png = makeValidPng();
const image = { filename: 'result.png', type: 'base64', data: png.toString('base64') };
const request = { providerId, model, prompt: 'literal {{WIDTH}}', negativePrompt: 'noise', mode: 'text-to-image',
  aspectRatio: '16:9', resolution: '1K', extraParams: { seed: 0 } };

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'opentv-runpod-'));
  const graph = join(root, 'private-workflow.json');
  const source = await readFile(new URL('../scripts/local-h3/comfy-image.example.json', import.meta.url), 'utf8');
  await writeFile(graph, source.replace('your-checkpoint', 'private-checkpoint'));
  const env = rawProcessEnv();
  const previous = env.OPENTV_RUNPOD_IMAGE_WORKFLOWS;
  env.OPENTV_RUNPOD_IMAGE_WORKFLOWS = JSON.stringify({ studio123: graph });
  t.after(async () => {
    if (previous === undefined) delete env.OPENTV_RUNPOD_IMAGE_WORKFLOWS;
    else env.OPENTV_RUNPOD_IMAGE_WORKFLOWS = previous;
    await rm(root, { recursive: true, force: true });
  });
  const service = new ProviderService(join(root, 'config.json'));
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  await service.upsertProvider({ id: providerId, name: 'Studio GPU', baseUrl, apiKey });
  const calls: string[] = [];
  const bodies: string[] = [];
  const queue: Array<Response | (() => Response)> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push((init.method ?? 'GET') + ' ' + url);
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('authorization'), apiKey);
    if (init.body) bodies.push(String(init.body));
    const response = queue.shift();
    assert.ok(response, 'unexpected RunPod request ' + url);
    return typeof response === 'function' ? response() : response;
  });
  return { service, env, calls, bodies, queue, graph };
}

test('only explicitly mapped user endpoints advertise a workflow and only the test probes health', async t => {
  const { calls, queue, env } = await fixture(t);
  assert.equal(requiresCompatibleKey(providerId, baseUrl), true);
  const models = await listCompatibleModels(channel);
  assert.deepEqual(models.map(m => m.id), [model]);
  assert.deepEqual(models[0].supportedModes, ['text-to-image']);
  assert.doesNotMatch(JSON.stringify(models), /private-|test-only-key/);
  const inactive = async (params: typeof channel) => {
    const entries = await listCompatibleModels(params);
    assert.ok(entries.every(m => m.available === false));
  };
  await inactive({ ...channel, apiKey: '' });
  await inactive({ ...channel, baseUrl: baseUrl + 'other' });
  assert.equal(calls.length, 0);
  queue.push(Response.json({ jobs: { inQueue: 0 }, workers: { idle: 0, running: 0 } }));
  assert.equal((await testCompatibleConnection({ ...channel, baseUrl: baseUrl + '/' })).ok, true);
  assert.deepEqual(calls, ['GET ' + baseUrl + '/health']);
  env.OPENTV_RUNPOD_IMAGE_WORKFLOWS = '{}';
  await inactive(channel);
  assert.equal(calls.length, 1);
});

test('RunPod uses the selected ComfyUI graph and polls the returned ID without resubmitting', async t => {
  const { service, queue, calls, bodies } = await fixture(t);
  queue.push(Response.json({ id: 'id-1', status: 'IN_QUEUE' }),
    Response.json({ id: 'id-1', status: 'COMPLETED', output: { images: [image] } }));
  const beforeDispatch = t.mock.fn(async () => {});
  const result = await service.generateImage({ ...request, beforeDispatch });
  assert.equal(result.providerId, providerId);
  assert.equal(result.outputs[0].mimeType, 'image/png');
  assert.deepEqual(result.outputs[0].buffer, png);
  assert.deepEqual(calls, ['POST ' + baseUrl + '/run', 'GET ' + baseUrl + '/status/id-1']);
  assert.equal(beforeDispatch.mock.callCount(), 1);
  assert.equal(bodies.length, 1);
  assert.doesNotMatch(bodies[0], /test-only-key|private-workflow/);
  const { input } = JSON.parse(bodies[0]);
  assert.deepEqual(Object.keys(input), ['workflow']);
  assert.equal(input.workflow['1'].inputs.ckpt_name, 'private-checkpoint.safetensors');
  assert.equal(input.workflow['2'].inputs.text, request.prompt);
  assert.equal(input.workflow['3'].inputs.text, request.negativePrompt);
  assert.deepEqual(input.workflow['4'].inputs, { width: 1280, height: 720, batch_size: 1 });
  assert.equal(input.workflow['5'].inputs.seed, 0);
});

test('invalid endpoint, stale model, unsupported input or unreadable workflow never crosses dispatch', async t => {
  const { service, graph, calls, env } = await fixture(t);
  let dispatches = 0;
  const req = { ...request, beforeDispatch: async () => { dispatches++; } };
  for (const url of ['http://api.runpod.ai/v2/studio123', 'https://user@api.runpod.ai/v2/studio123', baseUrl + '/run',
    baseUrl + '?key=private', baseUrl + '#', baseUrl + '/../other', baseUrl + '%2Fstatus']) {
    assert.equal(compatibleVideoProtocol(providerId, url, 'other'), 'unsupported');
    assert.equal((await testCompatibleConnection({ ...channel, baseUrl: url })).ok, false);
    await assert.rejects(generateCompatibleImage({ ...channel, ...req, baseUrl: url }));
  }
  for (const bad of [{ referenceImages: [png] }, { resolution: '4K' }, { aspectRatio: '7:8' }, { model: 'other' },
    { extraParams: { seed: Infinity } }, { background: 'transparent' as const }]) {
    await assert.rejects(service.generateImage({ ...req, ...bad }));
  }
  for (const content of ['private-workflow', '{}', '{"1":{"class_type":"LoadImage","inputs":{"text":"{{PROMPT}}","image":"{{REF_IMAGE_1}}"}}}']) {
    await writeFile(graph, content);
    await assert.rejects(service.generateImage(req), err => {
      assert.doesNotMatch(String(err), /private-|test-only-key/);
      return true;
    });
  }
  env.OPENTV_RUNPOD_IMAGE_WORKFLOWS = JSON.stringify({ unrelated: graph });
  await assert.rejects(service.generateImage(req));
  assert.equal(dispatches, 0);
  assert.deepEqual(calls, []);
});

test('private errors, invalid IDs and non-inline or malformed outputs never trigger another request', async t => {
  const { service, calls, queue } = await fixture(t);
  const done = { id: 'job', status: 'COMPLETED' };
  for (const response of [
    Response.json({ message: 'private-' + apiKey }, { status: 401 }),
    Response.json({ message: 'private-' + apiKey }, { status: 503 }),
    Response.json({ status: 'FAILED', id: 'job', error: 'private-' + apiKey }),
    Response.json({ id: '../other', status: 'IN_PROGRESS' }),
    Response.json({ ...done, output: { images: [{ type: 's3_url', data: 'https://private.invalid/a' }] } }),
    Response.json({ ...done, output: { images: [{ ...image, data: Buffer.from('not an image').toString('base64') }] } }),
    Response.json({ ...done, output: { images: [image, image] } }),
    Response.json({ ...done, output: { images: [image], errors: ['private-' + apiKey] } }),
  ]) {
    queue.push(response);
    const count = calls.length;
    await assert.rejects(service.generateImage(request), err => {
      assert.doesNotMatch(String(err), /private-|test-only-key|literal/);
      return true;
    });
    assert.deepEqual(calls.slice(count), ['POST ' + baseUrl + '/run']);
  }
  queue.push(Response.json({ id: 'job', status: 'IN_PROGRESS' }),
    Response.json({ ...done, id: 'different', output: { images: [image] } }));
  await assert.rejects(service.generateImage(request));
  assert.deepEqual(calls.slice(-2), ['POST ' + baseUrl + '/run', 'GET ' + baseUrl + '/status/job']);
});

test('aborting an accepted request cancels only the current job on its original endpoint', async t => {
  const { service, calls, queue } = await fixture(t);
  const controller = new AbortController();
  queue.push(() => {
    controller.abort();
    return Response.json({ id: 'a_1', status: 'IN_QUEUE' });
  }, Response.json({ id: 'a_1', status: 'CANCELLED' }));
  await assert.rejects(service.generateImage({ ...request, signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(calls, ['POST ' + baseUrl + '/run', 'POST ' + baseUrl + '/cancel/a_1']);
});
