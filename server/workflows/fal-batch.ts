import type { AssetRef, CanvasNode, ProjectMetadata, VideoOrder } from '../../shared/types.ts';
import type { ExecutionReceipt } from './execution-guard.ts';

export interface FalBatchResume {
  batchId: string;
  startIndex: number;
  savedRefs: AssetRef[];
}

function savedAssets(o: VideoOrder, n: CanvasNode): [AssetRef[], number] | undefined {
  const h = n.data.takeHistory ?? [], idx = h.findIndex(t => t.id === o.take.id);
  if (idx < 0) return;
  const a = o.take.outputAssets?.length ? o.take.outputAssets : h[idx].outputAssets;
  return a?.length ? [a, idx] : undefined;
}

function collectBatch(orders: VideoOrder[], n: CanvasNode, limit: number, partial: boolean) {
  const byIdx = new Map<number, VideoOrder>();
  for (const o of orders) if (o.status === 'saved' && o.fal) byIdx.set(o.fal.index, o);
  const refs: AssetRef[] = [];
  let done = 0, maxIdx = -1;
  for (let i = 0; i < limit; i++) {
    const s = byIdx.get(i);
    if (!s) { if (partial) break; return; }
    const found = savedAssets(s, n);
    if (!found) return;
    maxIdx = Math.max(maxIdx, found[1]);
    refs.push(...found[0]);
    done++;
  }
  return { refs, done, maxIdx };
}

function sameFalInputKey(o: VideoOrder, inputKey: string): boolean {
  if (o.inputKey === inputKey) return true;
  if (!o.inputKey) return false;
  try {
    const a = JSON.parse(o.inputKey) as unknown[], b = JSON.parse(inputKey) as unknown[];
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    if (JSON.stringify(a.slice(1)) !== JSON.stringify(b.slice(1))) return false;
    const orderModel = (a[0] as string) || o.take.modelId?.trim().replace(/^opendesign:/i, '').toLowerCase() || '';
    const nextModel = (b[0] as string) || '';
    return !nextModel || nextModel === orderModel;
  } catch {
    // fail-open: non-JSON legacy input keys fall back to exact string comparison above
    return false;
  }
}

export function falResumeState(
  p: ProjectMetadata, n: CanvasNode, cId: string, inputKey: string, prompt: string, count: number, sup?: VideoOrder,
): FalBatchResume | undefined {
  if (count < 2) return;
  const orders = p.videoOrders?.filter(o => o.canvasId === cId && o.nodeId === n.id && o.fal);
  if (!orders?.length) return;
  const a = sup ?? orders.findLast(o => !(!o.taskId && o.status === 'failed'));
  if (!a?.fal || (!sup && a.supersededBy) || a.fal.total !== count || !sameFalInputKey(a, inputKey) || a.take.prompt !== prompt ||
      (n.data.providerId && a.compatible?.providerId && n.data.providerId !== a.compatible.providerId)) return;
  const skip = new Set<string>();
  for (let cur = sup; cur && !skip.has(cur.id); cur = cur.fal?.replaces ? orders.find(o => o.id === cur!.fal!.replaces) : undefined) skip.add(cur.id);
  const batch = orders.filter(o => o.fal?.batchId === a.fal!.batchId && !o.supersededBy && !skip.has(o.id));
  if (batch.some(o => o.status === 'pending' || o.status === 'succeeded')) return;
  const res = collectBatch(batch, n, count, true);
  // A newer take ends the batch. The late video of a superseded order is only added to the history.
  const late = new Set(orders.filter(o => o.supersededBy).map(o => o.take.id));
  const newest = (n.data.takeHistory ?? []).findLastIndex(t => !late.has(t.id));
  if (!res || res.done === 0 || res.done >= count || (res.maxIdx >= 0 && res.maxIdx < newest)) return;
  return { batchId: a.fal.batchId, startIndex: res.done, savedRefs: res.refs };
}

export function falRecovery(p: ProjectMetadata, o: VideoOrder, n: CanvasNode): { historyOnly: boolean; prior?: AssetRef[] } {
  const f = o.fal;
  if (!f || o.supersededBy) return { historyOnly: Boolean(o.supersededBy) };
  if (f.index === 0 || f.index + 1 !== f.total) return { historyOnly: false };
  const batch = (p.videoOrders ?? []).filter(x => x.canvasId === o.canvasId && x.nodeId === o.nodeId && x.fal?.batchId === f.batchId && !x.supersededBy);
  const res = collectBatch(batch, n, f.index, false);
  return res ? { historyOnly: false, prior: res.refs } : { historyOnly: false };
}

export const isPartialFal = (o: VideoOrder) => Boolean(o.fal && !o.supersededBy && o.fal.index + 1 < o.fal.total);

export function canContinueFal(
  o: VideoOrder, switched: boolean, count: number, prompt?: string, key?: string, pid?: string,
): boolean {
  return Boolean(
    isPartialFal(o) && o.status !== 'failed' && (!switched || (key !== undefined && sameFalInputKey(o, key))) && o.fal!.total === count &&
    (prompt === undefined || o.take.prompt === prompt) &&
    (key === undefined || sameFalInputKey(o, key)) &&
    (!pid || !o.compatible?.providerId || pid === o.compatible.providerId),
  );
}

export async function rememberFalDigests(p: ProjectMetadata, o: VideoOrder, r: ExecutionReceipt, jobId: string, includeOwn = false) {
  const bId = o.fal?.batchId;
  if (!bId) return;
  const seen = new Set<string>();
  for (const x of p.videoOrders ?? []) {
    const d = x.completionDigest;
    if (d && !seen.has(d) && x.canvasId === o.canvasId && x.nodeId === o.nodeId && x.fal?.batchId === bId) {
      seen.add(d);
      if (includeOwn || d !== r.completionDigest) await r.rememberDigest(d, jobId);
    }
  }
}

export async function settleFalCompletion(
  getProject: () => Promise<ProjectMetadata>, videoOrder: VideoOrder | undefined, replacedFal: VideoOrder | undefined,
  r: ExecutionReceipt, jobId: string,
) {
  if (!videoOrder?.fal && !replacedFal) return;
  const latest = await getProject();
  if (videoOrder?.fal) await rememberFalDigests(latest, videoOrder, r, jobId);
  if (replacedFal) {
    await r.finishRecovered(replacedFal.jobId ?? replacedFal.id, replacedFal.completionDigest);
    await rememberFalDigests(latest, replacedFal, r, jobId, true);
  }
}

export function falReplacementChanged(o: VideoOrder, prompt: string, count: number, inputsChanged: boolean): boolean {
  return Boolean(o.status === 'succeeded' || o.resultUnavailable || inputsChanged || o.take.prompt !== prompt || (o.fal && o.fal.total !== count));
}

export async function checkFalBatchReplay(
  p: ProjectMetadata, n: CanvasNode, cId: string, r: ExecutionReceipt, inputKey: string, prompt: string, count: number, sup?: VideoOrder,
) {
  const digest = r.completionDigest;
  if (!digest) return;
  const orders = p.videoOrders?.filter(o => o.canvasId === cId && o.nodeId === n.id && o.fal);
  const owned = orders?.findLast(o => o.completionDigest === digest && o.status !== 'failed');
  if (!owned?.fal) return;
  const batch = orders!.filter(o => o.fal?.batchId === owned.fal!.batchId && !o.supersededBy);
  const doneOrder = batch.findLast(o => o.status === 'saved' && o.fal!.index + 1 === o.fal!.total);
  const ownerJob = doneOrder?.jobId ?? owned.jobId ?? owned.id;
  if (owned.supersededBy || doneOrder) {
    await rememberFalDigests(p, owned, r, ownerJob, true);
    throw new Error(`Job ${ownerJob} already completed. Inspect the node output instead of repeating the request.`);
  }
  if (batch.some(o => o.status === 'saved')) {
    const resume = falResumeState(p, n, cId, inputKey, prompt, count, sup);
    if (!resume || resume.batchId !== owned.fal.batchId) {
      throw new Error(`Job ${ownerJob} already completed. Inspect the node output instead of repeating the request.`);
    }
  }
}

export function falOrder(
  base: VideoOrder, urls: { statusUrl: string; responseUrl: string } | undefined,
  batchId: string, index: number, total: number, replaces?: string,
): { order: VideoOrder; rejected: boolean; supersede: boolean } {
  if (base.compatible?.protocol !== 'fal-video') return { order: base, rejected: false, supersede: true };
  const order: VideoOrder = { ...base, fal: { ...urls, batchId, index, total, ...(replaces ? { replaces } : {}) } };
  return !base.taskId && base.status === 'failed'
    ? { order: { ...order, status: 'failed', waitTimedOut: undefined }, rejected: true, supersede: false }
    : { order, rejected: false, supersede: false };
}
