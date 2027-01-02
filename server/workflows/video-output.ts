import videoErrorCopy from '../../shared/video-error-copy.json' with { type: 'json' };
import { inputImageCode } from '../../shared/content-policy.ts';
import { NodeValidationError } from '../../shared/node-validation.ts';
import { expiredVideoSubmission, videoOrderInputsChanged } from '../../shared/video-order-inputs.ts';
import { MediaNodeBusyError, ResultUnavailableError, VideoPendingError } from '../providers/errors.ts';
import type { ProviderGatewayLike } from './executor.ts';
import type { AssetRef, CanvasDocument, CanvasNode, CanvasNodeData, NodeTake, ProjectMetadata, VideoOrder, WorkflowJob } from '../../shared/types.ts';
import { emitEvent } from '../events.ts';
import { ffmpegMedia } from '../media/ffmpeg.ts';
import { toAssetRef } from '../projects/asset-paths.ts';
import type { ProjectAccess } from '../projects/source-access.ts';
import type { ProjectStore } from '../projects/store.ts';
import type { GeneratedMediaOutput } from './execution-provider.ts';
import { ExecutionReceipt } from './execution-guard.ts';
import { clearFailedVideoReceipt, finishRecoveredBatch } from './receipt-protection.ts';
import { isPartialFal, rememberFalDigests } from './fal-batch.ts';
import { captureRunInputs, fingerprint, takeFingerprints } from './run-review.ts';

export function extFromMime(mimeType: string | undefined, fallbackExt: string): string {
  if (!mimeType) return fallbackExt;
  const lower = mimeType.toLowerCase();
  if (lower.includes('png')) return '.png';
  if (lower.includes('jpeg') || lower.includes('jpg')) return '.jpg';
  if (lower.includes('webp')) return '.webp';
  if (lower.includes('mp4')) return '.mp4';
  if (lower.includes('webm')) return '.webm';
  if (lower.includes('mpeg') || lower.includes('mp3')) return '.mp3';
  if (lower.includes('wav')) return '.wav';
  if (lower.includes('ogg')) return '.ogg';
  return fallbackExt;
}

export async function saveVideoOutputs(
  store: ProjectStore, projectId: string, canvasId: string, nodeId: string,
  take: Pick<NodeTake, 'modelId' | 'prompt' | 'durationSec'>, outputs: GeneratedMediaOutput[],
) {
  const savedRefs: AssetRef[] = [];
  let measured = false;
  for (let i = 0; i < outputs.length; i++) {
    const out = outputs[i];
    const ext = extFromMime(out.mimeType, '.mp4');
    const saved = await store.saveAssetBuffer(projectId, {
      buffer: out.buffer,
      filename: out.filename || `${nodeId}-${i + 1}${ext}`,
      kind: 'video',
      category: 'video',
      role: 'clip',
      mimeType: out.mimeType,
      canvasId,
      nodeId,
      model: take.modelId,
      prompt: take.prompt,
      source: 'generated',
      durationSec: take.durationSec,
    });
    let emittedAsset = saved;
    try {
      const abs = await store.resolveAssetAbsolutePath(
        projectId,
        saved.relativePath,
      );
      const probe = await ffmpegMedia.probeMedia(abs);
      const enriched = await store.registerExistingAsset(
        projectId,
        saved.relativePath,
        {
          ...saved,
          durationSec: probe.hasVideo && probe.durationSec > 0 ? probe.durationSec : take.durationSec,
          width: probe.width || undefined,
          height: probe.height || undefined,
        },
      );
      if (i === 0) measured = probe.hasVideo && probe.durationSec > 0;
      emittedAsset = enriched;
      savedRefs.push(toAssetRef(enriched));
    } catch {
      savedRefs.push(toAssetRef(saved));
    }
    emitEvent({
      type: 'assets:updated',
      projectId,
      canvasId,
      payload: { asset: emittedAsset },
    });
  }
  return { outputAssets: savedRefs, outputMetadataSource: measured ? 'file' as const : undefined };
}

function mergePriorAssets(order: VideoOrder, outputAssets: NodeTake['outputAssets'], prior?: AssetRef[]) {
  if (!prior?.length || !outputAssets?.length) return outputAssets;
  const priorIds = new Set(prior.map(asset => asset.id));
  return (order.fal || outputAssets.length === 1) && !outputAssets.some(asset => priorIds.has(asset.id))
    ? [...prior, ...outputAssets] : outputAssets;
}

export async function recoveredTakeState(
  store: ProjectStore, project: ProjectMetadata, canvas: CanvasDocument, node: CanvasNode, order: VideoOrder,
  outputAssets: NodeTake['outputAssets'], recovery: { prior?: AssetRef[]; historyOnly: boolean }, canAccessProject?: ProjectAccess,
) {
  if (recovery.historyOnly || !outputAssets?.length) return recovery;
  const merged = mergePriorAssets(order, outputAssets, recovery.prior) ?? outputAssets;
  const orderFp = order.inputFingerprint ?? order.batch?.inputFingerprint;
  const fingerprints = orderFp
    ? await takeFingerprints(store, project.id, orderFp, merged, canAccessProject)
      // fail-open: missing fingerprints disable reuse without discarding recovered media
      .catch(() => undefined)
    : undefined;
  let stale = false;
  if (order.fal) {
    const currentFp = orderFp
      ? await captureRunInputs(store, project, canvas, node, canAccessProject).then(s => fingerprint(s))
        // fail-open: unreadable draft inputs fall back to videoOrderInputsChanged
        .catch(() => undefined)
      : undefined;
    stale = currentFp ? currentFp !== orderFp : videoOrderInputsChanged({ ...order, waitTimedOut: undefined }, project, canvas, node);
  }
  return { ...recovery, fingerprints, stale };
}

export function restoredVideoPatch(data: CanvasNodeData, order: VideoOrder,
  outputAssets: NodeTake['outputAssets'], outputMetadataSource: NodeTake['outputMetadataSource'],
  { prior, historyOnly, fingerprints, stale }: {
    prior?: AssetRef[]; historyOnly: boolean; fingerprints?: Pick<NodeTake, 'inputFingerprint' | 'outputDigest'>; stale?: boolean;
  }): Partial<CanvasNodeData> {
  const history = data.takeHistory ?? [];
  const index = history.findIndex(take => take.id === order.take.id);
  const existing = history[index];
  outputAssets = mergePriorAssets(order, existing?.outputAssets ?? outputAssets, prior);
  const takeHistory = index < 0 ? [...history, { ...order.take, ...fingerprints, outputMetadataSource, outputAssets }]
    : outputAssets === existing.outputAssets && !fingerprints ? history : history.with(index, { ...existing, ...fingerprints, outputAssets });
  if (historyOnly) return {
    takeHistory, errorCode: data.errorCode, batchWarning: data.batchWarning,
    // Older canvases implicitly select the last take before the append.
    ...(index < 0 && history.length > 0 && data.activeTakeIndex === undefined && { activeTakeIndex: history.length - 1 }),
  };
  const { durationSec, resolution } = order.take;
  const isFalVideo = order.compatible?.protocol === 'fal-video';
  return {
    ...(!order.compatible?.protocol.endsWith('-upscale') && !isFalVideo && durationSec !== undefined ? { durationSec } : {}),
    ...(!isFalVideo && resolution !== undefined ? { resolution } : {}),
    outputAssets,
    takeHistory, activeTakeIndex: index < 0 ? history.length : index, lastCostUsd: order.take.costUsd,
    videoOrderCheck: undefined, errorMessage: undefined,
    ...(stale ? { stale: true, staleReason: 'Parameters changed', staleSince: new Date().toISOString() }
      : { stale: false, staleReason: undefined, staleSince: undefined }),
  };
}

// An ownership change can make setNodeStatus skip its write without throwing.
export function deliveredVideoTake(canvas: CanvasDocument, order: VideoOrder, requireOutput = true) {
  const take = canvas.nodes.find(n => n.id === order.nodeId)?.data.takeHistory?.find(t => t.id === order.take.id);
  if (requireOutput && !take?.outputAssets?.length) throw new MediaNodeBusyError();
  return take;
}

export async function recordVideoOrder(store: ProjectStore, projectId: string, order: VideoOrder, recoveryReceipt?: ExecutionReceipt) {
  const save = () => store.addProjectCost(projectId, order.take.costUsd ?? 0, order);
  const project = await save().catch(error => {
    if (!order.batch || !order.taskId || order.status !== 'pending' ||
        !['EBUSY', 'ELOCKED', 'EIO', 'EMFILE', 'EPERM'].includes(error?.code)) throw error;
    return save();
  });
  const settlesBatch = Boolean(order.batch && (order.supersededBy || (order.batch.replaces && order.taskId) || (recoveryReceipt && order.status === 'saved')));
  const settlesFal = Boolean(order.fal && recoveryReceipt && order.status === 'saved' && !order.supersededBy && order.fal.index + 1 >= order.fal.total);
  if (settlesBatch || settlesFal) {
    const receipt = recoveryReceipt ?? new ExecutionReceipt(project.rootDir, order.canvasId, order.nodeId);
    await finishRecoveredBatch(project, receipt, order);
  }
  if (order.status === 'failed' && order.taskId) {
    await clearFailedVideoReceipt(project, order);
  }
  emitEvent({ type: 'project:updated', projectId, payload: { project } });
}

export async function finalizeRecoveredVideoOrder(
  store: ProjectStore, project: ProjectMetadata, canvas: CanvasDocument, order: VideoOrder,
  receipt: ExecutionReceipt, ownAssets?: AssetRef[],
) {
  const saved = deliveredVideoTake(canvas, order, store.mediaBatches);
  const keepOutput = order.batch || order.fal || (store.mediaBatches && order.compatible?.protocol === 'sync-lipsync');
  const take = keepOutput && saved ? { ...saved, outputAssets: order.fal ? (ownAssets ?? saved.outputAssets) : saved.outputAssets?.slice(-1) } : order.take;
  // The original operation stays open until the whole batch is delivered. `checkFalBatchReplay` blocks changed inputs.
  const partialFal = isPartialFal(order);
  const ownerJob = order.jobId ?? order.id;
  if (!order.batch && !order.supersededBy) {
    await receipt.finishRecovered(ownerJob, partialFal ? undefined : order.completionDigest);
    if (!partialFal && order.fal) await rememberFalDigests(project, order, receipt, ownerJob);
  }
  await recordVideoOrder(store, project.id, { ...order, status: 'saved', resultUnavailable: undefined, take }, receipt);
}

// An attached take and a newly downloaded take share the same delivery path.
// Only a manual single-node run may replay a submission without a task ID.
export async function loadVideoResult(store: ProjectStore, projectId: string, order: VideoOrder,
  recover: NonNullable<ProviderGatewayLike['recoverVideo']>, task: WorkflowJob['videoTask'], manual: boolean, signal?: AbortSignal, locale?: string,
): Promise<{ attached?: NodeTake; buffer?: Buffer; buffers?: Buffer[]; failureMessage?: string }> {
  const { canvasId, nodeId } = order;
  if (order.batch && !order.taskId) {
    if (task?.taskId && task.workspaceId === order.workspaceId) {
      order.taskId = task.taskId;
      delete order.batch.requestBody;
      await recordVideoOrder(store, projectId, order);
    } else if (store.mediaBatches && expiredVideoSubmission(order)) {
      throw new VideoPendingError('', 'needs_reconciliation', { orderId: order.id, nodeId });
    } else if (!manual || !store.mediaBatches) throw new NodeValidationError('Check the original video submission before retrying.');
  }
  if ((order.batch && (order.status === 'succeeded' || order.status === 'saved')) || order.fal) {
    const canvas = await store.getCanvas(projectId, canvasId);
    const attached = canvas.nodes.find(n => n.id === nodeId)?.data.takeHistory?.find(t => t.id === order.take.id);
    if (attached?.outputAssets?.length) return { attached };
    if (order.batch && order.status === 'saved') throw new NodeValidationError('Check the saved video in project assets.');
  }
  let failureMessage: string | undefined;
  const recovered = await recover(order, async (status, cost, upscaleNeedsReview, message) => {
    if (upscaleNeedsReview) order.take.upscaleNeedsReview = true;
    failureMessage = message;
    if (message === inputImageCode) order.waitTimedOut = undefined;
    order.status = status;
    order.resultUnavailable = undefined;
    order.actualCostUsd = cost;
    order.take.costUsd = cost ?? order.take.costUsd;
    await recordVideoOrder(store, projectId, order);
    if (status === 'failed' && order.batch && !order.taskId) {
      await clearFailedVideoReceipt(await store.getProject(projectId), order);
      failureMessage = videoErrorCopy.videoSubmissionRefused[(await store.creationNames(locale)).locale];
    }
  }, signal).catch(async error => {
    if (error instanceof ResultUnavailableError && !order.resultUnavailable) {
      order.resultUnavailable = true;
      await recordVideoOrder(store, projectId, order);
    }
    throw error;
  });
  const buffers = Array.isArray(recovered) ? recovered : recovered ? [recovered] : undefined;
  return { buffer: buffers?.[0], buffers, failureMessage };
}

export function intermediateTake(existing: CanvasNode, take: NodeTake, total: number) {
  const history = existing.data.takeHistory ?? [];
  return { takeHistory: [...history, take], activeTakeIndex: history.length, outputAssets: take.outputAssets, lastCostUsd: total };
}
