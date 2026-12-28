import { hash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readBoundedResponse } from '../projects/prism-templates.ts';
import { compatibleFetch } from './compatible.ts';
import { detectBufferMimeType, knownMimeTypeFromPath } from './media-mime.ts';
import {
  cleanModelHubError,
  freshModelHubSpecs,
  listModelHubModels,
  modelHubHeaders,
  modelHubSignal,
  readModelHubErrorDetail,
  readModelHubJson,
  verifyModelHubApiKey,
  type ModelHubFetcher,
  type ModelHubModelSpec,
} from './modelhub-catalog.ts';
import { DEFAULT_MODELHUB_BASE_URL, modelHubBaseUrl } from './modelhub-config.ts';
import type { VideoReceipt } from './media-recovery.ts';
import {
  acceptedVideo,
  isSubmissionRejected,
  submitVideoOnce,
  videoForm,
  type VideoLookup,
  type VideoSubmissions,
} from './video-submission.ts';

export { DEFAULT_MODELHUB_BASE_URL, listModelHubModels, modelHubBaseUrl, verifyModelHubApiKey };
export type { ModelHubFetcher };

const TERMINAL_FAILURES = ['failed', 'cancelled', 'canceled', 'error', 'expired'];
const MAX_SUBMISSIONS = 10_000;

type MediaKind = 'image' | 'video' | 'audio';
type ResolvedInput =
  | { kind: 'url'; url: string }
  | { kind: 'file'; buffer: Buffer; mimeType: string; filename: string };

export interface ModelHubMediaOptions {
  apiKey: string;
  model: string;
  modality: MediaKind;
  prompt: string;
  mode?: string;
  image?: string | Buffer;
  images?: Array<string | Buffer>;
  lastImage?: string | Buffer;
  video?: string | Buffer;
  videos?: Array<string | Buffer>;
  audio?: string | Buffer;
  audios?: Array<string | Buffer>;
  voice?: string;
  aspectRatio?: string;
  resolution?: string;
  duration?: number;
  generateAudio?: boolean;
  extraParams?: Record<string, unknown>;
  baseUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  pollMs?: number;
  fetcher?: ModelHubFetcher;
  providerId?: string;
  idempotencyKey?: string;
  beforeDispatch?: () => Promise<void>;
  onDispatchRejected?: () => void;
  onTerminalError?: (error: unknown) => void;
  onProgress?: (status: string) => void | Promise<void>;
  onReceipt?: (receipt: VideoReceipt) => Promise<void>;
}

export interface ModelHubMediaOutput {
  buffer: Buffer;
  mimeType: string;
  sourceUrl?: string;
}

export function stripModelHubPrefix(model: string): string {
  return model.startsWith('modelhub:') ? model.slice('modelhub:'.length) : model;
}

function httpsOutput(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const parsed = URL.parse(value.trim());
  return parsed?.protocol === 'https:' && !parsed.username && !parsed.password ? parsed.href : undefined;
}

function extensionForMime(mimeType: string, kind: MediaKind): string {
  const sub = mimeType.split('/')[1]?.split(';')[0]?.toLowerCase() ?? '';
  if (sub === 'jpeg') return 'jpg';
  if (sub === 'mpeg') return 'mp3';
  if (sub === 'quicktime') return 'mov';
  if (sub && /^[a-z0-9]+$/.test(sub)) return sub;
  return kind === 'video' ? 'mp4' : kind === 'audio' ? 'mp3' : 'png';
}

async function resolveMediaInput(
  value: string | Buffer,
  kind: MediaKind,
  field: string,
  signal?: AbortSignal,
): Promise<ResolvedInput> {
  if (Buffer.isBuffer(value)) {
    const mimeType = detectBufferMimeType(value, kind);
    return { kind: 'file', buffer: value, mimeType, filename: `${field}.${extensionForMime(mimeType, kind)}` };
  }
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`ModelHub ${field} input is empty.`);
  if (/^https?:\/\//i.test(trimmed)) {
    const safe = httpsOutput(trimmed);
    if (!safe) throw new Error(`ModelHub ${field} requires a public https:// URL without embedded credentials.`);
    return { kind: 'url', url: safe };
  }
  const dataUri = /^data:([^;,]+);base64,(.+)$/is.exec(trimmed);
  if (dataUri) {
    const buffer = Buffer.from(dataUri[2], 'base64');
    const mimeType = dataUri[1].trim().toLowerCase() || detectBufferMimeType(buffer, kind);
    return { kind: 'file', buffer, mimeType, filename: `${field}.${extensionForMime(mimeType, kind)}` };
  }
  const buffer = await readFile(trimmed, { signal });
  const mimeType = knownMimeTypeFromPath(trimmed) ?? detectBufferMimeType(buffer, kind);
  const baseName = path.basename(trimmed) || `${field}.${extensionForMime(mimeType, kind)}`;
  return { kind: 'file', buffer, mimeType, filename: baseName };
}

function matchEnum(value: string | undefined, allowed?: string[]): string | undefined {
  if (!value?.trim()) return undefined;
  if (!allowed?.length) return value.trim();
  const lower = value.trim().toLowerCase();
  return allowed.find((item) => item.toLowerCase() === lower) ?? value.trim();
}

function dedupeRawInputs(values: Array<string | Buffer | undefined>): Array<string | Buffer> {
  const result: Array<string | Buffer> = [];
  const seenStrings = new Set<string>();
  for (const item of values) {
    if (item === undefined) continue;
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (!trimmed || seenStrings.has(trimmed)) continue;
      seenStrings.add(trimmed);
      result.push(trimmed);
    } else if (!result.includes(item)) {
      result.push(item);
    }
  }
  return result;
}

function retryNote(modality: MediaKind): string {
  return modality === 'video'
    ? 'Retrying this node checks the same generation; it does not submit a new one.'
    : 'The original request may already have been charged. Retrying submits a new request, so check your ModelHub account first.';
}

function unknownSubmission(detail?: string): Error {
  return new Error(
    `ModelHub submission result is unknown${detail ? `: ${detail}` : ''}. ` +
    'It was not resubmitted. Check ModelHub before starting a new order.',
  );
}

interface PreparedRequest {
  endpoint: string;
  body: string | FormData;
  headers: Record<string, string>;
  identity: string;
}

async function resolveModelSpec(opts: ModelHubMediaOptions, modelId: string): Promise<ModelHubModelSpec | undefined> {
  let specs = freshModelHubSpecs(opts.baseUrl);
  if (!specs) {
    await listModelHubModels({ apiKey: opts.apiKey, baseUrl: opts.baseUrl, signal: opts.signal, fetcher: opts.fetcher });
    specs = freshModelHubSpecs(opts.baseUrl);
  }
  return specs?.get(modelId);
}

export async function prepareModelHubRequest(opts: ModelHubMediaOptions): Promise<PreparedRequest> {
  const modelId = stripModelHubPrefix(opts.model).trim();
  if (!modelId) throw new Error('ModelHub model id is required.');
  const prompt = opts.prompt.trim();
  if (!prompt) throw new Error(`ModelHub ${opts.modality} prompt is required.`);
  const origin = modelHubBaseUrl(opts.baseUrl);
  const spec = await resolveModelSpec(opts, modelId);

  if (opts.modality === 'video') {
    const requestedMode = (opts.mode ?? '').trim().toLowerCase();
    const allVideos = dedupeRawInputs([opts.video, ...(opts.videos ?? [])]);
    const allAudios = dedupeRawInputs([opts.audio, ...(opts.audios ?? [])]);
    const extraImages = dedupeRawInputs(opts.images ?? []).filter((item) => item !== opts.image && item !== opts.lastImage);
    const supportsFirstLast = !spec?.modes || spec.modes.includes('first_last_frames');
    const supportsOmni = !spec?.modes || spec.modes.includes('omni_reference');

    let functionMode: 'first_last_frames' | 'omni_reference' | undefined;
    if (requestedMode === 'first-last-frame' || requestedMode === 'first_last_frames') {
      functionMode = 'first_last_frames';
    } else if (requestedMode === 'reference-to-video' || requestedMode === 'omni_reference') {
      functionMode = 'omni_reference';
    } else if (opts.image && opts.lastImage && !extraImages.length && !allVideos.length && !allAudios.length) {
      functionMode = 'first_last_frames';
    } else if (!supportsOmni && supportsFirstLast) {
      functionMode = 'first_last_frames';
    } else if (opts.image || opts.lastImage || extraImages.length || allVideos.length || allAudios.length) {
      functionMode = 'omni_reference';
    }

    if (functionMode === 'first_last_frames' && !supportsFirstLast) {
      throw new Error(`ModelHub model "${modelId}" does not support first_last_frames mode; nothing was submitted.`);
    }
    if (functionMode === 'omni_reference' && !supportsOmni) {
      throw new Error(`ModelHub model "${modelId}" does not support omni_reference mode; nothing was submitted.`);
    }
    if (functionMode === 'first_last_frames' && (allVideos.length || allAudios.length)) {
      throw new Error(`ModelHub model "${modelId}" in first_last_frames mode does not accept video or audio references; nothing was submitted.`);
    }

    const imageInputs = functionMode === 'first_last_frames'
      ? [opts.image, opts.lastImage].filter((item): item is string | Buffer => item !== undefined)
      : dedupeRawInputs([opts.image, opts.lastImage, ...extraImages]);

    const resolvedImages = await Promise.all(
      imageInputs.map((item, i) => resolveMediaInput(item, 'image', `image_file_${i + 1}`, opts.signal)),
    );
    const resolvedVideos = await Promise.all(
      allVideos.map((item, i) => resolveMediaInput(item, 'video', `video_file_${i + 1}`, opts.signal)),
    );
    const resolvedAudios = await Promise.all(
      allAudios.map((item, i) => resolveMediaInput(item, 'audio', `audio_file_${i + 1}`, opts.signal)),
    );

    const ratio = matchEnum(opts.aspectRatio, spec?.ratios);
    const resolution = matchEnum(opts.resolution, spec?.resolutions);
    const duration = typeof opts.duration === 'number' && Number.isFinite(opts.duration) ? Math.round(opts.duration) : undefined;
    const hasFiles = [...resolvedImages, ...resolvedVideos, ...resolvedAudios].some((item) => item.kind === 'file');

    if (!hasFiles) {
      const payload: Record<string, unknown> = {
        model: modelId,
        prompt,
        ...(ratio ? { ratio } : {}),
        ...(resolution ? { resolution } : {}),
        ...(duration !== undefined ? { duration } : {}),
        ...(functionMode ? { functionMode } : {}),
        ...(opts.generateAudio !== undefined ? { generate_audio: opts.generateAudio } : {}),
      };
      resolvedImages.forEach((item, i) => { if (item.kind === 'url') payload[`image_file_${i + 1}`] = item.url; });
      resolvedVideos.forEach((item, i) => { if (item.kind === 'url') payload[`video_file_${i + 1}`] = item.url; });
      resolvedAudios.forEach((item, i) => { if (item.kind === 'url') payload[`audio_file_${i + 1}`] = item.url; });
      const body = JSON.stringify(payload);
      return {
        endpoint: `${origin}/v1/videos/generations`,
        body,
        headers: modelHubHeaders(opts.apiKey, { 'Content-Type': 'application/json' }),
        identity: body,
      };
    }

    const form = videoForm();
    form.append('model', modelId);
    form.append('prompt', prompt);
    if (ratio) form.append('ratio', ratio);
    if (resolution) form.append('resolution', resolution);
    if (duration !== undefined) form.append('duration', String(duration));
    if (functionMode) form.append('functionMode', functionMode);
    if (opts.generateAudio !== undefined) form.append('generate_audio', String(opts.generateAudio));
    const appendMedia = (prefix: string, items: ResolvedInput[]) => {
      items.forEach((item, i) => {
        const field = `${prefix}_${i + 1}`;
        if (item.kind === 'url') form.append(field, item.url);
        else form.append(field, item.buffer, item.filename, item.mimeType);
      });
    };
    appendMedia('image_file', resolvedImages);
    appendMedia('video_file', resolvedVideos);
    appendMedia('audio_file', resolvedAudios);
    const { body, identity } = form.payload();
    return {
      endpoint: `${origin}/v1/videos/generations`,
      body,
      headers: modelHubHeaders(opts.apiKey),
      identity,
    };
  }

  if (opts.modality === 'image') {
    const rawRefs = dedupeRawInputs([opts.image, ...(opts.images ?? [])]);
    const resolvedRefs = await Promise.all(
      rawRefs.map((item, i) => resolveMediaInput(item, 'image', `image_file_${i + 1}`, opts.signal)),
    );
    const ratio = matchEnum(opts.aspectRatio, spec?.ratios);
    const resolution = matchEnum(opts.resolution, spec?.resolutions);
    const quality = typeof opts.extraParams?.quality === 'string'
      ? matchEnum(opts.extraParams.quality, spec?.qualities)
      : undefined;
    const rawCount = Number(opts.extraParams?.image_count);
    const imageCount = Number.isFinite(rawCount) && rawCount > 0 ? Math.round(rawCount) : undefined;
    const endpoint = resolvedRefs.length ? `${origin}/v1/images/compositions` : `${origin}/v1/images/generations`;
    const hasFiles = resolvedRefs.some((item) => item.kind === 'file');

    if (!hasFiles) {
      const payload: Record<string, unknown> = {
        model: modelId,
        prompt,
        ...(ratio ? { ratio } : {}),
        ...(resolution ? { resolution } : {}),
        ...(quality ? { quality } : {}),
        ...(imageCount !== undefined ? { image_count: imageCount } : {}),
        ...(resolvedRefs.length ? { images: resolvedRefs.map((item) => (item as { url: string }).url) } : {}),
      };
      const body = JSON.stringify(payload);
      return {
        endpoint,
        body,
        headers: modelHubHeaders(opts.apiKey, { 'Content-Type': 'application/json' }),
        identity: `${endpoint}:${body}`,
      };
    }

    const form = videoForm();
    form.append('model', modelId);
    form.append('prompt', prompt);
    if (ratio) form.append('ratio', ratio);
    if (resolution) form.append('resolution', resolution);
    if (quality) form.append('quality', quality);
    if (imageCount !== undefined) form.append('image_count', String(imageCount));
    resolvedRefs.forEach((item, i) => {
      const field = `image_file_${i + 1}`;
      if (item.kind === 'url') form.append(field, item.url);
      else form.append(field, item.buffer, item.filename, item.mimeType);
    });
    const { body, identity } = form.payload();
    return {
      endpoint,
      body,
      headers: modelHubHeaders(opts.apiKey),
      identity: `${endpoint}:${identity}`,
    };
  }

  const voiceId = opts.voice?.trim();
  const maxDuration = typeof opts.duration === 'number' && Number.isFinite(opts.duration) && opts.duration > 0
    ? Math.max(1, Math.min(360, Math.round(opts.duration)))
    : undefined;
  const audioPayload: Record<string, unknown> = voiceId
    ? { model: modelId, mode: 'tts', voice_id: voiceId, text: prompt, ...(maxDuration ? { max_duration_seconds: maxDuration } : {}) }
    : { model: modelId, mode: 'omni_dubbing', prompt, ...(maxDuration ? { max_duration_seconds: maxDuration } : {}) };
  const body = JSON.stringify(audioPayload);
  return {
    endpoint: `${origin}/v1/audio/generations`,
    body,
    headers: modelHubHeaders(opts.apiKey, { 'Content-Type': 'application/json' }),
    identity: body,
  };
}

function extractTaskId(json: any): string {
  const raw = json?.task_id ?? json?.id ?? json?.data?.task_id ?? json?.data?.id;
  if (typeof raw !== 'string' && typeof raw !== 'number') return '';
  const value = String(raw).trim();
  return !value || value === '.' || value === '..' ? '' : value;
}

function extractVideoUrls(data: any): string[] {
  const candidates = [
    data?.video_url,
    data?.output?.video_url,
    data?.outputs?.video_url,
    data?.result?.video_url,
    data?.url,
    ...(Array.isArray(data?.videos) ? data.videos.map((v: any) => (typeof v === 'string' ? v : v?.url)) : []),
    ...(Array.isArray(data?.data) ? data.data.map((v: any) => (typeof v === 'string' ? v : v?.url ?? v?.video_url)) : []),
  ];
  return [...new Set(candidates.map(httpsOutput).filter((v): v is string => Boolean(v)))].slice(0, 8);
}

function extractAudioUrls(data: any): string[] {
  const candidates = [
    ...(Array.isArray(data?.outputs?.audio_urls) ? data.outputs.audio_urls : []),
    ...(Array.isArray(data?.output?.audio_urls) ? data.output.audio_urls : []),
    data?.outputs?.audio_url,
    data?.output?.audio_url,
    data?.audio_url,
    data?.url,
    ...(Array.isArray(data?.data) ? data.data.map((v: any) => (typeof v === 'string' ? v : v?.url ?? v?.audio_url)) : []),
  ];
  return [...new Set(candidates.map(httpsOutput).filter((v): v is string => Boolean(v)))].slice(0, 8);
}

function extractImageResults(json: any): { urls: string[]; buffers: ModelHubMediaOutput[] } {
  const urls: string[] = [];
  const buffers: ModelHubMediaOutput[] = [];
  const list = Array.isArray(json?.data) ? json.data
    : Array.isArray(json?.images) ? json.images
    : Array.isArray(json?.data?.images) ? json.data.images
    : [];
  for (const item of list.slice(0, 8)) {
    if (typeof item === 'string') {
      const url = httpsOutput(item);
      if (url) urls.push(url);
      continue;
    }
    if (item && typeof item === 'object') {
      const url = httpsOutput((item as { url?: unknown }).url);
      if (url) {
        urls.push(url);
        continue;
      }
      const b64 = (item as { b64_json?: unknown }).b64_json;
      if (typeof b64 === 'string' && b64.trim()) {
        const buffer = Buffer.from(b64.trim(), 'base64');
        if (buffer.length) {
          buffers.push({ buffer, mimeType: detectBufferMimeType(buffer, 'image') });
        }
      }
    }
  }
  return { urls, buffers };
}

async function dispatchBeforePost(opts: ModelHubMediaOptions, rejected: () => void): Promise<void> {
  try {
    opts.signal?.throwIfAborted();
    await opts.beforeDispatch?.();
    opts.signal?.throwIfAborted();
  } catch (error) {
    rejected();
    throw error;
  }
}

async function submitPost(
  opts: ModelHubMediaOptions,
  prepared: PreparedRequest,
  rejected: () => void,
): Promise<any> {
  const fetcher = opts.fetcher ?? compatibleFetch;
  let res: Response;
  try {
    res = await fetcher(prepared.endpoint, {
      method: 'POST',
      headers: prepared.headers,
      body: prepared.body,
      redirect: 'error',
      signal: modelHubSignal(opts.signal, 120_000),
    });
  } catch (error) {
    throw unknownSubmission(cleanModelHubError(error, opts.apiKey));
  }
  if (!res.ok) {
    const detail = await readModelHubErrorDetail(res, opts.apiKey);
    const message = `ModelHub submit error (${res.status})${detail ? `: ${detail}` : ''}`;
    if (isSubmissionRejected(res.status)) {
      rejected();
      throw new Error(message);
    }
    throw unknownSubmission(message);
  }
  try {
    return await readModelHubJson(res, opts.apiKey);
  } catch (error) {
    throw unknownSubmission(cleanModelHubError(error, opts.apiKey));
  }
}

type PollOptions = Pick<
  ModelHubMediaOptions,
  'apiKey' | 'baseUrl' | 'modality' | 'timeoutMs' | 'signal' | 'pollMs' | 'fetcher' | 'onTerminalError' | 'onProgress'
>;

async function pollTask(
  opts: PollOptions,
  taskId: string,
  update?: VideoLookup['update'],
  once = false,
): Promise<string[] | undefined> {
  const fetcher = opts.fetcher ?? compatibleFetch;
  const origin = modelHubBaseUrl(opts.baseUrl);
  const pathKind = opts.modality === 'audio' ? 'audio' : 'videos';
  const deadline = Date.now() + (opts.timeoutMs ?? 600_000);
  const pollInterval = opts.pollMs ?? (opts.modality === 'video' ? 5_000 : 3_000);

  for (;;) {
    opts.signal?.throwIfAborted();
    if (!once && Date.now() >= deadline) {
      throw new Error(`ModelHub ${opts.modality} generation ${taskId} timed out waiting for completion. ${retryNote(opts.modality)}`);
    }
    let res: Response;
    try {
      res = await fetcher(`${origin}/v1/${pathKind}/tasks/${encodeURIComponent(taskId)}`, {
        headers: modelHubHeaders(opts.apiKey, { Accept: 'application/json' }),
        redirect: 'manual',
        signal: modelHubSignal(opts.signal, 30_000),
      });
    } catch (error) {
      opts.signal?.throwIfAborted();
      if (once) throw new Error(`ModelHub poll failed for generation ${taskId}: ${cleanModelHubError(error, opts.apiKey)}`);
      await delay(pollInterval, undefined, { signal: opts.signal });
      continue;
    }
    if (res.status === 408 || res.status === 429 || res.status >= 500) {
      await res.body?.cancel().catch(() => {});
      if (once) throw new Error(`ModelHub poll HTTP ${res.status} for generation ${taskId}.`);
      await delay(pollInterval, undefined, { signal: opts.signal });
      continue;
    }
    if (!res.ok) {
      const detail = await readModelHubErrorDetail(res, opts.apiKey);
      throw new Error(`ModelHub poll HTTP ${res.status} for generation ${taskId}${detail ? `: ${detail}` : ''}. ${retryNote(opts.modality)}`);
    }
    let json: any;
    try {
      json = await readModelHubJson(res, opts.apiKey);
    } catch (error) {
      throw new Error(`${cleanModelHubError(error, opts.apiKey)} (generation ${taskId}). ${retryNote(opts.modality)}`);
    }
    const data = json?.data && typeof json.data === 'object' && !Array.isArray(json.data) ? json.data : json;
    const status = String(data?.status ?? '').toLowerCase();
    if (status === 'completed' || status === 'succeeded') {
      const urls = opts.modality === 'audio' ? extractAudioUrls(data) : extractVideoUrls(data);
      if (!urls.length) {
        throw new Error(`ModelHub generation ${taskId} completed without a usable https output URL. ${retryNote(opts.modality)}`);
      }
      await update?.('succeeded');
      return urls;
    }
    if (TERMINAL_FAILURES.includes(status)) {
      await update?.('failed');
      if (once) return undefined;
      const detail = cleanModelHubError(data?.error?.message ?? data?.error ?? data?.message ?? '', opts.apiKey);
      const error = new Error(`ModelHub generation ${status}${detail ? `: ${detail}` : ''}`);
      opts.onTerminalError?.(error);
      throw error;
    }
    if (once) return undefined;
    await opts.onProgress?.(status || 'pending');
    await delay(pollInterval, undefined, { signal: opts.signal });
  }
}

export async function downloadModelHubOutput(
  url: string,
  opts: { apiKey?: string; modality: MediaKind; signal?: AbortSignal; fetcher?: ModelHubFetcher },
): Promise<ModelHubMediaOutput> {
  const safe = httpsOutput(url);
  if (!safe) throw new Error('ModelHub returned a non-https output URL, so it was not downloaded.');
  const fetcher = opts.fetcher ?? compatibleFetch;
  let res: Response;
  try {
    res = await fetcher(safe, {
      redirect: 'error',
      signal: modelHubSignal(opts.signal, 120_000),
    });
  } catch (error) {
    if (opts.signal?.aborted) throw error;
    throw new Error(`ModelHub output download failed: ${cleanModelHubError(error, opts.apiKey)}`);
  }
  if (!res.ok) {
    const detail = await readModelHubErrorDetail(res, opts.apiKey);
    throw new Error(`ModelHub output download failed (HTTP ${res.status})${detail ? `: ${detail}` : ''}`);
  }
  const maxBytes = opts.modality === 'video' ? 256 * 1024 * 1024 : 64 * 1024 * 1024;
  const buffer = await readBoundedResponse(res, maxBytes)
    .catch((error) => { throw new Error(`ModelHub output download failed: ${cleanModelHubError(error, opts.apiKey)}`); });
  if (!buffer.length) throw new Error('ModelHub output download was empty.');
  const fallbackMime = opts.modality === 'video' ? 'video/mp4' : opts.modality === 'audio' ? 'audio/mpeg' : 'image/png';
  const mimeType = res.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() || fallbackMime;
  return { buffer, mimeType, sourceUrl: safe };
}

export async function lookupModelHubVideo(
  opts: VideoLookup & { apiKey: string; fetcher?: ModelHubFetcher },
  taskId: string,
): Promise<Buffer | undefined> {
  const urls = await pollTask(
    { apiKey: opts.apiKey, baseUrl: opts.baseUrl, modality: 'video', signal: opts.signal, fetcher: opts.fetcher },
    taskId,
    opts.update,
    true,
  );
  if (!urls?.length) return undefined;
  const downloaded = await downloadModelHubOutput(urls[0], {
    apiKey: opts.apiKey,
    modality: 'video',
    signal: opts.signal,
    fetcher: opts.fetcher,
  });
  return downloaded.buffer;
}

type SyncSubmission = {
  fingerprint: string;
  result?: { urls: string[]; predictionId?: string; outputs?: ModelHubMediaOutput[] };
  promise?: Promise<{ urls: string[]; predictionId?: string; outputs?: ModelHubMediaOutput[] }>;
  rejected?: boolean;
};

const syncSubmissions = new Map<string, SyncSubmission>();

async function runGuardedSync(
  opts: ModelHubMediaOptions,
  identity: string,
  exec: (rejected: () => void) => Promise<{ urls: string[]; predictionId?: string; outputs?: ModelHubMediaOutput[] }>,
) {
  if (!opts.idempotencyKey) {
    await dispatchBeforePost(opts, () => opts.onDispatchRejected?.());
    return exec(() => opts.onDispatchRejected?.());
  }
  const key = hash('sha256', JSON.stringify([
    opts.providerId, modelHubBaseUrl(opts.baseUrl), opts.apiKey, opts.idempotencyKey,
  ]));
  const fingerprint = `${opts.modality}:${hash('sha256', identity)}`;
  const previous = syncSubmissions.get(key);
  if (previous) {
    if (previous.fingerprint !== fingerprint) {
      throw new Error('ModelHub idempotency key already used for a different request.');
    }
    if (previous.result) return previous.result;
    if (!previous.promise) {
      throw new Error('ModelHub submission outcome unknown. Check the provider before starting a new order.');
    }
    try {
      return await previous.promise;
    } catch (error) {
      if (previous.rejected) opts.onDispatchRejected?.();
      throw error;
    }
  }
  if (syncSubmissions.size >= MAX_SUBMISSIONS) {
    opts.onDispatchRejected?.();
    throw new Error('ModelHub submission history is full. Check outstanding orders before restarting the server.');
  }
  const entry: SyncSubmission = { fingerprint };
  syncSubmissions.set(key, entry);
  const release = () => {
    entry.rejected = true;
    syncSubmissions.delete(key);
    opts.onDispatchRejected?.();
  };
  entry.promise = (async () => {
    await dispatchBeforePost(opts, release);
    return exec(release);
  })();
  try {
    entry.result = await entry.promise;
    return entry.result;
  } catch (error) {
    delete entry.promise;
    throw error;
  }
}

export async function generateModelHubMedia(
  opts: ModelHubMediaOptions,
  tasks?: VideoSubmissions,
): Promise<{
  urls: string[];
  predictionId?: string;
  outputs?: ModelHubMediaOutput[];
}> {
  let prepared: PreparedRequest;
  try {
    prepared = await prepareModelHubRequest(opts);
    opts.signal?.throwIfAborted();
  } catch (error) {
    opts.onDispatchRejected?.();
    throw error;
  }

  if (opts.modality === 'video' && tasks) {
    const baseUrl = modelHubBaseUrl(opts.baseUrl);
    const taskId = await submitVideoOnce(
      tasks,
      {
        baseUrl,
        providerId: opts.providerId,
        apiKey: opts.apiKey,
        idempotencyKey: opts.idempotencyKey,
        signal: opts.signal,
        onDispatchRejected: opts.onDispatchRejected,
      },
      'modelhub-video',
      prepared.identity,
      async (rejected) => {
        await dispatchBeforePost(opts, rejected);
        const json = await submitPost(opts, prepared, rejected);
        const id = extractTaskId(json);
        if (!id) throw unknownSubmission('the success response carried no task_id');
        return id;
      },
    );
    const signal = opts.signal ?? new AbortController().signal;
    const result = await acceptedVideo(
      {
        prompt: opts.prompt,
        providerId: opts.providerId,
        baseUrl,
        apiKey: opts.apiKey,
        model: opts.model,
        onReceipt: opts.onReceipt,
        onDispatchRejected: opts.onDispatchRejected,
        onTerminalError: opts.onTerminalError,
        onProgress: opts.onProgress,
      },
      tasks,
      'modelhub-video',
      taskId,
      signal,
      async (context) => {
        const urls = await pollTask({ ...opts, signal: context.signal }, taskId, context.update);
        if (!urls?.length) return undefined;
        const downloaded = await downloadModelHubOutput(urls[0], {
          apiKey: opts.apiKey,
          modality: 'video',
          signal: context.signal,
          fetcher: opts.fetcher,
        });
        return downloaded.buffer;
      },
    );
    return { urls: [], predictionId: result.predictionId, outputs: result.outputs };
  }

  if (opts.modality === 'video' || opts.modality === 'audio') {
    const submitted = await runGuardedSync(opts, prepared.identity, async (rejected) => {
      const json = await submitPost(opts, prepared, rejected);
      const id = extractTaskId(json);
      if (!id) throw unknownSubmission('the success response carried no task_id');
      return { urls: [], predictionId: id };
    });
    const urls = await pollTask(opts, submitted.predictionId!);
    if (!urls?.length) throw new Error(`ModelHub generation ${submitted.predictionId} completed without media output`);
    return { urls, predictionId: submitted.predictionId };
  }

  return runGuardedSync(opts, prepared.identity, async (rejected) => {
    const json = await submitPost(opts, prepared, rejected);
    const { urls, buffers } = extractImageResults(json);
    if (!urls.length && !buffers.length) {
      throw new Error('ModelHub image generation returned no usable output.');
    }
    return {
      urls,
      predictionId: extractTaskId(json) || undefined,
      ...(buffers.length ? { outputs: buffers } : {}),
    };
  });
}
