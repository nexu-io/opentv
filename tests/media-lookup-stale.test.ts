import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import type { CanvasDocument, CanvasNode, CanvasNodeData } from '../shared/types.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { createWorkflowProviderAdapter } from '../server/providers/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { reconcileCanvasPatch } from '../server/workflows/run-review.ts';
import { replacement } from './fixtures/media-replacement.ts';
import { setup } from './fixtures/media-retry.ts';
import { loadCanvasStore } from './helpers/canvas-store.ts';

const headers = { 'content-type': 'application/json' };
const warning = {
  stale: true,
  staleReason: 'Upstream "Source" updated',
  staleSince: '2026-01-01T00:00:00.000Z',
};
const cleared = { stale: false, staleReason: undefined, staleSince: undefined };

const storeCleanups: Array<() => unknown> = [];
let cachedAppStore: Awaited<ReturnType<typeof loadCanvasStore>> | undefined;
after(async () => { for (const fn of storeCleanups.reverse()) await fn(); });

async function runStale(_t: TestContext, f: Awaited<ReturnType<typeof setup>>, canvas: CanvasDocument) {
  const [projectId, canvasId] = f.args; const url = f.url.split('/nodes/')[0];
  cachedAppStore ??= await loadCanvasStore({ after: (fn: () => unknown) => { storeCleanups.push(fn); } } as unknown as TestContext);
  const { useAppStore } = cachedAppStore;
  useAppStore.setState({
    activeProjectId: projectId, activeCanvasId: canvasId, canvases: { [`${projectId}:${canvasId}`]: canvas }, pushToast: () => {},
    runWorkflow: async (scope: { nodeIds: string[] }) => {
      const res = await f.app.request(`${url}/run?wait=1`, { method: 'POST', headers, body: JSON.stringify(scope) });
      assert.equal(res.status, 200, await res.text());
    },
  });
  await useAppStore.getState().runStaleNodes();
}


for (const kind of ['image', 'video'] as const) {
  for (const edit of ['prompt', 'upstream', 'disconnect', 'clear-upstream', 'aspectRatio'] as const) {
    test(`${kind} settled older-client lookup preserves warning after ${edit} change`, async (t) => {
      const f = await setup(t, kind, 1);
      const [projectId, canvasId, nodeId] = f.args;
      const url = f.url.split('/nodes/')[0];
      const read = () => f.store.getCanvas(projectId, canvasId);
      const needsText = edit === 'upstream' || edit === 'disconnect' || edit === 'clear-upstream';
      if (needsText) {
        const { nodes } = await read();
        nodes.push({
          id: 'text',
          type: 'text',
          position: { x: 0, y: 0 },
          data: { nodeType: 'text', label: 'Source', status: 'idle', prompt: 'upstream-v1' },
        });
        await f.store.updateCanvas(projectId, canvasId, {
          nodes,
          edges: [{ id: 'link', source: 'text', target: nodeId }],
        });
      }
      const generated = await f.submit();
      assert.equal(generated.status, 200, await generated.text());
      const keysBefore = f.keys();
      assert.equal(keysBefore.length, 1);

      const edited = await read();
      const media = edited.nodes.find((n) => n.id === nodeId)!;
      if (edit === 'prompt') media.data.prompt = 'edited-prompt';
      if (edit === 'aspectRatio') {
        const currentRatio = media.data.takeHistory?.[media.data.activeTakeIndex ?? -1]?.aspectRatio ?? media.data.aspectRatio;
        media.data.aspectRatio = currentRatio === '16:9' ? '1:1' : '16:9';
      }
      if (edit === 'upstream') edited.nodes.find((n) => n.id === 'text')!.data.prompt = 'upstream-v2';
      if (edit === 'clear-upstream') edited.nodes.find((n) => n.id === 'text')!.data.prompt = '   ';
      const nextEdges = edit === 'disconnect' ? [] : edited.edges;
      Object.assign(media.data, warning);
      await f.store.updateCanvas(projectId, canvasId, { nodes: edited.nodes, edges: nextEdges });

      const stored = await read();
      // Drop inputFingerprint on prompt/upstream/aspectRatio checks to verify pre-upgrade takes work too.
      if (edit === 'prompt' || edit === 'upstream' || edit === 'aspectRatio') {
        const target = stored.nodes.find((n) => n.id === nodeId)!;
        const idx = target.data.activeTakeIndex ?? (target.data.takeHistory!.length - 1);
        delete target.data.takeHistory![idx].inputFingerprint;
        await f.store.updateCanvas(projectId, canvasId, { nodes: stored.nodes });
      }
      const latest = await read();
      const legacyNodes = structuredClone(latest.nodes);
      Object.assign(legacyNodes.find((n) => n.id === nodeId)!.data, cleared);
      const put = await f.app.request(url, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ expectedRevision: latest.revision, nodes: legacyNodes, edges: latest.edges }),
      });
      assert.equal(put.status, 200, await put.text());

      const reloaded = await (await f.app.request(url)).json() as { canvas: CanvasDocument };
      const reloadedMedia = reloaded.canvas.nodes.find((n) => n.id === nodeId)!;
      assert.partialDeepStrictEqual(reloadedMedia.data, warning);
      assert.equal(reloadedMedia.data.status, 'completed');
      assert.deepEqual(f.keys(), keysBefore);

      // Run Stale Nodes includes the outdated media on its first invocation.
      await runStale(t, f, reloaded.canvas);
      assert.equal(f.keys().length, keysBefore.length + 1);
      const regenerated = (await read()).nodes.find((n) => n.id === nodeId)!;
      assert.equal(regenerated.data.stale, false);
      assert.equal(regenerated.data.staleReason, undefined);
      assert.equal(regenerated.data.staleSince, undefined);
    });
  }
}

for (const kind of ['image', 'video'] as const) {
  for (const complete of [true, false]) {
    test(`${kind} unchanged settled lookup preserves warning on ${complete ? 'complete' : 'partial'} batch`, async (t) => {
      const f = await replacement(t, kind, 4, complete);
      const [projectId, canvasId, nodeId] = f.args;
      const url = f.url.split('/nodes/')[0];
      const read = () => f.store.getCanvas(projectId, canvasId);
      const keysBefore = f.keys();

      const current = await read();
      Object.assign(current.nodes.find((n) => n.id === nodeId)!.data, {
        ...warning,
        prompt: 'changed-after-batch',
      });
      await f.store.updateCanvas(projectId, canvasId, { nodes: current.nodes });

      const latest = await read();
      const legacyNodes = structuredClone(latest.nodes);
      Object.assign(legacyNodes.find((n) => n.id === nodeId)!.data, cleared);
      const put = await f.app.request(url, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ expectedRevision: latest.revision, nodes: legacyNodes }),
      });
      assert.equal(put.status, 200, await put.text());
      const saved = (await read()).nodes.find((n) => n.id === nodeId)!;
      assert.partialDeepStrictEqual(saved.data, warning);
      assert.equal(saved.data.status, f.before.status);
      assert.equal(saved.data.errorMessage, f.before.errorMessage);
      assert.deepEqual(f.keys(), keysBefore);

      // Explicit historyRestore still clears even when the prompt differs from the take.
      const undoPut = await f.app.request(url, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ expectedRevision: (await read()).revision, nodes: legacyNodes, historyRestore: true }),
      });
      assert.equal(undoPut.status, 200, await undoPut.text());
      assert.equal((await read()).nodes.find((n) => n.id === nodeId)!.data.stale, false);
    });
  }
}

test('video settled older-client lookup preserves warning when connected image input changed', async (t) => {
  const f = await setup(t, 'video', 1);
  const [projectId, canvasId, nodeId] = f.args;
  const url = f.url.split('/nodes/')[0];
  const read = () => f.store.getCanvas(projectId, canvasId);

  const imgAsset = {
    id: 'img-a',
    kind: 'image' as const,
    name: 'a.png',
    relativePath: 'assets/a.png',
    mimeType: 'image/png',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const path = await import('node:path');
  const { VALID_PNG_BUFFER } = await import('./fixtures/media.ts');
  mkdirSync(path.join(f.project.rootDir, 'assets'), { recursive: true });
  writeFileSync(path.join(f.project.rootDir, 'assets/a.png'), VALID_PNG_BUFFER);

  const initial = await read();
  initial.nodes.find((n) => n.id === nodeId)!.data.mode = 'image-to-video';
  initial.nodes.push({
    id: 'img',
    type: 'image',
    position: { x: 0, y: 0 },
    data: { nodeType: 'image', label: 'Ref', status: 'completed', outputAssets: [imgAsset] },
  });
  await f.store.updateCanvas(projectId, canvasId, {
    nodes: initial.nodes,
    edges: [{ id: 'img-link', source: 'img', target: nodeId }],
  });

  const generated = await f.submit();
  assert.equal(generated.status, 200, await generated.text());
  const keysBefore = f.keys();
  assert.equal(keysBefore.length, 1);

  const afterGen = await read();
  const vid = afterGen.nodes.find((n) => n.id === nodeId)!;
  Object.assign(vid.data, warning);
  // Disconnect the source image and simulate an older-client settled lookup.
  await f.store.updateCanvas(projectId, canvasId, { nodes: afterGen.nodes, edges: [] });
  const latest = await read();
  const legacyNodes = structuredClone(latest.nodes);
  Object.assign(legacyNodes.find((n) => n.id === nodeId)!.data, cleared);
  const put = await f.app.request(url, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ expectedRevision: latest.revision, nodes: legacyNodes, edges: [] }),
  });
  assert.equal(put.status, 200, await put.text());
  assert.partialDeepStrictEqual((await read()).nodes.find((n) => n.id === nodeId)!.data, warning);
  assert.deepEqual(f.keys(), keysBefore);

  // Undoing the disconnect restores the recorded imageInputs key, so an older client clears cleanly.
  const latestWithWarning = await read();
  const undoneNodes = structuredClone(latestWithWarning.nodes);
  Object.assign(undoneNodes.find((n) => n.id === nodeId)!.data, cleared);
  const undoPut = await f.app.request(url, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      expectedRevision: latestWithWarning.revision,
      nodes: undoneNodes,
      edges: [{ id: 'img-link', source: 'img', target: nodeId }],
    }),
  });
  assert.equal(undoPut.status, 200, await undoPut.text());
  assert.equal((await read()).nodes.find((n) => n.id === nodeId)!.data.stale, false);
  assert.deepEqual(f.keys(), keysBefore);
});

for (const kind of ['image', 'video'] as const) {
  for (const seed of [0, 7]) {
    test(`${kind} legacy Undo after rename, batchCount change, negativePrompt and seed ${seed} adds no extra requests`, async (t) => {
      const f = await setup(t, kind, 1);
      const [projectId, canvasId, nodeId] = f.args;
      const url = f.url.split('/nodes/')[0];
      const read = () => f.store.getCanvas(projectId, canvasId);
      const { nodes } = await read();
      nodes[0].data.seed = seed;
      nodes[0].data.negativePrompt = 'blurry';
      nodes[0].data.prompt = 'original-prompt';
      nodes[0].data.label = 'Original';
      nodes.push({
        id: 'text',
        type: 'text',
        position: { x: 0, y: 0 },
        data: { nodeType: 'text', label: 'Source', status: 'idle', prompt: 'upstream' },
      });
      await f.store.updateCanvas(projectId, canvasId, {
        nodes,
        edges: [{ id: 'link', source: 'text', target: nodeId }],
      });

      const generated = await f.submit();
      assert.equal(generated.status, 200, await generated.text());
      assert.equal(f.keys().length, 1);

      const post = await read();
      const target = post.nodes.find((n) => n.id === nodeId)!;
      target.data.label = 'Renamed';
      target.data.batchCount = 2;
      target.data.prompt = 'edited-prompt';
      Object.assign(target.data, warning);
      await f.store.updateCanvas(projectId, canvasId, { nodes: post.nodes });

      // Older client undoes the prompt edit while keeping label and batchCount changes.
      const latest = await read();
      const legacyNodes = structuredClone(latest.nodes);
      Object.assign(legacyNodes.find((n) => n.id === nodeId)!.data, {
        ...cleared,
        prompt: 'original-prompt',
      } satisfies Partial<CanvasNodeData>);
      const put = await f.app.request(url, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ expectedRevision: latest.revision, nodes: legacyNodes, edges: latest.edges }),
      });
      assert.equal(put.status, 200, await put.text());

      const reloaded = (await read()).nodes.find((n) => n.id === nodeId)!;
      assert.equal(reloaded.data.stale, false);
      assert.equal(reloaded.data.staleReason, undefined);
      assert.equal(reloaded.data.staleSince, undefined);

      await runStale(t, f, await read());
      assert.equal(f.keys().length, 1);
      assert.equal((await read()).nodes.find((n) => n.id === nodeId)!.data.takeHistory?.length, 1);
    });
  }
}

test('retainOutdatedWarnings leaves non-batch stores and ambiguous seed-only saves unchanged', async (t) => {
  const path = await import('node:path');
  const f = await setup(t, 'image', 1);
  const [projectId, canvasId] = f.args;
  const read = () => f.store.getCanvas(projectId, canvasId);
  const generated = await f.submit();
  assert.equal(generated.status, 200, await generated.text());

  const current = await read();
  current.nodes[0].data.seed = 99;
  Object.assign(current.nodes[0].data, warning);
  await f.store.updateCanvas(projectId, canvasId, { nodes: current.nodes });
  const latest = await read();
  const legacyNodes = structuredClone(latest.nodes);
  Object.assign(legacyNodes[0].data, cleared);

  // Ambiguous save (only seed changed, which NodeTake does not record) leaves main behavior unchanged.
  const merged = f.reopen().mergeClientCanvasNodes(latest, legacyNodes);
  const result = await reconcileCanvasPatch(
    f.store,
    projectId,
    latest,
    { nodes: legacyNodes } as Partial<Pick<CanvasDocument, 'name' | 'edges' | 'groups' | 'viewport' | 'consistencyLock'>>,
    merged,
    () => true,
    f.studio.providers,
    false,
  );
  assert.equal(result.patch.nodes?.[0].data.stale, false);

  // With OPENTV_MEDIA_BATCHES off, even a prompt mismatch is left untouched.
  const promptEdited = structuredClone(latest);
  promptEdited.nodes[0].data.prompt = 'different';
  const promptLegacy = structuredClone(promptEdited.nodes);
  Object.assign(promptLegacy[0].data, cleared);
  const offStore = new ProjectStore(path.dirname(f.project.rootDir), {}, {});
  const offExec = new WorkflowExecutor(offStore, createWorkflowProviderAdapter(f.studio.providers));
  const offResult = await reconcileCanvasPatch(
    offStore,
    projectId,
    promptEdited,
    {},
    offExec.mergeClientCanvasNodes(promptEdited, promptLegacy),
    () => true,
    f.studio.providers,
    false,
  );
  assert.equal(offResult.patch.nodes?.[0].data.stale, false);
});

for (const kind of ['image', 'video'] as const) {
  for (const variant of ['prompt', 'seed', 'no-fingerprint'] as const) {
    test(`${kind} legacy Undo with historical take 0 selected after ${variant} edit preserves selection and submits 0 requests`, async (t) => {
      const f = await setup(t, kind, 1);
      const [projectId, canvasId, nodeId] = f.args;
      const url = f.url.split('/nodes/')[0];
      const read = () => f.store.getCanvas(projectId, canvasId);

      // Generate take 0 ('first') and take 1 ('second').
      const initial = await read();
      initial.nodes[0].data.prompt = 'first';
      if (variant === 'seed') initial.nodes[0].data.seed = 1;
      await f.store.updateCanvas(projectId, canvasId, { nodes: initial.nodes });
      assert.equal((await f.submit()).status, 200);

      const afterFirst = await read();
      afterFirst.nodes[0].data.prompt = 'second';
      await f.store.updateCanvas(projectId, canvasId, { nodes: afterFirst.nodes });
      assert.equal((await f.submit()).status, 200);
      assert.equal(f.keys().length, 2);

      // Intentionally select historical take 0 while keeping node prompt at 'second'.
      const afterSecond = await read();
      const media = afterSecond.nodes.find((n) => n.id === nodeId)!;
      assert.equal(media.data.takeHistory?.length, 2);
      if (variant === 'no-fingerprint') {
        for (const take of media.data.takeHistory!) delete take.inputFingerprint;
      }
      media.data.activeTakeIndex = 0;
      media.data.outputAssets = media.data.takeHistory![0].outputAssets;
      media.data.stale = false;
      media.data.staleReason = undefined;
      media.data.staleSince = undefined;
      await f.store.updateCanvas(projectId, canvasId, { nodes: afterSecond.nodes });
      const clean = await read();

      // Edit prompt (or seed) so the node becomes stale on the server.
      const edited = structuredClone(clean.nodes);
      const editedMedia = edited.find((n) => n.id === nodeId)!;
      if (variant === 'seed') editedMedia.data.seed = 2;
      else editedMedia.data.prompt = 'third';
      Object.assign(editedMedia.data, warning);
      await f.store.updateCanvas(projectId, canvasId, { nodes: edited });
      const latest = await read();

      // Older client undoes by restoring the clean snapshot without historyRestore.
      const put = await f.app.request(url, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ expectedRevision: latest.revision, nodes: clean.nodes, edges: clean.edges }),
      });
      assert.equal(put.status, 200, await put.text());

      const afterUndo = await read();
      const undoneMedia = afterUndo.nodes.find((n) => n.id === nodeId)!;
      assert.equal(undoneMedia.data.stale, false);
      assert.equal(undoneMedia.data.activeTakeIndex, 0);
      assert.equal(undoneMedia.data.takeHistory?.length, 2);

      // Run Stale Nodes submits zero new requests and preserves take 0.
      await runStale(t, f, afterUndo);

      const finalMedia = (await read()).nodes.find((n) => n.id === nodeId)!;
      assert.equal(f.keys().length, 2);
      assert.equal(finalMedia.data.activeTakeIndex, 0);
      assert.equal(finalMedia.data.takeHistory?.length, 2);
      assert.deepEqual(finalMedia.data.outputAssets, clean.nodes[0].data.takeHistory![0].outputAssets);
    });
  }
}

test('connected earlier-take selection survives older-client settled lookup and submits two requests on Run Stale Nodes', async (t) => {
  const f = await setup(t, 'video', 1);
  const [projectId, canvasId, videoId] = f.args;
  const upstreamId = 'upstream-img';
  const url = f.url.split('/nodes/')[0];
  const read = () => f.store.getCanvas(projectId, canvasId);
  const runNode = async (id: string) => {
    const res = await f.app.request(`${url}/nodes/${id}/run?wait=1`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200, await res.text());
  };

  // Build upstream image -> downstream video (image-to-video).
  const initial = await read();
  initial.nodes.find((n) => n.id === videoId)!.data.mode = 'image-to-video';
  initial.nodes.find((n) => n.id === videoId)!.data.prompt = 'v-first';
  initial.nodes.push({
    id: upstreamId,
    type: 'image',
    position: { x: 0, y: 0 },
    data: {
      nodeType: 'image',
      label: 'Upstream',
      status: 'idle',
      model: 'opendesign:nano-banana-3',
      providerId: 'opendesign-account',
      mode: 'text-to-image',
      prompt: 'u-first',
      batchCount: 1,
    },
  });
  await f.store.updateCanvas(projectId, canvasId, {
    nodes: initial.nodes,
    edges: [{ id: 'img-to-vid', source: upstreamId, target: videoId }],
  });

  // Generate take 0 for both nodes, then take 1 for both nodes.
  await runNode(upstreamId);
  await runNode(videoId);
  const mid = await read();
  mid.nodes.find((n) => n.id === upstreamId)!.data.prompt = 'u-second';
  mid.nodes.find((n) => n.id === videoId)!.data.prompt = 'v-second';
  await f.store.updateCanvas(projectId, canvasId, { nodes: mid.nodes });
  await runNode(upstreamId);
  await runNode(videoId);
  assert.equal(f.keys().length, 4);

  // Edit upstream so both nodes carry warnings, then select earlier upstream take 0 and earlier downstream take 0.
  const preLookup = await read();
  const up = preLookup.nodes.find((n) => n.id === upstreamId)!;
  const down = preLookup.nodes.find((n) => n.id === videoId)!;
  assert.equal(up.data.takeHistory?.length, 2);
  assert.equal(down.data.takeHistory?.length, 2);
  up.data.prompt = 'u-third';
  up.data.activeTakeIndex = 0;
  up.data.outputAssets = up.data.takeHistory![0].outputAssets;
  Object.assign(up.data, warning);
  down.data.activeTakeIndex = 0;
  down.data.outputAssets = down.data.takeHistory![0].outputAssets;
  Object.assign(down.data, {
    stale: true,
    staleReason: 'Upstream "Upstream" updated',
    staleSince: '2026-01-01T00:00:01.000Z',
  });
  await f.store.updateCanvas(projectId, canvasId, { nodes: preLookup.nodes });

  // Older-client settled lookup leaves execution inputs and earlier selections unchanged while clearing stale.
  const latest = await read();
  const legacyNodes = structuredClone(latest.nodes);
  Object.assign(legacyNodes.find((n) => n.id === upstreamId)!.data, cleared);
  Object.assign(legacyNodes.find((n) => n.id === videoId)!.data, cleared);
  const put = await f.app.request(url, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ expectedRevision: latest.revision, nodes: legacyNodes, edges: latest.edges }),
  });
  assert.equal(put.status, 200, await put.text());

  const reloaded = (await (await f.app.request(url)).json()) as { canvas: CanvasDocument };
  assert.partialDeepStrictEqual(reloaded.canvas.nodes.find((n) => n.id === upstreamId)!.data, warning);
  assert.partialDeepStrictEqual(reloaded.canvas.nodes.find((n) => n.id === videoId)!.data, {
    stale: true,
    staleReason: 'Upstream "Upstream" updated',
    staleSince: '2026-01-01T00:00:01.000Z',
  });
  assert.equal(f.keys().length, 4);

  await runStale(t, f, reloaded.canvas);
  assert.equal(f.keys().length, 6);
  const finalCanvas = await read();
  assert.equal(finalCanvas.nodes.find((n) => n.id === upstreamId)!.data.stale, false);
  assert.equal(finalCanvas.nodes.find((n) => n.id === videoId)!.data.stale, false);
});

for (const kind of ['image', 'video'] as const) {
  for (const variant of ['normal', 'no-fingerprint', 'conflict-retry'] as const) {
    test(`${kind} legacy Undo after edit, revert to newer take B, and save (${variant}) preserves take 0 and submits 0 requests`, async (t) => {
      const f = await setup(t, kind, 1);
      const [projectId, canvasId, nodeId] = f.args;
      const url = f.url.split('/nodes/')[0];
      const read = () => f.store.getCanvas(projectId, canvasId);

      // Generate take 0 ('alpha') and take 1 ('beta').
      const initial = await read();
      initial.nodes[0].data.prompt = 'alpha';
      await f.store.updateCanvas(projectId, canvasId, { nodes: initial.nodes });
      assert.equal((await f.submit()).status, 200);

      const afterFirst = await read();
      afterFirst.nodes[0].data.prompt = 'beta';
      await f.store.updateCanvas(projectId, canvasId, { nodes: afterFirst.nodes });
      assert.equal((await f.submit()).status, 200);
      assert.equal(f.keys().length, 2);

      // Select historical take 0 while prompt remains 'beta' (matching newer take 1).
      const afterSecond = await read();
      const media = afterSecond.nodes.find((n) => n.id === nodeId)!;
      assert.equal(media.data.takeHistory?.length, 2);
      if (variant === 'no-fingerprint') {
        for (const take of media.data.takeHistory!) delete take.inputFingerprint;
      }
      media.data.activeTakeIndex = 0;
      media.data.outputAssets = media.data.takeHistory![0].outputAssets;
      media.data.stale = false;
      media.data.staleReason = undefined;
      media.data.staleSince = undefined;
      await f.store.updateCanvas(projectId, canvasId, { nodes: afterSecond.nodes });
      const clean = await read();

      // Edit prompt to 'gamma' and revert back to 'beta' while keeping stale warning, then save.
      const revertedNodes = structuredClone(clean.nodes);
      Object.assign(revertedNodes.find((n) => n.id === nodeId)!.data, {
        prompt: 'beta',
        ...warning,
      });
      const saveReverted = await f.app.request(url, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ expectedRevision: clean.revision, nodes: revertedNodes, edges: clean.edges }),
      });
      assert.equal(saveReverted.status, 200, await saveReverted.text());
      const latest = await read();
      assert.equal(latest.nodes.find((n) => n.id === nodeId)!.data.stale, true);

      // Older client restores clean snapshot without historyRestore (with a 409 retry in the conflict variant).
      if (variant === 'conflict-retry') {
        const conflictPut = await f.app.request(url, {
          method: 'PUT',
          headers,
          body: JSON.stringify({ expectedRevision: clean.revision, nodes: clean.nodes, edges: clean.edges }),
        });
        assert.equal(conflictPut.status, 409);
      }
      const undoPut = await f.app.request(url, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ expectedRevision: latest.revision, nodes: clean.nodes, edges: clean.edges }),
      });
      assert.equal(undoPut.status, 200, await undoPut.text());

      const afterUndo = await read();
      const undoneMedia = afterUndo.nodes.find((n) => n.id === nodeId)!;
      assert.equal(undoneMedia.data.stale, false);
      assert.equal(undoneMedia.data.activeTakeIndex, 0);
      assert.equal(undoneMedia.data.takeHistory?.length, 2);

      // Run Stale Nodes submits zero new requests and keeps take 0 selected.
      await runStale(t, f, afterUndo);

      const finalMedia = (await read()).nodes.find((n) => n.id === nodeId)!;
      assert.equal(f.keys().length, 2);
      assert.equal(finalMedia.data.activeTakeIndex, 0);
      assert.equal(finalMedia.data.takeHistory?.length, 2);
      assert.deepEqual(finalMedia.data.outputAssets, clean.nodes[0].data.takeHistory![0].outputAssets);
    });
  }
}

for (const kind of ['image', 'video'] as const) {
  for (const variant of ['normal', 'conflict-retry', 'historical'] as const) {
    test(`${kind} legacy Undo with pre-existing stale upstream (${variant}) runs only upstream and preserves downstream take 0`, async (t) => {
      const f = await setup(t, kind, 1);
      const [projectId, canvasId, downId] = f.args;
      const upstreamId = 'upstream-img';
      const url = f.url.split('/nodes/')[0];
      const read = () => f.store.getCanvas(projectId, canvasId);
      const runNode = async (id: string) => {
        const res = await f.app.request(`${url}/nodes/${id}/run?wait=1`, {
          method: 'POST',
          headers,
          body: JSON.stringify({}),
        });
        assert.equal(res.status, 200, await res.text());
      };

      const initial = await read();
      const downNode = initial.nodes.find((n) => n.id === downId)!;
      downNode.data.mode = kind === 'video' ? 'image-to-video' : 'image-to-image';
      downNode.data.prompt = 'd-first';
      initial.nodes.push({
        id: upstreamId,
        type: 'image',
        position: { x: 0, y: 0 },
        data: {
          nodeType: 'image',
          label: 'Upstream',
          status: 'idle',
          model: 'opendesign:nano-banana-3',
          providerId: 'opendesign-account',
          mode: 'text-to-image',
          prompt: 'u-v1',
          batchCount: 1,
        },
      });
      await f.store.updateCanvas(projectId, canvasId, {
        nodes: initial.nodes,
        edges: [{ id: 'up-to-down', source: upstreamId, target: downId }],
      });

      // Generate upstream, then mark upstream stale before generating downstream.
      await runNode(upstreamId);
      const afterUp = await read();
      const up = afterUp.nodes.find((n) => n.id === upstreamId)!;
      up.data.prompt = 'u-v2';
      Object.assign(up.data, warning);
      await f.store.updateCanvas(projectId, canvasId, { nodes: afterUp.nodes });

      await runNode(downId);
      if (variant === 'historical') {
        const afterDown0 = await read();
        afterDown0.nodes.find((n) => n.id === downId)!.data.prompt = 'd-second';
        await f.store.updateCanvas(projectId, canvasId, { nodes: afterDown0.nodes });
        await runNode(downId);
        const afterDown1 = await read();
        const d1 = afterDown1.nodes.find((n) => n.id === downId)!;
        d1.data.activeTakeIndex = 0;
        d1.data.outputAssets = d1.data.takeHistory![0].outputAssets;
        d1.data.stale = false;
        d1.data.staleReason = undefined;
        d1.data.staleSince = undefined;
        await f.store.updateCanvas(projectId, canvasId, { nodes: afterDown1.nodes });
      }
      const clean = await read();
      const expectedKeys = f.keys().length;
      const expectedTakes = variant === 'historical' ? 2 : 1;
      assert.equal(clean.nodes.find((n) => n.id === upstreamId)!.data.stale, true);
      assert.equal(clean.nodes.find((n) => n.id === downId)!.data.stale, false);

      // Edit and revert downstream prompt while keeping stale warning, then save.
      const savedNodes = structuredClone(clean.nodes);
      Object.assign(savedNodes.find((n) => n.id === downId)!.data, {
        stale: true,
        staleReason: 'Parameters changed',
        staleSince: '2026-01-01T00:00:02.000Z',
      });
      const saveRes = await f.app.request(url, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ expectedRevision: clean.revision, nodes: savedNodes, edges: clean.edges }),
      });
      assert.equal(saveRes.status, 200, await saveRes.text());
      const latest = await read();

      if (variant === 'conflict-retry') {
        const conflictPut = await f.app.request(url, {
          method: 'PUT',
          headers,
          body: JSON.stringify({ expectedRevision: clean.revision, nodes: clean.nodes, edges: clean.edges }),
        });
        assert.equal(conflictPut.status, 409);
      }
      const undoPut = await f.app.request(url, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ expectedRevision: latest.revision, nodes: clean.nodes, edges: clean.edges }),
      });
      assert.equal(undoPut.status, 200, await undoPut.text());

      const afterUndo = await read();
      assert.equal(afterUndo.nodes.find((n) => n.id === upstreamId)!.data.stale, true);
      assert.equal(afterUndo.nodes.find((n) => n.id === downId)!.data.stale, false);

      await runStale(t, f, afterUndo);

      const finalCanvas = await read();
      const finalDown = finalCanvas.nodes.find((n) => n.id === downId)!;
      assert.equal(f.keys().length, expectedKeys + 1);
      assert.equal(finalCanvas.nodes.find((n) => n.id === upstreamId)!.data.stale, false);
      assert.equal(finalDown.data.activeTakeIndex, 0);
      assert.equal(finalDown.data.takeHistory?.length, expectedTakes);
      assert.deepEqual(finalDown.data.outputAssets, clean.nodes.find((n) => n.id === downId)!.data.takeHistory![0].outputAssets);
    });
  }
}

test('video legacy Undo to newer text-only take without imageInputs preserves take 0 and submits 0 requests', async (t) => {
  const f = await setup(t, 'video', 1);
  const [projectId, canvasId, videoId] = f.args;
  const upstreamId = 'upstream-img';
  const url = f.url.split('/nodes/')[0];
  const read = () => f.store.getCanvas(projectId, canvasId);
  const runNode = async (id: string) => {
    const res = await f.app.request(`${url}/nodes/${id}/run?wait=1`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200, await res.text());
  };

  // Generate upstream image, then video take 0 from that image (image-to-video).
  const initial = await read();
  const vid0 = initial.nodes.find((n) => n.id === videoId)!;
  vid0.data.mode = 'image-to-video';
  vid0.data.prompt = 'with-image';
  initial.nodes.push({
    id: upstreamId,
    type: 'image',
    position: { x: 0, y: 0 },
    data: {
      nodeType: 'image',
      label: 'Upstream',
      status: 'idle',
      model: 'opendesign:nano-banana-3',
      providerId: 'opendesign-account',
      mode: 'text-to-image',
      prompt: 'ref-img',
      batchCount: 1,
    },
  });
  await f.store.updateCanvas(projectId, canvasId, {
    nodes: initial.nodes,
    edges: [{ id: 'img-to-vid', source: upstreamId, target: videoId }],
  });
  await runNode(upstreamId);
  await runNode(videoId);

  // Disconnect image and generate video take 1 with no image (text-to-video, imageInputs omitted).
  const mid = await read();
  const vid1 = mid.nodes.find((n) => n.id === videoId)!;
  vid1.data.mode = 'text-to-video';
  vid1.data.prompt = 'text-only';
  await f.store.updateCanvas(projectId, canvasId, { nodes: mid.nodes, edges: [] });
  await runNode(videoId);
  assert.equal(f.keys().length, 3);

  const project = await f.store.getProject(projectId);
  const afterSecond = await read();
  const media = afterSecond.nodes.find((n) => n.id === videoId)!;
  assert.equal(media.data.takeHistory?.length, 2);
  const newerOrder = project.videoOrders?.findLast(
    (item) => item.canvasId === canvasId && item.nodeId === videoId && item.take?.id === media.data.takeHistory![1].id,
  );
  assert.ok(newerOrder);
  assert.equal(newerOrder.imageInputs, undefined);

  // Select historical take 0 while keeping the text-only state, then edit/revert/save/Undo.
  media.data.activeTakeIndex = 0;
  media.data.outputAssets = media.data.takeHistory![0].outputAssets;
  media.data.stale = false;
  media.data.staleReason = undefined;
  media.data.staleSince = undefined;
  await f.store.updateCanvas(projectId, canvasId, { nodes: afterSecond.nodes });
  const clean = await read();

  const savedNodes = structuredClone(clean.nodes);
  Object.assign(savedNodes.find((n) => n.id === videoId)!.data, warning);
  const saveRes = await f.app.request(url, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ expectedRevision: clean.revision, nodes: savedNodes, edges: clean.edges }),
  });
  assert.equal(saveRes.status, 200, await saveRes.text());
  const latest = await read();
  assert.equal(latest.nodes.find((n) => n.id === videoId)!.data.stale, true);

  const undoPut = await f.app.request(url, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ expectedRevision: latest.revision, nodes: clean.nodes, edges: clean.edges }),
  });
  assert.equal(undoPut.status, 200, await undoPut.text());
  const afterUndo = await read();
  const undoneMedia = afterUndo.nodes.find((n) => n.id === videoId)!;
  assert.equal(undoneMedia.data.stale, false);
  assert.equal(undoneMedia.data.activeTakeIndex, 0);
  assert.equal(undoneMedia.data.takeHistory?.length, 2);

  await runStale(t, f, afterUndo);

  const finalMedia = (await read()).nodes.find((n) => n.id === videoId)!;
  assert.equal(f.keys().length, 3);
  assert.equal(finalMedia.data.activeTakeIndex, 0);
  assert.equal(finalMedia.data.takeHistory?.length, 2);
  assert.deepEqual(finalMedia.data.outputAssets, clean.nodes.find((n) => n.id === videoId)!.data.takeHistory![0].outputAssets);
});

for (const kind of ['image', 'video'] as const) {
  test(`${kind} legacy Undo after unlocking a style preserves take 0 and submits 0 requests`, async (t) => {
    const f = await setup(t, kind, 1);
    const [projectId, canvasId, nodeId] = f.args;
    const url = f.url.split('/nodes/')[0];
    const read = () => f.store.getCanvas(projectId, canvasId);

    // Generate take 0 with a locked style baked into take.prompt.
    await f.store.updateCanvas(projectId, canvasId, {
      consistencyLock: { locked: true, characterIds: [], stylePrompt: 'watercolor wash' },
    });
    assert.equal((await f.submit()).status, 200);
    assert.equal(f.keys().length, 1);
    const afterGen = await read();
    assert.match(afterGen.nodes.find((n) => n.id === nodeId)!.data.takeHistory![0].prompt, /watercolor wash/);

    // Unlock the style without regenerating (clean snapshot now mismatches take0.prompt).
    await f.store.updateCanvas(projectId, canvasId, { consistencyLock: { locked: false, characterIds: [], stylePrompt: 'watercolor wash' } });
    const clean = await read(); assert.equal(clean.nodes.find((n) => n.id === nodeId)!.data.stale, false);
    const editedNodes = structuredClone(clean.nodes);
    Object.assign(editedNodes.find((n) => n.id === nodeId)!.data, { prompt: 'edited', ...warning });
    const editRes = await f.app.request(url, { method: 'PUT', headers, body: JSON.stringify({ expectedRevision: clean.revision, nodes: editedNodes, edges: clean.edges }) });
    assert.equal(editRes.status, 200, await editRes.text());
    const edited = await read(); assert.equal(typeof edited.nodes.find((n) => n.id === nodeId)!.data.staleCleanDigest, 'string');
    const revertedNodes = structuredClone(edited.nodes);
    revertedNodes.find((n) => n.id === nodeId)!.data.prompt = clean.nodes.find((n) => n.id === nodeId)!.data.prompt;
    const revertRes = await f.app.request(url, { method: 'PUT', headers, body: JSON.stringify({ expectedRevision: edited.revision, nodes: revertedNodes, edges: edited.edges }) });
    assert.equal(revertRes.status, 200, await revertRes.text());
    const latest = await read(); assert.equal(latest.nodes.find((n) => n.id === nodeId)!.data.stale, true);
    const undoPut = await f.app.request(url, { method: 'PUT', headers, body: JSON.stringify({ expectedRevision: latest.revision, nodes: clean.nodes, edges: clean.edges }) });
    assert.equal(undoPut.status, 200, await undoPut.text());
    const afterUndo = await read(); const undone = afterUndo.nodes.find((n) => n.id === nodeId)!;
    assert.equal(undone.data.stale, false); assert.equal(undone.data.staleCleanDigest, undefined);
    await runStale(t, f, afterUndo);
    const finalMedia = (await read()).nodes.find((n) => n.id === nodeId)!;
    assert.equal(f.keys().length, 1); assert.equal(finalMedia.data.activeTakeIndex, 0); assert.equal(finalMedia.data.takeHistory?.length, 1);
    assert.deepEqual(finalMedia.data.outputAssets, clean.nodes.find((n) => n.id === nodeId)!.data.takeHistory![0].outputAssets);
  });

  test(`${kind} legacy Undo after one-off prompt and aspectRatio overrides preserves take 0 and submits 0 requests`, async (t) => {
    const f = await setup(t, kind, 1); const [projectId, canvasId, nodeId] = f.args;
    const url = f.url.split('/nodes/')[0]; const read = () => f.store.getCanvas(projectId, canvasId);
    const start = await read(); start.nodes.find((n) => n.id === nodeId)!.data.aspectRatio = '16:9';
    await f.store.updateCanvas(projectId, canvasId, { nodes: start.nodes });
    const overrideRun = await f.app.request(`${url}/nodes/${nodeId}/run?wait=1`, { method: 'POST', headers, body: JSON.stringify({ prompt: 'override-prompt', aspectRatio: '1:1' }) });
    assert.equal(overrideRun.status, 200, await overrideRun.text()); assert.equal(f.keys().length, 1);
    const clean = await read(); const cleanNode = clean.nodes.find((n) => n.id === nodeId)!;
    assert.equal(cleanNode.data.prompt, 'original'); assert.equal(cleanNode.data.aspectRatio, '16:9');
    assert.equal(cleanNode.data.takeHistory![0].prompt, 'override-prompt'); assert.equal(cleanNode.data.takeHistory![0].aspectRatio, '1:1'); assert.equal(cleanNode.data.stale, false);
    const editedNodes = structuredClone(clean.nodes);
    Object.assign(editedNodes.find((n) => n.id === nodeId)!.data, { prompt: 'edited', aspectRatio: '9:16', ...warning });
    const editRes = await f.app.request(url, { method: 'PUT', headers, body: JSON.stringify({ expectedRevision: clean.revision, nodes: editedNodes, edges: clean.edges }) });
    assert.equal(editRes.status, 200, await editRes.text());
    const edited = await read(); assert.equal(typeof edited.nodes.find((n) => n.id === nodeId)!.data.staleCleanDigest, 'string');

    const revertedNodes = structuredClone(edited.nodes);
    Object.assign(revertedNodes.find((n) => n.id === nodeId)!.data, {
      prompt: 'original',
      aspectRatio: '16:9',
    });
    const revertRes = await f.app.request(url, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ expectedRevision: edited.revision, nodes: revertedNodes, edges: edited.edges }),
    });
    assert.equal(revertRes.status, 200, await revertRes.text());
    const latest = await read();
    assert.equal(latest.nodes.find((n) => n.id === nodeId)!.data.stale, true);

    // Older client restores clean snapshot without historyRestore.
    const undoPut = await f.app.request(url, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ expectedRevision: latest.revision, nodes: clean.nodes, edges: clean.edges }),
    });
    assert.equal(undoPut.status, 200, await undoPut.text());
    const afterUndo = await read();
    const undone = afterUndo.nodes.find((n) => n.id === nodeId)!;
    assert.equal(undone.data.stale, false);
    assert.equal(undone.data.staleCleanDigest, undefined);

    await runStale(t, f, afterUndo);

    const finalMedia = (await read()).nodes.find((n) => n.id === nodeId)!;
    assert.equal(f.keys().length, 1);
    assert.equal(finalMedia.data.activeTakeIndex, 0);
    assert.equal(finalMedia.data.takeHistory?.length, 1);
    assert.deepEqual(finalMedia.data.outputAssets, cleanNode.data.takeHistory![0].outputAssets);
  });
}

test('server-propagated downstream warning survives older-client lookup after upstream regeneration', async (t) => {
  const f = await setup(t, 'video', 1);
  const [projectId, canvasId, videoId] = f.args;
  const upstreamId = 'upstream-img';
  const url = f.url.split('/nodes/')[0];
  const read = () => f.store.getCanvas(projectId, canvasId);
  const runNode = async (id: string) => {
    const res = await f.app.request(`${url}/nodes/${id}/run?wait=1`, { method: 'POST', headers, body: '{}' });
    assert.equal(res.status, 200, await res.text());
  };

  const initial = await read();
  initial.nodes.find((n) => n.id === videoId)!.data.mode = 'image-to-video';
  initial.nodes.push({
    id: upstreamId, type: 'image', position: { x: 0, y: 0 },
    data: {
      nodeType: 'image', label: 'Upstream', status: 'idle',
      model: 'opendesign:nano-banana-3', providerId: 'opendesign-account',
      mode: 'text-to-image', prompt: 'u-v1', batchCount: 1,
    },
  });
  await f.store.updateCanvas(projectId, canvasId, { nodes: initial.nodes, edges: [{ id: 'up-to-vid', source: upstreamId, target: videoId }] });
  await runNode(upstreamId); await runNode(videoId); assert.equal(f.keys().length, 2);
  const edited = await read(); edited.nodes.find((n) => n.id === upstreamId)!.data.prompt = 'u-v2';
  await f.store.updateCanvas(projectId, canvasId, { nodes: edited.nodes });
  await runNode(upstreamId); assert.equal(f.keys().length, 3);
  const afterProp = await read(); const propagatedVideo = afterProp.nodes.find((n) => n.id === videoId)!;
  assert.equal(propagatedVideo.data.stale, true); assert.equal(propagatedVideo.data.staleCleanDigest?.split('|').length, 4);
  const expectedWarning = { stale: true, staleReason: propagatedVideo.data.staleReason, staleSince: propagatedVideo.data.staleSince };
  const legacyNodes = structuredClone(afterProp.nodes); Object.assign(legacyNodes.find((n) => n.id === videoId)!.data, cleared);
  const put = await f.app.request(url, { method: 'PUT', headers, body: JSON.stringify({ expectedRevision: afterProp.revision, nodes: legacyNodes, edges: afterProp.edges }) });
  assert.equal(put.status, 200, await put.text());
  const reloaded = ((await (await f.app.request(url)).json()) as { canvas: CanvasDocument }).canvas;
  assert.partialDeepStrictEqual(reloaded.nodes.find((n) => n.id === videoId)!.data, expectedWarning); assert.equal(f.keys().length, 3);
  await runStale(t, f, reloaded); assert.equal(f.keys().length, 4);
  assert.equal((await read()).nodes.find((n) => n.id === videoId)!.data.stale, false);
});

for (const kind of ['image', 'video'] as const) {
  test(`${kind} legacy Undo after rename and batchCount change alongside prompt edit/revert submits 0 requests`, async (t) => {
    const f = await setup(t, kind, 1);
    const [projectId, canvasId, nodeId] = f.args;
    const url = f.url.split('/nodes/')[0];
    const read = () => f.store.getCanvas(projectId, canvasId);
    const put = async (rev: string | undefined, nodes: CanvasDocument['nodes'], edges = [] as CanvasDocument['edges']) => {
      const res = await f.app.request(url, {
        method: 'PUT', headers, body: JSON.stringify({ expectedRevision: rev, nodes, edges }),
      });
      assert.equal(res.status, 200, await res.text());
      return read();
    };

    const run = await f.app.request(`${url}/nodes/${nodeId}/run?wait=1`, {
      method: 'POST', headers, body: JSON.stringify({ prompt: 'override-prompt', aspectRatio: '1:1' }),
    });
    assert.equal(run.status, 200, await run.text());
    const clean = await read();

    // Save prompt edit together with non-stale metadata (label + batchCount: 2), then revert prompt.
    const editedNodes = structuredClone(clean.nodes);
    Object.assign(editedNodes[0].data, { prompt: 'edited', label: 'Renamed', batchCount: 2, ...warning });
    const edited = await put(clean.revision, editedNodes);
    assert.equal(typeof edited.nodes[0].data.staleCleanDigest, 'string');

    const revertedNodes = structuredClone(edited.nodes);
    revertedNodes[0].data.prompt = 'original';
    const latest = await put(edited.revision, revertedNodes);
    assert.equal(latest.nodes[0].data.stale, true);

    const undoNodes = structuredClone(clean.nodes);
    Object.assign(undoNodes[0].data, { label: 'Renamed', batchCount: 2 });
    const afterUndo = await put(latest.revision, undoNodes);
    assert.equal(afterUndo.nodes[0].data.stale, false);
    assert.equal(afterUndo.nodes[0].data.staleCleanDigest, undefined);

    await runStale(t, f, afterUndo);
    assert.equal(f.keys().length, 1);
    assert.equal((await read()).nodes[0].data.activeTakeIndex, 0);
    assert.equal((await read()).nodes[0].data.takeHistory?.length, 1);
  });

  test(`${kind} pre-upgrade canvas and delete/restore handle missing and preserved staleCleanDigest`, async (t) => {
    const f = await setup(t, kind, 1);
    const [projectId, canvasId, nodeId] = f.args;
    const url = f.url.split('/nodes/')[0];
    const read = () => f.store.getCanvas(projectId, canvasId);
    const put = async (rev: string | undefined, nodes: CanvasDocument['nodes'], edges = [] as CanvasDocument['edges']) => {
      const res = await f.app.request(url, {
        method: 'PUT', headers, body: JSON.stringify({ expectedRevision: rev, nodes, edges }),
      });
      assert.equal(res.status, 200, await res.text());
      return read();
    };
    const { readFileSync, writeFileSync } = await import('node:fs');
    const path = await import('node:path');

    const run = await f.app.request(`${url}/nodes/${nodeId}/run?wait=1`, {
      method: 'POST', headers, body: JSON.stringify({ prompt: 'override-prompt' }),
    });
    assert.equal(run.status, 200, await run.text());
    const clean = await read();

    // Pre-upgrade canvas: stale node persisted on disk without staleCleanDigest.
    const editedNodes = structuredClone(clean.nodes);
    Object.assign(editedNodes[0].data, { prompt: 'edited', ...warning });
    const edited = await put(clean.revision, editedNodes);
    const revertedNodes = structuredClone(edited.nodes);
    revertedNodes[0].data.prompt = 'original';
    const staleSaved = await put(edited.revision, revertedNodes);
    const project = await f.store.getProject(projectId);
    const canvasFile = path.join(project.rootDir, project.canvases.find((c) => c.id === canvasId)!.file);
    const diskDoc = JSON.parse(readFileSync(canvasFile, 'utf8')) as CanvasDocument;
    delete diskDoc.nodes[0].data.staleCleanDigest;
    writeFileSync(canvasFile, JSON.stringify(diskDoc), 'utf8');

    const reloadedLegacy = ((await (await f.app.request(url)).json()) as { canvas: CanvasDocument }).canvas;
    assert.equal(reloadedLegacy.nodes[0].data.staleCleanDigest, undefined);
    const afterLegacyUndo = await put(reloadedLegacy.revision, clean.nodes);
    assert.equal(afterLegacyUndo.nodes[0].data.stale, false);

    // Delete and restore WITHOUT staleCleanDigest: conservative Undo clears cleanly.
    const emptyAfterDel1 = await put(afterLegacyUndo.revision, []);
    const restoredNoDigest = structuredClone(staleSaved.nodes);
    delete restoredNoDigest[0].data.staleCleanDigest;
    const savedNoDigest = await put(emptyAfterDel1.revision, restoredNoDigest);
    assert.equal(savedNoDigest.nodes[0].data.staleCleanDigest, undefined);
    const afterNoDigestUndo = await put(savedNoDigest.revision, clean.nodes);
    assert.equal(afterNoDigestUndo.nodes[0].data.stale, false);

    // Delete and restore WITH staleCleanDigest preserved: lookup stays warned, Undo clears.
    const emptyAfterDel2 = await put(afterNoDigestUndo.revision, []);
    const savedWithDigest = await put(emptyAfterDel2.revision, edited.nodes);
    assert.equal(savedWithDigest.nodes[0].data.staleCleanDigest, edited.nodes[0].data.staleCleanDigest);
    const lookupNodes = structuredClone(savedWithDigest.nodes);
    Object.assign(lookupNodes[0].data, cleared);
    const afterLookup = await put(savedWithDigest.revision, lookupNodes);
    assert.partialDeepStrictEqual(afterLookup.nodes[0].data, warning);
    const afterDigestUndo = await put(afterLookup.revision, clean.nodes);
    assert.equal(afterDigestUndo.nodes[0].data.stale, false);
    assert.equal(afterDigestUndo.nodes[0].data.staleCleanDigest, undefined);

    await runStale(t, f, afterDigestUndo);
    assert.equal(f.keys().length, 1);
    assert.equal((await read()).nodes[0].data.activeTakeIndex, 0);
    assert.equal((await read()).nodes[0].data.takeHistory?.length, 1);
  });
}

for (const kind of ['image', 'video'] as const) for (const retry of [false, true]) {
  test(`${kind} legacy Undo after unlocking style during prompt edit${retry ? ' (conflict retry)' : ''} submits 0 requests`, async (t) => {
    const f = await setup(t, kind, 1);
    const [projectId, canvasId, nodeId] = f.args;
    const url = f.url.split('/nodes/')[0];
    const read = () => f.store.getCanvas(projectId, canvasId);
    const locked = { locked: true, characterIds: [], stylePrompt: 'watercolor wash' };
    const unlocked = { locked: false, characterIds: [], stylePrompt: 'watercolor wash' };
    const sendPut = (rev: string | undefined, body: object) => f.app.request(url, {
      method: 'PUT', headers, body: JSON.stringify({ expectedRevision: rev, ...body }),
    });

    await f.store.updateCanvas(projectId, canvasId, { consistencyLock: locked });
    assert.equal((await f.submit()).status, 200);
    assert.equal(f.keys().length, 1);
    const clean = await read();
    const originalTake = clean.nodes.find((n) => n.id === nodeId)!.data.takeHistory![0];
    assert.match(originalTake.prompt, /watercolor wash/);

    const editedNodes = structuredClone(clean.nodes);
    Object.assign(editedNodes[0].data, { prompt: 'edited', ...warning });
    assert.equal((await sendPut(clean.revision, { nodes: editedNodes, edges: clean.edges, consistencyLock: locked })).status, 200);
    const edited = await read(); assert.equal(typeof edited.nodes[0].data.staleCleanDigest, 'string');
    assert.equal((await sendPut(edited.revision, { consistencyLock: unlocked })).status, 200);
    const unlockedDoc = await read(); const revertedNodes = structuredClone(unlockedDoc.nodes);
    revertedNodes[0].data.prompt = clean.nodes[0].data.prompt;
    assert.equal((await sendPut(unlockedDoc.revision, { nodes: revertedNodes, edges: unlockedDoc.edges, consistencyLock: unlocked })).status, 200);
    const latest = await read(); assert.equal(latest.nodes[0].data.stale, true);
    const undoBody = { nodes: structuredClone(clean.nodes), edges: clean.edges, consistencyLock: unlocked };
    if (retry) assert.equal((await sendPut(clean.revision, undoBody)).status, 409);
    assert.equal((await sendPut(latest.revision, undoBody)).status, 200);
    const afterUndo = await read(); assert.equal(afterUndo.nodes[0].data.stale, false); assert.equal(afterUndo.nodes[0].data.staleCleanDigest, undefined);
    await runStale(t, f, afterUndo); const finalNode = (await read()).nodes[0].data;
    assert.equal(f.keys().length, 1); assert.equal(finalNode.stale, false); assert.equal(finalNode.activeTakeIndex, 0);
    assert.equal(finalNode.takeHistory?.length, 1); assert.deepEqual(finalNode.outputAssets, originalTake.outputAssets);
  });
}

for (const kind of ['image', 'video'] as const) for (const edgePatch of [{ animated: false }, { label: 'ref' }] as const) {
  test(`${kind} legacy Undo with edge ${Object.keys(edgePatch)[0]} change submits 0 requests`, async (t) => {
    const f = await setup(t, kind, 1); const [projectId, canvasId, nodeId] = f.args;
    const url = f.url.split('/nodes/')[0]; const read = () => f.store.getCanvas(projectId, canvasId);
    const sendPut = (rev: string | undefined, nodes: CanvasDocument['nodes'], edges: CanvasDocument['edges']) =>
      f.app.request(url, { method: 'PUT', headers, body: JSON.stringify({ expectedRevision: rev, nodes, edges }) });
    const initial = await read();
    initial.nodes.push({ id: 'src', type: 'text', position: { x: 0, y: 0 }, data: { nodeType: 'text', label: 'Source', status: 'idle', prompt: 'ctx' } });
    const baseEdge = { id: 'src-to-media', source: 'src', target: nodeId };
    await f.store.updateCanvas(projectId, canvasId, { nodes: initial.nodes, edges: [baseEdge] });
    const overrideRun = await f.app.request(`${url}/nodes/${nodeId}/run?wait=1`, { method: 'POST', headers, body: JSON.stringify({ prompt: 'override-prompt' }) });
    assert.equal(overrideRun.status, 200, await overrideRun.text()); assert.equal(f.keys().length, 1);
    const clean = await read(); const originalTake = clean.nodes.find((n) => n.id === nodeId)!.data.takeHistory![0];
    const editedNodes = structuredClone(clean.nodes);
    Object.assign(editedNodes.find((n) => n.id === nodeId)!.data, { prompt: 'edited', ...warning });
    assert.equal((await sendPut(clean.revision, editedNodes, clean.edges)).status, 200);
    const edited = await read(); const revertedNodes = structuredClone(edited.nodes);
    revertedNodes.find((n) => n.id === nodeId)!.data.prompt = clean.nodes.find((n) => n.id === nodeId)!.data.prompt;
    assert.equal((await sendPut(edited.revision, revertedNodes, edited.edges)).status, 200);
    const latest = await read(); const styledEdges = [{ ...baseEdge, ...edgePatch }];
    assert.equal((await sendPut(latest.revision, structuredClone(clean.nodes), styledEdges)).status, 200);
    const afterUndo = await read();
    assert.equal(afterUndo.nodes.find((n) => n.id === nodeId)!.data.stale, false);
    assert.equal(afterUndo.nodes.find((n) => n.id === nodeId)!.data.staleCleanDigest, undefined);
    await runStale(t, f, afterUndo); const finalNode = (await read()).nodes.find((n) => n.id === nodeId)!.data;
    assert.equal(f.keys().length, 1); assert.equal(finalNode.stale, false); assert.equal(finalNode.activeTakeIndex, 0);
    assert.equal(finalNode.takeHistory?.length, 1); assert.deepEqual(finalNode.outputAssets, originalTake.outputAssets);
  });
}

test('executionInputDigest ignores edge presentation fields, tracks wiring, and handles diamonds and cycles', async () => {
  const { executionInputDigest } = await import('../server/workflows/node-status.ts');
  const node = (id: string, prompt: string): CanvasNode => ({
    id, type: 'image', position: { x: 0, y: 0 },
    data: { nodeType: 'image', label: id, status: 'completed', prompt },
  });
  const doc = (edges: CanvasDocument['edges'], nodes = [node('a', 'p'), node('b', 'q'), node('c', 'r'), node('d', 's')]): CanvasDocument => ({
    projectId: 'p', id: 'c', name: 'C', nodes, edges, createdAt: '', updatedAt: '',
  });
  const baseEdges = [
    { id: 'e1', source: 'a', target: 'b' }, { id: 'e2', source: 'a', target: 'c' },
    { id: 'e3', source: 'b', target: 'd' }, { id: 'e4', source: 'c', target: 'd' },
  ];
  const base = executionInputDigest(doc(baseEdges), 'd');
  assert.ok(base);
  const styled = baseEdges.map((e) => ({ ...e, id: 'x-' + e.id, animated: false, label: 'disp' }));
  assert.equal(executionInputDigest(doc(styled), 'd'), base);
  assert.notEqual(executionInputDigest(doc(baseEdges.map((e) => e.target === 'd' && e.source === 'b' ? { ...e, targetHandle: 'last_frame' } : e)), 'd'), base);
  assert.notEqual(executionInputDigest(doc(baseEdges.filter((e) => e.source !== 'c')), 'd'), base);
  const cyclic = doc([...baseEdges, { id: 'loop', source: 'd', target: 'a' }]);
  assert.ok(executionInputDigest(cyclic, 'd'));
  assert.equal(executionInputDigest(doc([{ id: 'm', source: 'missing', target: 'd' }]), 'd'), undefined);

  // Generation-equivalent normalization vs genuine input changes.
  const n0 = node('x', 'sunset');
  const n1 = node('x', '  sunset  ');
  Object.assign(n1.data, { negativePrompt: '   ', inputAssets: [], presets: { style: ['  '] } });
  assert.equal(executionInputDigest(doc([], [n0]), 'x'), executionInputDigest(doc([], [n1]), 'x'));
  const neg = node('x', 'sunset');
  neg.data.negativePrompt = 'blurry';
  assert.notEqual(executionInputDigest(doc([], [neg]), 'x'), executionInputDigest(doc([], [n0]), 'x'));
  const seedZero = node('x', 'sunset'); seedZero.data.seed = 0;
  assert.notEqual(executionInputDigest(doc([], [seedZero]), 'x'), executionInputDigest(doc([], [n0]), 'x'));
  const audioFalse = node('x', 'sunset'); audioFalse.data.generateAudio = false;
  assert.equal(executionInputDigest(doc([], [audioFalse]), 'x'), executionInputDigest(doc([], [n0]), 'x'));
  const audioTrue = node('x', 'sunset'); audioTrue.data.generateAudio = true;
  assert.notEqual(executionInputDigest(doc([], [audioTrue]), 'x'), executionInputDigest(doc([], [n0]), 'x'));
  const ratio169 = node('x', 'sunset'); ratio169.data.aspectRatio = '16:9';
  assert.equal(executionInputDigest(doc([], [ratio169]), 'x', '16:9'), executionInputDigest(doc([], [n0]), 'x', '16:9'));
  const ratio11 = node('x', 'sunset'); ratio11.data.aspectRatio = '1:1';
  assert.notEqual(executionInputDigest(doc([], [ratio11]), 'x', '16:9'), executionInputDigest(doc([], [n0]), 'x', '16:9'));
  const adaptive = node('x', 'sunset'); adaptive.data.aspectRatio = 'adaptive' as CanvasNodeData['aspectRatio'];
  const auto = node('x', 'sunset'); auto.data.aspectRatio = 'auto';
  assert.equal(executionInputDigest(doc([], [adaptive]), 'x', '16:9'), executionInputDigest(doc([], [auto]), 'x', '16:9'));
  const vOmit: CanvasNode = { ...node('v', 'sunset'), type: 'video', data: { ...node('v', 'sunset').data, nodeType: 'video' } };
  const v169: CanvasNode = { ...vOmit, data: { ...vOmit.data, aspectRatio: '16:9' } };
  const v11: CanvasNode = { ...vOmit, data: { ...vOmit.data, aspectRatio: '1:1' } };
  assert.equal(executionInputDigest(doc([], [v169]), 'v', '16:9'), executionInputDigest(doc([], [vOmit]), 'v', '16:9'));
  assert.notEqual(executionInputDigest(doc([], [v11]), 'v', '16:9'), executionInputDigest(doc([], [vOmit]), 'v', '16:9'));
  const imgExp = node('m', 'sunset'); imgExp.data.mode = 'text-to-image';
  const imgImp = node('m', 'sunset'); delete imgImp.data.mode;
  assert.equal(executionInputDigest(doc([], [imgExp]), 'm'), executionInputDigest(doc([], [imgImp]), 'm'));
  const imgI2i = node('m', 'sunset'); imgI2i.data.mode = 'image-to-image';
  assert.notEqual(executionInputDigest(doc([], [imgI2i]), 'm'), executionInputDigest(doc([], [imgImp]), 'm'));
  const vExp: CanvasNode = { ...vOmit, data: { ...vOmit.data, mode: 'text-to-video' } };
  assert.equal(executionInputDigest(doc([], [vExp]), 'v'), executionInputDigest(doc([], [vOmit]), 'v'));
  const vI2v: CanvasNode = { ...vOmit, data: { ...vOmit.data, mode: 'image-to-video' } };
  assert.notEqual(executionInputDigest(doc([], [vI2v]), 'v'), executionInputDigest(doc([], [vOmit]), 'v'));
  const { createExecutionDigestIndex, formatStaleCleanDigest, matchesStaleCleanEvidence } = await import('../server/workflows/node-status.ts');
  const cleanEv = createExecutionDigestIndex(doc([], [n0])).evidence('x')!;
  const stored = formatStaleCleanDigest(cleanEv);
  assert.equal(matchesStaleCleanEvidence(stored, createExecutionDigestIndex(doc([], [n0])).evidence('x')!), null);
  assert.deepEqual(matchesStaleCleanEvidence(stored, createExecutionDigestIndex(doc([], [seedZero])).evidence('x')!), { aspectRatio: false, prompt: false, imageInputs: false });
  assert.deepEqual(matchesStaleCleanEvidence(stored, createExecutionDigestIndex(doc([], [neg])).evidence('x')!), { aspectRatio: false, prompt: false, imageInputs: false });
  assert.deepEqual(matchesStaleCleanEvidence(stored, createExecutionDigestIndex(doc([], [node('x', 'changed')])).evidence('x')!), { aspectRatio: false, prompt: true, imageInputs: false });
  assert.deepEqual(matchesStaleCleanEvidence('', cleanEv), { aspectRatio: true, prompt: true, imageInputs: true });
  const t1 = { ...node('t1', 'outer'), type: 'text' as const, data: { ...node('t1', 'outer').data, nodeType: 'text' as const } };
  const t2 = { ...node('t2', 'inner'), type: 'text' as const, data: { ...node('t2', 'inner').data, nodeType: 'text' as const, outputText: 'shown' } };
  const txEdges = [{ id: 'e1', source: 't1', target: 't2' }, { id: 'e2', source: 't2', target: 'x' }];
  const txBase = createExecutionDigestIndex(doc(txEdges, [t1, t2, n0])).evidence('x')!;
  const t1Edited = { ...t1, data: { ...t1.data, prompt: 'outer2' } };
  const t2Shadow = { ...t2, data: { ...t2.data, prompt: 'inner2' } };
  assert.equal(matchesStaleCleanEvidence(formatStaleCleanDigest(txBase), createExecutionDigestIndex(doc(txEdges, [t1Edited, t2Shadow, n0])).evidence('x')!)?.prompt, false);
  const t2Out = { ...t2, data: { ...t2.data, outputText: 'shown2' } };
  assert.equal(matchesStaleCleanEvidence(formatStaleCleanDigest(txBase), createExecutionDigestIndex(doc(txEdges, [t1, t2Out, n0])).evidence('x')!)?.prompt, true);
  const sb: CanvasNode = { id: 'sb', type: 'script', position: { x: 0, y: 0 }, data: { nodeType: 'script', label: 'SB', status: 'idle', mode: 'manual', prompt: 'brief', storyIdea: 'old', scriptShots: [{ id: 's1', index: 1, title: 'S1', scene: 'SC', visualPrompt: 'shot', durationSec: 3 }] } };
  const sbEdges = [{ id: 'e1', source: 't1', target: 'sb' }, { id: 'e2', source: 'sb', target: 'x' }];
  const sbBase = createExecutionDigestIndex(doc(sbEdges, [t1, sb, n0])).evidence('x')!;
  assert.equal(matchesStaleCleanEvidence(formatStaleCleanDigest(sbBase), createExecutionDigestIndex(doc(sbEdges, [t1Edited, sb, n0])).evidence('x')!)?.prompt, true);
  const imgA = { id: 'a', kind: 'image' as const, name: 'a.png', relativePath: 'assets/a.png', createdAt: '' };
  const imgSrc: CanvasNode = { ...node('img', 'pic'), data: { ...node('img', 'pic').data, outputAssets: [imgA] } };
  const imgSrcB: CanvasNode = { ...imgSrc, data: { ...imgSrc.data, outputAssets: [{ ...imgA, id: 'b', relativePath: 'assets/b.png' }] } };
  const vConnEdges = [{ id: 'iv', source: 'img', target: 'v' }];
  const vConnBase = createExecutionDigestIndex(doc(vConnEdges, [imgSrc, { ...vOmit, data: { ...vOmit.data, mode: 'image-to-video' } }])).evidence('v')!;
  const vConnT2v = createExecutionDigestIndex(doc(vConnEdges, [imgSrc, { ...vOmit, data: { ...vOmit.data, mode: 'text-to-video' } }])).evidence('v')!;
  const vConnImplicit = createExecutionDigestIndex(doc(vConnEdges, [imgSrc, vOmit])).evidence('v')!;
  const vConnWithText = createExecutionDigestIndex(doc([...vConnEdges, { id: 'tv', source: 't1', target: 'v' }], [imgSrc, t1, { ...vOmit, data: { ...vOmit.data, mode: 'image-to-video' } }])).evidence('v')!;
  const vConnImgB = createExecutionDigestIndex(doc(vConnEdges, [imgSrcB, { ...vOmit, data: { ...vOmit.data, mode: 'image-to-video' } }])).evidence('v')!;
  assert.equal(matchesStaleCleanEvidence(formatStaleCleanDigest(vConnBase), vConnImplicit), null);
  assert.equal(matchesStaleCleanEvidence(formatStaleCleanDigest(vConnBase), vConnT2v)?.imageInputs, true);
  assert.equal(vConnWithText.image, vConnBase.image);
  assert.notEqual(vConnImgB.image, vConnBase.image);
  // tagServerPropagatedStale records beforeCanvas evidence and rejects client-spoofed digests.
  const { stampStaleCleanDigests, tagServerPropagatedStale } = await import('../server/workflows/node-status.ts');
  const beforeDoc = doc(vConnEdges, [imgSrc, { ...vOmit, data: { ...vOmit.data, mode: 'image-to-video' } }]);
  const afterDoc = doc(vConnEdges, [imgSrcB, { ...vOmit, data: { ...vOmit.data, mode: 'image-to-video' } }]);
  const marked = { nodes: afterDoc.nodes.map((n) => n.id === 'v' ? { ...n, data: { ...n.data, stale: true } } : n), staleIds: ['v'] };
  const tagged = tagServerPropagatedStale(afterDoc.nodes, marked, beforeDoc);
  const stamped = stampStaleCleanDigests(afterDoc, { ...afterDoc, nodes: tagged }, undefined, true);
  const stampedDigest = stamped.find((n) => n.id === 'v')!.data.staleCleanDigest!;
  assert.equal(matchesStaleCleanEvidence(stampedDigest, vConnBase), null);
  assert.equal(matchesStaleCleanEvidence(stampedDigest, vConnImgB)?.imageInputs, true);
  const spoofedNodes = marked.nodes.map((n) => n.id === 'v' ? { ...n, data: { ...n.data, staleCleanDigest: '' } } : n);
  assert.equal(stampStaleCleanDigests(afterDoc, { ...afterDoc, nodes: spoofedNodes }, undefined, true).find((n) => n.id === 'v')!.data.staleCleanDigest, undefined);
  // Prompt evidence follows canvas.nodes order for images and compares final joined '\n\n' text.
  const tA = { ...t1, id: 'tA', data: { ...t1.data, prompt: 'A' } };
  const tB = { ...t1, id: 'tB', data: { ...t1.data, prompt: 'B' } };
  const tA2 = { ...tA, id: 'tA2' };
  const tAB = { ...tA, id: 'tAB', data: { ...tA.data, prompt: 'A\n\nB' } };
  const ordBase = createExecutionDigestIndex(doc([{ id: 'eb', source: 'tB', target: 'x' }, { id: 'ea', source: 'tA', target: 'x' }], [n0, tA, tB])).evidence('x')!;
  const ordCopy = createExecutionDigestIndex(doc([{ id: 'eb', source: 'tB', target: 'x' }, { id: 'ea', source: 'tA2', target: 'x' }], [n0, tA2, tB])).evidence('x')!;
  const ordSwap = createExecutionDigestIndex(doc([{ id: 'eb', source: 'tB', target: 'x' }, { id: 'ea', source: 'tA', target: 'x' }], [n0, tB, tA])).evidence('x')!;
  const ordJoin = createExecutionDigestIndex(doc([{ id: 'eab', source: 'tAB', target: 'x' }], [n0, tAB])).evidence('x')!;
  assert.equal(ordCopy.prompt, ordBase.prompt);
  assert.notEqual(ordSwap.prompt, ordBase.prompt);
  assert.equal(ordJoin.prompt, ordBase.prompt);

  // SCC edge cases: self-loop, missing node in cycle, cyclic take switch, and DAG call-order invariance.
  const selfLoop = doc([{ id: 's', source: 'a', target: 'a' }], [node('a', 'p')]);
  assert.ok(executionInputDigest(selfLoop, 'a'));
  const missingInCycle = doc([{ id: 'e1', source: 'a', target: 'b' }, { id: 'e2', source: 'b', target: 'a' }, { id: 'm', source: 'ghost', target: 'a' }], [node('a', 'p'), node('b', 'q')]);
  assert.equal(executionInputDigest(missingInCycle, 'b'), undefined);
  const cyc1 = doc([{ id: 'ab', source: 'a', target: 'b' }, { id: 'ba', source: 'b', target: 'a' }], [node('a', 'p'), node('b', 'q')]);
  const cyc2 = structuredClone(cyc1);
  cyc2.nodes[0].data.activeTakeIndex = 0;
  assert.equal(executionInputDigest(cyc1, 'a'), executionInputDigest(cyc2, 'a'));
  assert.notEqual(executionInputDigest(cyc1, 'b'), executionInputDigest(cyc2, 'b'));
  const mixed = doc([{ id: 'ab', source: 'a', target: 'b' }, { id: 'ba', source: 'b', target: 'a' }], [node('a', 'p'), node('b', 'q'), node('z', 'iso')]);
  const idxDagFirst = createExecutionDigestIndex(mixed);
  const dFirst = idxDagFirst.digest('z');
  const idxCycFirst = createExecutionDigestIndex(mixed);
  idxCycFirst.digest('a');
  assert.equal(idxCycFirst.digest('z'), dFirst);
});

async function setupBatch2(
  t: TestContext, kind: 'image' | 'video', setupMode: 'style-unlock' | 'override',
  prep?: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>,
) {
  const f = await setup(t, kind, 2);
  const [projectId, canvasId, nodeId] = f.args;
  const url = f.url.split('/nodes/')[0];
  const read = () => f.store.getCanvas(projectId, canvasId);
  const sendPut = (rev: string | undefined, nodes: CanvasDocument['nodes'], edges = [] as CanvasDocument['edges'], consistencyLock?: CanvasDocument['consistencyLock']) =>
    f.app.request(url, { method: 'PUT', headers, body: JSON.stringify({ expectedRevision: rev, nodes, edges, ...(consistencyLock ? { consistencyLock } : {}) }) });
  if (prep) await prep(f);
  const locked = { locked: true, characterIds: [], stylePrompt: 'watercolor wash' };
  const unlocked = { locked: false, characterIds: [], stylePrompt: 'watercolor wash' };
  const lock = setupMode === 'style-unlock' ? unlocked : undefined;
  if (setupMode === 'style-unlock') {
    await f.store.updateCanvas(projectId, canvasId, { consistencyLock: locked });
    assert.equal((await f.submit()).status, 200);
    await f.store.updateCanvas(projectId, canvasId, { consistencyLock: unlocked });
  } else {
    const overrideRun = await f.app.request(`${url}/nodes/${nodeId}/run?wait=1`, {
      method: 'POST', headers, body: JSON.stringify({ prompt: 'override-prompt' }),
    });
    assert.equal(overrideRun.status, 200, await overrideRun.text());
  }
  assert.equal(f.keys().length, 2);
  const clean = await read();
  const cleanNode = clean.nodes.find((n) => n.id === nodeId)!;
  assert.equal(cleanNode.data.activeTakeIndex, 1);
  assert.equal(cleanNode.data.takeHistory?.length, 2);
  return { f, nodeId, read, sendPut, lock, clean, originalOutputs: cleanNode.data.takeHistory![1].outputAssets };
}

async function assertBatchUnchanged(
  t: TestContext, f: Awaited<ReturnType<typeof setup>>, nodeId: string,
  read: () => Promise<CanvasDocument>, afterLookup: CanvasDocument, originalOutputs: CanvasNodeData['outputAssets'],
) {
  await runStale(t, f, afterLookup); const finalData = (await read()).nodes.find((n) => n.id === nodeId)!.data;
  assert.equal(f.keys().length, 2); assert.equal(finalData.stale, false);
  assert.equal(finalData.activeTakeIndex, 1); assert.equal(finalData.takeHistory?.length, 2);
  assert.deepEqual(finalData.outputAssets, originalOutputs);
}

for (const kind of ['image', 'video'] as const) for (const setupMode of ['style-unlock', 'override'] as const) {
  const mkText = (id: string, prompt: string, y: number): CanvasNode => ({
    id, type: 'text', position: { x: 0, y }, data: { nodeType: 'text', label: id, status: 'completed', prompt },
  });
  for (const equiv of ['whitespace', 'empty-negative'] as const) {
    test(`${kind} 2-output batch ${setupMode} Undo with ${equiv} equivalent input submits 0 requests`, async (t) => {
      const { f, nodeId, read, sendPut, lock, clean, originalOutputs } = await setupBatch2(t, kind, setupMode);
      const editedNodes = structuredClone(clean.nodes); Object.assign(editedNodes[0].data, { prompt: 'edited', ...warning });
      assert.equal((await sendPut(clean.revision, editedNodes, clean.edges, lock)).status, 200);
      const edited = await read(); assert.equal(typeof edited.nodes[0].data.staleCleanDigest, 'string');
      const revertedNodes = structuredClone(edited.nodes); Object.assign(revertedNodes[0].data, equiv === 'whitespace' ? { prompt: '  original  ' } : { prompt: 'original', negativePrompt: '' });
      assert.equal((await sendPut(edited.revision, revertedNodes, edited.edges, lock)).status, 200);
      const latest = await read(); assert.equal(latest.nodes[0].data.stale, true);
      const lookupNodes = structuredClone(latest.nodes); Object.assign(lookupNodes[0].data, cleared);
      assert.equal((await sendPut(latest.revision, lookupNodes, latest.edges, lock)).status, 200);
      const afterUndo = await read(); assert.equal(afterUndo.nodes[0].data.stale, false); assert.equal(afterUndo.nodes[0].data.staleCleanDigest, undefined);
      await assertBatchUnchanged(t, f, nodeId, read, afterUndo, originalOutputs);
    });
  }
  test(`${kind} 2-output batch ${setupMode} Undo restoring default ${kind === 'video' ? 'generateAudio' : 'aspectRatio'} submits 0 requests`, async (t) => {
    const { f, nodeId, read, sendPut, lock, clean, originalOutputs } = await setupBatch2(t, kind, setupMode, async (fx) => {
      if (kind === 'image') await fx.store.updateProject(fx.args[0], { aspectRatio: '16:9' });
      const initial = await fx.store.getCanvas(fx.args[0], fx.args[1]); delete initial.nodes[0].data.generateAudio; delete initial.nodes[0].data.aspectRatio;
      await fx.store.updateCanvas(fx.args[0], fx.args[1], { nodes: initial.nodes });
    });
    const editedNodes = structuredClone(clean.nodes); Object.assign(editedNodes[0].data, { ...(kind === 'video' ? { generateAudio: true } : { aspectRatio: '1:1' as const }), ...warning });
    assert.equal((await sendPut(clean.revision, editedNodes, clean.edges, lock)).status, 200);
    const edited = await read(); assert.equal(typeof edited.nodes[0].data.staleCleanDigest, 'string');
    const revertedNodes = structuredClone(edited.nodes); Object.assign(revertedNodes[0].data, kind === 'video' ? { generateAudio: false } : { aspectRatio: '16:9' as const });
    assert.equal((await sendPut(edited.revision, revertedNodes, edited.edges, lock)).status, 200);
    const latest = await read(); assert.equal(latest.nodes[0].data.stale, true);
    const lookupNodes = structuredClone(latest.nodes); Object.assign(lookupNodes[0].data, cleared);
    assert.equal((await sendPut(latest.revision, lookupNodes, latest.edges, lock)).status, 200);
    const afterUndo = await read(); assert.equal(afterUndo.nodes[0].data.stale, false); assert.equal(afterUndo.nodes[0].data.staleCleanDigest, undefined);
    await assertBatchUnchanged(t, f, nodeId, read, afterUndo, originalOutputs);
  });
  for (const change of ['seed', 'negativePrompt', 'implicit-mode'] as const) {
    test(`${kind} 2-output batch ${setupMode} ${change} with existing prompt mismatch submits 0 requests`, async (t) => {
      const { f, nodeId, read, sendPut, lock, clean, originalOutputs } = await setupBatch2(t, kind, setupMode);
      const editedNodes = structuredClone(clean.nodes);
      if (change === 'seed') Object.assign(editedNodes[0].data, { seed: 42, ...warning }); else if (change === 'negativePrompt') Object.assign(editedNodes[0].data, { negativePrompt: 'blurry', ...warning }); else { delete editedNodes[0].data.mode; Object.assign(editedNodes[0].data, warning); }
      assert.equal((await sendPut(clean.revision, editedNodes, clean.edges, lock)).status, 200);
      const latest = await read(); const lookupNodes = structuredClone(latest.nodes); Object.assign(lookupNodes[0].data, cleared);
      assert.equal((await sendPut(latest.revision, lookupNodes, latest.edges, lock)).status, 200);
      const afterLookup = await read(); assert.equal(afterLookup.nodes[0].data.stale, false);
      await assertBatchUnchanged(t, f, nodeId, read, afterLookup, originalOutputs);
    });
  }
  for (const editKind of ['indirect-text', 'shadowed-prompt', 'consumed-text'] as const) {
    if (setupMode === 'override' && editKind === 'consumed-text') continue;
    test(`${kind} 2-output batch ${setupMode} ${editKind} conflict-retry lookup handles stale accurately`, async (t) => {
      const { f, nodeId, read, sendPut, lock, clean, originalOutputs } = await setupBatch2(t, kind, setupMode, async (fx) => {
        const init = await fx.store.getCanvas(fx.args[0], fx.args[1]);
        const t2 = { ...mkText('t2', 'inner-v1', 100), data: { ...mkText('t2', 'inner-v1', 100).data, outputText: 'shown-v1' } };
        init.nodes.push(mkText('t1', 'outer-v1', 0), t2);
        await fx.store.updateCanvas(fx.args[0], fx.args[1], { nodes: init.nodes, edges: [{ id: 'e1', source: 't1', target: 't2' }, { id: 'e2', source: 't2', target: fx.args[2] }] });
      });
      const editedNodes = structuredClone(clean.nodes);
      if (editKind === 'indirect-text') editedNodes.find((n) => n.id === 't1')!.data.prompt = 'outer-v2';
      else if (editKind === 'shadowed-prompt') editedNodes.find((n) => n.id === 't2')!.data.prompt = 'inner-v2';
      else editedNodes.find((n) => n.id === 't2')!.data.outputText = 'shown-v2';
      Object.assign(editedNodes.find((n) => n.id === nodeId)!.data, warning);
      assert.equal((await sendPut(clean.revision, editedNodes, clean.edges, lock)).status, 200);
      const latest = await read(); const lookupNodes = structuredClone(latest.nodes); Object.assign(lookupNodes.find((n) => n.id === nodeId)!.data, cleared);
      assert.equal((await sendPut(clean.revision, lookupNodes, latest.edges, lock)).status, 409);
      assert.equal((await sendPut(latest.revision, lookupNodes, latest.edges, lock)).status, 200);
      const afterLookup = await read(); const nodeData = afterLookup.nodes.find((n) => n.id === nodeId)!.data;
      if (editKind === 'consumed-text') assert.equal(nodeData.stale, true);
      else { assert.equal(nodeData.stale, false); await assertBatchUnchanged(t, f, nodeId, read, afterLookup, originalOutputs); }
    });
  }
  for (const variant of kind === 'image' ? ['combine-blocks', 'replace-copy', 'reorder-sources'] as const : ['combine-blocks'] as const) {
    test(`${kind} 2-output batch ${setupMode} ${variant} lookup handles stale accurately`, async (t) => {
      const { f, nodeId, read, sendPut, lock, clean, originalOutputs } = await setupBatch2(t, kind, setupMode, async (fx) => {
        const init = await fx.store.getCanvas(fx.args[0], fx.args[1]);
        init.nodes.push(mkText('t1', 'first', 0), mkText('t2', 'second', 100));
        // Edge order (t2 before t1) intentionally differs from canvas.nodes order (t1 before t2).
        await fx.store.updateCanvas(fx.args[0], fx.args[1], {
          nodes: init.nodes, edges: [{ id: 'e2', source: 't2', target: fx.args[2] }, { id: 'e1', source: 't1', target: fx.args[2] }],
        });
      });
      const media = structuredClone(clean.nodes.find((n) => n.id === nodeId)!);
      Object.assign(media.data, warning);
      const t1 = clean.nodes.find((n) => n.id === 't1')!; const t2 = clean.nodes.find((n) => n.id === 't2')!;
      const nextNodes = variant === 'combine-blocks' ? [media, mkText('t12', 'first\n\nsecond', 0)]
        : variant === 'replace-copy' ? [media, { ...structuredClone(t1), id: 't1b' }, t2] : [media, t2, { ...structuredClone(t1), id: 't1b' }];
      const nextEdges = variant === 'combine-blocks' ? [{ id: 'e12', source: 't12', target: nodeId }]
        : [{ id: 'e2', source: 't2', target: nodeId }, { id: 'e1b', source: 't1b', target: nodeId }];
      assert.equal((await sendPut(clean.revision, nextNodes, nextEdges, lock)).status, 200);
      const latest = await read(); const lookupNodes = structuredClone(latest.nodes); Object.assign(lookupNodes.find((n) => n.id === nodeId)!.data, cleared);
      assert.equal((await sendPut(latest.revision, lookupNodes, latest.edges, lock)).status, 200);
      const afterLookup = await read(); const nodeData = afterLookup.nodes.find((n) => n.id === nodeId)!.data;
      if (variant === 'reorder-sources') assert.equal(nodeData.stale, true);
      else { assert.equal(nodeData.stale, false); assert.equal(nodeData.staleCleanDigest, undefined); await assertBatchUnchanged(t, f, nodeId, read, afterLookup, originalOutputs); }
    });
  }
}

for (const edit of ['combine', 'copy', 'blank', 'change-image'] as const) {
  test(`reference-to-video 2-output batch after character unlock (${edit}) handles stale accurately`, async (t) => {
    const { mkdirSync, writeFileSync } = await import('node:fs'); const path = await import('node:path');
    const { VALID_PNG_BUFFER } = await import('./fixtures/media.ts');
    const f = await setup(t, 'video', 2); const [projectId, canvasId, nodeId] = f.args;
    const url = f.url.split('/nodes/')[0]; const read = () => f.store.getCanvas(projectId, canvasId);
    const sendPut = (rev: string | undefined, nodes: CanvasDocument['nodes'], edges: CanvasDocument['edges'], consistencyLock: CanvasDocument['consistencyLock']) =>
      f.app.request(url, { method: 'PUT', headers, body: JSON.stringify({ expectedRevision: rev, nodes, edges, consistencyLock }) });
    mkdirSync(path.join(f.project.rootDir, 'assets'), { recursive: true });
    for (const file of ['a.png', 'b.png', 'char.png']) writeFileSync(path.join(f.project.rootDir, 'assets', file), VALID_PNG_BUFFER);
    await f.store.updateProject(projectId, { entities: [{ id: 'hero', kind: 'character', name: 'Hero', description: '', visualPrompt: 'red coat', refAssetPath: 'assets/char.png' }] });
    const imgAsset = (id: string, name: string) => ({ id, kind: 'image' as const, name, relativePath: `assets/${name}`, mimeType: 'image/png', createdAt: '2026-01-01T00:00:00.000Z' });
    const txt = (id: string, prompt: string, y: number): CanvasNode => ({ id, type: 'text', position: { x: 0, y }, data: { nodeType: 'text', label: id, status: 'completed', prompt } });
    const init = await read(); init.nodes[0].data.mode = 'reference-to-video';
    const imgNode: CanvasNode = { id: 'img', type: 'image', position: { x: 0, y: 200 }, data: { nodeType: 'image', label: 'Ref', status: 'completed', outputAssets: [imgAsset('ia', 'a.png')] } };
    const locked = { locked: true, characterIds: ['hero'] }; const unlocked = { locked: false, characterIds: ['hero'] };
    await f.store.updateCanvas(projectId, canvasId, { nodes: [...init.nodes, txt('t1', 'first', 0), txt('t2', 'second', 100), imgNode], edges: [{ id: 'e1', source: 't1', target: nodeId }, { id: 'e2', source: 't2', target: nodeId }, { id: 'ei', source: 'img', target: nodeId }], consistencyLock: locked });
    assert.equal((await f.submit()).status, 200); assert.equal(f.keys().length, 2);
    await f.store.updateCanvas(projectId, canvasId, { consistencyLock: unlocked });
    const clean = await read(); const media = structuredClone(clean.nodes.find((n) => n.id === nodeId)!); Object.assign(media.data, warning);
    const originalOutputs = clean.nodes.find((n) => n.id === nodeId)!.data.takeHistory![1].outputAssets;
    const t1 = clean.nodes.find((n) => n.id === 't1')!; const t2 = clean.nodes.find((n) => n.id === 't2')!; const img = structuredClone(clean.nodes.find((n) => n.id === 'img')!);
    const nextNodes = edit === 'combine' ? [media, txt('t12', 'first\n\nsecond', 0), img] : edit === 'copy' ? [media, { ...structuredClone(t1), id: 't1b' }, { ...structuredClone(t2), id: 't2b' }, img] : edit === 'blank' ? [media, t1, t2, txt('tb', '   ', 150), img] : [media, t1, t2, { ...img, data: { ...img.data, outputAssets: [imgAsset('ib', 'b.png')] } }];
    const nextEdges = edit === 'combine' ? [{ id: 'e12', source: 't12', target: nodeId }, { id: 'ei', source: 'img', target: nodeId }] : edit === 'copy' ? [{ id: 'e1b', source: 't1b', target: nodeId }, { id: 'e2b', source: 't2b', target: nodeId }, { id: 'ei', source: 'img', target: nodeId }] : edit === 'blank' ? [...clean.edges, { id: 'eb', source: 'tb', target: nodeId }] : clean.edges;
    assert.equal((await sendPut(clean.revision, nextNodes, nextEdges, unlocked)).status, 200);
    const latest = await read(); const lookupNodes = structuredClone(latest.nodes); Object.assign(lookupNodes.find((n) => n.id === nodeId)!.data, cleared);
    assert.equal((await sendPut(latest.revision, lookupNodes, latest.edges, unlocked)).status, 200);
    const afterLookup = await read(); const data = afterLookup.nodes.find((n) => n.id === nodeId)!.data;
    if (edit === 'change-image') assert.equal(data.stale, true); else { assert.equal(data.stale, false); assert.equal(data.staleCleanDigest, undefined); await assertBatchUnchanged(t, f, nodeId, read, afterLookup, originalOutputs); }
  });
}

for (const setupMode of ['override', 'unlocked-ref'] as const) for (const action of ['switch-and-back', 'reselect', 'switch-keep'] as const) {
  test(`upstream image take ${action} (${setupMode}) handles downstream stale accurately`, async (t) => {
    const { mkdirSync, writeFileSync } = await import('node:fs'); const path = await import('node:path');
    const { VALID_PNG_BUFFER } = await import('./fixtures/media.ts');
    const f = await setup(t, 'video', 2); const [projectId, canvasId, nodeId] = f.args;
    const url = f.url.split('/nodes/')[0]; const read = () => f.store.getCanvas(projectId, canvasId);
    const sendPut = (rev: string | undefined, nodes: CanvasDocument['nodes'], edges: CanvasDocument['edges'], consistencyLock?: CanvasDocument['consistencyLock']) =>
      f.app.request(url, { method: 'PUT', headers, body: JSON.stringify({ expectedRevision: rev, nodes, edges, ...(consistencyLock ? { consistencyLock } : {}) }) });
    mkdirSync(path.join(f.project.rootDir, 'assets'), { recursive: true });
    for (const file of ['u0.png', 'u1.png', 'char.png']) writeFileSync(path.join(f.project.rootDir, 'assets', file), VALID_PNG_BUFFER);
    const imgAsset = (id: string, name: string) => ({ id, kind: 'image' as const, name, relativePath: `assets/${name}`, mimeType: 'image/png', createdAt: '2026-01-01T00:00:00.000Z' });
    const makeTake = (id: string, name: string) => ({ id, createdAt: '2026-01-01T00:00:00.000Z', outputAssets: [imgAsset(id, name)], prompt: id, modelId: 'opendesign:nano-banana-3', providerId: 'opendesign-account' });
    const upNode: CanvasNode = { id: 'up', type: 'image', position: { x: 0, y: 0 }, data: { nodeType: 'image', label: 'Up', status: 'completed', activeTakeIndex: 1, outputAssets: [imgAsset('u1', 'u1.png')], takeHistory: [makeTake('u0', 'u0.png'), makeTake('u1', 'u1.png')] } };
    const init = await read(); init.nodes[0].data.mode = 'reference-to-video';
    const locked = { locked: true, characterIds: ['hero'] }; const unlocked = { locked: false, characterIds: ['hero'] };
    if (setupMode === 'unlocked-ref') await f.store.updateProject(projectId, { entities: [{ id: 'hero', kind: 'character', name: 'Hero', description: '', visualPrompt: 'red coat', refAssetPath: 'assets/char.png' }] });
    await f.store.updateCanvas(projectId, canvasId, { nodes: [...init.nodes, upNode], edges: [{ id: 'ui', source: 'up', target: nodeId }], ...(setupMode === 'unlocked-ref' ? { consistencyLock: locked } : {}) });
    const runRes = setupMode === 'override' ? await f.app.request(`${url}/nodes/${nodeId}/run?wait=1`, { method: 'POST', headers, body: JSON.stringify({ prompt: 'override-prompt' }) }) : await f.submit();
    assert.equal(runRes.status, 200); assert.equal(f.keys().length, 2);
    if (setupMode === 'unlocked-ref') await f.store.updateCanvas(projectId, canvasId, { consistencyLock: unlocked });
    const originalOutputs = (await read()).nodes.find((n) => n.id === nodeId)!.data.takeHistory![1].outputAssets;
    if (action === 'switch-and-back') { await f.studio.executor.selectNodeTake(projectId, canvasId, 'up', 0); await f.studio.executor.selectNodeTake(projectId, canvasId, 'up', 1); }
    else await f.studio.executor.selectNodeTake(projectId, canvasId, 'up', action === 'reselect' ? 1 : 0);
    const latest = await read(); const lookupNodes = structuredClone(latest.nodes); Object.assign(lookupNodes.find((n) => n.id === nodeId)!.data, cleared);
    assert.equal((await sendPut(latest.revision, lookupNodes, latest.edges, setupMode === 'unlocked-ref' ? unlocked : undefined)).status, 200);
    const afterLookup = await read(); const data = afterLookup.nodes.find((n) => n.id === nodeId)!.data;
    if (action === 'switch-keep') assert.equal(data.stale, true); else { assert.equal(data.stale, false); assert.equal(data.staleCleanDigest, undefined); await assertBatchUnchanged(t, f, nodeId, read, afterLookup, originalOutputs); }
  });
}

for (const setupMode of ['override', 'unlocked-ref'] as const) for (const action of ['regen-restore', 'partial-restore', 'regen-keep'] as const) {
  test(`upstream image ${action} (${setupMode}) handles downstream stale accurately`, async (t) => {
    const { mkdirSync, writeFileSync } = await import('node:fs'); const path = await import('node:path');
    const { VALID_PNG_BUFFER } = await import('./fixtures/media.ts');
    const f = await setup(t, 'video', 2); const [projectId, canvasId, nodeId] = f.args;
    const url = f.url.split('/nodes/')[0]; const read = () => f.store.getCanvas(projectId, canvasId);
    const runUp = () => f.app.request(`${url}/nodes/up/run?wait=1`, { method: 'POST', headers, body: '{}' });
    const sendPut = (rev: string | undefined, nodes: CanvasDocument['nodes'], edges: CanvasDocument['edges'], consistencyLock?: CanvasDocument['consistencyLock']) =>
      f.app.request(url, { method: 'PUT', headers, body: JSON.stringify({ expectedRevision: rev, nodes, edges, ...(consistencyLock ? { consistencyLock } : {}) }) });
    const upNode: CanvasNode = { id: 'up', type: 'image', position: { x: 0, y: 0 }, data: { nodeType: 'image', label: 'Up', status: 'idle', model: 'opendesign:nano-banana-3', providerId: 'opendesign-account', mode: 'text-to-image', prompt: 'u-v1', batchCount: 1 } };
    const init = await read(); init.nodes[0].data.mode = 'reference-to-video';
    const locked = { locked: true, characterIds: ['hero'] }; const unlocked = { locked: false, characterIds: ['hero'] };
    if (setupMode === 'unlocked-ref') { mkdirSync(path.join(f.project.rootDir, 'assets'), { recursive: true }); writeFileSync(path.join(f.project.rootDir, 'assets/char.png'), VALID_PNG_BUFFER); await f.store.updateProject(projectId, { entities: [{ id: 'hero', kind: 'character', name: 'Hero', description: '', visualPrompt: 'red coat', refAssetPath: 'assets/char.png' }] }); }
    await f.store.updateCanvas(projectId, canvasId, { nodes: [...init.nodes, upNode], edges: [{ id: 'ui', source: 'up', target: nodeId }] });
    const upRes = await runUp(); assert.equal(upRes.status, 200, await upRes.text());
    if (setupMode === 'unlocked-ref') await f.store.updateCanvas(projectId, canvasId, { consistencyLock: locked });
    const runRes = setupMode === 'override' ? await f.app.request(`${url}/nodes/${nodeId}/run?wait=1`, { method: 'POST', headers, body: JSON.stringify({ prompt: 'override-prompt' }) }) : await f.submit();
    assert.equal(runRes.status, 200, await runRes.text());
    const preRegen = await read(); preRegen.nodes.find((n) => n.id === 'up')!.data.batchCount = 2;
    await f.store.updateCanvas(projectId, canvasId, { nodes: preRegen.nodes, ...(setupMode === 'unlocked-ref' ? { consistencyLock: unlocked } : {}) });
    const originalOutputs = (await read()).nodes.find((n) => n.id === nodeId)!.data.takeHistory![1].outputAssets;
    if (action === 'partial-restore') { f.state.onImageSubmitted = () => { if (f.state.imageTasks === 2) f.state.imageFault = { status: 400, body: { error: 'rejected' } }; }; assert.notEqual((await runUp()).status, 200); f.clear(); }
    else assert.equal((await runUp()).status, 200);
    assert.equal((await read()).nodes.find((n) => n.id === nodeId)!.data.stale, true);
    assert.equal((await read()).nodes.find((n) => n.id === 'up')!.data.takeHistory!.length, action === 'partial-restore' ? 2 : 3);
    if (action !== 'regen-keep') await f.studio.executor.selectNodeTake(projectId, canvasId, 'up', 0);
    const keysBefore = f.keys().length; const latest = await read(); const lookupNodes = structuredClone(latest.nodes);
    Object.assign(lookupNodes.find((n) => n.id === nodeId)!.data, cleared);
    assert.equal((await sendPut(latest.revision, lookupNodes, latest.edges, setupMode === 'unlocked-ref' ? unlocked : undefined)).status, 200);
    const afterLookup = await read(); const data = afterLookup.nodes.find((n) => n.id === nodeId)!.data;
    if (action === 'regen-keep') assert.equal(data.stale, true);
    else { assert.equal(data.stale, false); assert.equal(data.staleCleanDigest, undefined); await runStale(t, f, afterLookup); const finalData = (await read()).nodes.find((n) => n.id === nodeId)!.data; assert.equal(f.keys().length, keysBefore); assert.equal(finalData.activeTakeIndex, 1); assert.equal(finalData.takeHistory?.length, 2); assert.deepEqual(finalData.outputAssets, originalOutputs); }
  });
}



