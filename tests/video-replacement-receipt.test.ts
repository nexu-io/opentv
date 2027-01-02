import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import timers from 'node:timers/promises';
import { ProjectStore } from '../server/projects/store.ts';
import { generateFalMedia } from '../server/providers/fal.ts';
import { ExecutionReceipt } from '../server/workflows/execution-guard.ts';
import { WorkflowExecutor, type ProviderGatewayLike } from '../server/workflows/executor.ts';

async function setup(t: TestContext, scenario?: 'unconfirmed' | 'failure') {
  const root = await mkdtemp(path.join(tmpdir(), 'replacement-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const open = (enabled: boolean) => new ProjectStore(root, {}, { OPENTV_MEDIA_BATCHES: enabled ? '1' : '0' });
  const store = open(true);
  const { project, canvas } = await store.createProject({ name: 'Replacement' });
  const model = 'fal:studio';
  const { node } = await store.addNode(project.id, canvas.id, {
    type: 'video', data: { providerId: 'fal', model, prompt: 'original', mode: 'text-to-video' },
  });
  const args = [project.id, canvas.id, node.id] as const;
  const receipt = new ExecutionReceipt(project.rootDir, canvas.id, node.id, 'original');
  const orders = async () => (await store.getProject(project.id)).videoOrders!;
  const baseUrl = 'https://queue.example.invalid';
  let posts = 0;
  let interruptAt = 1;
  let accepted: (id: string) => Promise<void>;
  const delay = timers.setTimeout;
  t.mock.method(timers, 'setTimeout', (ms: number, value: unknown, options: object) =>
    delay(ms === 2500 ? 0 : ms, value, options));
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      const request_id = String(++posts);
      const response_url = baseUrl + '/studio/requests/' + request_id;
      if (scenario !== 'unconfirmed' || posts !== 2) await accepted(request_id);
      return Response.json({ request_id, status_url: response_url + '/status', response_url });
    }
    if (url.endsWith('/status')) {
      if (posts >= interruptAt) throw new Error('poll interrupted');
      return Response.json({ status: 'COMPLETED' });
    }
    return Response.json({ video: { url: 'https://media.example.invalid/clip.mp4' } });
  });
  const unexpected = async (): Promise<never> => { throw new Error('unexpected provider'); };
  // Bridge the mock queue's acceptance to the workflow's local order callbacks.
  const gateway: ProviderGatewayLike = {
    generateImage: unexpected, generateAudio: unexpected, generateText: unexpected,
    async generateVideo({ videoBatch, prompt, onReceipt }) {
      const scope = { accountHash: 'fixture' };
      await videoBatch?.reserve(scope, model, prompt);
      accepted = async taskId => onReceipt?.({ ...scope, taskId, modelId: model, status: 'pending' });
      const result = await generateFalMedia({ baseUrl, apiKey: 'fixture', model, prompt, modality: 'video' });
      await onReceipt?.({ ...scope, taskId: result.requestId!, modelId: model, status: 'succeeded' });
      return { model, outputs: [{ buffer: Buffer.from('clip'), mimeType: 'video/mp4' }] };
    },
    async recoverVideo(order, update) {
      const response = await fetch(baseUrl + '/studio/requests/' + order.taskId + '/status');
      assert.equal((await response.json()).status, 'COMPLETED');
      if (scenario === 'failure') {
        await update('failed');
        return;
      }
      await update('succeeded');
      return Buffer.from('clip');
    },
  };
  const executor = new WorkflowExecutor(store, gateway);
  await assert.rejects(executor.runNode(...args, { guarded: true, idempotencyKey: 'original' }), /poll interrupted/);
  const [original] = await orders();
  assert.equal(await receipt.pendingJob(), original.jobId);
  async function replace(durationSec: number) {
    const previous = (await orders()).at(-1)!;
    await store.updateNode(...args, { data: { durationSec } });
    await assert.rejects(executor.runNode(...args, { confirmedVideoOrderId: previous.id }), /poll interrupted/);
    assert.equal((await orders()).at(-1)?.batch?.replaces, previous.id);
  }
  async function recover() {
    interruptAt = Infinity;
    return new WorkflowExecutor(store, gateway).recoverVideoOrder(project.id, (await orders()).at(-1)!.id);
  }
  async function stopAfterWrite(status: 'saved' | 'failed') {
    const save = store.addProjectCost.bind(store);
    t.mock.method(store, 'addProjectCost', async (...args: Parameters<typeof save>) => {
      const project = await save(...args);
      if (args[2]?.status === status) throw new Error('stopped after write');
      return project;
    });
    await assert.rejects(recover(), /stopped after write/);
  }
  async function retry(expected: number, route: 'node' | 'workflow', enabled = false) {
    const disk = open(enabled);
    const fresh = new WorkflowExecutor(disk, gateway);
    const history = async () => (await disk.getCanvas(project.id, canvas.id)).nodes[0].data.takeHistory!;
    const saved = async () => (await orders()).filter(o => o.status === 'saved');
    assert.equal(posts, expected);
    assert.equal((await saved()).length, 1);
    const take = (await saved())[0].take;
    assert.deepEqual((await history()).map(t => t.id), [take.id]);
    const options = { guarded: true, idempotencyKey: 'fresh' };
    if (route === 'workflow') await fresh.runWorkflow(project.id, canvas.id, { ...options, nodeIds: [node.id] });
    else await fresh.runNode(...args, options);
    assert.equal(posts, expected + 1);
    const results = await saved();
    assert.equal(results.length, 2);
    assert.deepEqual((await history()).map(t => t.id), results.map(o => o.take.id));
    assert.deepEqual((await history())[0].outputAssets, take.outputAssets);
    await assert.rejects(receipt.check(), /already completed/);
  }
  return {
    store, replace, recover, retry, stopAfterWrite, receipt, original, args, orders, executor,
    reopen: (enabled: boolean) => new WorkflowExecutor(open(enabled), gateway),
    interruptAt: (index: number) => { interruptAt = index; }, posts: () => posts,
  };
}

for (const route of ['node', 'workflow'] as const) {
  test('guarded ' + route + ' after recovery stopped at the saved write', async t => {
    const f = await setup(t);
    // Keep the original marker through acceptance and the successful status poll.
    const finish = t.mock.method(ExecutionReceipt.prototype, 'finishRecovered', async () => {});
    await f.replace(10);
    await f.stopAfterWrite('saved');
    finish.mock.restore();
    assert.equal(await f.receipt.pendingJob(), f.original.jobId);
    await f.retry(2, route);
  });

  test('guarded ' + route + ' after two successive replacements', async t => {
    const f = await setup(t);
    const finish = t.mock.method(ExecutionReceipt.prototype, 'finishRecovered', async () => {});
    await f.replace(10);
    await f.replace(5);
    finish.mock.restore();
    assert.equal(await f.receipt.pendingJob(), f.original.jobId);
    assert.equal((await f.recover()).status, 'saved');
    assert.equal(await f.receipt.pendingJob(), undefined);
    await f.retry(3, route);
  });
}

test('a reopened three-video replacement keeps all takes when only the first links back', async t => {
  const f = await setup(t);
  const [id, canvasId] = f.args;
  // Restore the historical three-item layout. New confirmed replacements request one item.
  const jobId = 'job-replacement';
  await f.store.addProjectCost(id, 0, { ...f.original, supersededBy: jobId });
  await f.store.updateNode(...f.args, { data: { batchCount: 3 } });
  f.interruptAt(4);
  const finish = t.mock.method(ExecutionReceipt.prototype, 'finishRecovered', async () => {});
  await assert.rejects(f.executor.runNode(...f.args, { jobId }), /poll interrupted/);
  finish.mock.restore();
  const snapshot = await f.store.getProject(id);
  const [, first, , last] = snapshot.videoOrders!;
  first.batch!.replaces = f.original.id;
  assert.equal(last.batch?.replaces, undefined);
  await writeFile(path.join(snapshot.rootDir, 'project.json'), JSON.stringify(snapshot));
  assert.equal(await f.receipt.pendingJob(), f.original.jobId);
  assert.equal((await f.recover()).status, 'saved');
  assert.equal(f.posts(), 4);
  const disk = new ProjectStore(path.dirname(snapshot.rootDir), {}, { OPENTV_MEDIA_BATCHES: '0' });
  const saved = (await disk.getProject(id)).videoOrders!.filter(o => o.status === 'saved');
  assert.equal(saved.length, 3);
  const data = (await disk.getCanvas(id, canvasId)).nodes[0].data;
  assert.deepEqual(data.takeHistory?.map(t => t.id), saved.map(o => o.take.id));
  assert.deepEqual(data.outputAssets?.map(a => a.id), saved.map(o => o.take.outputAssets![0].id));
  await assert.rejects(f.receipt.check(), /already completed/);
  const { node } = await f.reopen(false).runNode(...f.args, { guarded: true, idempotencyKey: 'fresh' });
  assert.equal(f.posts(), 7);
  assert.equal(node.data.takeHistory?.length, 6);
  assert.equal((await f.orders()).filter(o => o.status === 'saved').length, 6);
});

test('ambiguous replacement links cannot release the original marker on restart', async t => {
  const f = await setup(t);
  const finish = t.mock.method(ExecutionReceipt.prototype, 'finishRecovered', async () => {});
  await f.replace(10);
  await f.recover();
  finish.mock.restore();
  const snapshot = await f.store.getProject(f.args[0]);
  const [original, replacement] = snapshot.videoOrders!;
  snapshot.videoOrders!.splice(1, 0, { ...original, id: original.id + '-other', supersededBy: 'job-other' });
  await writeFile(path.join(snapshot.rootDir, 'project.json'), JSON.stringify(snapshot));
  await f.reopen(true).recoverVideoOrder(snapshot.id, replacement.id);
  for (const enabled of [false, true]) {
    await assert.rejects(f.reopen(enabled).runNode(...f.args, { guarded: true }), /running or its result is unknown/);
    assert.equal(await f.receipt.pendingJob(), original.jobId);
  }
  assert.equal(f.posts(), 2);
});

for (const route of ['node', 'workflow', 'explicit'] as const) {
  for (const enabled of [true, false]) {
    test(route + ' after saving a replacement of an unconfirmed order, batches ' + enabled, async t => {
      const f = await setup(t, 'unconfirmed');
      const finish = t.mock.method(ExecutionReceipt.prototype, 'finishRecovered', async () => {});
      await f.replace(10);
      await f.replace(5);
      await f.stopAfterWrite('saved');
      finish.mock.restore();
      const [original, intermediate, final] = await f.orders();
      assert.ok(!intermediate.taskId);
      assert.equal(original.supersededBy, final.jobId);
      assert.equal(intermediate.supersededBy, final.jobId);
      assert.equal(await f.receipt.pendingJob(), original.jobId);
      if (route === 'explicit') {
        assert.equal((await f.reopen(true).recoverVideoOrder(f.args[0], final.id)).status, 'saved');
        assert.equal(await f.receipt.pendingJob(), undefined);
      }
      await f.retry(3, route === 'workflow' ? 'workflow' : 'node', enabled);
    });
  }
}

test('guarded node after a terminal replacement failure was persisted', async t => {
  const f = await setup(t, 'failure');
  const finish = t.mock.method(ExecutionReceipt.prototype, 'finishRecovered', async () => {});
  await f.replace(10);
  await f.stopAfterWrite('failed');
  finish.mock.restore();
  assert.equal(await f.receipt.pendingJob(), f.original.jobId);
  const orders = await f.orders();
  assert.equal(orders.at(-1)?.status, 'failed');
  assert.equal(orders.filter(o => o.status === 'saved').length, 0);
  const canvas = await f.store.getCanvas(f.args[0], f.args[1]);
  assert.equal(canvas.nodes[0].data.takeHistory?.length ?? 0, 0);
  assert.equal(f.posts(), 2);
  const { node } = await f.reopen(true).runNode(...f.args, { guarded: true, idempotencyKey: 'fresh' });
  assert.equal(f.posts(), 3);
  const saved = (await f.orders()).filter(o => o.status === 'saved');
  assert.equal(saved.length, 1);
  assert.deepEqual(node.data.takeHistory?.map(take => take.id), [saved[0].take.id]);
  await assert.rejects(f.receipt.check(), /already completed/);
});
