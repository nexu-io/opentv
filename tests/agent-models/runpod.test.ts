import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ProjectStore } from '../../server/projects/store.ts';
import { listCompatibleModels, testCompatibleConnection } from '../../server/providers/compatible.ts';
import { ProviderService, createWorkflowProviderAdapter, rawProcessEnv } from '../../server/providers/store.ts';
import { WorkflowExecutor } from '../../server/workflows/executor.ts';
import { makeValidPng } from '../fixtures/media.ts';

const api = 'https://api.runpod.ai/v2/';
const model = 'runpod-comfyui';

test('RunPod OpenAI-compatible URLs keep their own discovery and bearer auth', async t => {
  const opts = { providerId: 'vllm', baseUrl: api + 'general/openai/v1', apiKey: 'fixture' };
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(url);
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer fixture');
    return Response.json({ data: [{ id: 'studio-chat', modality: 'text' }] });
  });
  assert.equal((await testCompatibleConnection(opts)).ok, true);
  assert.deepEqual((await listCompatibleModels(opts)).map(m => m.id), ['studio-chat']);
  assert.deepEqual(calls, [opts.baseUrl + '/models', opts.baseUrl + '/models']);
});

test('a canvas routes two custom GPU workflows to their own workers and never borrows a key or graph', async t => {
  const root = await mkdtemp(join(tmpdir(), 'runpod-canvas-'));
  const config = join(root, 'config.json');
  const env = rawProcessEnv();
  const previous = env.OPENTV_RUNPOD_IMAGE_WORKFLOWS;
  t.after(async () => {
    if (previous === undefined) delete env.OPENTV_RUNPOD_IMAGE_WORKFLOWS;
    else env.OPENTV_RUNPOD_IMAGE_WORKFLOWS = previous;
    await rm(root, { recursive: true, force: true });
  });
  const service = new ProviderService(config);
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  const source = await readFile(new URL('../../scripts/local-h3/comfy-image.example.json', import.meta.url), 'utf8');
  const map: Record<string, string> = {};
  for (const id of ['first', 'second', 'locked']) {
    map[id] = join(root, id + '.json');
    await writeFile(map[id], source.replace('your-checkpoint', id));
    await service.upsertProvider({ id, baseUrl: api + id, apiKey: id === 'locked' ? undefined : id + '-test-only' });
  }
  env.OPENTV_RUNPOD_IMAGE_WORKFLOWS = JSON.stringify(map);
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Custom GPU' });
  const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push(url);
    const id = url === api + 'first/run' ? 'first' : 'second';
    assert.equal(new Headers(init.headers).get('authorization'), id + '-test-only');
    const { workflow } = JSON.parse(String(init.body)).input;
    assert.equal(workflow['1'].inputs.ckpt_name, id + '.safetensors');
    assert.equal(workflow['2'].inputs.text, 'Scene ' + id);
    assert.equal(workflow['5'].inputs.seed, 0);
    return Response.json({ id: 'job1', status: 'COMPLETED', output: { images: [
      { type: 'base64', data: makeValidPng().toString('base64') },
    ] } });
  });
  await assert.rejects(service.generateImage({ providerId: 'locked', model, prompt: 'missing key' }));
  await assert.rejects(service.upsertProvider({ id: 'first', baseUrl: api + 'second' }), /key/i);
  for (const providerId of ['first', 'second']) {
    const { node } = await store.addNode(project.id, canvas.id, { type: 'image', data: {
      model, providerId, mode: 'text-to-image', prompt: 'Scene ' + providerId, seed: 0, aspectRatio: '9:16', resolution: '1K',
    } });
    const result = await executor.runNode(project.id, canvas.id, node.id, { requiredProviderId: providerId });
    assert.equal(result.node.data.outputAssets?.[0]?.kind, 'image');
    assert.doesNotMatch(JSON.stringify(result), /test-only|safetensors/);
  }
  assert.deepEqual(requests, [api + 'first/run', api + 'second/run']);
});
