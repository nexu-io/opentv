import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createQuotaFixture } from './fixtures/opendesign-quota.ts';
import { canvasFixture, loadUi } from './helpers/agent-context-fixture.ts';
import type { MediaRetry } from '../shared/media-retry.ts';

async function pollJob(url: string, jobId: string, projectId: string) {
  let last: unknown;
  for (let i = 0; i < 200; i++) {
    const res = await fetch(`${url}/api/jobs/${encodeURIComponent(jobId)}?projectId=${encodeURIComponent(projectId)}`);
    assert.equal(res.status, 200);
    const body = await res.json() as { job: { status: string; error?: string }; result?: { status?: number; code?: string } };
    last = body;
    if (body.job.status === 'completed' || body.job.status === 'failed' || body.job.status === 'error' || body.job.status === 'cancelled') {
      return body;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for job ${jobId}: ${JSON.stringify(last)}`);
}

test('runAccountScope omits scope header for signed-in mounted accounts without accountScope', async t => {
  const { api, vite } = await loadUi(t);
  const { runAccountScope } = await vite.ssrLoadModule('/src/store/workflowActions.ts') as {
    runAccountScope: (account: { signedIn: boolean; accountScope?: string } | null) => string | null;
  };

  assert.equal(runAccountScope({ signedIn: true }), null);
  assert.equal(runAccountScope({ signedIn: true, accountScope: 'scope-1' }), 'scope-1');
  assert.equal(runAccountScope({ signedIn: false }), 'local');
  assert.equal(runAccountScope({ signedIn: false, accountScope: 'scope-local' }), 'scope-local');
  assert.equal(runAccountScope(null), 'local');

  const scopes: (string | null)[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const job = { id: 'job-1', projectId: 'p', canvasId: 'c' };
    if (url.startsWith('/api/jobs/')) {
      return Response.json({ job: { ...job, status: 'completed' }, result: { canvas: {} } });
    }
    scopes.push(new Headers(init.headers).get('X-OpenTV-Account-Scope'));
    return Response.json({ jobId: job.id, job: { ...job, status: 'queued' } }, { status: 202 });
  });

  await api.runNode('p', 'c', 'n', undefined, 'r1', null, undefined, undefined, undefined, 'en-US', { action: 'fill', version: 'v1' });
  await api.runNode('p', 'c', 'n', undefined, 'r2');
  await api.runNode('p', 'c', 'n', undefined, 'r3', 'scope-1');
  await api.runWorkflow('p', 'c', { all: true }, 'r4', null);
  await api.runWorkflow('p', 'c', { all: true }, 'r5');
  assert.deepEqual(scopes, [null, 'local', 'scope-1', null, 'local']);
});

test('mounted media batch fill and recovery succeed without accountScope and stop on workspace switch', async t => {
  const { studio, state, createVideoNode } = await createQuotaFixture(t, { mediaBatches: true, videoQuota: 4 });
  const { store, executor, providers } = studio;
  const { url } = await studio.listen(0, '127.0.0.1');
  const { project, canvas } = await store.createProject({ name: 'Mounted Batch' });
  const node = createVideoNode('film', 'Clip', 'sunset wave', { batchCount: 2 });
  await store.updateCanvas(project.id, canvas.id, { nodes: [node] });

  // Prepare a partially completed 2-video batch: item 0 saved, item 1 failed.
  let seen = 0;
  state.faultHandler = () => (++seen === 2 ? { status: 422, body: { error: 'provider failed' } } : undefined);
  await assert.rejects(executor.runNode(project.id, canvas.id, node.id));
  state.faultHandler = undefined;
  assert.equal(state.requests.length, 2);
  const initialOrders = (await store.getProject(project.id)).videoOrders!;
  const firstOrder = initialOrders[0];
  assert.equal(firstOrder.status, 'saved');
  const firstAssetId = firstOrder.take.outputAssets?.[0]?.id;
  assert.ok(firstAssetId);

  const previewUrl = `${url}/api/projects/${project.id}/canvases/${canvas.id}/nodes/${node.id}/media-retry`;
  const runMediaUrl = `${url}/api/projects/${project.id}/canvases/${canvas.id}/nodes/${node.id}/run-media`;
  const latestCanvas = async () => await store.getCanvas(project.id, canvas.id);

  const previewRes = await fetch(previewUrl);
  assert.equal(previewRes.status, 200);
  const { retry } = await previewRes.json() as { retry: MediaRetry };
  assert.equal(retry.state, 'partial');
  assert.equal(retry.remaining, 1);

  // Sending 'local' while signed in reproduces HTTP 409 account_changed.
  const localReject = await fetch(runMediaUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-OpenTV-Account-Scope': 'local' },
    body: JSON.stringify({
      expectedRevision: (await latestCanvas()).revision,
      mediaChoice: { action: 'fill', version: retry.version },
    }),
  });
  assert.equal(localReject.status, 409);
  assert.equal(((await localReject.json()) as { code: string }).code, 'account_changed');
  assert.equal(state.requests.length, 2);

  // Omitting X-OpenTV-Account-Scope (when mounted adapter provides no accountScope)
  // fills only the missing output and preserves item 0's receipt and output asset.
  const fillRes = await fetch(runMediaUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      expectedRevision: (await latestCanvas()).revision,
      mediaChoice: { action: 'fill', version: retry.version },
    }),
  });
  assert.equal(fillRes.status, 202);
  const fillBody = await pollJob(url, ((await fillRes.json()) as { jobId: string }).jobId, project.id);
  assert.equal(fillBody.job.status, 'completed');
  assert.equal(state.requests.length, 3);
  const filledOrders = (await store.getProject(project.id)).videoOrders!;
  assert.equal(filledOrders[0].id, firstOrder.id);
  assert.equal(filledOrders[0].take.outputAssets?.[0]?.id, firstAssetId);
  assert.equal(filledOrders.at(-1)?.status, 'saved');

  // Switch workspace and confirm a stale fill action stops before submission.
  const node2 = createVideoNode('film-2', 'Clip 2', 'morning mist', { batchCount: 2 });
  const c2 = await latestCanvas();
  await store.updateCanvas(project.id, canvas.id, { nodes: [...c2.nodes, node2] });
  let seen2 = 0;
  state.faultHandler = () => (++seen2 === 2 ? { status: 422, body: { error: 'provider failed' } } : undefined);
  await assert.rejects(executor.runNode(project.id, canvas.id, node2.id));
  state.faultHandler = undefined;
  const stalePreviewRes = await fetch(`${url}/api/projects/${project.id}/canvases/${canvas.id}/nodes/${node2.id}/media-retry`);
  const staleRetry = ((await stalePreviewRes.json()) as { retry: MediaRetry }).retry;
  assert.equal(staleRetry.state, 'partial');
  const order2Id = (await store.getProject(project.id)).videoOrders!.at(-1)!.id;

  // Recover path: simulate a pending order with a taskId so recover does not submit new generation requests.
  const node3 = createVideoNode('film-3', 'Clip 3', 'calm harbor', { batchCount: 2 });
  const c3 = await latestCanvas();
  await store.updateCanvas(project.id, canvas.id, { nodes: [...c3.nodes, node3] });
  state.faultHandler = () => ({ status: 409, body: { code: 'request_state_unknown' } });
  await assert.rejects(executor.runNode(project.id, canvas.id, node3.id));
  state.faultHandler = undefined;
  const beforeRecoverCount = state.requests.length;
  const recPreviewRes = await fetch(`${url}/api/projects/${project.id}/canvases/${canvas.id}/nodes/${node3.id}/media-retry`);
  const recRetry = ((await recPreviewRes.json()) as { retry: MediaRetry }).retry;
  const recUrl = `${url}/api/projects/${project.id}/canvases/${canvas.id}/nodes/${node3.id}/run-media`;

  const recLocalReject = await fetch(recUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-OpenTV-Account-Scope': 'local' },
    body: JSON.stringify({
      expectedRevision: (await latestCanvas()).revision,
      mediaChoice: { action: 'recover', version: recRetry.version },
    }),
  });
  assert.equal(recLocalReject.status, 409);
  assert.equal(((await recLocalReject.json()) as { code: string }).code, 'account_changed');

  const recOk = await fetch(recUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      expectedRevision: (await latestCanvas()).revision,
      mediaChoice: { action: 'recover', version: recRetry.version },
    }),
  });
  assert.equal(recOk.status, 202);
  await pollJob(url, ((await recOk.json()) as { jobId: string }).jobId, project.id);
  // Replay uses the exact same idempotency key rather than creating a fresh generation order.
  assert.equal(state.requests.length, beforeRecoverCount + 1);
  assert.equal(state.requests.at(-1)?.key, state.requests.at(-2)?.key);

  // Now switch workspace before confirming node2's stale fill action.
  const beforeBlockedCount = state.requests.length;
  const otherAccount = t.mock.method(providers, 'getOpenDesignScopeOptions', async () => ({
    workspaceId: 'ws_other',
  }));
  const blockedRes = await fetch(`${url}/api/projects/${project.id}/canvases/${canvas.id}/nodes/${node2.id}/run-media`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      expectedRevision: (await latestCanvas()).revision,
      mediaChoice: { action: 'fill', version: staleRetry.version },
    }),
  });
  assert.equal(blockedRes.status, 202);
  const blockedBody = await pollJob(url, ((await blockedRes.json()) as { jobId: string }).jobId, project.id);
  otherAccount.mock.restore();
  assert.equal(blockedBody.job.status, 'error');
  assert.equal(blockedBody.result?.status, 409);
  assert.equal(blockedBody.result?.code, 'media_node_busy');
  assert.equal(state.requests.length, beforeBlockedCount);
  assert.equal((await store.getProject(project.id)).videoOrders!.some(o => o.id === order2Id), true);
});

for (const action of ['node', 'workflow'] as const) {
  test(`unscoped signed-in ${action} run stops before submission when account or workspace switches during saveActiveCanvas`, async t => {
    const { store, api } = await loadUi(t);
    const canvas = {
      ...canvasFixture('a', 'r0'),
      nodes: [{ id: 'shot', type: 'image' as const, position: { x: 0, y: 0 }, data: { prompt: 'Rain', status: 'error' as const, errorMessage: 'old' } }],
    };
    const submitted: string[] = [];
    const toasts: Array<{ message: string; level: string }> = [];
    let refreshed = 0;

    api.saveCanvas = async (_projectId: string, doc: typeof canvas) => ({ ...doc, revision: 'r1' });
    api.runNode = async () => {
      submitted.push('node');
      return {};
    };
    api.runWorkflow = async () => {
      submitted.push('workflow');
      return {};
    };

    const initialAccount = {
      signedIn: true,
      userId: 'user-1',
      workspaceId: 'ws-1',
      mode: 'opendesign' as const,
      connectorInstalled: false,
      checkedAt: '2026-01-01T00:00:00Z',
    };
    const { saveActiveCanvas, runNode, runWorkflow } = store.getState();
    store.setState({
      activeProjectId: 'p',
      activeCanvasId: 'a',
      locale: 'en-US',
      accountStatus: initialAccount,
      bootstrapped: true,
      providers: [{ id: 'opendesign-account', kind: 'opendesign-account', name: 'OpenDesign', configured: true, enabled: true }],
      models: [{
        id: 'opendesign:img',
        providerId: 'opendesign-account',
        providerKind: 'opendesign-account',
        name: 'Image',
        displayName: 'Image',
        modality: 'image',
        categories: [],
        costTier: 'standard',
        isDefault: true,
      }],
      modelsLoaded: true,
      modelsStatus: 'ready',
      modelWarnings: [],
      canvases: { 'p:a': canvas },
      refreshProjects: async () => {},
      refreshProjectAssets: async () => {},
      refreshAccount: async () => { refreshed += 1; },
      pushToast: (message: string, level = 'info') => { toasts.push({ message, level }); },
      saveActiveCanvas: async (immediate = false) => {
        await saveActiveCanvas(immediate);
        store.setState({
          accountStatus: { ...initialAccount, workspaceId: 'ws-2' },
        });
      },
    });

    if (action === 'node') {
      await runNode('shot');
    } else {
      await runWorkflow({ all: true });
    }

    assert.deepEqual(submitted, []);
    assert.equal(refreshed, 1);
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0].level, 'warning');
    assert.match(toasts[0].message, /account or workspace changed/i);
    assert.equal(store.getState().canvases['p:a'].nodes[0].data.status, 'error');
    assert.equal(store.getState().canvases['p:a'].nodes[0].data.errorMessage, 'old');
  });
}

test('unscoped signed-in node and workflow runs submit without scope header when account stays unchanged', async t => {
  const { store, api } = await loadUi(t);
  const canvas = {
    ...canvasFixture('a', 'r0'),
    nodes: [{ id: 'shot', type: 'image' as const, position: { x: 0, y: 0 }, data: { prompt: 'Rain' } }],
  };
  const scopes: Array<string | null | undefined> = [];

  api.saveCanvas = async (_projectId: string, doc: typeof canvas) => ({ ...doc, revision: 'r1' });
  api.runNode = async (_p: string, _c: string, _n: string, _o: unknown, _r: string, scope?: string | null) => {
    scopes.push(scope);
    return {};
  };
  api.runWorkflow = async (_p: string, _c: string, _s: unknown, _r: string, scope?: string | null) => {
    scopes.push(scope);
    return {};
  };

  store.setState({
    activeProjectId: 'p',
    activeCanvasId: 'a',
    locale: 'en-US',
    accountStatus: {
      signedIn: true,
      userId: 'user-1',
      workspaceId: 'ws-1',
      mode: 'opendesign' as const,
      connectorInstalled: false,
      checkedAt: '2026-01-01T00:00:00Z',
    },
    bootstrapped: true,
    providers: [{ id: 'opendesign-account', kind: 'opendesign-account', name: 'OpenDesign', configured: true, enabled: true }],
    models: [{
      id: 'opendesign:img',
      providerId: 'opendesign-account',
      providerKind: 'opendesign-account',
      name: 'Image',
      displayName: 'Image',
      modality: 'image',
      categories: [],
      costTier: 'standard',
      isDefault: true,
    }],
    modelsLoaded: true,
    modelsStatus: 'ready',
    modelWarnings: [],
    canvases: { 'p:a': canvas },
    refreshProjects: async () => {},
    refreshProjectAssets: async () => {},
    refreshAccount: async () => {},
    pushToast: () => {},
  });

  await store.getState().runNode('shot');
  await store.getState().runWorkflow({ all: true });
  assert.deepEqual(scopes, [null, null]);
});
