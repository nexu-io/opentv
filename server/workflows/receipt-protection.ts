import { deliveryOrder, recoveringJobId } from './video-orders.ts';
import { ExecutionReceipt } from './execution-guard.ts';
import type { ProjectStore } from '../projects/store.ts';
import type { CanvasDocument, ProjectMetadata, VideoOrder } from '../../shared/types.ts';

export async function clearFailedVideoReceipt(project: ProjectMetadata, order: VideoOrder) {
  const jobId = order.jobId ?? order.id;
  const receipt = new ExecutionReceipt(project.rootDir, order.canvasId, order.nodeId);
  if (order.batch) return finishInterruptedBatch(project, receipt, order.canvasId, order.nodeId, jobId);
  if (project.videoOrders?.some(other => (other.jobId ?? other.id) === jobId && other.status !== 'failed')) return;
  await receipt.clearIfPending(jobId);
}

function settledItem(order: VideoOrder) {
  return order.batch && !order.batch.awaitingDelivery && (order.status === 'saved' || order.status === 'failed');
}

// A replacement points back to an order, while supersededBy points forward
// to a job. Only an earlier item of the final job may carry the back link.
function settledReplacement(project: ProjectMetadata, canvasId: string, nodeId: string, pending: string, recovered?: string) {
  const orders = project.videoOrders?.filter(o => o.canvasId === canvasId && o.nodeId === nodeId);
  const last = orders?.at(-1);
  if (!orders || !last?.batch || last.supersededBy) return false;
  const target = last.jobId ?? last.id;
  if (target === pending || (recovered && target !== recovered)) return false;

  const jobs = Map.groupBy(orders, o => o.jobId ?? o.id);
  let current = target;
  let group = jobs.get(current)!;
  if (!group.every(o => !o.supersededBy && settledItem(o) && o.batch?.id === last.batch?.id)) return false;

  // The store points every unconfirmed ancestor at the accepting job.
  // Walk the order links backwards, checking that each job agrees.
  let sharedSuccessor: string | undefined;
  while (current !== pending) {
    const links = new Set(group.map(o => o.batch?.replaces).filter(Boolean));
    if (links.size !== 1) return false;
    const parents = orders.filter(o => links.has(o.id));
    if (parents.length !== 1) return false;
    const [parent] = parents;
    const next = parent.supersededBy;
    if (!next || (next !== current && next !== sharedSuccessor)) return false;
    const previous = jobs.get(parent.jobId ?? parent.id)!;
    if (orders.indexOf(previous.at(-1)!) >= orders.indexOf(group[0])) return false;
    if (!previous.every(o => o.supersededBy ? o.supersededBy === next : settledItem(o))) return false;
    sharedSuccessor = parent.taskId ? undefined : next;
    current = parent.jobId ?? parent.id;
    group = previous;
  }
  return true;
}

export async function checkWorkflowReceipt(store: ProjectStore, project: ProjectMetadata, canvas: CanvasDocument,
  nodeId: string, key?: string, imageJob?: string) {
  const order = deliveryOrder(project, canvas.id, nodeId, store.mediaBatches);
  // Defer accepted replacements to delivery under the per-node lock.
  if (order?.batch?.replaces && order.taskId) return;
  const receipt = new ExecutionReceipt(project.rootDir, canvas.id, nodeId, key ? `${key}:${nodeId}` : undefined);
  if (!order && canvas.nodes.some(n => n.id === nodeId && n.type === 'video')) {
    await reconcileReplacement(store, project, receipt, canvas.id, nodeId);
  }
  const last = store.mediaBatches && !order ? project.videoOrders?.findLast(o => o.canvasId === canvas.id && o.nodeId === nodeId) : undefined;
  await receipt.check(imageJob ?? recoveringJobId(order) ?? (last?.batch ? last.jobId : undefined), Boolean(order?.batch));
}

// Recovery can stop after the terminal write but before closing the receipt.
// Recheck under the same node reservation even if batches are now disabled.
export async function reconcileReplacement(store: ProjectStore, project: ProjectMetadata, receipt: ExecutionReceipt, canvasId: string, nodeId: string) {
  const pending = await receipt.pendingJob();
  if (!pending || !settledReplacement(project, canvasId, nodeId, pending)) return;
  const { reserveMediaNode } = await import('./video-reservation.ts');
  let release: (() => void) | undefined;
  try {
    await store.claimVideoNodes(project.id, current => { release = reserveMediaNode(current.rootDir, canvasId, nodeId); });
    const latest = await store.getProject(project.id);
    if (settledReplacement(latest, canvasId, nodeId, pending)) {
      await finishInterruptedBatch(latest, receipt, canvasId, nodeId, pending);
    }
  } finally {
    release?.();
  }
}

export async function finishRecoveredBatch(project: ProjectMetadata, receipt: ExecutionReceipt, order: VideoOrder) {
  const pending = await receipt.pendingJob();
  if (!pending) return;
  const jobId = order.jobId ?? order.id;
  const { canvasId, nodeId } = order;
  if (pending !== jobId) {
    if (order.status === 'saved' || order.status === 'failed') {
      if (!settledReplacement(project, canvasId, nodeId, pending, jobId)) return;
    } else if (!project.videoOrders?.some(o => o.canvasId === canvasId && o.nodeId === nodeId &&
        (o.jobId ?? o.id) === pending && o.supersededBy === jobId)) return;
  }
  await finishInterruptedBatch(project, receipt, canvasId, nodeId, pending);
}

// A crash between takes leaves no outstanding order to drive recovery.
// Under the video lock, close only this node's fully settled batch. A saved
// take consumes the original operation key even when later takes failed.
export async function finishInterruptedBatch(project: ProjectMetadata, receipt: ExecutionReceipt, canvasId: string, nodeId: string, jobId?: string) {
  const pending = jobId ?? await receipt.pendingJob();
  if (!pending) return;
  const orders = project.videoOrders?.filter(o => o.canvasId === canvasId && o.nodeId === nodeId && (o.jobId ?? o.id) === pending);
  if (!orders?.length || !orders.every(o => o.supersededBy || (o.batch && (o.status === 'saved' || o.status === 'failed')))) return;
  if (!jobId && orders.some(o => o.supersededBy) && !deliveryOrder(project, canvasId, nodeId, true) &&
      !settledReplacement(project, canvasId, nodeId, pending)) return;
  const consumed = orders.find(o => o.supersededBy || o.status === 'saved');
  await receipt.finishRecovered(pending, consumed?.completionDigest);
}
