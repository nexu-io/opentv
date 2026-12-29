import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CanvasDocument, CanvasNodeData } from '../shared/types.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { createWorkflowProviderAdapter } from '../server/providers/store.ts';
import { replacement } from './fixtures/media-replacement.ts';
import { setup } from './fixtures/media-retry.ts';
import { loadCanvasStore } from './helpers/canvas-store.ts';

for (const kind of ['image', 'video'] as const) for (const complete of [true, false]) {
  test(kind + ' old editor cannot write lookup state over a ' + (complete ? 'complete' : 'partial') + ' selection', async t => {
    const f = await replacement(t, kind, 4, complete);
    const { args, before, store, studio, state } = f;
    const [id, cid] = args;
    const url = f.url.split('/nodes/')[0];
    const read = () => store.getCanvas(id, cid);
    const put = (canvas: CanvasDocument, patch: Partial<CanvasNodeData>) => {
      const node = canvas.nodes[0];
      return f.app.request(url, { method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expectedRevision: canvas.revision, nodes: [{ ...node, data: { ...node.data, ...patch } }] }) });
    };
    const keys = f.keys();
    const warning = { stale: true, staleReason: 'upstream changed', staleSince: '2026-01-01T00:00:00.000Z' };
    const cleared = { stale: false, staleReason: undefined, staleSince: undefined };
    assert.equal((await put(await read(), warning)).status, 200);
    const original = await read();
    assert.partialDeepStrictEqual(original.nodes[0].data, warning);
    const lookup = structuredClone(original.nodes);
    Object.assign(lookup[0].data, cleared, { prompt: 'unrelated edit' });
    assert.partialDeepStrictEqual(f.reopen().mergeClientCanvasNodes(original, lookup)[0].data, warning);
    const gate = Promise.withResolvers<void>();
    let polling = false;
    state.beforePoll = () => { polling = true; return gate.promise; };
    const recovery = kind === 'image' ? f.submit(await f.choose('recover'))
      : f.app.request('/api/projects/' + id + '/video-orders/' + f.orderId + '/recover', { method: 'POST' });
    try {
      await t.waitFor(() => assert.ok(polling), { timeout: 5000 });
      assert.equal((await put(original, { ...cleared, status: 'running', errorMessage: undefined, prompt: 'changed' })).status, 200);
      assert.equal((await f.selection()).status, before.status);
      assert.equal((await f.selection()).errorMessage, before.errorMessage);
    } finally {
      gate.resolve();
      const result = await recovery;
      assert.equal(result.status, 200, await result.text());
    }
    const old = { ...cleared, status: complete ? 'error' : 'completed', errorMessage: complete ? 'lookup failed' : undefined } as const;
    assert.equal((await put(original, old)).status, 409);
    const latest = await read();
    assert.partialDeepStrictEqual(latest.nodes[0].data, warning);
    assert.equal((await put(latest, { ...old, takeHistory: before.takeHistory })).status, 200);
    const saved = await f.selection();
    assert.partialDeepStrictEqual(saved, warning);
    assert.equal(saved.status, before.status);
    assert.equal(saved.errorMessage, before.errorMessage);
    assert.equal(saved.prompt, 'changed');
    assert.deepEqual(saved.outputAssets, before.outputAssets);
    assert.equal(saved.takeHistory?.at(-1)?.id, f.takeId);
    assert.deepEqual(f.keys(), keys);
    const incoming = structuredClone(latest.nodes);
    Object.assign(incoming[0].data, old);
    assert.equal(f.reopen().mergeClientCanvasNodes(latest, incoming)[0].data.status, before.status);
    const off = new WorkflowExecutor(new ProjectStore(f.root, {}, {}), createWorkflowProviderAdapter(studio.providers));
    assert.equal(off.mergeClientCanvasNodes(latest, incoming)[0].data.status, old.status);
    // A different selection is an actual undo, not a status-only write.
    const first = before.takeHistory![0];
    Object.assign(incoming[0].data, { activeTakeIndex: 0, outputAssets: first.outputAssets });
    assert.equal(f.reopen().mergeClientCanvasNodes(latest, incoming)[0].data.status, old.status);

    if (complete) {
      const run = await f.submit();
      assert.equal(run.status, 200, await run.text());
      assert.equal(f.keys().length, keys.length + 4);
      const regenerated = await f.selection();
      assert.equal(regenerated.stale, false);
      assert.equal(regenerated.staleReason, undefined);
      assert.equal(regenerated.staleSince, undefined);
    }
  });
}

for (const kind of ['image', 'video'] as const) {
  test(kind + ' prompt undo restores a current take across saves and Run Stale Nodes', async t => {
    const f = await setup(t, kind, 1);
    const [projectId, canvasId, nodeId] = f.args;
    const url = f.url.split('/nodes/')[0];
    const read = () => f.store.getCanvas(projectId, canvasId);
    const generated = await f.submit();
    assert.equal(generated.status, 200, await generated.text());
    const original = await read();
    assert.equal(f.keys().length, 1);
    assert.equal(original.nodes[0].data.takeHistory?.length, 1);

    const { useAppStore, api, canvasSaves } = await loadCanvasStore(t);
    const headers = { 'content-type': 'application/json' };
    api.saveCanvas = async (_: string, canvas: CanvasDocument) => {
      const result = await f.app.request(url, { method: 'PUT', headers,
        body: JSON.stringify({ ...canvas, expectedRevision: canvas.revision }) });
      assert.equal(result.status, 200);
      return read();
    };
    const key = projectId + ':' + canvasId;
    useAppStore.setState({
      activeProjectId: projectId, activeCanvasId: canvasId, canvases: { [key]: original },
      pushToast: () => {},
      runWorkflow: async (scope: { nodeIds: string[] }) => {
        const result = await f.app.request(url + '/run?wait=1', { method: 'POST', headers, body: JSON.stringify(scope) });
        assert.equal(result.status, 200, await result.text());
      },
    });
    const state = useAppStore.getState();
    state.updateNode(nodeId, { prompt: 'changed' }, true, true);
    assert.ok(await canvasSaves.flushAll());
    assert.partialDeepStrictEqual((await read()).nodes[0].data, { prompt: 'changed', stale: true });
    state.undo();
    assert.ok(await canvasSaves.flushAll());
    const restored = await read();
    useAppStore.setState({ canvases: { [key]: restored } });
    await state.runStaleNodes();
    const { prompt, stale, staleReason, staleSince, takeHistory } = restored.nodes[0].data;
    assert.equal(prompt, 'original');
    assert.deepEqual(takeHistory, original.nodes[0].data.takeHistory);
    assert.deepEqual({ stale, staleReason, staleSince, requests: f.keys().length, takes: (await read()).nodes[0].data.takeHistory?.length },
      { stale: false, staleReason: undefined, staleSince: undefined, requests: 1, takes: 1 });
  });
}
