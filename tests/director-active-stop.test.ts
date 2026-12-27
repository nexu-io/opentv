import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { fundingFixture } from './director-funding-fixture.ts';

test('a scoped stop protects an active turn from a matching queue submission until the stop returns', { timeout: 15000 }, async t => {
  const { handle, upstream, url } = await fundingFixture(t);
  upstream.mode = 'funded';
  const runtime = handle.agentRuntime;
  const { project, canvas } = await handle.store.createProject({ name: 'Active stop' });
  const session = await runtime.createSession(project.id, { canvasId: canvas.id, modelId: 'opendesign:director' });
  const post = (route: string, requestId: string) => fetch(`${url}/api/projects/${project.id}/agent/sessions/${session.id}/${route}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(route === 'stop' ? { requestId } : { requestId, content: requestId }),
  });

  // Keep the turn active until the stop aborts the provider request.
  const started = Promise.withResolvers<void>();
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input).includes('/v1/chat/completions')) {
      assert.ok(init?.signal);
      started.resolve();
      if (!init.signal.aborted) await once(init.signal, 'abort');
      init.signal.throwIfAborted();
    }
    return originalFetch(input, init);
  });
  assert.equal((await post('turn', 'active')).status, 200);
  await started.promise;

  const rt = runtime as unknown as { getMutableSession: (p: string, s: string) => Promise<typeof session | null> };
  const read = rt.getMutableSession.bind(rt);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  t.mock.method(rt, 'getMutableSession', async (p: string, s: string) => {
    const snapshot = await read(p, s);
    entered.resolve();
    await release.promise;
    return snapshot;
  }, { times: 1 });
  const stopping = post('stop', 'active');
  await entered.promise;
  try {
    assert.equal((await post('queue', 'active')).status, 409);
    assert.equal((await post('queue', 'other')).status, 200);
  } finally {
    release.resolve();
    const response = await stopping;
    assert.equal(response.status, 200);
    assert.equal((await response.json() as { stopped: boolean }).stopped, true);
  }
  const queue = async () => (await runtime.getSession(project.id, session.id))?.queuedMessages?.map(q => q.requestId);
  assert.deepEqual(await queue(), ['other']);
  assert.equal((await post('queue', 'active')).status, 200);
  assert.deepEqual(await queue(), ['other', 'active']);
});
