import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createServer } from './fixtures/server.ts';
import { ExecutionReceipt } from '../server/workflows/execution-guard.ts';
import { reviewRun } from '../server/workflows/run-review.ts';
import { createMockFalQueue, baseUrl, modelId, setupFalProject } from './fixtures/fal-queue.ts';
import { loadCanvasStore } from './helpers/canvas-store.ts';

async function countSavedVideoFiles(projectRoot: string): Promise<number> {
  const dir = path.join(projectRoot, 'assets', 'videos');
  try {
    return (await readdir(dir)).filter(f => f.endsWith('.mp4')).length;
  } catch {
    // fail-open: directory does not exist yet when zero assets have been saved
    return 0;
  }
}

test('guarded 3-video Fal batch: confirmed replacement interrupted on final status poll recovers all 3 takes, frees new guarded runs, and protects newer/unresolved jobs', async t => {
  const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 3);
  let dropFinalStatus = true;
  let dropNewer = false;
  const queue = createMockFalQueue(t, {
    // Original guarded run: video 0 succeeds (POST #1), video 1 drops on submit (POST #2).
    onPost: postNum => (postNum === 2 ? 'drop' : undefined),
    // Confirmed replacement: video 1 succeeds (POST #3), video 2 drops on status poll (POST #4).
    onStatus: record =>
      (dropFinalStatus && record.requestId === 'fal-req-4') || (dropNewer && record.requestId === 'fal-req-8')
        ? 'drop' : undefined,
  });

  // 1. Interrupt guarded 3-video batch.
  await assert.rejects(
    session.executor.runNode(projectId, canvasId, nodeId, { guarded: true, idempotencyKey: 'guarded-orig' }),
    /fetch failed/,
  );
  assert.equal(queue.posts.length, 2);

  const afterInterrupt = await session.store.getProject(projectId);
  const receipt = new ExecutionReceipt(afterInterrupt.rootDir, canvasId, nodeId, 'guarded-orig');
  const origJobId = await receipt.pendingJob();
  assert.ok(origJobId, 'original guarded receipt must stay pending after interruption');
  const uncertain = afterInterrupt.videoOrders!.find(o => o.status === 'pending')!;

  // 2. Confirm replacement, let replacement item 1 save, interrupt its final status poll (item 2).
  await assert.rejects(
    session.executor.runNode(projectId, canvasId, nodeId, { confirmedVideoOrderId: uncertain.id }),
    /fetch failed/,
  );
  assert.equal(queue.posts.length, 4);

  const midRecovery = await reopen();
  const midProject = await midRecovery.store.getProject(projectId);
  const finalPending = midProject.videoOrders!.find(o => !o.supersededBy && o.status === 'pending')!;
  assert.equal(finalPending.fal?.index, 2);

  // While replacement item 2 is still unresolved:
  // - a new guarded run stays blocked;
  // - recovering the older superseded order must NOT clear the pending guarded receipt.
  await assert.rejects(
    midRecovery.executor.runNode(projectId, canvasId, nodeId, { guarded: true, idempotencyKey: 'guarded-too-early' }),
    /is running or its result is unknown/,
  );
  const olderCheck = await midRecovery.executor.recoverVideoOrder(projectId, uncertain.id);
  assert.equal(olderCheck.status, 'pending');
  assert.equal(await receipt.pendingJob(), origJobId, 'unresolved replacement job must keep receipt protected');

  // 3. Recover final replacement order and reopen.
  dropFinalStatus = false;
  const recovered = await midRecovery.executor.recoverVideoOrder(projectId, finalPending.id);
  assert.equal(recovered.status, 'saved');
  assert.equal(await receipt.pendingJob(), undefined, 'recovering final replacement item must settle original receipt');
  await assert.rejects(receipt.check(), /already completed/);

  const reopened = await reopen();
  const reopenedCanvas = await reopened.store.getCanvas(projectId, canvasId);
  const reopenedNode = reopenedCanvas.nodes.find(n => n.id === nodeId)!;
  assert.equal(reopenedNode.data.outputAssets?.length, 3, 'all 3 takes must remain attached');
  assert.equal(reopenedNode.data.takeHistory?.length, 3, 'all 3 takes must remain in takeHistory');
  assert.equal(await countSavedVideoFiles(afterInterrupt.rootDir), 3, '3 saved video files on disk');

  // Replaying original key is still blocked, while a fresh guarded run succeeds without manual generation.
  await assert.rejects(
    reopened.executor.runNode(projectId, canvasId, nodeId, { guarded: true, idempotencyKey: 'guarded-orig' }),
    /already completed/,
  );
  const fresh = await reopened.executor.runNode(projectId, canvasId, nodeId, { guarded: true, idempotencyKey: 'guarded-fresh' });
  assert.equal(fresh.job.status, 'completed');
  assert.equal(fresh.node.data.outputAssets?.length, 3);
  assert.equal(queue.posts.length, 7);

  // 4. Newer guarded job stays protected if an older superseded order is recovered.
  dropNewer = true;
  await assert.rejects(
    reopened.executor.runNode(projectId, canvasId, nodeId, { guarded: true, idempotencyKey: 'guarded-newer' }),
    /fetch failed/,
  );
  assert.equal(queue.posts.length, 8);
  const newerPending = await receipt.pendingJob();
  assert.ok(newerPending);
  await reopened.executor.recoverVideoOrder(projectId, finalPending.id);
  assert.equal(await receipt.pendingJob(), newerPending, 'newer guarded job must stay protected');
  dropNewer = false;
});

for (const retryModel of [undefined, '', modelId]) {
  test(`complete shot 1 and interrupt shot 2; retry with model=${JSON.stringify(retryModel)} finishes with 2 requests, 2 saved assets, 2 attached takes`, async t => {
    const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 2);
    let dropSecond = true;
    const queue = createMockFalQueue(t, {
      onStatus: record => (dropSecond && record.requestId === 'fal-req-2' ? 'drop' : undefined),
    });

    await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /fetch failed/);
    const reopened = await reopen();
    dropSecond = false;
    await reopened.store.updateNode(projectId, canvasId, nodeId, { data: { model: retryModel } });

    const { node } = await reopened.executor.runNode(projectId, canvasId, nodeId);
    const project = await reopened.store.getProject(projectId);
    const savedAssets = await countSavedVideoFiles(project.rootDir);

    assert.equal(queue.posts.length, 2, 'generation requests must be 2');
    assert.equal(savedAssets, 2, 'saved assets must be 2');
    assert.equal(node.data.outputAssets?.length, 2, 'attached output assets must be 2');
    assert.equal(node.data.takeHistory?.length, 2, 'attached takes must be 2');
  });

  test(`interrupt shot 1 of 2-video batch and retry with model=${JSON.stringify(retryModel)} continues to 2 requests, 2 saved assets, 2 attached takes`, async t => {
    const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 2);
    let dropFirst = true;
    const queue = createMockFalQueue(t, {
      onStatus: record => (dropFirst && record.requestId === 'fal-req-1' ? 'drop' : undefined),
    });

    await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /fetch failed/);
    const reopened = await reopen();
    dropFirst = false;
    await reopened.store.updateNode(projectId, canvasId, nodeId, { data: { model: retryModel } });

    const { node } = await reopened.executor.runNode(projectId, canvasId, nodeId);
    const project = await reopened.store.getProject(projectId);
    const savedAssets = await countSavedVideoFiles(project.rootDir);

    assert.equal(queue.posts.length, 2, 'generation requests must be 2');
    assert.equal(savedAssets, 2, 'saved assets must be 2');
    assert.equal(node.data.outputAssets?.length, 2, 'attached output assets must be 2');
    assert.equal(node.data.takeHistory?.length, 2, 'attached takes must be 2');
  });
}

test('interrupt retrieval of second result in a 2-video Fal batch, reopen and retry attaches both original results with 2 submissions', async t => {
  const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 2);
  let dropResult = true;
  const queue = createMockFalQueue(t, {
    onResult: record => (dropResult && record.requestId === 'fal-req-2' ? 'drop' : undefined),
  });

  await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /fetch failed/);
  assert.equal(queue.posts.length, 2);

  const reopened = await reopen();
  dropResult = false;
  const { node } = await reopened.executor.runNode(projectId, canvasId, nodeId);
  const project = await reopened.store.getProject(projectId);
  const savedAssets = await countSavedVideoFiles(project.rootDir);

  assert.equal(queue.posts.length, 2, 'generation requests must stay at 2');
  assert.equal(savedAssets, 2, 'saved assets must be 2');
  assert.equal(node.data.outputAssets?.length, 2, 'both original results must attach');
  assert.equal(node.data.takeHistory?.length, 2, 'both original takes must attach');
});

for (const batchCount of [1, 2] as const) {
  test(`recover 720p/5s Fal order (${batchCount} video) after rename + 1080p/10s, restore 720p/5s keeping new name, reopen and run stale nodes reuses saved videos`, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'opentv-fal-reuse-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const server = await createServer({
      projectsDir: path.join(root, 'projects'),
      configPath: path.join(root, 'config.json'),
      templatesPath: path.join(root, 'templates.json'),
      enableWatcher: false,
    });
    t.after(() => server.close());

    await server.providers.upsertProvider({
      id: 'fal', kind: 'fal', name: 'Fal', enabled: true, apiKey: 'fal-secret-key', baseUrl,
    });
    const fakeModel = {
      id: modelId, name: 'Studio Video', displayName: 'Studio Video', providerId: 'fal', providerKind: 'fal' as const,
      modality: 'video' as const, categories: ['video' as const], costTier: 'standard' as const,
      available: true, supportedModes: ['text-to-video'],
    };
    t.mock.method(server.providers, 'listModelsFast', async () => [fakeModel]);
    t.mock.method(server.providers, 'resolveModel', async () => ({
      provider: { id: 'fal', kind: 'fal' as const, name: 'Fal', enabled: true, hasApiKey: true, apiKey: 'fal-secret-key', baseUrl },
      model: fakeModel,
    }));

    const { project, canvas } = await server.store.createProject({ name: `Fal Reuse ${batchCount}` });
    const { node } = await server.store.addNode(project.id, canvas.id, {
      type: 'video',
      data: {
        label: 'Original Shot',
        providerId: 'fal',
        model: modelId,
        prompt: 'rainy neon alley',
        mode: 'text-to-video',
        resolution: '720p',
        durationSec: 5,
        batchCount,
      },
    });
    const canvasUrl = `/api/projects/${project.id}/canvases/${canvas.id}`;

    let dropFinal = true;
    const targetReq = `fal-req-${batchCount}`;
    const queue = createMockFalQueue(t, {
      onStatus: record => (dropFinal && record.requestId === targetReq ? 'drop' : undefined),
    });

    // 1. Submit 720p/5s order and interrupt its final status poll.
    await assert.rejects(server.executor.runNode(project.id, canvas.id, node.id), /fetch failed/);
    assert.equal(queue.posts.length, batchCount);
    const pendingOrder = (await server.store.getProject(project.id)).videoOrders!.at(-1)!;

    // 2. Rename shot and change settings to 1080p/10s via canvas PUT.
    const { useAppStore, canvasSaves } = await loadCanvasStore(t);
    const origFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
      if (String(input) === canvasUrl) return server.app.request(canvasUrl, init);
      return origFetch(input, init);
    });
    const key = `${project.id}:${canvas.id}`;
    const currentCanvas = await server.store.getCanvas(project.id, canvas.id);
    useAppStore.setState({
      activeProjectId: project.id,
      activeCanvasId: canvas.id,
      canvases: { [key]: currentCanvas },
      pushToast: () => {},
      runWorkflow: async (scope: { nodeIds: string[] }) => {
        const res = await server.app.request(`${canvasUrl}/run?wait=1`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(scope),
        });
        assert.equal(res.status, 200, await res.text());
      },
    });

    useAppStore.getState().updateNode(node.id, { label: 'Renamed Hero Shot', resolution: '1080p', durationSec: 10 }, true, true);
    assert.ok(await canvasSaves.flushAll());

    // 3. Recover the 720p/5s order while draft is renamed and set to 1080p/10s.
    dropFinal = false;
    const recovered = await server.executor.recoverVideoOrder(project.id, pendingOrder.id);
    assert.equal(recovered.status, 'saved');
    const afterRecover = await server.store.getCanvas(project.id, canvas.id);
    const recNode = afterRecover.nodes.find(n => n.id === node.id)!;
    assert.equal(recNode.data.label, 'Renamed Hero Shot');
    assert.equal(recNode.data.resolution, '1080p');
    assert.equal(recNode.data.durationSec, 10);
    assert.equal(recNode.data.stale, true, 'recovered 720p/5s take is stale while draft is 1080p/10s');
    assert.equal(recNode.data.outputAssets?.length, batchCount);

    // 4. Restore 720p/5s while keeping the new name, then reopen and run stale nodes.
    const { useAppStore: afterStore, canvasSaves: afterSaves } = await loadCanvasStore(t);
    afterStore.setState({
      activeProjectId: project.id,
      activeCanvasId: canvas.id,
      canvases: { [key]: afterRecover },
      pushToast: () => {},
      runWorkflow: async (scope: { nodeIds: string[] }) => {
        const res = await server.app.request(`${canvasUrl}/run?wait=1`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(scope),
        });
        assert.equal(res.status, 200, await res.text());
      },
    });
    afterStore.getState().updateNode(node.id, { resolution: '720p', durationSec: 5 }, true, true);
    assert.ok(await afterSaves.flushAll());

    const reopenedResp = await server.app.request(canvasUrl);
    assert.equal(reopenedResp.status, 200);
    const { canvas: reopened } = await reopenedResp.json() as { canvas: typeof afterRecover };
    const reopenedNode = reopened.nodes.find(n => n.id === node.id)!;
    assert.equal(reopenedNode.data.label, 'Renamed Hero Shot', 'new name must be kept');
    assert.equal(reopenedNode.data.resolution, '720p');
    assert.equal(reopenedNode.data.durationSec, 5);
    assert.equal(reopenedNode.data.stale, false, 'stale must clear when original settings are restored even with renamed shot');
    assert.equal(reopenedNode.data.staleReason, undefined);

    // Verify run-review marks the node reusable too.
    const review = await reviewRun(
      server.store, project.id, canvas.id, { nodeIds: [node.id] }, reopened.revision!, [fakeModel], () => true, server.providers,
    );
    assert.equal(review.rows[0].state, 'reuse', 'reviewRun must reuse saved videos without repurchasing');

    // Run stale nodes after reopen: zero new purchases!
    afterStore.setState({ canvases: { [key]: reopened } });
    await afterStore.getState().runStaleNodes();

    const finalNode = (await server.store.getCanvas(project.id, canvas.id)).nodes.find(n => n.id === node.id)!;
    const savedAssets = await countSavedVideoFiles(project.rootDir);
    assert.equal(queue.posts.length, batchCount, 'zero additional generation requests');
    assert.equal(savedAssets, batchCount, 'saved assets unchanged');
    assert.equal(finalNode.data.outputAssets?.length, batchCount, 'saved videos stay attached');
    assert.equal(finalNode.data.takeHistory?.length, batchCount, 'attached takes unchanged');
  });
}
