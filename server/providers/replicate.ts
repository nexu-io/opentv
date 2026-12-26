import { setTimeout as delay } from 'node:timers/promises';
import { fluxSchnell, replicateBase, seedanceLite, syncLip } from '../../shared/replicate.ts';
import type { ModelDescriptor } from '../../shared/types.ts';
import { readBoundedResponse } from '../projects/prism-templates.ts';
import { checkedImage } from './compatible-image.ts';
import { compatibleFetch, compatHeaders } from './compatible.ts';
import type { ImageGenerationRequest } from './image-request.ts';
import { isSubmissionRejected } from './video-submission.ts';

type Channel = { baseUrl: string; apiKey?: string };
type Client = Channel & { signal: AbortSignal };
type Job = { id?: unknown; model?: unknown; status?: unknown; output?: unknown; error?: unknown };
const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(id);

export function replicateSignal(signal?: AbortSignal, ms = 30 * 60_000) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function endpoint({ baseUrl, apiKey }: Channel) {
  const base = replicateBase(baseUrl);
  if (!base || !apiKey?.trim()) throw new Error('Use https://api.replicate.com and a Replicate API token.');
  return base;
}

// Do not surface remote error bodies, uploaded file URLs or signed delivery URLs in logs.
async function request(opts: Client, path: string, body?: FormData | string, rejected?: () => void) {
  const base = endpoint(opts);
  const signal = replicateSignal(opts.signal, body instanceof FormData ? 120_000 : 30_000);
  const response = await compatibleFetch(base + path, {
    method: body ? 'POST' : 'GET', body, signal, redirect: 'error',
    headers: compatHeaders(opts.apiKey, typeof body === 'string' ? { 'Content-Type': 'application/json' } : {}),
  }).catch(() => {
    opts.signal.throwIfAborted();
    throw new Error('Replicate did not confirm the request. Check the account before retrying.');
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    if (isSubmissionRejected(response.status)) rejected?.();
    throw new Error('Replicate request failed (HTTP ' + response.status + ').');
  }
  try {
    const data: unknown = JSON.parse((await readBoundedResponse(response, 2 * 1024 * 1024)).toString());
    if (data && typeof data === 'object' && !Array.isArray(data)) return data as Record<string, unknown>;
  } catch {
    opts.signal.throwIfAborted();
  }
  throw new Error('Invalid Replicate response.');
}

export async function testReplicate(opts: Channel & { signal?: AbortSignal }) {
  const account = await request({ ...opts, signal: replicateSignal(opts.signal, 12_000) }, '/account');
  if (typeof account.username !== 'string' || !account.username.trim()) throw new Error('Invalid Replicate account.');
}

export async function uploadReplicate(opts: Client, file: File) {
  const form = new FormData();
  form.append('content', file);
  const { id, urls } = await request(opts, '/files', form);
  if (!validId(id)) throw new Error('Invalid Replicate upload ID.');
  const path = '/files/' + id;
  const url = endpoint(opts) + path;
  if ((urls as { get?: unknown } | undefined)?.get !== url) throw new Error('Invalid Replicate upload URL.');
  return { url, remove: async () => {
    // Best effort. Uncertain and still-running predictions may need their uploads until expiry.
    try {
      const res = await compatibleFetch(url, { method: 'DELETE', headers: compatHeaders(opts.apiKey),
        signal: AbortSignal.timeout(5_000), redirect: 'error' });
      await res.body?.cancel();
      if (!res.ok && res.status !== 404) throw new Error('File deletion failed.');
    } catch {
      // A cleanup error must not replace a paid result or expose the private file URL.
      console.warn('Replicate upload cleanup did not complete. The upload will expire.');
    }
  } };
}

export async function startPrediction(opts: Client & { model: string }, input: Record<string, unknown>, rejected?: () => void) {
  if (![fluxSchnell, seedanceLite, syncLip].includes(opts.model)) throw new Error('Unsupported Replicate model.');
  const job: Job = await request(opts, '/models/' + opts.model + '/predictions', JSON.stringify({ input }), rejected);
  if (!validId(job.id)) throw new Error('Replicate prediction ID not confirmed. Check your account before retrying.');
  return { ...job, id: job.id };
}

export async function waitPrediction(opts: Client & { model: string; once?: boolean; onProgress?: (status: string) => unknown },
  id: string, initial?: Job) {
  if (!validId(id)) throw new Error('Invalid Replicate prediction ID.');
  for (;;) {
    opts.signal.throwIfAborted();
    const job: Job = initial ?? await request(opts, '/predictions/' + id);
    if (job.id !== id || (job.model !== undefined && job.model !== opts.model)) throw new Error('Mismatched Replicate prediction.');
    if (job.status === 'succeeded' && !job.error) return { ok: true, output: job.output };
    if (job.status === 'failed' || job.status === 'canceled' || job.status === 'aborted') return { ok: false };
    if (job.status !== 'starting' && job.status !== 'processing') throw new Error('Unknown Replicate prediction status.');
    if (opts.once) return;
    await opts.onProgress?.(job.status);
    if (!initial) await delay(2000, undefined, { signal: opts.signal });
    initial = undefined;
  }
}

export async function replicateOutput(raw: unknown, limit: number, signal: AbortSignal) {
  const url = typeof raw === 'string' && URL.parse(raw);
  if (!url || url.protocol !== 'https:' || url.port || url.username || url.password || url.hash ||
      (url.hostname !== 'replicate.delivery' && !url.hostname.endsWith('.replicate.delivery'))) {
    throw new Error('Invalid Replicate delivery URL.');
  }
  try {
    const response = await compatibleFetch(url.href, { method: 'GET', redirect: 'error', signal: replicateSignal(signal, 120_000) });
    return await readBoundedResponse(response, limit);
  } catch {
    signal.throwIfAborted();
    throw new Error('Replicate output unavailable or expired.');
  }
}

export function replicateSeed(extra?: Record<string, unknown>) {
  if (Object.entries(extra ?? {}).some(([key, value]) => value !== undefined && (key !== 'seed' || !Number.isSafeInteger(value)))) {
    throw new Error('Replicate accepts an optional integer seed only.');
  }
  return extra?.seed;
}

export async function generateReplicateImage(opts: ImageGenerationRequest & Channel & {
  model: string; descriptor?: ModelDescriptor; n?: number;
}) {
  endpoint(opts);
  const n = opts.n ?? 1;
  if (opts.model !== fluxSchnell || (opts.descriptor && opts.descriptor.id !== opts.model) ||
      !opts.prompt.trim() || opts.resolvedMask || opts.negativePrompt?.trim() || !Number.isInteger(n) || n < 1 || n > 4) {
    throw new Error('Use a FLUX text prompt and one to four images without additional inputs.');
  }
  const ratio = opts.aspectRatio?.trim();
  const input = { prompt: opts.prompt, seed: replicateSeed(opts.extraParams), num_outputs: n, output_format: 'png', megapixels: '1',
    aspect_ratio: !ratio || ratio === 'auto' || ratio === 'adaptive' ? '1:1' : ratio };
  const client = { ...opts, signal: replicateSignal(opts.signal, 180_000) };
  client.signal.throwIfAborted();
  await opts.beforeDispatch?.();
  client.signal.throwIfAborted();
  const initial = await startPrediction(client, input, opts.onDispatchRejected);
  const result = await waitPrediction(client, initial.id, initial);
  if (!result?.ok || !Array.isArray(result.output) || result.output.length !== n) throw new Error('Replicate did not return all images.');
  const images = [];
  for (const url of result.output) {
    const bytes = await replicateOutput(url, 30 * 1024 * 1024, client.signal);
    images.push(await checkedImage(bytes, client.signal, 'png'));
  }
  return images;
}
