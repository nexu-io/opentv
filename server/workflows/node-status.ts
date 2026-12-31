import type { CanvasNode, CanvasNodeData, NodeStatus, WorkflowJob } from '../../shared/types.ts';

export const transientExecutionKeys = new Set([
  'status', 'lastJobId', 'videoOrderCheck', 'lastDurationMs', 'errorMessage', 'errorCode', 'rejectedImage', 'batchWarning',
  'stale', 'staleReason', 'staleSince', 'settingsWarning',
]);

function sameMediaSelection(previous: CanvasNodeData, incoming: CanvasNodeData) {
  const selected = previous.takeHistory?.at(previous.activeTakeIndex ?? -1);
  const outputs = previous.outputAssets ?? [];
  return selected && previous.lastJobId === incoming.lastJobId &&
    selected.id === incoming.takeHistory?.at(incoming.activeTakeIndex ?? -1)?.id &&
    outputs.length === (incoming.outputAssets?.length ?? 0) &&
    outputs.every((asset, index) => asset.id === incoming.outputAssets?.[index]?.id);
}

function settingsDiffer({ type, data }: CanvasNode) {
  const take = data.takeHistory?.at(data.activeTakeIndex ?? -1);
  if (!take || (type !== 'image' && type !== 'video')) return false;
  const normalize = (value?: string) => typeof value === 'string' && value.trim().toLowerCase();
  const current = normalize(data.resolution);
  const recorded = normalize(take.resolution);
  return Boolean(current && recorded && current !== recorded) ||
    (type === 'video' && data.mode !== 'upscale' && take.mode !== 'upscale' &&
      typeof data.durationSec === 'number' && typeof take.durationSec === 'number' && data.durationSec !== take.durationSec);
}

// A reloaded client echoes the extra warning. Preserve the cleared fields separately from ordinary edits.
function withoutSettingsWarning(data: CanvasNodeData, previous = data): CanvasNodeData {
  if (!data.settingsWarning) return data;
  const { settingsWarning, ...rest } = data;
  const saved = settingsWarning as Partial<CanvasNodeData>;
  if (!data.stale || data.staleReason !== previous.staleReason || data.staleSince !== previous.staleSince) return rest;
  return { ...rest, stale: saved.stale, staleReason: saved.staleReason, staleSince: saved.staleSince };
}

function sameResult(previous: CanvasNodeData, data: CanvasNodeData) {
  return sameMediaSelection(previous, data) && previous.takeHistory?.length === data.takeHistory?.length;
}

// Server-side selection and delivery can bypass client saves.
export function settleSettingsWarnings(nodes: CanvasNode[], existing: CanvasNode[]) {
  if (!nodes.some(node => node.data.settingsWarning)) return nodes;
  const prior = new Map(existing.map(node => [node.id, node.data]));
  return nodes.map(node => {
    if (!node.data.settingsWarning) return node;
    const previous = prior.get(node.id);
    if (previous && sameResult(previous, node.data) && node.data.stale && settingsDiffer(node)) return node;
    return { ...node, data: withoutSettingsWarning(node.data) };
  });
}

export function retainOrderState(incoming: CanvasNode, previous: CanvasNodeData, mediaBatches: boolean, historyRestore = false) {
  const { data } = incoming;
  if (data.settingsWarning) incoming = { ...incoming, data: withoutSettingsWarning(data, historyRestore ? data : previous) };
  const merged = mergeOrderState(incoming, withoutSettingsWarning(previous), mediaBatches, historyRestore);
  if (historyRestore || !previous.stale || merged.data.stale ||
    (previous.status !== 'completed' && previous.status !== 'error') ||
    !sameResult(previous, merged.data) || !settingsDiffer(merged)) return merged;
  const { stale, staleReason, staleSince } = merged.data;
  return { ...merged, data: { ...merged.data, settingsWarning: { stale, staleReason, staleSince },
    stale: true, staleReason: previous.staleReason, staleSince: previous.staleSince } };
}

function mergeOrderState(incoming: CanvasNode, previous: CanvasNodeData, mediaBatches: boolean, historyRestore = false) {
  const { batchWarning, videoOrderCheck, status, errorMessage, errorCode } = previous;
  const { data } = incoming;
  const settledMedia = mediaBatches && (incoming.type === 'image' || incoming.type === 'video') &&
    (status === 'completed' || status === 'error');
  const history = previous.takeHistory;
  const sent = data.takeHistory;
  // Undo can restore a different selection from before recovery appended a take.
  // Resolve an implicit selection against that snapshot before extending it.
  const restored = settledMedia && history && sent && sent.length > 0 && history.length > sent.length &&
    sent.every((take, index) => take.id === history[index].id)
    ? { takeHistory: history, activeTakeIndex: data.activeTakeIndex ?? sent.length - 1 }
    : undefined;
  // A lookup in an older renderer can write running, error or completed for the same selection.
  if (settledMedia && sameMediaSelection(previous, data)) {
    // Legacy Undo restores the settled order fields. Only protect a cleared
    // warning when the save carries a lookup update or predates its delivery.
    const lookup = data.status !== status || data.errorMessage !== errorMessage || data.errorCode !== errorCode || restored;
    return { ...incoming, data: { ...data, status, errorMessage, errorCode, batchWarning, videoOrderCheck,
      ...(previous.stale && !data.stale && !historyRestore && lookup && {
        stale: true, staleReason: previous.staleReason, staleSince: previous.staleSince,
      }),
      ...restored } };
  }
  if (!restored && data.batchWarning === batchWarning && data.videoOrderCheck === videoOrderCheck) return incoming;
  return { ...incoming, data: { ...data, batchWarning, videoOrderCheck, ...restored } };
}

export function classifyNodeStatusPatch(extra: Partial<CanvasNodeData>) {
  for (const key of Object.keys(extra)) {
    if (key !== 'adaptFrameReview' && !transientExecutionKeys.has(key)) return 'node_output';
  }
  return 'transient';
}

function hasNodeOutput(node: CanvasNode): boolean {
  return Boolean(
    (node.data.outputAssets && node.data.outputAssets.length > 0) ||
      (typeof node.data.outputText === 'string' && node.data.outputText.length > 0),
  );
}

export function settledIdleStatus(node: CanvasNode): NodeStatus {
  return hasNodeOutput(node) ? 'completed' : 'idle';
}

export function staleErrorUpdates(nodes: CanvasNode[], planned: (id: string) => boolean) {
  const updates = new Map<string, { status: (node: CanvasNode) => NodeStatus; extra: Partial<CanvasNodeData> }>();
  for (const { id, data } of nodes) {
    if (!planned(id) || !(data.status === 'error' || data.errorMessage || data.errorCode)) continue;
    updates.set(id, {
      status: node => node.data.status === 'error' ? settledIdleStatus(node) : node.data.status,
      extra: { errorMessage: undefined },
    });
  }
  return updates;
}

export function finishUnstartedJob(existingJob: WorkflowJob, frameError: string | undefined, cancelledMessage: string): WorkflowJob {
  return {
    ...existingJob,
    status: frameError ? 'error' : 'cancelled',
    progress: 100,
    queueAhead: undefined,
    queueReason: undefined,
    videoDispatch: undefined,
    error: frameError,
    message: frameError ?? cancelledMessage,
    finishedAt: new Date().toISOString(),
  };
}
