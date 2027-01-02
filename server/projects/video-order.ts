import { expiredVideoSubmission } from '../../shared/video-order-inputs.ts';
import { FailedVideoOrderReplayError } from '../providers/errors.ts';
import type { ProjectMetadata, VideoOrder } from '../../shared/types.ts';

// The project lock covers the provisional order, task ID and first settlement.
export function settleVideoOrder(project: ProjectMetadata, order: VideoOrder, deltaUsd: number, conflictMessage: string) {
  const orders = (project.videoOrders ??= []);
  // A Fal gateway can reuse a request ID. Its status URL then tells the tasks apart.
  let index = orders.findIndex(o => order.taskId && o.taskId === order.taskId && o.accountHash === order.accountHash
    && o.workspaceId === order.workspaceId
    && (!o.fal?.statusUrl || !order.fal?.statusUrl || o.fal.statusUrl === order.fal.statusUrl));
  if (order.batch && index < 0) {
    index = orders.findIndex(o => o.id === order.id && o.batch?.key === order.batch?.key);
    if (index < 0 && (order.taskId || order.status !== 'pending')) throw new Error('Video reservation changed.');
  }
  if (order.fal && index < 0) {
    index = orders.findIndex(o => o.id === order.id && o.fal?.batchId === order.fal?.batchId &&
      o.accountHash === order.accountHash);
  }
  const previous = orders[index];
  if (previous && previous.id !== order.id) {
    const Conflict = previous.compatible && previous.status === 'failed' ? FailedVideoOrderReplayError : Error;
    throw new Conflict(conflictMessage);
  }
  if (previous?.batch && order.batch && (previous.batch.key !== order.batch.key ||
      previous.workspaceId !== order.workspaceId || previous.accountHash !== order.accountHash ||
      (previous.taskId && previous.taskId !== order.taskId))) throw new Error('Video task already recorded.');
  if (previous?.fal && order.fal && previous.taskId && previous.taskId !== order.taskId) {
    throw new Error('Video task already recorded.');
  }
  if (previous?.status === 'saved' && previous.batch?.awaitingDelivery && order.status === 'saved') {
    delete previous.batch.awaitingDelivery;
    return 0;
  }
  if (previous?.status === 'saved' || previous?.status === 'failed' || (previous?.status === 'succeeded' && order.status === 'pending')) return;
  if (previous?.status === 'succeeded' || order.status !== 'succeeded') deltaUsd = 0;
  const replaces = order.batch?.replaces ?? order.fal?.replaces ?? previous?.fal?.replaces;
  if ((order.taskId || order.supersededBy || (order.fal && order.status === 'saved')) && replaces) {
    // An unconfirmed replacement may itself be replaced before it has a task ID.
    const visited = new Set([order.id]);
    let id: string | undefined = replaces;
    while (id && !visited.has(id)) {
      visited.add(id);
      const ancestor = orders.find(o => o.id === id && o.canvasId === order.canvasId && o.nodeId === order.nodeId);
      if (!ancestor) break;
      ancestor.supersededBy ??= order.supersededBy ?? order.jobId ?? order.id;
      id = ancestor.batch?.replaces ?? ancestor.fal?.replaces;
    }
  }
  const mergedFal = order.fal && previous?.fal?.replaces && !order.fal.replaces
    ? { ...order.fal, replaces: previous.fal.replaces }
    : order.fal;
  const nextOrder = mergedFal !== order.fal ? { ...order, fal: mergedFal } : order;
  if (previous) orders[index] = { ...nextOrder, supersededBy: nextOrder.supersededBy ?? previous.supersededBy };
  else orders.push(nextOrder);
  return deltaUsd;
}

export function visibleVideoOrder(order: VideoOrder) {
  return !((order.batch || order.fal) && !order.taskId && order.status === 'failed');
}

// Recovery identity and guarded execution state stay on the server.
export function clientProject(project: ProjectMetadata) {
  return studioProject(project, false);
}

export function studioProject(project: ProjectMetadata, mediaBatches: boolean) {
  if (!project.videoOrders) return project;
  return {
    ...project,
    videoOrders: project.videoOrders
      .filter(visibleVideoOrder)
      .map(order => {
        const { id, jobId, taskId, workspaceId, canvasId, nodeId, status, actualCostUsd, inputKey, supersededBy, take, compatible } = order;
        const waitTimedOut = expiredVideoSubmission(order) ? 'needs_reconciliation' as const : order.waitTimedOut;
        return {
          id, jobId, taskId, workspaceId, canvasId, nodeId, status, waitTimedOut, actualCostUsd, inputKey, supersededBy,
          ...(mediaBatches && !compatible && order.batch?.inputFingerprint && Number.isInteger(order.batch.total) &&
            order.batch.total >= 2 && order.batch.total <= 4 && { multiOutput: true }),
          ...(order.resultUnavailable && { resultUnavailable: true }),
          take: { modelId: take?.modelId, ...(compatible?.protocol === 'openai-videos' && take?.mode === 'video-to-video' && { mode: take.mode }) },
          compatible: compatible && { providerId: compatible.providerId, protocol: compatible.protocol },
        };
      }),
  };
}
