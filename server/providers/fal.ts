import { knownFailure, ResultUnavailableError, VideoRecoveryAccessError } from './errors.ts';
import { hash } from 'node:crypto';
import timers from 'node:timers/promises';
import { markRemoteSubmission, UserJobCancellation } from '../job-cancellation.ts';
import type { ModelDescriptor, ModelModality, ProviderConfig, VideoOrder } from '../../shared/types.ts';
import { downloadMediaOutput, toAtlasMediaInput } from './atlascloud.ts';
import type { VideoOrderUpdate, VideoReceipt } from './media-recovery.ts';
import { isSubmissionRejected, videoChannelHash } from './video-submission.ts';

export const DEFAULT_FAL_QUEUE_URL = 'https://queue.fal.run';
export const DEFAULT_FAL_CATALOG_URL = 'https://api.fal.ai';

const CATALOG_TTL_MS = 15 * 60_000;
let cachedFalModels: { key: string; fetchedAt: number; models: ModelDescriptor[] } | null = null;

function falHeaders(apiKey: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    Authorization: `Key ${apiKey}`,
    'User-Agent': 'OpenTV/1.0',
    ...extra,
  };
}

function classifyFalCategory(category: string, id: string): ModelModality | null {
  const text = `${category} ${id}`.toLowerCase().replace(/_/g, '-');
  if (/to-text|transcri|speech-recognition|embedding|segmentation/.test(text)) return null;
  if (/text-to-speech|text-to-audio|text-to-music|sound-effect|sfx|kokoro|elevenlabs/.test(text)) return 'audio';
  if (/text-to-video|image-to-video|reference-to-video|video/.test(text)) return 'video';
  if (/text-to-image|image-to-image|flux|kontext/.test(text)) return 'image';
  return null;
}

export function falCatalogUrl(baseUrl?: string): string {
  const base = baseUrl?.trim().replace(/\/+$/, '');
  if (!base || base === DEFAULT_FAL_QUEUE_URL || base === 'https://rest.alpha.fal.ai') {
    return `${DEFAULT_FAL_CATALOG_URL}/v1/models`;
  }
  return `${base.replace(/\/v1$/, '')}/v1/models`;
}

export async function listFalModels(options: {
  apiKey?: string;
  baseUrl?: string;
  forceRefresh?: boolean;
  preview?: boolean;
  signal?: AbortSignal;
  onCatalogError?: (error: unknown) => void;
} = {}): Promise<ModelDescriptor[]> {
  const catalogUrl = falCatalogUrl(options.baseUrl);
  const key = hash('sha256', JSON.stringify([catalogUrl, options.apiKey]));
  const cached = !options.preview && !options.forceRefresh && cachedFalModels?.key === key ? cachedFalModels : null;
  if (cached && Date.now() - cached.fetchedAt < CATALOG_TTL_MS) return cached.models;

  const models: ModelDescriptor[] = [];
  let cursor = '';
  try {
    for (let page = 0; page < 2; page++) {
      const params = new URLSearchParams({ limit: '100', status: 'active' });
      if (cursor) params.set('cursor', cursor);
      const res = await fetch(`${catalogUrl}?${params}`, {
        headers: {
          'User-Agent': 'OpenTV/1.0',
          Accept: 'application/json',
          ...(options.apiKey ? { Authorization: `Key ${options.apiKey}` } : {}),
        },
        signal: options.signal ?? AbortSignal.timeout(12_000),
      });
      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        if (options.preview) throw new Error(`Catalog HTTP ${res.status}`);
        return [];
      }
      const body = (await res.json()) as { models?: any[]; next_cursor?: string };
      if (options.preview && !Array.isArray(body?.models)) throw new Error('Invalid model catalog.');
      const rows = Array.isArray(body?.models) ? body.models : [];
      for (const row of rows) {
        const id = typeof row?.endpoint_id === 'string' ? row.endpoint_id : typeof row?.id === 'string' ? row.id : '';
        if (!id) continue;
        const meta = row?.metadata ?? row;
        const catStr = [meta?.category, ...(Array.isArray(row?.categories) ? row.categories : []), ...(Array.isArray(row?.tags) ? row.tags : [])]
          .filter(Boolean)
          .join(' ');
        const modality = classifyFalCategory(catStr, id);
        if (!modality) continue;
        const label = String(meta?.display_name ?? row?.displayName ?? row?.name ?? id);
        models.push({
          id: `fal:${id}`,
          name: label,
          displayName: label,
          providerId: 'fal',
          providerKind: 'fal',
          modality,
          categories: [String(meta?.category || modality).toUpperCase()],
          description: typeof meta?.description === 'string' ? meta.description.slice(0, 300) : undefined,
          costTier: 'standard',
          priceLabel: 'Fal BYOK',
        });
      }
      if (!body.next_cursor) break;
      cursor = String(body.next_cursor);
    }
    if (!options.preview) cachedFalModels = { key, fetchedAt: Date.now(), models };
    return models;
  } catch (error) {
    options.onCatalogError?.(error);
    return cached?.models ?? [];
  }
}

/** What `downloadMediaOutput` can read: an absolute web address, a data URL or bare base64. */
const isDownloadable = (output: string) => (/^https?:\/\//i.test(output) && URL.canParse(output)) ||
  /^data:[^;]+;base64,./is.test(output) || /^[A-Za-z0-9+/=\s]{64,}$/.test(output);

function extractFalOutputs(result: any, modality: ModelModality): string[] {
  const raw =
    result?.outputs ??
    (modality === 'image'
      ? result?.images ?? result?.image
      : modality === 'video'
        ? result?.video ?? result?.videos
        : result?.audio ?? result?.audio_file ?? result?.audios);
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list
    .flatMap((item) =>
      typeof item === 'string'
        ? [item]
        : item && typeof item === 'object' && typeof (item as { url?: unknown }).url === 'string'
          ? [(item as { url: string }).url]
          : [],
    )
    .map(url => url.trim())
    .filter(isDownloadable)
    .slice(0, 8);
}

function requestSignal(parent: AbortSignal | undefined, ms: number) {
  const timeout = AbortSignal.timeout(ms);
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
}

interface FalSubmission {
  request_id?: string;
  status_url?: string;
  response_url?: string;
  cancel_url?: string;
}

async function cancelFalRequest(task: FalSubmission, status: URL, apiKey: string) {
  if (typeof task.cancel_url !== 'string' || typeof task.request_id !== 'string' || !task.request_id) return;
  const url = URL.parse(task.cancel_url);
  if (!url || url.origin !== status.origin || url.username || url.password) return;
  if (!/^[\w-]+$/.test(task.request_id) || !status.pathname.endsWith(`/requests/${task.request_id}/status`) ||
      url.pathname !== status.pathname.replace(/\/status$/, '/cancel')) return;

  try {
    // A 202 only requests cancellation. Even a completed task can race the PUT.
    // Keep the local stop independent of the provider's response.
    const response = await fetch(url.href, {
      method: 'PUT', headers: falHeaders(apiKey), redirect: 'error', signal: AbortSignal.timeout(2_000),
    });
    await response.body?.cancel();
  } catch {
    // fail-open: cleanup must never replace the original cancellation.
  }
}

const falReqId = (s: FalSubmission, u: URL) =>
  typeof s.request_id === 'string' && s.request_id.trim() ? s.request_id.trim() : u.pathname.match(/\/requests\/([^/]+)\/status$/)?.[1] ?? '';

const trustedFalUrl = (raw: string | undefined, origin: string) => {
  const u = raw ? URL.parse(raw) : null;
  return u && u.origin === origin && !u.username && !u.password ? u : null;
};

// Fal answers 4xx for a request or result it no longer has. A key or billing problem says nothing about the video.
const isGone = (status: number) => status >= 400 && status < 500 && ![408, 425, 429].includes(status);

const falHttpError = (step: string, status: number) =>
  new (isGone(status) && ![401, 402, 403].includes(status) ? ResultUnavailableError : Error)(`fal ${step} HTTP ${status}`);

// Media links carry no key, so 401 and 403 mean that the link expired.
async function falDownload<T>(download: Promise<T>) {
  return download.catch((error: Error & { downloadStatus?: number }) => {
    throw isGone(error.downloadStatus ?? 0) ? new ResultUnavailableError(error.message, { cause: error }) : error;
  });
}

// A saved order's URLs lead only to its own origin, so `ownOrigin` checks each redirect before following it.
async function falGet(u: URL, key: string, signal: AbortSignal | undefined, ownOrigin = false) {
  for (let hops = 0; ; hops++) {
    const res = await fetch(u.href, { headers: falHeaders(key), redirect: ownOrigin ? 'manual' : 'follow', signal: requestSignal(signal, 30_000) });
    const location = ownOrigin && hops < 5 && [301, 302, 303, 307, 308].includes(res.status) && res.headers.get('location');
    const next = location ? trustedFalUrl(URL.parse(location, u)?.href, u.origin) : null;
    if (!next) return res;
    await res.body?.cancel().catch(() => {});
    u = next;
  }
}

export async function generateFalMedia(opts: {
  apiKey: string;
  model: string;
  modality: Exclude<ModelModality, 'text'>;
  prompt: string;
  image?: string | Buffer;
  extraParams?: Record<string, unknown>;
  baseUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  beforeSubmit?: () => Promise<void>;
  onSubmissionRejected?: () => Promise<void>;
  onAccepted?: (receipt: { requestId: string; statusUrl: string; responseUrl: string }) => Promise<void>;
  onCompleted?: () => Promise<void>;
  onFailed?: () => Promise<void>;
}): Promise<{ urls: string[]; requestId: string }> {
  const queueBase = (opts.baseUrl || DEFAULT_FAL_QUEUE_URL).replace(/\/$/, '');
  const modelId = opts.model.startsWith('fal:') ? opts.model.slice(4) : opts.model;
  const headers = falHeaders(opts.apiKey, { 'Content-Type': 'application/json' });

  const isElevenLabsSfx = /(?:^|\/)elevenlabs\/sound-effects(?:\/|$)/i.test(modelId);
  const isKokoro = /(?:^|\/)kokoro(?:[-_./]|$)/i.test(modelId);
  const useTextField = opts.modality === 'audio' && (isElevenLabsSfx || (modelId.includes('tts') && !isKokoro));

  const payload: Record<string, unknown> = {
    ...(opts.extraParams ?? {}),
    [useTextField ? 'text' : 'prompt']: opts.prompt,
  };
  if (opts.image) {
    payload.image_url = await toAtlasMediaInput(opts.image);
  }

  opts.signal?.throwIfAborted();
  await opts.beforeSubmit?.();
  if (opts.signal?.aborted) {
    await opts.onSubmissionRejected?.();
    opts.signal.throwIfAborted();
  }
  markRemoteSubmission(opts.signal);
  const submitRes = await fetch(`${queueBase}/${modelId}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    // A redirected submission could place a second paid order.
    ...(opts.onAccepted ? { redirect: 'manual' as const } : {}),
    signal: requestSignal(opts.signal, 90_000),
  });
  if (!submitRes.ok) {
    if (isSubmissionRejected(submitRes.status)) {
      await opts.onSubmissionRejected?.();
    }
    const errText = await submitRes.text().catch(() => '');
    throw new Error(`fal submit HTTP ${submitRes.status}: ${errText.slice(0, 300)}`);
  }
  const submitted = (await submitRes.json()) as FalSubmission;
  if (!submitted.status_url || !submitted.response_url) {
    throw new Error('fal did not return queue status/response URLs');
  }
  const expectedOrigin = new URL(queueBase).origin;
  const statusUrl = trustedFalUrl(submitted.status_url, expectedOrigin);
  const responseUrl = trustedFalUrl(submitted.response_url, expectedOrigin);
  if (!statusUrl || !responseUrl) {
    throw new Error('fal returned untrusted queue URL');
  }
  // Gateways may omit the ID. The order is paid for, so name it after its status URL.
  const requestId = falReqId(submitted, statusUrl) || `fal-${hash('sha256', statusUrl.href).slice(0, 24)}`;
  await opts.onAccepted?.({ requestId, statusUrl: statusUrl.href, responseUrl: responseUrl.href });

  const deadline = Date.now() + (opts.timeoutMs ?? (opts.modality === 'video' ? 300_000 : 180_000));
  let generationError: unknown;
  try {
    for (;;) {
      opts.signal?.throwIfAborted();
      if (Date.now() >= deadline) throw new Error(`fal ${opts.modality} generation timed out`);
      await timers.setTimeout(2_500, undefined, { signal: opts.signal });
      const statusRes = await falGet(statusUrl, opts.apiKey, opts.signal);
      if (!statusRes.ok) {
        if (statusRes.status >= 500 || statusRes.status === 429) continue;
        throw falHttpError('status poll', statusRes.status);
      }
      const statusJson = (await statusRes.json()) as { status?: string; error?: unknown };
      if (statusJson.status === 'COMPLETED') {
        generationError = statusJson.error;
        break;
      }
      if (!['IN_QUEUE', 'IN_PROGRESS'].includes(String(statusJson.status))) {
        throw new Error(`fal returned unexpected status: ${statusJson.status}`);
      }
    }
  } catch (error) {
    if (opts.signal?.reason instanceof UserJobCancellation) {
      await cancelFalRequest(submitted, statusUrl, opts.apiKey);
    }
    throw error;
  }

  if (generationError) {
    await opts.onFailed?.();
    throw knownFailure(new Error(`fal generation failed: ${JSON.stringify(generationError)}`), 'upstream_task_failed');
  }
  await opts.onCompleted?.();
  // Once completion is known, stopping the download cannot cancel generation.
  opts.signal?.throwIfAborted();
  const urls = await fetchFalUrls(responseUrl, opts.apiKey, opts.modality, opts.signal);
  return { urls, requestId };
}

async function fetchFalUrls(
  u: URL, key: string, mod: Exclude<ModelModality, 'text'>, sig?: AbortSignal, ownOrigin?: boolean,
): Promise<string[]> {
  const res = await falGet(u, key, sig, ownOrigin);
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw falHttpError('result fetch', res.status);
  }
  // A broken connection fails here and can be retried. An answer that arrived but holds no usable media cannot.
  const body = await res.text();
  let result: unknown;
  try {
    result = JSON.parse(body);
  } catch (error) {
    throw new ResultUnavailableError('fal completed without a readable result', { cause: error });
  }
  const urls = extractFalOutputs(result, mod);
  if (!urls.length) throw new ResultUnavailableError('fal completed without usable media output');
  return urls;
}

export async function generateFalVideoWithReceipts(o: {
  providerId: string; apiKey: string; model: string; prompt: string; image?: string | Buffer;
  extraParams?: Record<string, unknown>; baseUrl?: string; signal?: AbortSignal;
  beforeDispatch?: () => Promise<void>; onReceipt?: (r: VideoReceipt) => Promise<void>; onDispatchRejected?: () => void;
}): Promise<{ downloaded: Array<{ buffer: Buffer; mimeType: string; sourceUrl?: string }>; requestId: string }> {
  await o.beforeDispatch?.();
  const base = (o.baseUrl || DEFAULT_FAL_QUEUE_URL).trim().replace(/\/+$/, '');
  const accountHash = videoChannelHash(o.providerId, 'fal-video', base, o.apiKey);
  const compatible = { providerId: o.providerId, protocol: 'fal-video' as const };
  let acc: { requestId: string; statusUrl: string; responseUrl: string } | undefined;
  let status: VideoReceipt['status'] = 'pending';
  const emit = (p: Partial<VideoReceipt> & Pick<VideoReceipt, 'taskId' | 'status'>) =>
    o.onReceipt?.({ modelId: o.model, estimatedCostUsd: 0, compatible, accountHash, ...p });
  const emitAcc = (next: VideoReceipt['status'], resultUnavailable?: true) => acc && emit({
    taskId: acc.requestId, status: status = next, waitTimedOut: undefined, resultUnavailable, falUrls: { statusUrl: acc.statusUrl, responseUrl: acc.responseUrl },
  });
  const generated = generateFalMedia({
    apiKey: o.apiKey, model: o.model, modality: 'video', prompt: o.prompt, image: o.image,
    extraParams: o.extraParams, baseUrl: o.baseUrl, signal: o.signal,
    beforeSubmit: async () => { await emit({ taskId: '', status: 'pending', waitTimedOut: 'needs_reconciliation' }); },
    onSubmissionRejected: async () => { await emit({ taskId: '', status: 'failed', waitTimedOut: undefined }); o.onDispatchRejected?.(); },
    onAccepted: async (r) => { acc = r; await emitAcc('pending'); },
    onCompleted: async () => { await emitAcc('succeeded'); },
    onFailed: async () => { await emitAcc('failed'); },
  });
  try {
    const { urls, requestId } = await generated;
    const downloaded = await Promise.all(urls.map(u => falDownload(downloadMediaOutput(u, { signal: o.signal }))));
    return { downloaded, requestId };
  } catch (error) {
    if (error instanceof ResultUnavailableError) await emitAcc(status, true);
    throw error;
  }
}

export async function recoverFalVideo(
  o: VideoOrder, p: ProviderConfig | undefined, update: VideoOrderUpdate, sig?: AbortSignal,
  dl: (url: string, opts?: { signal?: AbortSignal }) => Promise<{ buffer: Buffer }> = downloadMediaOutput,
): Promise<Buffer | Buffer[] | undefined> {
  if (!o.taskId) return undefined;
  const base = (p?.baseUrl || DEFAULT_FAL_QUEUE_URL).trim().replace(/\/+$/, '');
  const origin = URL.parse(base)?.origin;
  if (!p?.enabled || p.kind !== 'fal' || p.id !== o.compatible?.providerId || !p.apiKey?.trim() || !origin ||
      videoChannelHash(p.id, 'fal-video', base, p.apiKey) !== o.accountHash) throw new VideoRecoveryAccessError(403);
  const sUrl = trustedFalUrl(o.fal?.statusUrl, origin), rUrl = trustedFalUrl(o.fal?.responseUrl, origin);
  if (!sUrl || !rUrl) throw new VideoRecoveryAccessError(403);
  if (o.status !== 'succeeded') {
    sig?.throwIfAborted();
    const sr = await falGet(sUrl, p.apiKey, sig, true);
    if (!sr.ok) {
      await sr.body?.cancel().catch(() => {});
      if (sr.status >= 500 || sr.status === 429) return undefined;
      throw falHttpError('status poll', sr.status);
    }
    const sj = (await sr.json()) as { status?: string; error?: unknown };
    if (sj.status === 'IN_QUEUE' || sj.status === 'IN_PROGRESS') {
      if (o.resultUnavailable) await update('pending');
      return undefined;
    }
    if (sj.status !== 'COMPLETED') throw new Error(`fal returned unexpected status: ${sj.status}`);
    if (sj.error) { await update('failed', undefined, undefined, `fal generation failed: ${JSON.stringify(sj.error)}`); return undefined; }
    await update('succeeded');
  }
  sig?.throwIfAborted();
  const urls = await fetchFalUrls(rUrl, p.apiKey, 'video', sig, true);
  const bufs: Buffer[] = [];
  for (const u of urls) {
    sig?.throwIfAborted();
    bufs.push((await falDownload(dl(u, { signal: sig }))).buffer);
  }
  return bufs.length === 1 ? bufs[0] : bufs;
}
