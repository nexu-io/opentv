import { compatibleApiBase, referenceProtocol } from '../../shared/video-references.ts';
import { createHash } from 'node:crypto';
import type { VideoOrder } from '../../shared/types.ts';
import type { VideoGenerationRequest } from './store.ts';
import { FailedVideoOrderReplayError } from './errors.ts';
import type { VideoOrderUpdate } from './media-recovery.ts';

type Protocol = NonNullable<VideoOrder['compatible']>['protocol'];
export type VideoLookup = Pick<VideoGenerationRequest, 'onProgress' | 'onProgressUpdate' | 'onTerminalError'> & {
  baseUrl: string; apiKey?: string; model: string; signal: AbortSignal;
  update: VideoOrderUpdate; once?: boolean;
};

export function videoChannelHash(providerId: string, protocol: Protocol, baseUrl: string, apiKey?: string) {
  const endpoint = protocol === 'runway-video' || referenceProtocol(protocol)
    ? new URL(compatibleApiBase(baseUrl)).href : protocol.endsWith('-upscale') ? new URL(baseUrl).href : baseUrl;
  return createHash('sha256').update(JSON.stringify([
    providerId, protocol, endpoint.trim().replace(/\/+$/, ''), apiKey?.trim(),
  ])).digest('hex');
}

// Persist acceptance before polling or observing cancellation, and completion before downloading.
export async function acceptedVideo(
  opts: VideoGenerationRequest & { baseUrl: string; apiKey?: string; model: string },
  tasks: VideoSubmissions, protocol: Protocol, taskId: string, signal: AbortSignal,
  lookup: (context: VideoLookup) => Promise<Buffer | undefined>,
) {
  const { providerId, baseUrl, apiKey, model } = opts;
  const accountHash = videoChannelHash(providerId ?? '', protocol, baseUrl, apiKey);
  let actualCostUsd: number | undefined;
  const update: VideoOrderUpdate = async (status, cost, upscaleNeedsReview) => {
    if (status === 'failed') forgetFailedVideo(tasks, accountHash, taskId);
    if (status === 'succeeded') actualCostUsd = cost;
    if (providerId) await opts.onReceipt?.({
      taskId, status, modelId: model,
      ...(actualCostUsd === undefined ? { estimatedCostUsd: 0 } : { actualCostUsd }),
      compatible: { providerId, protocol, ...(upscaleNeedsReview && { upscaleNeedsReview }) },
      accountHash,
    });
  };
  try {
    await update('pending');
  } catch (error) {
    // The gateway may replay a failed ID for the same idempotency key even after a fresh POST.
    if (error instanceof FailedVideoOrderReplayError) {
      forgetFailedVideo(tasks, accountHash, taskId);
      opts.onDispatchRejected?.();
    }
    throw error;
  }
  signal.throwIfAborted();
  const buffer = await lookup({ ...opts, signal, update });
  if (!buffer) throw new Error('Missing compatible video output.');
  return { predictionId: taskId, actualCostUsd, outputs: [{ buffer, mimeType: 'video/mp4' }] };
}

type Submission = { fingerprint: string; channelHash?: string; id?: Promise<string> | string; rejected?: boolean };
const maxSubmissions = 10_000;
export type VideoSubmissions = Map<string, Submission>;

// Recovery has the upstream ID but never the caller's raw idempotency key.
export function forgetFailedVideo(tasks: VideoSubmissions, channelHash: string, taskId: string) {
  for (const [key, entry] of tasks) {
    if (entry.channelHash === channelHash && entry.id === taskId) tasks.delete(key);
  }
}

export function isSubmissionRejected(status: number) {
  return status >= 400 && status < 500 && status !== 408 && status !== 409;
}

// Hash the original bytes while building the form. Multipart boundaries vary across retries.
export function videoForm() {
  const body = new FormData();
  const parts: string[][] = [];
  function append(field: string, value: string | Buffer, filename?: string, type?: string) {
    if (typeof value === 'string') {
      body.append(field, value);
      parts.push([field, 'text', value]);
    } else {
      const view = value.buffer instanceof ArrayBuffer
        ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : new Uint8Array(value);
      body.append(field, new Blob([view], { type }), filename);
      parts.push([field, 'file', createHash('sha256').update(view).digest('hex')]);
    }
  }
  async function appendFile(field: string, file: Blob, filename: string, signal: AbortSignal) {
    const hash = createHash('sha256');
    for await (const chunk of file.stream()) {
      signal.throwIfAborted();
      hash.update(chunk);
    }
    body.append(field, file, filename);
    parts.push([field, 'file', hash.digest('hex')]);
  }
  return { append, appendFile, payload: () => ({ body, identity: JSON.stringify(parts) }) };
}

async function waitForSubmission(id: Promise<string>, signal?: AbortSignal) {
  if (!signal) return id;
  const aborted = Promise.withResolvers<never>();
  const cancel = () => aborted.reject(signal.reason);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await Promise.race([id, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

// Retain uncertain and accepted submissions until an explicit rejection or terminal failure.
export async function submitVideoOnce(
  tasks: VideoSubmissions,
  opts: { baseUrl: string; providerId?: string; apiKey?: string; idempotencyKey?: string; signal?: AbortSignal; onDispatchRejected?: () => void },
  protocol: Protocol,
  payload: string,
  submit: (rejected: () => void) => Promise<string>,
): Promise<string> {
  if (!opts.idempotencyKey) return submit(() => opts.onDispatchRejected?.());
  const key = createHash('sha256').update(JSON.stringify([
    opts.providerId, opts.baseUrl.trim().replace(/\/+$/, ''), opts.apiKey?.trim(), opts.idempotencyKey,
  ])).digest('hex');
  const signature = protocol + ':' + createHash('sha256').update(payload).digest('hex');
  opts.signal?.throwIfAborted();
  const previous = tasks.get(key);
  if (previous) {
    if (!previous.id) throw new Error('Video submission outcome unknown. Check the provider before starting a new order.');
    if (previous.fingerprint !== signature) throw new Error('Video idempotency key already used for a different request.');
    if (typeof previous.id === 'string') return previous.id;
    try {
      return await waitForSubmission(previous.id, opts.signal);
    } catch (error) {
      if (previous.rejected) opts.onDispatchRejected?.();
      throw error;
    }
  }
  // Never evict a receipt or unknown outcome to make room for another paid order.
  if (tasks.size >= maxSubmissions) {
    opts.onDispatchRejected?.();
    throw new Error('Video submission history is full. Check outstanding orders before restarting the server.');
  }
  const entry: Submission = {
    fingerprint: signature, channelHash: videoChannelHash(opts.providerId ?? '', protocol, opts.baseUrl, opts.apiKey),
  };
  tasks.set(key, entry);
  entry.id = submit(() => {
    entry.rejected = true;
    tasks.delete(key);
    opts.onDispatchRejected?.();
  });
  try {
    entry.id = await entry.id;
    return entry.id;
  } catch (error) {
    // Do not retain raw errors, request bodies or references to a cancelled run.
    delete entry.id;
    throw error;
  }
}
