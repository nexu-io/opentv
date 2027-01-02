import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { clientProject, ProjectStore } from '../server/projects/store.ts';
import { VideoPendingError, VideoRecoveryAccessError } from '../server/providers/errors.ts';
import { createWorkflowProviderAdapter } from '../server/providers/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { restoredVideoPatch } from '../server/workflows/video-output.ts';
import { makeValidPng, VALID_MP4_BUFFER } from './fixtures/media.ts';
import { createMockFalQueue, mediaBaseUrl, modelId, setupFalProject } from './fixtures/fal-queue.ts';

for (const batchCount of [1, 2, 4] as const) {
  test(`retrying an unchanged Fal batch of ${batchCount} after a lost first response never silently resubmits and requires confirmation`, async t => {
    const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, batchCount);
    const queue = createMockFalQueue(t, {
      onPost: (postNum) => (postNum === 1 ? 'drop' : undefined),
    });

    // First attempt drops after the Fal queue receives request #1.
    await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /fetch failed/);
    assert.equal(queue.posts.length, 1);

    // State persists across reopening and private fields are hidden from clients.
    const reopened = await reopen();
    const persisted = await reopened.store.getProject(projectId);
    assert.equal(persisted.videoOrders?.length, 1);
    const uncertainOrder = persisted.videoOrders![0];
    assert.equal(uncertainOrder.status, 'pending');
    assert.equal(uncertainOrder.taskId, '');
    assert.equal(uncertainOrder.waitTimedOut, 'needs_reconciliation');
    assert.deepEqual(uncertainOrder.fal, { batchId: uncertainOrder.fal!.batchId, index: 0, total: batchCount });

    const sanitized = JSON.stringify(clientProject(persisted));
    assert.equal(sanitized.includes('accountHash'), false);
    assert.equal(sanitized.includes('statusUrl'), false);
    assert.equal(sanitized.includes('responseUrl'), false);

    // Retrying the unchanged batch without confirmation never submits another generation.
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(
        reopened.executor.runNode(projectId, canvasId, nodeId),
        (err: unknown) =>
          err instanceof VideoPendingError &&
          err.timedOut === 'needs_reconciliation' &&
          err.inputsChanged === true &&
          err.orderId === uncertainOrder.id,
      );
    }
    assert.equal(queue.posts.length, 1, 'retrying without confirmation must keep total submissions at 1');

    // Guarded runs cannot silently replace an uncertain submission even if an order ID is passed.
    await assert.rejects(
      reopened.executor.runNode(projectId, canvasId, nodeId, {
        guarded: true,
        confirmedVideoOrderId: uncertainOrder.id,
      }),
      VideoPendingError,
    );
    assert.equal(queue.posts.length, 1);

    // Explicit confirmation supersedes the uncertain order and completes the full batch.
    const confirmed = await reopened.executor.runNode(projectId, canvasId, nodeId, {
      confirmedVideoOrderId: uncertainOrder.id,
    });
    assert.equal(confirmed.job.status, 'completed');
    assert.equal(confirmed.node.data.outputAssets?.length, batchCount);
    assert.equal(confirmed.node.data.takeHistory?.length, batchCount);
    assert.equal(queue.posts.length, 1 + batchCount);

    const afterConfirm = await (await reopen()).store.getProject(projectId);
    assert.equal(afterConfirm.videoOrders?.find(o => o.id === uncertainOrder.id)?.supersededBy, confirmed.job.id);
    assert.equal(afterConfirm.videoOrders?.filter(o => o.status === 'saved').length, batchCount);

    // Replaying the same confirmation is rejected without submitting again.
    await assert.rejects(
      reopened.executor.runNode(projectId, canvasId, nodeId, { confirmedVideoOrderId: uncertainOrder.id }),
      /Video order changed/,
    );
    assert.equal(queue.posts.length, 1 + batchCount);
  });
}

for (const batchCount of [2, 4] as const) {
  test(`mid-batch lost response (${batchCount} videos) preserves completed takes, blocks silent retry, and generates only missing videos on confirmation`, async t => {
    const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, batchCount);
    const queue = createMockFalQueue(t, {
      // Video 0 succeeds; video 1 response drops after queue receives POST #2.
      onPost: (postNum) => (postNum === 2 ? 'drop' : undefined),
    });

    await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /fetch failed/);
    assert.equal(queue.posts.length, 2);

    // Reopen and verify completed take 0 is still available on the node.
    const reopened = await reopen();
    const reopenedCanvas = await reopened.store.getCanvas(projectId, canvasId);
    const reopenedNode = reopenedCanvas.nodes.find(n => n.id === nodeId)!;
    assert.equal(reopenedNode.data.takeHistory?.length, 1);
    assert.equal(reopenedNode.data.outputAssets?.length, 1);
    const firstAssetId = reopenedNode.data.outputAssets![0].id;

    const persisted = await reopened.store.getProject(projectId);
    const savedOrders = persisted.videoOrders!.filter(o => o.status === 'saved');
    const pendingOrders = persisted.videoOrders!.filter(o => o.status === 'pending');
    assert.equal(savedOrders.length, 1);
    assert.equal(savedOrders[0].fal?.index, 0);
    assert.equal(pendingOrders.length, 1);
    assert.equal(pendingOrders[0].fal?.index, 1);
    assert.equal(pendingOrders[0].taskId, '');
    assert.equal(pendingOrders[0].waitTimedOut, 'needs_reconciliation');

    // Retrying without confirmation blocks and leaves completed take 0 intact.
    await assert.rejects(
      reopened.executor.runNode(projectId, canvasId, nodeId),
      (err: unknown) => err instanceof VideoPendingError && err.orderId === pendingOrders[0].id,
    );
    assert.equal(queue.posts.length, 2);
    const afterBlockedCanvas = await reopened.store.getCanvas(projectId, canvasId);
    assert.equal(afterBlockedCanvas.nodes.find(n => n.id === nodeId)?.data.outputAssets?.[0].id, firstAssetId);

    // Confirmed replacement skips already-completed video 0 and generates only items 1..N-1.
    const completed = await reopened.executor.runNode(projectId, canvasId, nodeId, {
      confirmedVideoOrderId: pendingOrders[0].id,
    });
    assert.equal(completed.job.status, 'completed');
    assert.equal(completed.node.data.outputAssets?.length, batchCount);
    assert.equal(completed.node.data.outputAssets?.[0].id, firstAssetId, 'completed take 0 must be preserved');
    assert.equal(completed.node.data.takeHistory?.length, batchCount);
    // Total POSTs: 1 (completed v0) + 1 (dropped v1) + (batchCount - 1) (confirmed v1 + remaining missing videos).
    assert.equal(queue.posts.length, 2 + (batchCount - 1));
  });
}

for (const batchCount of [2, 4] as const) {
  test(`retrying an unchanged Fal batch of ${batchCount} recovers an accepted submission and generates only genuinely missing videos`, async t => {
    const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, batchCount);
    let dropFirstStatus = true;
    const queue = createMockFalQueue(t, {
      onStatus: (record) => {
        if (record.requestId === 'fal-req-1' && dropFirstStatus) {
          dropFirstStatus = false;
          return 'drop';
        }
        return undefined;
      },
    });

    // POST #1 succeeds with request_id fal-req-1, then polling fails.
    await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /fetch failed/);
    assert.equal(queue.posts.length, 1);

    // Reopen while fal-req-1 is still IN_PROGRESS: retry checks status and submits nothing.
    const reopened = await reopen();
    queue.records.get('fal-req-1')!.status = 'IN_PROGRESS';
    await assert.rejects(
      reopened.executor.runNode(projectId, canvasId, nodeId),
      (err: unknown) => err instanceof VideoPendingError && err.taskId === 'fal-req-1',
    );
    assert.equal(queue.posts.length, 1);

    // Once fal-req-1 completes, retry recovers it without resubmitting and generates missing items 1..N-1.
    queue.records.get('fal-req-1')!.status = 'COMPLETED';
    const finished = await reopened.executor.runNode(projectId, canvasId, nodeId);
    assert.equal(finished.job.status, 'completed');
    assert.equal(finished.node.data.outputAssets?.length, batchCount);
    assert.equal(finished.node.data.takeHistory?.length, batchCount);
    assert.equal(queue.posts.length, batchCount, 'recovered item 0 must never be resubmitted');

    // A subsequent run on the now-completed batch starts a normal fresh batch.
    const freshRun = await reopened.executor.runNode(projectId, canvasId, nodeId);
    assert.equal(freshRun.job.status, 'completed');
    assert.equal(queue.posts.length, batchCount * 2);
  });
}

test('direct recoverVideoOrder recovers item 0 without starting new POSTs, and subsequent retry generates only missing item 1', async t => {
  const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 2);
  let dropDownloadOnce = true;
  const queue = createMockFalQueue(t, {
    onDownload: (url) => {
      if (url.endsWith('/clip-1.mp4') && dropDownloadOnce) {
        dropDownloadOnce = false;
        return 'drop';
      }
      return undefined;
    },
  });

  // POST #1 succeeds and completes on Fal, then video download drops after status=succeeded is persisted.
  await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /fetch failed/);
  assert.equal(queue.posts.length, 1);

  const reopened = await reopen();
  const order0 = (await reopened.store.getProject(projectId)).videoOrders![0];
  assert.equal(order0.status, 'succeeded');
  assert.equal(order0.taskId, 'fal-req-1');

  const statusCallsBefore = queue.calls.filter(c => c.endsWith('/status')).length;
  const recovered = await reopened.executor.recoverVideoOrder(projectId, order0.id);
  assert.equal(recovered.status, 'saved');
  assert.equal(queue.posts.length, 1, 'direct recovery must not submit new items');
  assert.equal(queue.calls.filter(c => c.endsWith('/status')).length, statusCallsBefore, 'succeeded order skips redundant status poll');

  // Retrying the unchanged 2-video batch now generates only missing item 1 and keeps take 0.
  const finished = await reopened.executor.runNode(projectId, canvasId, nodeId);
  assert.equal(finished.job.status, 'completed');
  assert.equal(finished.node.data.outputAssets?.length, 2);
  assert.equal(queue.posts.length, 2);
});

test('explicit HTTP 400 refusal does not block retry and does not supersede a prior uncertain order', async t => {
  const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 2);
  const queue = createMockFalQueue(t, {
    onPost: (postNum) => {
      if (postNum === 1) return 'drop';
      if (postNum === 2) return new Response('invalid input', { status: 400 });
      return undefined;
    },
  });

  // Attempt 1: uncertain submission.
  await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /fetch failed/);
  const reopened = await reopen();
  const uncertain = (await reopened.store.getProject(projectId)).videoOrders![0];

  // Confirmed replacement gets an explicit HTTP 400 rejection: original uncertain order stays un-superseded!
  await assert.rejects(
    reopened.executor.runNode(projectId, canvasId, nodeId, { confirmedVideoOrderId: uncertain.id }),
    /fal submit HTTP 400/,
  );
  assert.equal(queue.posts.length, 2);

  // Retrying without confirmation is STILL blocked by the original uncertain order.
  await assert.rejects(
    reopened.executor.runNode(projectId, canvasId, nodeId),
    (err: unknown) => err instanceof VideoPendingError && err.orderId === uncertain.id,
  );
  assert.equal(queue.posts.length, 2);

  // Re-confirming the original uncertain order succeeds and completes both videos.
  const done = await reopened.executor.runNode(projectId, canvasId, nodeId, { confirmedVideoOrderId: uncertain.id });
  assert.equal(done.job.status, 'completed');
  assert.equal(done.node.data.outputAssets?.length, 2);
  assert.equal(queue.posts.length, 4);
});

test('Fal recovery enforces channel ownership and rejects changed credentials without sending them to the old order URL', async t => {
  const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 2, 'key-one');
  let dropPoll = true;
  const queue = createMockFalQueue(t, {
    onStatus: () => (dropPoll ? (dropPoll = false, 'drop') : undefined),
  });

  await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /fetch failed/);
  const order0 = (await session.store.getProject(projectId)).videoOrders![0];
  assert.equal(order0.taskId, 'fal-req-1');

  const callsBefore = queue.calls.length;
  const wrongKeySession = await reopen('key-two');
  await assert.rejects(
    wrongKeySession.executor.recoverVideoOrder(projectId, order0.id),
    VideoRecoveryAccessError,
  );
  assert.equal(queue.calls.length, callsBefore, 'mismatched credentials must never contact Fal');
});

test('image-to-video 2-video Fal batch interrupted on first status poll finishes both takes with 2 POSTs and no false input_image_rejected', async t => {
  const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 2);
  const frameAsset = await session.store.saveAssetBuffer(projectId, {
    filename: 'first-frame.png',
    buffer: makeValidPng(64, 64),
    kind: 'image',
    category: 'image',
    mimeType: 'image/png',
  });
  await session.store.addNode(projectId, canvasId, {
    id: 'img-frame',
    type: 'image',
    data: { label: 'Frame', status: 'completed', outputAssets: [frameAsset] },
  });
  await session.store.connectNodes(projectId, canvasId, {
    source: 'img-frame',
    target: nodeId,
    targetHandle: 'first_frame',
  });
  await session.store.updateNode(projectId, canvasId, nodeId, {
    data: { mode: 'image-to-video' },
  });

  let dropFirstPoll = true;
  const queue = createMockFalQueue(t, {
    onStatus: (record) => {
      if (record.requestId === 'fal-req-1' && dropFirstPoll) {
        dropFirstPoll = false;
        return 'drop';
      }
      return undefined;
    },
  });

  // Interrupt first status poll of take 1.
  await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /fetch failed/);
  assert.equal(queue.posts.length, 1);

  // Reopen and retry with the exact same unchanged image: recovers take 1 and finishes take 2 with no false rejection.
  const reopened = await reopen();
  const completed = await reopened.executor.runNode(projectId, canvasId, nodeId);
  assert.equal(completed.job.status, 'completed');
  assert.equal(queue.posts.length, 2, 'must finish with exactly 2 submissions (recover take 1 + generate take 2)');
  assert.equal(completed.node.data.outputAssets?.length, 2);
  assert.equal(completed.node.data.takeHistory?.length, 2);
  assert.equal(completed.node.data.rejectedImage, undefined, 'must not save a false input_image_rejected on the node');
  assert.equal(completed.node.data.errorCode, undefined);
});

for (const interruptRequest of [1, 2] as const) {
  test(`multi-output Fal batch (2 URLs per POST) preserves all 4 assets when request ${interruptRequest} is interrupted and recovered`, async t => {
    const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 2);
    let dropOnce = true;
    const queue = createMockFalQueue(t, {
      onPost: (postNum, record) => {
        record.videoUrls = [
          `${mediaBaseUrl}/clip-${postNum}-a.mp4`,
          `${mediaBaseUrl}/clip-${postNum}-b.mp4`,
        ];
        return undefined;
      },
      onStatus: (record) => {
        if (record.requestId === `fal-req-${interruptRequest}` && dropOnce) {
          dropOnce = false;
          return 'drop';
        }
        return undefined;
      },
    });

    await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /fetch failed/);
    assert.equal(queue.posts.length, interruptRequest);

    const reopened = await reopen();
    const completed = await reopened.executor.runNode(projectId, canvasId, nodeId);
    assert.equal(completed.job.status, 'completed');
    assert.equal(queue.posts.length, 2, 'both requests must run exactly once across recovery');
    assert.equal(completed.node.data.outputAssets?.length, 4, 'all 4 returned videos must be selected on the node');
    assert.equal(new Set(completed.node.data.outputAssets!.map(a => a.id)).size, 4, 'all 4 assets must be distinct');
  });
}

test('older uncertain Fal order reconciles cleanly via durable fal.replaces even if superseding write fails with storage error', async t => {
  const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 2);
  const queue = createMockFalQueue(t, {
    onPost: (postNum) => (postNum <= 2 ? 'drop' : undefined),
  });

  // 1. Original submission loses its response -> O1 pending with taskId=''.
  await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /fetch failed/);
  const o1 = (await session.store.getProject(projectId)).videoOrders![0];
  assert.equal(o1.status, 'pending');
  assert.equal(o1.taskId, '');

  // 2. Confirm replacement -> O2 loses its response too AND marking O1 superseded fails with EIO!
  const reopened1 = await reopen();
  const origAddCost = reopened1.store.addProjectCost.bind(reopened1.store);
  t.mock.method(reopened1.store, 'addProjectCost', async (pid: string, delta: number, order?: Parameters<ProjectStore['addProjectCost']>[2]) => {
    if (order?.id === o1.id && order.supersededBy) {
      throw Object.assign(new Error('simulated disk EIO'), { code: 'EIO' });
    }
    return origAddCost(pid, delta, order);
  });
  await assert.rejects(
    reopened1.executor.runNode(projectId, canvasId, nodeId, { confirmedVideoOrderId: o1.id }),
    /fetch failed/,
  );

  // O1 still lacks supersededBy on disk, while O2 durably carries fal.replaces === o1.id.
  const reopened2 = await reopen();
  const ordersMid = (await reopened2.store.getProject(projectId)).videoOrders!;
  assert.equal(ordersMid.find(o => o.id === o1.id)?.supersededBy, undefined);
  const o2 = ordersMid.find(o => o.id !== o1.id)!;
  assert.equal(o2.fal?.replaces, o1.id);

  // 3. Confirming latest order O2 completes both videos AND atomically reconciles both O2 and O1.
  const finished = await reopened2.executor.runNode(projectId, canvasId, nodeId, { confirmedVideoOrderId: o2.id });
  assert.equal(finished.job.status, 'completed');
  assert.equal(finished.node.data.outputAssets?.length, 2);
  assert.equal(queue.posts.length, 4);

  // 4. Reopen and verify O1 & O2 are superseded and the next ordinary run is NOT blocked.
  const reopened3 = await reopen();
  const ordersAfter = (await reopened3.store.getProject(projectId)).videoOrders!;
  assert.ok(ordersAfter.find(o => o.id === o1.id)?.supersededBy, 'ancestor O1 must be reconciled as superseded');
  assert.ok(ordersAfter.find(o => o.id === o2.id)?.supersededBy, 'direct predecessor O2 must be reconciled as superseded');

  const ordinaryNext = await reopened3.executor.runNode(projectId, canvasId, nodeId);
  assert.equal(ordinaryNext.job.status, 'completed');
  assert.equal(ordinaryNext.node.data.outputAssets?.length, 2);
  assert.equal(queue.posts.length, 6);
});

test('recovered Fal task reporting COMPLETED with error fails cleanly instead of silently submitting new paid items', async t => {
  const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 2);
  let dropPoll = true;
  const queue = createMockFalQueue(t, {
    onStatus: (record) => {
      if (record.requestId === 'fal-req-1' && dropPoll) {
        dropPoll = false;
        return 'drop';
      }
      return undefined;
    },
  });

  await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /fetch failed/);
  assert.equal(queue.posts.length, 1);

  // Remote Fal task subsequently reports COMPLETED with an error.
  queue.records.get('fal-req-1')!.error = 'upstream safety failure';
  const reopened = await reopen();
  await assert.rejects(
    reopened.executor.runNode(projectId, canvasId, nodeId),
    /fal-req-1|failed/i,
  );
  assert.equal(queue.posts.length, 1, 'failed recovered Fal task must NEVER submit new paid items');
  const persisted = (await reopened.store.getProject(projectId)).videoOrders!;
  assert.equal(persisted[0].status, 'failed');
});

test('continuing a recovered Fal batch preserves the adaptation continuity prompt on remaining items', async t => {
  const { session, reopen } = await setupFalProject(t, 2);
  const { project, canvas } = await session.store.createProject({
    name: 'Fal Adaptation Continuity',
    tags: ['adaptation'],
    adaptationMeta: { sourceAnalysisId: 'src', sourceTitle: 'title', runId: 'r1' },
  });
  const projectId = project.id;
  const canvasId = canvas.id;
  const priorClip = await session.store.saveAssetBuffer(projectId, {
    filename: 'prior.mp4',
    buffer: VALID_MP4_BUFFER,
    kind: 'video',
    category: 'video',
    mimeType: 'video/mp4',
  });
  const shot1Id = 'adapt-shot-1-vid';
  const shot2Id = 'adapt-shot-2-vid';
  const odModel = 'opendesign:studio-video-v1';
  await session.store.updateCanvas(projectId, canvasId, {
    nodes: [
      {
        id: 'adapt-script',
        type: 'script',
        position: { x: 0, y: 0 },
        data: {
          nodeType: 'script',
          label: 'script',
          status: 'completed',
          scriptShots: [
            { id: 's1', index: 1, title: 'Shot 1', scene: 'room', sceneId: 'room', characters: ['hero'], handoff: 'reset', durationSec: 5, visualPrompt: 'v1', motionPrompt: 'm1', videoNodeId: shot1Id },
            { id: 's2', index: 2, title: 'Shot 2', scene: 'room', sceneId: 'room', characters: ['hero'], handoff: 'continue', durationSec: 5, visualPrompt: 'v2', motionPrompt: 'm2', videoNodeId: shot2Id },
          ],
        },
      },
      {
        id: shot1Id,
        type: 'video',
        position: { x: 100, y: 0 },
        data: {
          nodeType: 'video',
          label: 'Shot 1',
          status: 'completed',
          model: odModel,
          mode: 'text-to-video',
          outputAssets: [priorClip],
          adaptContinuity: { assetId: priorClip.id, status: 'observed', ending: 'hero holds lantern up' },
        },
      },
      {
        id: shot2Id,
        type: 'video',
        position: { x: 200, y: 0 },
        data: {
          nodeType: 'video',
          label: 'Shot 2',
          status: 'idle',
          model: odModel,
          prompt: 'camera pans right',
          mode: 'text-to-video',
          batchCount: 2,
        },
      },
      {
        id: 'adapt-editor',
        type: 'editor',
        position: { x: 400, y: 0 },
        data: {
          nodeType: 'editor',
          label: 'Editor',
          status: 'idle',
          adaptProduction: {
            imageModel: '',
            videoModel: odModel,
            audioModel: '',
            audioSyncMode: 'native',
            burnSubtitles: false,
            directVideo: true,
            autoFilmReview: true,
            autoRetake: false,
          },
        },
      },
    ],
    edges: [
      { id: 'e1', source: shot1Id, target: 'adapt-editor' },
      { id: 'e2', source: shot2Id, target: 'adapt-editor' },
    ],
  });

  let dropPoll = true;
  const queue = createMockFalQueue(t, {
    onStatus: (record) => (record.requestId === 'fal-req-1' && dropPoll ? (dropPoll = false, 'drop') : undefined),
  });
  const makeExecutorWithReviewer = async () => {
    const s = await reopen();
    const adapter = createWorkflowProviderAdapter(s.service);
    adapter.reviewVideo = async () => 'ok';
    const exec = new WorkflowExecutor(s.store, adapter);
    t.after(() => exec.close());
    return exec;
  };

  const exec1 = await makeExecutorWithReviewer();
  await assert.rejects(exec1.runNode(projectId, canvasId, shot2Id), /fetch failed/);
  assert.equal(queue.posts.length, 1);
  const firstPrompt = String(queue.posts[0].body?.prompt ?? '');
  assert.match(firstPrompt, /hero holds lantern up/);

  const exec2 = await makeExecutorWithReviewer();
  const done = await exec2.runNode(projectId, canvasId, shot2Id);
  assert.equal(done.job.status, 'completed');
  assert.equal(queue.posts.length, 2, 'must resume existing batch instead of starting over');
  assert.equal(queue.posts[1].body?.prompt, firstPrompt, 'take 2 must keep the exact continuity prompt');
  assert.equal(done.node.data.outputAssets?.length, 2);
});

test('guarded retry with stable idempotencyKey resumes a partial Fal batch until all items are delivered, then blocks replay', async t => {
  const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 2);
  let dropPoll = true;
  const queue = createMockFalQueue(t, {
    onStatus: (record) => (record.requestId === 'fal-req-1' && dropPoll ? (dropPoll = false, 'drop') : undefined),
  });

  const guardedOpts = { guarded: true, idempotencyKey: 'fal-guarded-batch-key' };
  await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId, guardedOpts), /fetch failed/);
  assert.equal(queue.posts.length, 1);

  // Guarded retry with the same idempotencyKey recovers item 0 and finishes item 1 instead of failing with "already completed".
  const reopened = await reopen();
  const completed = await reopened.executor.runNode(projectId, canvasId, nodeId, guardedOpts);
  assert.equal(completed.job.status, 'completed');
  assert.equal(completed.node.data.outputAssets?.length, 2);
  assert.equal(queue.posts.length, 2);

  // Once all items are delivered, replaying with the same idempotencyKey is blocked.
  await assert.rejects(
    reopened.executor.runNode(projectId, canvasId, nodeId, guardedOpts),
    /already completed/i,
  );
  assert.equal(queue.posts.length, 2);
});

test('restoredVideoPatch restores resolution for upscale protocols while preserving draft spec for fal-video', () => {
  const baseData = { label: 'Shot', nodeType: 'video' as const, status: 'idle' as const, durationSec: 5, resolution: '720p' };
  const baseTake = { id: 't1', createdAt: '2026-01-01T00:00:00Z', modelId: 'm', prompt: 'p', durationSec: 8, resolution: '1080p' };
  const asset = { id: 'a1', kind: 'video' as const, relativePath: 'assets/videos/a1.mp4', name: 'a1.mp4', createdAt: '' };

  const upscalePatch = restoredVideoPatch(
    baseData,
    {
      id: 'o-up', taskId: 't-up', canvasId: 'c1', nodeId: 'n1', accountHash: 'h', status: 'succeeded',
      compatible: { providerId: 'runway', protocol: 'runway-video-upscale' },
      take: baseTake,
    },
    [asset],
    undefined,
    { historyOnly: false },
  );
  assert.equal(upscalePatch.durationSec, undefined, 'upscale still preserves draft durationSec');
  assert.equal(upscalePatch.resolution, '1080p', 'upscale must still restore resolution');

  const falPatch = restoredVideoPatch(
    baseData,
    {
      id: 'o-fal', taskId: 't-fal', canvasId: 'c1', nodeId: 'n1', accountHash: 'h', status: 'succeeded',
      compatible: { providerId: 'fal', protocol: 'fal-video' },
      take: baseTake,
    },
    [asset],
    undefined,
    { historyOnly: false },
  );
  assert.equal(falPatch.durationSec, undefined, 'fal-video preserves draft durationSec');
  assert.equal(falPatch.resolution, undefined, 'fal-video preserves draft resolution');
});

for (const batchCount of [2, 3, 4] as const) {
  test(`guarded Fal batch of ${batchCount} recovered under another idempotencyKey blocks replaying the original key`, async t => {
    const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, batchCount);
    let dropPoll = true;
    const queue = createMockFalQueue(t, {
      onStatus: (record) => (record.requestId === 'fal-req-1' && dropPoll ? (dropPoll = false, 'drop') : undefined),
    });

    await assert.rejects(
      session.executor.runNode(projectId, canvasId, nodeId, { guarded: true, idempotencyKey: `fal-key-a-${batchCount}` }),
      /fetch failed/,
    );
    assert.equal(queue.posts.length, 1);

    const reopened = await reopen();
    const completed = await reopened.executor.runNode(projectId, canvasId, nodeId, {
      guarded: true,
      idempotencyKey: `fal-key-b-${batchCount}`,
    });
    assert.equal(completed.job.status, 'completed');
    assert.equal(completed.node.data.outputAssets?.length, batchCount);
    assert.equal(queue.posts.length, batchCount);

    await assert.rejects(
      reopened.executor.runNode(projectId, canvasId, nodeId, { guarded: true, idempotencyKey: `fal-key-a-${batchCount}` }),
      /already completed/i,
    );
    assert.equal(queue.posts.length, batchCount, 'replaying key A after key B finished must issue 0 extra POSTs');
  });

  test(`editing prompt after interrupting penultimate item of guarded Fal batch (${batchCount}) preserves recovered take and blocks replaying original key`, async t => {
    const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, batchCount);
    const penultimateReq = `fal-req-${batchCount - 1}`;
    let dropPoll = true;
    const queue = createMockFalQueue(t, {
      onStatus: (record) => (record.requestId === penultimateReq && dropPoll ? (dropPoll = false, 'drop') : undefined),
    });

    const keyA = { guarded: true, idempotencyKey: `fal-edit-key-a-${batchCount}` };
    await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId, keyA), /fetch failed/);
    assert.equal(queue.posts.length, batchCount - 1);

    const reopened = await reopen();
    await reopened.store.updateNode(projectId, canvasId, nodeId, { data: { prompt: 'edited sunny desert highway' } });

    const recovered = await reopened.executor.runNode(projectId, canvasId, nodeId, keyA);
    assert.equal(recovered.job.status, 'completed');
    assert.equal(queue.posts.length, batchCount - 1, 'edited prompt must not auto-continue or start a new batch');
    assert.equal(recovered.node.data.takeHistory?.length, batchCount - 1);

    await assert.rejects(reopened.executor.runNode(projectId, canvasId, nodeId, keyA), /already completed/i);
    assert.equal(queue.posts.length, batchCount - 1, 'retrying original key after prompt edit must issue 0 extra POSTs');

    const fresh = await reopened.executor.runNode(projectId, canvasId, nodeId, {
      guarded: true,
      idempotencyKey: `fal-edit-key-b-${batchCount}`,
    });
    assert.equal(fresh.job.status, 'completed');
    assert.equal(fresh.node.data.outputAssets?.length, batchCount);
  });
}

for (const failureMode of ['http-422', 'http-410', 'empty-output', 'blank-url', 'expired-download'] as const) {
  test(`unavailable Fal result (${failureMode}) after COMPLETED retains replay protection and allows confirmed replacement after reopening`, async t => {
    const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 1);
    const queue = createMockFalQueue(t, {
      onResult: (record) => {
        if (record.requestId !== 'fal-req-1') return undefined;
        if (failureMode === 'http-422') return new Response('unprocessable', { status: 422 });
        if (failureMode === 'http-410') return new Response('gone', { status: 410 });
        if (failureMode === 'empty-output') return Response.json({ videos: [] });
        if (failureMode === 'blank-url') return Response.json({ videos: [{ url: '' }, { url: ' \n' }] });
        return undefined;
      },
      onDownload: (url) => (failureMode === 'expired-download' && url.includes('clip-1')
        ? new Response('expired', { status: 410 }) : undefined),
    });

    const op = { guarded: true, idempotencyKey: `fal-unavail-${failureMode}` };
    await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId, op));
    assert.equal(queue.posts.length, 1);

    const reopened = await reopen();
    const firstOrder = (await reopened.store.getProject(projectId)).videoOrders![0];
    assert.equal(firstOrder.status, 'succeeded');

    // Retrying with original key or without confirmation must never submit a second paid video.
    await assert.rejects(reopened.executor.runNode(projectId, canvasId, nodeId, op));
    await assert.rejects(reopened.executor.runNode(projectId, canvasId, nodeId));
    assert.equal(queue.posts.length, 1, 'retrying unavailable completed result without confirmation must stay at 1 POST');

    // Explicit confirmed replacement succeeds (with changed settings) and blocks replaying old key.
    await reopened.store.updateNode(projectId, canvasId, nodeId, { data: { durationSec: 10, aspectRatio: '16:9' } });
    const replaced = await reopened.executor.runNode(projectId, canvasId, nodeId, {
      confirmedVideoOrderId: firstOrder.id,
    });
    assert.equal(replaced.job.status, 'completed');
    assert.equal(replaced.node.data.outputAssets?.length, 1);
    assert.equal(queue.posts.length, 2);

    await assert.rejects(reopened.executor.runNode(projectId, canvasId, nodeId, op), /already completed/i);
    assert.equal(queue.posts.length, 2, 'replaying old key after confirmed replacement must issue 0 extra POSTs');
  });
}

test('temporary HTTP 503 on Fal result fetch stays recoverable without submitting another paid video', async t => {
  const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 1);
  let failOnce = true;
  const queue = createMockFalQueue(t, {
    onResult: (record) => (record.requestId === 'fal-req-1' && failOnce
      ? (failOnce = false, new Response('service unavailable', { status: 503 })) : undefined),
  });

  await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /503/);
  assert.equal(queue.posts.length, 1);

  const reopened = await reopen();
  assert.equal((await reopened.store.getProject(projectId)).videoOrders![0].status, 'succeeded');

  const recovered = await reopened.executor.runNode(projectId, canvasId, nodeId);
  assert.equal(recovered.job.status, 'completed');
  assert.equal(recovered.node.data.outputAssets?.length, 1);
  assert.equal(queue.posts.length, 1, 'HTTP 503 recovery must reuse completed order with 0 extra POSTs');
});

test('EIO while writing saved status on intermediate take settles from local canvas assets even if remote returns HTTP 410', async t => {
  const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 2);
  let expireFirst = false;
  const queue = createMockFalQueue(t, {
    onStatus: (record) => (expireFirst && record.requestId === 'fal-req-1' ? new Response('gone', { status: 410 }) : undefined),
    onResult: (record) => (expireFirst && record.requestId === 'fal-req-1' ? new Response('gone', { status: 410 }) : undefined),
  });

  const realAddCost = session.store.addProjectCost.bind(session.store);
  let failSavedOnce = true;
  t.mock.method(session.store, 'addProjectCost', async (pid: string, delta: number, order?: { status?: string; fal?: { index: number } }) => {
    if (failSavedOnce && order?.status === 'saved' && order.fal?.index === 0) {
      failSavedOnce = false;
      throw Object.assign(new Error('simulated EIO on saved status'), { code: 'EIO' });
    }
    return realAddCost(pid, delta, order as never);
  });

  await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /simulated EIO/);
  assert.equal(queue.posts.length, 1);
  expireFirst = true;

  const reopened = await reopen();
  const callsBefore = queue.calls.length;
  const completed = await reopened.executor.runNode(projectId, canvasId, nodeId);
  assert.equal(completed.job.status, 'completed');
  assert.equal(completed.node.data.outputAssets?.length, 2);
  assert.equal(queue.posts.length, 2, 'must resume only missing item 1');
  assert.equal(queue.calls.slice(callsBefore).some(c => c.includes('fal-req-1')), false, 'must not fetch expired remote item 0');
});

test('EIO while writing saved status on final take of 4-video batch settles all 4 local assets even if remote returns HTTP 410', async t => {
  const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 4);
  let expireAll = false;
  const queue = createMockFalQueue(t, {
    onStatus: () => (expireAll ? new Response('gone', { status: 410 }) : undefined),
    onResult: () => (expireAll ? new Response('gone', { status: 410 }) : undefined),
  });

  const realAddCost = session.store.addProjectCost.bind(session.store);
  let failFinalSaved = true;
  t.mock.method(session.store, 'addProjectCost', async (pid: string, delta: number, order?: { status?: string; fal?: { index: number } }) => {
    if (failFinalSaved && order?.status === 'saved' && order.fal?.index === 3) {
      failFinalSaved = false;
      throw Object.assign(new Error('simulated EIO on final saved status'), { code: 'EIO' });
    }
    return realAddCost(pid, delta, order as never);
  });

  await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /simulated EIO/);
  assert.equal(queue.posts.length, 4);
  expireAll = true;

  const reopened = await reopen();
  const callsBefore = queue.calls.length;
  const settled = await reopened.executor.runNode(projectId, canvasId, nodeId);
  assert.equal(settled.job.status, 'completed');
  assert.equal(settled.node.data.outputAssets?.length, 4);
  assert.equal(queue.posts.length, 4, 'must issue 0 extra POSTs when all 4 videos are already saved locally');
  assert.equal(queue.calls.length, callsBefore, 'must not make any remote fetches when settling locally attached final take');
});

test('looking up saved first take while second item polls does not release or break guarded Fal batch receipt', async t => {
  const { projectId, canvasId, nodeId, session } = await setupFalProject(t, 2);
  let releaseSecondPoll!: () => void;
  let secondPollStarted!: () => void;
  const secondPollReady = new Promise<void>(resolve => { secondPollStarted = resolve; });
  const secondPollGate = new Promise<void>(resolve => { releaseSecondPoll = resolve; });

  const queue = createMockFalQueue(t, {
    onStatus: async (record) => {
      if (record.requestId === 'fal-req-2') {
        secondPollStarted();
        await secondPollGate;
      }
      return undefined;
    },
  });

  const runPromise = session.executor.runNode(projectId, canvasId, nodeId, {
    guarded: true,
    idempotencyKey: 'fal-lookup-inflight-key',
  });
  await secondPollReady;

  const order0 = (await session.store.getProject(projectId)).videoOrders!.find(o => o.fal?.index === 0)!;
  assert.equal(order0.status, 'saved');
  const lookup = await session.executor.recoverVideoOrder(projectId, order0.id);
  assert.equal(lookup.status, 'saved');

  releaseSecondPoll();
  const completed = await runPromise;
  assert.equal(completed.job.status, 'completed');
  assert.equal(completed.node.data.outputAssets?.length, 2);
  assert.equal(queue.posts.length, 2);
});

test('looking up saved first take after interrupting second item keeps guarded Fal batch resumable', async t => {
  const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 2);
  let dropSecond = true;
  const queue = createMockFalQueue(t, {
    onStatus: (record) => (record.requestId === 'fal-req-2' && dropSecond ? (dropSecond = false, 'drop') : undefined),
  });

  const opts = { guarded: true, idempotencyKey: 'fal-lookup-interrupted-key' };
  await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId, opts), /fetch failed/);
  assert.equal(queue.posts.length, 2);

  const reopened = await reopen();
  const order0 = (await reopened.store.getProject(projectId)).videoOrders!.find(o => o.fal?.index === 0)!;
  assert.equal(order0.status, 'saved');
  const lookup = await reopened.executor.recoverVideoOrder(projectId, order0.id);
  assert.equal(lookup.status, 'saved');

  const resumed = await reopened.executor.runNode(projectId, canvasId, nodeId, opts);
  assert.equal(resumed.job.status, 'completed');
  assert.equal(resumed.node.data.outputAssets?.length, 2);
  assert.equal(queue.posts.length, 2);
});

test('confirming replacement after changing settings on a 4-video Fal batch submits only 1 replacement video', async t => {
  const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 4);
  const queue = createMockFalQueue(t, {
    onPost: (postNum) => (postNum === 1 ? 'drop' : undefined),
  });

  await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /fetch failed/);
  assert.equal(queue.posts.length, 1);

  const reopened = await reopen();
  const uncertainOrder = (await reopened.store.getProject(projectId)).videoOrders![0];
  await reopened.store.updateNode(projectId, canvasId, nodeId, { data: { durationSec: 10, aspectRatio: '16:9' } });

  const replaced = await reopened.executor.runNode(projectId, canvasId, nodeId, {
    confirmedVideoOrderId: uncertainOrder.id,
  });
  assert.equal(replaced.job.status, 'completed');
  assert.equal(replaced.node.data.outputAssets?.length, 1);
  assert.equal(queue.posts.length, 2, 'confirmed replacement after settings change must submit only 1 replacement video');
});

test('recovering an intermediate item through Jobs keeps guarded key A protected after prompt edit while matching inputs still resume', async t => {
  const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 2);
  let dropPoll = true;
  const queue = createMockFalQueue(t, {
    onStatus: (record) => (record.requestId === 'fal-req-1' && dropPoll ? (dropPoll = false, 'drop') : undefined),
  });

  const keyA = { guarded: true, idempotencyKey: 'fal-jobs-recover-key-a' };
  await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId, keyA), /fetch failed/);
  assert.equal(queue.posts.length, 1);

  const reopened = await reopen();
  const order0 = (await reopened.store.getProject(projectId)).videoOrders![0];
  const recovered = await reopened.executor.recoverVideoOrder(projectId, order0.id);
  assert.equal(recovered.status, 'saved');
  assert.equal(queue.posts.length, 1);

  // Editing the prompt and retrying key A must NOT start a fresh batch.
  await reopened.store.updateNode(projectId, canvasId, nodeId, { data: { prompt: 'edited prompt after jobs recovery' } });
  await assert.rejects(reopened.executor.runNode(projectId, canvasId, nodeId, keyA), /already completed/i);
  assert.equal(queue.posts.length, 1, 'changed prompt after Jobs recovery must produce 0 extra POSTs under key A');

  // Matching inputs can still resume the missing item 1.
  await reopened.store.updateNode(projectId, canvasId, nodeId, { data: { prompt: 'rainy neon alley' } });
  const resumed = await reopened.executor.runNode(projectId, canvasId, nodeId, keyA);
  assert.equal(resumed.job.status, 'completed');
  assert.equal(resumed.node.data.outputAssets?.length, 2);
  assert.equal(queue.posts.length, 2, 'matching inputs resume only missing item 1');
});

for (const batchCount of [1, 2] as const) {
  test(`download HTTP 410 after COMPLETED (${batchCount}-video batch) retains replay protection and recovers via refreshed URL without extra paid POST`, async t => {
    const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, batchCount);
    const queue = createMockFalQueue(t, {
      onDownload: (url) => (url.includes('clip-1.mp4') ? new Response('expired', { status: 410 }) : undefined),
    });

    const keyA = { guarded: true, idempotencyKey: `fal-dl410-refresh-${batchCount}` };
    await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId, keyA), /410/);
    assert.equal(queue.posts.length, 1);

    const reopened = await reopen();
    const firstOrder = (await reopened.store.getProject(projectId)).videoOrders![0];
    assert.equal(firstOrder.status, 'succeeded');

    // Retrying with original key or unconfirmed keeps POSTs at 1.
    await assert.rejects(reopened.executor.runNode(projectId, canvasId, nodeId, keyA), /410/);
    await assert.rejects(reopened.executor.runNode(projectId, canvasId, nodeId), /410/);
    assert.equal(queue.posts.length, 1);

    // Refreshing the signed download URL recovers item 0 with 0 extra POSTs and finishes any remaining items.
    queue.records.get('fal-req-1')!.videoUrl = `${mediaBaseUrl}/clip-1-refreshed.mp4`;
    const recovered = await reopened.executor.runNode(projectId, canvasId, nodeId, keyA);
    assert.equal(recovered.job.status, 'completed');
    assert.equal(recovered.node.data.outputAssets?.length, batchCount);
    assert.equal(queue.posts.length, batchCount, 'refreshed download URL must recover item 0 with 0 extra POSTs');
  });
}

test('interrupted completion between releasing guard and writing key A digest repairs missing completion record on replay', async t => {
  const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 2);
  let dropPoll = true;
  const queue = createMockFalQueue(t, {
    onStatus: (record) => (record.requestId === 'fal-req-1' && dropPoll ? (dropPoll = false, 'drop') : undefined),
  });

  const keyA = { guarded: true, idempotencyKey: 'fal-interrupted-done-a' };
  const keyB = { guarded: true, idempotencyKey: 'fal-interrupted-done-b' };
  await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId, keyA), /fetch failed/);
  assert.equal(queue.posts.length, 1);

  const reopened = await reopen();
  const completed = await reopened.executor.runNode(projectId, canvasId, nodeId, keyB);
  assert.equal(completed.job.status, 'completed');
  assert.equal(queue.posts.length, 2);

  // Simulate storage failure that lost key A's .done file after key B finished the batch.
  const proj = await reopened.store.getProject(projectId);
  const digestA = proj.videoOrders!.find(o => o.fal?.index === 0)!.completionDigest!;
  // Without `force`, this fails if the receipt is not where the test expects it.
  const doneA = path.join(proj.rootDir, '.opentv', 'executions', `${digestA}.done`);
  await rm(doneA);

  await assert.rejects(reopened.executor.runNode(projectId, canvasId, nodeId, keyA), /already completed/i);
  assert.equal(queue.posts.length, 2, 'replaying key A after missing .done must repair record and issue 0 extra POSTs');
  assert.equal(await readFile(doneA, 'utf8'), completed.job.id, 'the replay must recreate the missing receipt');
});

for (const change of ['prompt', 'batchCount'] as const) {
  test(`confirming replacement after lost mid-batch response with changed ${change} submits only 1 replacement video`, async t => {
    const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 4);
    const queue = createMockFalQueue(t, {
      onPost: (postNum) => (postNum === 2 ? 'drop' : undefined),
    });

    await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /fetch failed/);
    assert.equal(queue.posts.length, 2);

    const reopened = await reopen();
    const uncertain = (await reopened.store.getProject(projectId)).videoOrders!.find(o => o.status === 'pending')!;
    await reopened.store.updateNode(projectId, canvasId, nodeId, {
      data: change === 'prompt' ? { prompt: 'different mid-batch prompt' } : { batchCount: 3 },
    });

    const replaced = await reopened.executor.runNode(projectId, canvasId, nodeId, {
      confirmedVideoOrderId: uncertain.id,
    });
    assert.equal(replaced.job.status, 'completed');
    assert.equal(queue.posts.length, 3, `changing ${change} on confirmed replacement must submit only 1 replacement video`);
  });
}

/** Results of a completed request that hold no video, however often they are read. */
const unusableResults = {
  'empty-output': () => Response.json({ videos: [] }),
  'blank-url': () => Response.json({ video: { url: '  ' } }),
  'relative-url': () => Response.json({ video: { url: '/files/clip.mp4' } }),
  'unsupported-url': () => Response.json({ videos: [{ url: 'ftp://files.example/clip.mp4' }, { url: 'https://' }] }),
  'malformed-url': () => Response.json({ videos: [{ url: 'http:clip.mp4' }, { url: 'https:/files.example/clip.mp4' }] }),
  'no-content': () => new Response(null, { status: 204 }),
  html: () => new Response('<!doctype html><title>Gateway</title>', { headers: { 'content-type': 'text/html' } }),
  'truncated-json': () => new Response('{"video":{"url":"https://v3.fal.media/fi', { headers: { 'content-type': 'application/json' } }),
};
type Unavailable = 'result-410' | 'download-410' | keyof typeof unusableResults;

// Interrupts one item of a batch after Fal completed it. Its result stays gone until `restore`.
function unavailableItem(t: TestContext, item: number, failure: Unavailable) {
  let gone = true;
  const broken = `fal-req-${item}`;
  const queue = createMockFalQueue(t, {
    onResult: record => {
      if (!gone || record.requestId !== broken) return undefined;
      if (failure === 'result-410') return new Response('gone', { status: 410 });
      return failure === 'download-410' ? undefined : unusableResults[failure]();
    },
    onDownload: url => (gone && failure === 'download-410' && url.endsWith(`/clip-${item}.mp4`)
      ? new Response('expired', { status: 410 }) : undefined),
  });
  return { queue, restore: () => { gone = false; } };
}

for (const mediaBatches of [false, true]) {
  for (const failure of ['result-410', 'download-410', ...Object.keys(unusableResults) as Array<keyof typeof unusableResults>] as const) {
    for (const [total, item] of [[2, 1], [2, 2], [4, 3]] as const) {
      test(`interrupted ${total}-video batch with item ${item} unavailable (${failure}, mediaBatches=${mediaBatches}) only pays again once confirmed`, async t => {
        const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, total, undefined, mediaBatches);
        const { queue } = unavailableItem(t, item, failure);
        const operation = { guarded: true, idempotencyKey: `fal-multi-${failure}-${total}-${item}` };
        await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId, operation));
        assert.equal(queue.posts.length, item);

        const reopened = await reopen();
        const orders = async () => (await reopened.store.getProject(projectId)).videoOrders!;
        const node = async () => (await reopened.store.getCanvas(projectId, canvasId)).nodes.find(n => n.id === nodeId)!;
        const original = (await orders()).at(-1)!;
        const paidTakes = ((await node()).data.takeHistory ?? []).map(take => take.id);
        assert.equal(paidTakes.length, item - 1);
        assert.equal(original.status, 'succeeded');
        assert.equal(original.resultUnavailable, true);
        const visible = clientProject(await reopened.store.getProject(projectId)).videoOrders!.at(-1)!;
        assert.equal(visible.resultUnavailable, true, 'Studio needs the hint after a refresh');

        // The original key, an ordinary run, a Jobs check and a guarded confirmation never pay again.
        await assert.rejects(reopened.executor.runNode(projectId, canvasId, nodeId, operation));
        await assert.rejects(reopened.executor.runNode(projectId, canvasId, nodeId));
        await assert.rejects(reopened.executor.recoverVideoOrder(projectId, original.id));
        await assert.rejects(reopened.executor.runNode(projectId, canvasId, nodeId,
          { guarded: true, confirmedVideoOrderId: original.id }));
        assert.equal(queue.posts.length, item);
        assert.equal((await orders()).at(-1)!.supersededBy, undefined);

        const replaced = await reopened.executor.runNode(projectId, canvasId, nodeId, { confirmedVideoOrderId: original.id });
        assert.equal(replaced.job.status, 'completed');
        assert.equal(queue.posts.length, item + 1, 'one confirmation pays for one video');
        assert.equal((await orders()).find(o => o.id === original.id)?.supersededBy, replaced.job.id);
        assert.deepEqual(replaced.node.data.takeHistory?.slice(0, -1).map(take => take.id), paidTakes, 'earlier paid takes stay available');

        await assert.rejects(reopened.executor.runNode(projectId, canvasId, nodeId, operation), /already completed/i);
        await assert.rejects(reopened.executor.runNode(projectId, canvasId, nodeId, { confirmedVideoOrderId: original.id }), /Video order changed/);
        assert.equal(queue.posts.length, item + 1);
      });
    }

    test(`second item of a 3-video batch recovers from a refreshed result (${failure}, mediaBatches=${mediaBatches})`, async t => {
      const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 3, undefined, mediaBatches);
      const { queue, restore } = unavailableItem(t, 2, failure);
      const operation = { guarded: true, idempotencyKey: `fal-multi-refresh-${failure}` };
      await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId, operation));
      const reopened = await reopen();
      await assert.rejects(reopened.executor.runNode(projectId, canvasId, nodeId, operation));
      assert.equal(queue.posts.length, 2);
      restore();
      const recovered = await reopened.executor.runNode(projectId, canvasId, nodeId, operation);
      assert.equal(recovered.job.status, 'completed');
      assert.equal(recovered.node.data.outputAssets?.length, 3);
      assert.equal(queue.posts.length, 3, 'only the missing third video is submitted');
      const orders = (await reopened.store.getProject(projectId)).videoOrders!;
      assert.ok(orders.every(o => o.status === 'saved' && !o.resultUnavailable));
    });
  }
}

test('a confirmation cannot replace a completed Fal video whose download only failed temporarily', async t => {
  const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 1);
  let busy = true;
  const queue = createMockFalQueue(t, {
    onDownload: () => (busy ? new Response('busy', { status: 503 }) : undefined),
  });
  await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /503/);
  const reopened = await reopen();
  const [order] = (await reopened.store.getProject(projectId)).videoOrders!;
  assert.equal(order.status, 'succeeded');
  assert.equal(order.resultUnavailable, undefined);
  await assert.rejects(reopened.executor.runNode(projectId, canvasId, nodeId, { confirmedVideoOrderId: order.id }), /503/);
  assert.equal(queue.posts.length, 1);
  busy = false;
  const recovered = await reopened.executor.runNode(projectId, canvasId, nodeId, { confirmedVideoOrderId: order.id });
  assert.equal(recovered.node.data.takeHistory?.[0].id, order.take.id);
  assert.equal(queue.posts.length, 1);
});

for (const change of ['none', 'prompt', 'batchCount'] as const) {
  test(`an accepted Fal order whose status is gone can be replaced once after confirmation (changed: ${change})`, async t => {
    const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 2);
    let mode: 'drop' | 'gone' | 'busy' | 'ok' = 'drop';
    const queue = createMockFalQueue(t, {
      onStatus: record => {
        if (record.requestId !== 'fal-req-1' || mode === 'ok') return undefined;
        return mode === 'drop' ? 'drop' : new Response(mode, { status: mode === 'gone' ? 410 : 503 });
      },
    });
    await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /fetch failed/);
    const reopened = await reopen();
    const original = async () => (await reopened.store.getProject(projectId)).videoOrders![0];
    const { id } = await original();
    if (change !== 'none') {
      await reopened.store.updateNode(projectId, canvasId, nodeId, { data: change === 'prompt' ? { prompt: 'edited' } : { batchCount: 3 } });
    }

    // While Fal may still deliver it, a confirmation for unchanged settings only checks the order.
    mode = 'busy';
    await assert.rejects(reopened.executor.runNode(projectId, canvasId, nodeId, { confirmedVideoOrderId: id }), VideoPendingError);
    assert.equal((await original()).resultUnavailable, undefined);
    mode = 'gone';
    await assert.rejects(reopened.executor.runNode(projectId, canvasId, nodeId), /410/);
    assert.equal((await original()).status, 'pending');
    assert.equal((await original()).resultUnavailable, true);
    await assert.rejects(reopened.executor.runNode(projectId, canvasId, nodeId), /410/);
    assert.equal(queue.posts.length, 1);

    const replaced = await reopened.executor.runNode(projectId, canvasId, nodeId, { confirmedVideoOrderId: id });
    assert.equal(replaced.job.status, 'completed');
    assert.equal(queue.posts.length, 2, 'one confirmation pays for one video');

    // The original stays recoverable without replacing the newer video.
    mode = 'ok';
    assert.equal((await reopened.executor.recoverVideoOrder(projectId, id)).status, 'saved');
    const after = (await reopened.store.getCanvas(projectId, canvasId)).nodes.find(n => n.id === nodeId)!;
    assert.equal(after.data.takeHistory?.length, 2);
    assert.deepEqual(after.data.outputAssets, replaced.node.data.outputAssets);
    assert.equal(queue.posts.length, 2);
  });
}

test('an order found again by a later status check no longer offers replacement', async t => {
  const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 1);
  const replies: Array<Response | 'drop'> = ['drop', new Response('gone', { status: 404 })];
  const queue = createMockFalQueue(t, {
    onStatus: () => replies.shift() ?? Response.json({ status: 'IN_PROGRESS' }),
  });
  await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /fetch failed/);
  const reopened = await reopen();
  const order = async () => (await reopened.store.getProject(projectId)).videoOrders![0];
  await assert.rejects(reopened.executor.runNode(projectId, canvasId, nodeId), /404/);
  assert.equal((await order()).resultUnavailable, true);
  await assert.rejects(reopened.executor.runNode(projectId, canvasId, nodeId), VideoPendingError);
  assert.equal((await order()).resultUnavailable, undefined);
  await assert.rejects(reopened.executor.runNode(projectId, canvasId, nodeId, { confirmedVideoOrderId: (await order()).id }), VideoPendingError);
  assert.equal(queue.posts.length, 1);
});

for (const key of ['original', 'other'] as const) {
  test(`editing the prompt before a refreshed download keeps the ${key} guarded batch resumable`, async t => {
    const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 2);
    const { queue, restore } = unavailableItem(t, 1, 'download-410');
    const operation = { guarded: true, idempotencyKey: 'fal-edit-refresh' };
    const replay = key === 'original' ? operation : { guarded: true, idempotencyKey: 'fal-edit-refresh-other' };
    await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId, operation), /410/);
    restore();

    const reopened = await reopen();
    await reopened.store.updateNode(projectId, canvasId, nodeId, { data: { prompt: 'edited sunny desert highway' } });
    const first = await reopened.executor.runNode(projectId, canvasId, nodeId, replay);
    assert.equal(first.node.data.takeHistory?.length, 1);
    assert.equal(queue.posts.length, 1);
    await assert.rejects(reopened.executor.runNode(projectId, canvasId, nodeId, replay), /already completed/i);
    assert.equal(queue.posts.length, 1, 'the edited prompt never starts another batch under a used key');

    await reopened.store.updateNode(projectId, canvasId, nodeId, { data: { prompt: 'rainy neon alley' } });
    const resumed = await reopened.executor.runNode(projectId, canvasId, nodeId, operation);
    assert.equal(resumed.node.data.outputAssets?.length, 2);
    assert.equal(queue.posts.length, 2, 'matching inputs submit only the missing video');
    await assert.rejects(reopened.executor.runNode(projectId, canvasId, nodeId, operation), /already completed/i);
    assert.equal(queue.posts.length, 2);
  });
}

/** A real queue on this computer, so that redirects are followed as in production. */
for (const mediaBatches of [false, true]) {
  for (const withRevision of [false, true]) {
    test(`a confirmation of a recovered Fal order buys nothing (revision: ${withRevision}, mediaBatches=${mediaBatches})`, async t => {
      const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 4, undefined, mediaBatches);
      let offline = true;
      const queue = createMockFalQueue(t, { onStatus: record => (offline && record.requestId === 'fal-req-4' ? 'drop' : undefined) });
      await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId));
      assert.equal(queue.posts.length, 4);

      const reopened = await reopen();
      const last = (await reopened.store.getProject(projectId)).videoOrders!.at(-1)!;
      assert.equal(last.status, 'pending');
      offline = false;
      await reopened.executor.recoverVideoOrder(projectId, last.id);
      const takes = async () => (await reopened.store.getCanvas(projectId, canvasId)).nodes.find(n => n.id === nodeId)!.data.takeHistory!.length;
      assert.equal(await takes(), 4);

      const expectedRevision = withRevision ? (await reopened.store.getCanvas(projectId, canvasId)).revision : undefined;
      await assert.rejects(reopened.executor.runNode(projectId, canvasId, nodeId,
        { confirmedVideoOrderId: last.id, expectedRevision }), /Video order changed/);
      assert.equal(queue.posts.length, 4, 'the recovered batch is not bought again');
      assert.equal(await takes(), 4);
    });
  }
}

test('a confirmation whose order came back finishes the batch without a replacement', async t => {
  const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 3);
  let offline = true;
  const queue = createMockFalQueue(t, { onStatus: record => (offline && record.requestId === 'fal-req-2' ? 'drop' : undefined) });
  await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId));
  const reopened = await reopen();
  const [, lost] = (await reopened.store.getProject(projectId)).videoOrders!;
  offline = false;
  const { node } = await reopened.executor.runNode(projectId, canvasId, nodeId, { confirmedVideoOrderId: lost.id });
  assert.equal(node.data.takeHistory?.length, 3);
  assert.equal(queue.posts.length, 3, 'only the missing third take is bought');
});

for (const reopenFirst of [false, true]) {
  test(`a Fal result with unusable URLs and a usable one keeps the usable video (reopened: ${reopenFirst})`, async t => {
    const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 1);
    let offline = reopenFirst;
    const queue = createMockFalQueue(t, {
      onStatus: () => (offline ? 'drop' : undefined),
      onResult: record => Response.json({ videos: [{ url: '  ' }, { url: '/files/clip.mp4' }, { url: ` ${record.videoUrl} ` }, { url: 'ftp://files.example/clip.mp4' }] }),
    });
    if (reopenFirst) await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId));
    offline = false;
    const { executor } = reopenFirst ? await reopen() : session;
    const { node } = await executor.runNode(projectId, canvasId, nodeId);
    assert.equal(node.data.outputAssets?.length, 1);
    assert.equal(queue.posts.length, 1);
  });
}

test('a connection that breaks while the Fal result is read leaves the original order to be retried', async t => {
  const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 2);
  let broken = true;
  const queue = createMockFalQueue(t, {
    onResult: record => (broken && record.requestId === 'fal-req-2' ? new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"video":'));
        controller.error(new TypeError('terminated'));
      },
    })) : undefined),
  });
  await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /terminated/);
  const reopened = await reopen();
  const order = (await reopened.store.getProject(projectId)).videoOrders!.at(-1)!;
  assert.equal(order.resultUnavailable, undefined);
  await assert.rejects(reopened.executor.runNode(projectId, canvasId, nodeId, { confirmedVideoOrderId: order.id }), /terminated/);
  broken = false;
  const { node } = await reopened.executor.runNode(projectId, canvasId, nodeId);
  assert.equal(node.data.outputAssets?.length, 2);
  assert.equal(queue.posts.length, 2, 'the original order delivers the second video');
});

for (const item of [1, 2]) {
  test(`an unrelated confirmation buys nothing after a 4-video Fal batch was interrupted at item ${item}`, async t => {
    const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 4);
    let offline = true;
    const queue = createMockFalQueue(t, { onStatus: record => (offline && record.requestId === `fal-req-${item}` ? 'drop' : undefined) });
    await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId));
    const reopened = await reopen();
    offline = false;
    await assert.rejects(reopened.executor.runNode(projectId, canvasId, nodeId, { confirmedVideoOrderId: 'other-order' }), /Video order changed/);
    assert.equal(queue.posts.length, item);

    const { node } = await reopened.executor.runNode(projectId, canvasId, nodeId);
    assert.equal(node.data.outputAssets?.length, 4);
    assert.equal(queue.posts.length, 4, 'an ordinary retry buys only the missing videos');
  });
}

for (const third of ['recovered later', 'recovered first', 'confirmed again'] as const) {
  test(`recovering an older superseded order keeps the progress of a 4-video Fal batch (third video: ${third})`, async t => {
    const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 1);
    let offline = true;
    const queue = createMockFalQueue(t, {
      onPost: num => (num === 5 && third === 'confirmed again' ? 'drop' : undefined),
      onStatus: record => (offline && ['fal-req-1', 'fal-req-5'].includes(record.requestId) ? 'drop' : undefined),
    });
    const edit = (data: object) => session.store.updateNode(projectId, canvasId, nodeId, { data });
    await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId));
    const [old] = (await session.store.getProject(projectId)).videoOrders!;
    await edit({ durationSec: 10 });
    await session.executor.runNode(projectId, canvasId, nodeId, { confirmedVideoOrderId: old.id });
    await edit({ batchCount: 4 });
    await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId));
    assert.equal(queue.posts.length, 5, 'the batch stops at its third video');

    const reopened = await reopen();
    offline = false;
    const interrupted = (await reopened.store.getProject(projectId)).videoOrders!.at(-1)!;
    if (third === 'recovered first') await reopened.executor.recoverVideoOrder(projectId, interrupted.id);
    await reopened.executor.recoverVideoOrder(projectId, old.id);
    const { node } = await reopened.executor.runNode(projectId, canvasId, nodeId,
      third === 'confirmed again' ? { confirmedVideoOrderId: interrupted.id } : {});
    assert.equal(queue.posts.length, third === 'confirmed again' ? 7 : 6, 'only the missing videos are bought');
    assert.equal(node.data.outputAssets?.length, 4);
    assert.equal(node.data.takeHistory?.length, 6);
  });
}

for (const step of ['status', 'result', 'download'] as const) {
  for (const model of [undefined, '', modelId]) {
    test(`a 2-video Fal batch interrupted at the second ${step} finishes with two submissions (model: ${JSON.stringify(model)})`, async t => {
      const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 2);
      let offline = true;
      const drop = (at: typeof step, second: boolean) => (offline && at === step && second ? 'drop' : undefined);
      const queue = createMockFalQueue(t, {
        onStatus: record => drop('status', record.requestId === 'fal-req-2'),
        onResult: record => drop('result', record.requestId === 'fal-req-2'),
        onDownload: url => drop('download', url.endsWith('/clip-2.mp4')),
      });
      await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId));
      const reopened = await reopen();
      offline = false;
      await reopened.store.updateNode(projectId, canvasId, nodeId, { data: { model } });
      const { node } = await reopened.executor.runNode(projectId, canvasId, nodeId);
      assert.equal(queue.posts.length, 2);
      assert.equal(node.data.outputAssets?.length, 2);
      assert.equal(node.data.takeHistory?.length, 2);
    });
  }
}
