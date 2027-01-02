import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import timers from 'node:timers/promises';
import { settleVideoOrder } from '../server/projects/video-order.ts';
import type { ProjectMetadata, VideoOrder } from '../shared/types.ts';
import { VALID_MP4_BUFFER } from './fixtures/media.ts';
import { baseUrl, setupFalProject } from './fixtures/fal-queue.ts';

async function startFalGateway(t: TestContext, options: { requestId?: (n: number) => string | undefined; redirect?: number } = {}) {
  const realTimeout = timers.setTimeout;
  t.mock.method(timers, 'setTimeout', (ms: number, value: unknown, opts: object) => realTimeout(ms === 2500 ? 0 : ms, value, opts));
  const seen = { posts: 0, redirects: 0, foreign: 0 };
  const state = { dropPolls: false, dropPollsOf: 0, elsewhere: '' };
  const foreign = http.createServer((_req, res) => { seen.foreign++; res.end('{}'); });
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url!, 'http://gateway');
    const json = (body: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'POST') {
      const n = ++seen.posts;
      const id = options.requestId ? options.requestId(n) : `req-${n}`;
      const task = `${origin()}/tasks/${n}`;
      return json({ ...(id === undefined ? {} : { request_id: id }), status_url: `${task}/state`, response_url: `${task}/result` });
    }
    if ((state.dropPolls || pathname === `/tasks/${state.dropPollsOf}/state`) && pathname.endsWith('/state')) return void res.destroy();
    if (!pathname.startsWith('/moved') && (options.redirect || state.elsewhere)) {
      seen.redirects++;
      res.writeHead(options.redirect ?? 302, { location: state.elsewhere || `/moved${pathname}` });
      return void res.end();
    }
    if (!pathname.endsWith('.mp4')) assert.equal(req.headers.authorization, 'Key fal-secret-key', 'the queue needs the key after a redirect too');
    if (pathname.endsWith('/state')) return json({ status: 'COMPLETED' });
    if (pathname.endsWith('/result')) return json({ video: { url: `${origin()}/clip.mp4` } });
    res.writeHead(200, { 'content-type': 'video/mp4' });
    res.end(VALID_MP4_BUFFER);
  });
  const origin = (of = server) => `http://127.0.0.1:${(of.address() as AddressInfo).port}`;
  for (const each of [server, foreign]) {
    await new Promise<void>(resolve => { each.listen(0, '127.0.0.1', resolve); });
    t.after(() => { each.closeAllConnections(); each.close(); });
  }
  return { url: origin(), foreignUrl: origin(foreign), seen, state };
}

for (const reopenFirst of [false, true]) {
  const when = reopenFirst ? 'after reopening' : 'at once';
  for (const [kind, requestId] of Object.entries({
    dotted: (n: number) => `video.v1.${n}`,
    '161-character': (n: number) => String(n).padStart(161, 'a'),
    missing: () => undefined,
  })) {
    test(`a Fal gateway order with a ${kind} request ID delivers both takes ${when}`, async t => {
      const gateway = await startFalGateway(t, { requestId });
      const { projectId, canvasId, nodeId, reopen } = await setupFalProject(t, 2);
      const first = await reopen('fal-secret-key', gateway.url);
      if (reopenFirst) {
        gateway.state.dropPolls = true;
        await assert.rejects(first.executor.runNode(projectId, canvasId, nodeId));
        assert.equal(gateway.seen.posts, 1);
        gateway.state.dropPolls = false;
      }
      const session = reopenFirst ? await reopen('fal-secret-key', gateway.url) : first;
      const { node } = await session.executor.runNode(projectId, canvasId, nodeId);
      assert.equal(node.data.outputAssets?.length, 2);
      assert.equal(gateway.seen.posts, 2, 'each take is paid for once');
      const orders = (await session.store.getProject(projectId)).videoOrders!;
      assert.equal(new Set(orders.map(order => order.taskId)).size, 2, 'each order keeps its own ID');
      assert.ok(orders.every(order => order.taskId && order.status === 'saved'));
    });
  }

  for (const redirect of [301, 302, 303, 307, 308]) {
    test(`a Fal gateway that answers HTTP ${redirect} within its origin delivers the take ${when}`, async t => {
      const gateway = await startFalGateway(t, { redirect });
      const { projectId, canvasId, nodeId, reopen } = await setupFalProject(t, 1);
      const first = await reopen('fal-secret-key', gateway.url);
      if (reopenFirst) {
        gateway.state.dropPolls = true;
        await assert.rejects(first.executor.runNode(projectId, canvasId, nodeId));
        gateway.state.dropPolls = false;
      }
      const session = reopenFirst ? await reopen('fal-secret-key', gateway.url) : first;
      const { node } = await session.executor.runNode(projectId, canvasId, nodeId);
      assert.equal(node.data.outputAssets?.length, 1);
      assert.equal(gateway.seen.redirects, 3, 'status, result and download were each redirected');
      assert.equal(gateway.seen.posts, 1);
    });
  }
}

for (const interrupted of [undefined, 2, 4]) {
  test(`a Fal gateway that reuses one request ID delivers all four takes (interrupted: ${interrupted})`, async t => {
    const gateway = await startFalGateway(t, { requestId: () => 'job' });
    const { projectId, canvasId, nodeId, reopen } = await setupFalProject(t, 4);
    let session = await reopen('fal-secret-key', gateway.url);
    if (interrupted) {
      gateway.state.dropPollsOf = interrupted;
      await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId));
      assert.equal(gateway.seen.posts, interrupted);
      gateway.state.dropPollsOf = 0;
      session = await reopen('fal-secret-key', gateway.url);
    }
    const { node } = await session.executor.runNode(projectId, canvasId, nodeId);
    assert.equal(node.data.takeHistory?.length, 4);
    assert.equal(gateway.seen.posts, 4, 'each take is paid for once');
    const orders = (await session.store.getProject(projectId)).videoOrders!;
    assert.equal(orders.length, 4);
    assert.ok(orders.every(order => order.taskId === 'job' && order.status === 'saved'));
    assert.equal(new Set(orders.map(order => order.fal?.statusUrl)).size, 4);
  });
}

test('one Fal task is never recorded for two orders', () => {
  const order = (id: string, task: string) => ({
    id, jobId: id, taskId: 'job', accountHash: 'account', canvasId: 'c', nodeId: 'n', status: 'pending',
    fal: { batchId: 'b', index: 1, total: 2, statusUrl: `${baseUrl}/${task}/status`, responseUrl: `${baseUrl}/${task}` },
  }) as unknown as VideoOrder;
  const project = { videoOrders: [order('one', 'task-1')] } as unknown as ProjectMetadata;
  assert.throws(() => settleVideoOrder(project, order('two', 'task-1'), 0, 'already recorded'), /already recorded/);
  settleVideoOrder(project, order('two', 'task-2'), 0, 'already recorded');
  assert.deepEqual(project.videoOrders!.map(o => o.id), ['one', 'two']);
});

test('recovering a Fal order never follows a redirect to another origin', async t => {
  const gateway = await startFalGateway(t);
  const { projectId, canvasId, nodeId, reopen } = await setupFalProject(t, 1);
  gateway.state.dropPolls = true;
  await assert.rejects((await reopen('fal-secret-key', gateway.url)).executor.runNode(projectId, canvasId, nodeId));
  gateway.state.dropPolls = false;
  gateway.state.elsewhere = `${gateway.foreignUrl}/tasks/1/state`;
  const reopened = await reopen('fal-secret-key', gateway.url);
  await assert.rejects(reopened.executor.runNode(projectId, canvasId, nodeId), /HTTP 302/);
  assert.equal(gateway.seen.foreign, 0);
  const [order] = (await reopened.store.getProject(projectId)).videoOrders!;
  assert.equal(order.resultUnavailable, undefined, 'the video can still be there');

  gateway.state.elsewhere = '';
  const { node } = await reopened.executor.runNode(projectId, canvasId, nodeId);
  assert.equal(node.data.outputAssets?.length, 1);
  assert.equal(gateway.seen.posts, 1);
});

test('a redirected Fal video submission is not sent on', async t => {
  let posts = 0;
  const gateway = http.createServer((req, res) => {
    posts++;
    res.writeHead(307, { location: '/again' + req.url });
    res.end();
  });
  await new Promise<void>(resolve => { gateway.listen(0, '127.0.0.1', resolve); });
  t.after(() => { gateway.closeAllConnections(); gateway.close(); });
  const { projectId, canvasId, nodeId, reopen } = await setupFalProject(t, 1);
  const session = await reopen('fal-secret-key', `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`);
  await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /HTTP 307/);
  assert.equal(posts, 1);
});
