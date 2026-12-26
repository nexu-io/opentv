import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { clientProject, ProjectStore } from '../../server/projects/store.ts';
import { ProviderService, createWorkflowProviderAdapter } from '../../server/providers/store.ts';
import { WorkflowExecutor } from '../../server/workflows/executor.ts';
import { makeValidPng, VALID_MP4_BUFFER } from '../fixtures/media.ts';

const baseUrl = 'https://api.replicate.com/v1';
const delivery = 'https://cdn.replicate.delivery/asset?signature=private';

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'replicate-channel-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config.json');
  const service = new ProviderService(config);
  await service.upsertProvider({ id: 'opendesign-account', enabled: false });
  for (const id of ['one', 'two']) await service.upsertProvider({ id, baseUrl, apiKey: id + '-fixture' });
  return { root, config, service };
}

test('two Replicate channels with the same model ID use only their own credential', async t => {
  const { service } = await setup(t);
  const model = 'black-forest-labs/flux-schnell';
  const credentials: (string | null)[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    credentials.push(new Headers(init.headers).get('authorization'));
    if (url === delivery) return new Response(new Uint8Array(makeValidPng()));
    assert.equal(url, baseUrl + '/models/' + model + '/predictions');
    assert.equal(JSON.parse(String(init.body)).input.seed, 0);
    return Response.json({ id: 'img', status: 'succeeded', output: [delivery] });
  });
  const request = { model, prompt: 'lake', extraParams: { seed: 0 } };
  await service.upsertProvider({ id: 'locked', baseUrl });
  await assert.rejects(service.generateImage({ ...request, providerId: 'locked' }));
  await assert.rejects(service.upsertProvider({ id: 'one', baseUrl: 'https://unrelated.invalid/v1' }), /key/i);
  for (const providerId of ['one', 'two']) {
    assert.equal((await service.generateImage({ ...request, providerId })).providerId, providerId);
  }
  assert.deepEqual(credentials, ['Bearer one-fixture', null, 'Bearer two-fixture', null]);
});

test('Seedance persists acceptance across cancellation and resumes by GET only on the original account', async t => {
  const { root, config, service } = await setup(t);
  const providerId = 'one';
  const model = 'bytedance/seedance-1-lite';
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Recovery' });
  const { node } = await store.addNode(project.id, canvas.id, { type: 'video', data: {
    model, providerId, mode: 'text-to-video', prompt: 'Sea', durationSec: 5, resolution: '720p', aspectRatio: '16:9',
  } });
  const controller = new AbortController();
  const calls: string[] = [];
  const id = 'task_1';
  let status = 'processing';
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(init.method + ' ' + url);
    assert.equal(new Headers(init.headers).get('authorization'), url === delivery ? null : 'Bearer one-fixture');
    if (url === delivery) return new Response(new Uint8Array(VALID_MP4_BUFFER));
    if (init.method === 'POST') {
      controller.abort();
      return Response.json({ id, status: 'starting' });
    }
    return Response.json({ id, status, output: status === 'succeeded' ? delivery : null });
  });
  const executor = () => new WorkflowExecutor(new ProjectStore(root), createWorkflowProviderAdapter(new ProviderService(config)));
  await assert.rejects(executor().runNode(project.id, canvas.id, node.id, {
    signal: controller.signal, requiredProviderId: providerId, idempotencyKey: 'one-shot',
  }));
  const current = await store.getProject(project.id);
  const order = current.videoOrders![0];
  assert.equal(order.status, 'pending');
  assert.equal(order.taskId, id);
  assert.deepEqual(order.compatible, { providerId, protocol: 'replicate-video' });
  assert.doesNotMatch(JSON.stringify(clientProject(current)), /accountHash|one-fixture|one-shot|signature=/);
  const recover = () => executor().recoverVideoOrder(project.id, order.id);
  assert.equal((await recover()).status, 'pending');
  await service.upsertProvider({ id: providerId, apiKey: 'other-fixture' });
  await assert.rejects(service.recoverVideo(order, async () => assert.fail('wrong account')));
  await service.upsertProvider({ id: providerId, apiKey: 'one-fixture' });
  status = 'succeeded';
  assert.equal((await recover()).status, 'saved');
  const lookup = 'GET ' + baseUrl + '/predictions/' + id;
  assert.deepEqual(calls, ['POST ' + baseUrl + '/models/' + model + '/predictions', lookup, lookup, 'GET ' + delivery]);
});
