import { setTimeout as delay } from 'node:timers/promises';
import {
  bailianApiOrigin,
  bailianVideoSpec,
  type BailianVideoSpec,
} from '../../shared/bailian.ts';
import type { BeforeVideoDispatch, VideoQueueStateEvent } from './opendesign.ts';
import { normalizeVideoMode } from '../../shared/node-validation.ts';
import { resolveMediaBinaries, validateMp4Buffer } from '../media/ffmpeg.ts';
import { downloadMediaOutput, toAtlasMediaInput } from './atlascloud.ts';
import { compatibleFetch } from './compatible.ts';
import { acceptedVideo, type VideoLookup, isSubmissionRejected, submitVideoOnce, type VideoSubmissions } from './video-submission.ts';

export interface BailianVideoOptions extends Pick<import('./video-request.ts').VideoGenerationRequest,
  'providerId' | 'onReceipt' | 'onDispatchRejected' | 'onTerminalError'> {
  baseUrl: string;
  apiKey: string;
  model: string;
  idempotencyKey?: string;
  prompt: string;
  mode?: string;
  nodeMode?: string;
  image?: string | Buffer;
  lastImage?: string | Buffer;
  referenceImages?: Array<string | Buffer>;
  video?: string | Buffer;
  audio?: string | Buffer;
  duration?: number;
  resolution?: string;
  aspectRatio?: string;
  generateAudio?: boolean;
  extraParams?: Record<string, unknown>;
  onProgress?: (status: string) => void | Promise<void>;
  beforeDispatch?: BeforeVideoDispatch;
  onQueueState?: (state: VideoQueueStateEvent) => Promise<void> | void;
  signal?: AbortSignal;
}

export interface BailianVideoTuning {
  pollIntervalMs?: number;
  maxWaitMs?: number;
  retryBaseDelayMs?: number;
  maxDownloadAttempts?: number;
  resolveBinaries?: () => Promise<{ ffmpeg?: string; ffprobe?: string }>;
}

interface BailianMedia {
  type: 'first_frame' | 'last_frame' | 'reference_image' | 'reference_video' | 'reference_audio';
  url: string;
}

interface BailianEnvelope {
  output?: {
    task_id?: string;
    task_status?: string;
    video_url?: string;
    code?: string;
    message?: string;
  };
  code?: string;
  message?: string;
  request_id?: string;
}

function requestSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function bailianTaskAbortError(taskId: string, cause?: unknown): Error {
  const error = new Error(
    `Bailian video task ${taskId} cancelled locally; the remote task may still run.`,
    cause !== undefined ? { cause } : undefined,
  );
  error.name = 'AbortError';
  return Object.assign(error, { taskId });
}

function isTransientStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function retryDelayMs(baseMs: number, attempt: number): number {
  return Math.min(30_000, Math.max(1, baseMs) * 2 ** Math.min(attempt, 5));
}

function sanitizeBailianError(body: unknown, rawText: string, apiKey: string): string {
  const envelope = (body ?? {}) as BailianEnvelope;
  const code = envelope.output?.code ?? envelope.code;
  const message = envelope.output?.message ?? envelope.message ?? rawText;
  let text = [code, message].filter((value) => typeof value === 'string' && value.trim()).join(': ');
  if (!text) text = rawText.trim();
  const key = apiKey.trim();
  if (key) text = text.replaceAll(key, '***');
  return text
    .replace(/Bearer\s+\S+|(?:https?|oss):\/\/\S+|data:\S+/gi, '***')
    .slice(0, 400);
}

async function readEnvelope(response: Response): Promise<{ body: BailianEnvelope | null; raw: string }> {
  const raw = await response.text();
  if (!raw) return { body: null, raw: '' };
  try {
    return { body: JSON.parse(raw) as BailianEnvelope, raw };
  } catch {
    return { body: null, raw };
  }
}

function imageHint(input: string | Buffer): string | undefined {
  if (Buffer.isBuffer(input)) {
    if (input[0] === 0xff && input[1] === 0xd8) return 'image/jpeg';
    const head4 = input.subarray(0, 4).toString('latin1');
    if (head4 === '\x89PNG') return 'image/png';
    if (head4 === 'GIF8') return 'image/gif';
    if (head4.startsWith('BM')) return 'image/bmp';
    if (head4 === 'RIFF' && input.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
    if (head4 === 'II*\x00' || head4 === 'MM\x00*') return 'image/tiff';
    if (input.subarray(4, 8).toString('latin1') === 'ftyp') {
      const brand = input.subarray(8, 12).toString('latin1').toLowerCase();
      if (['heic', 'heix', 'hevc', 'hevx'].includes(brand)) return 'image/heic';
      if (['mif1', 'msf1', 'heif'].includes(brand)) return 'image/heif';
    }
    return 'image/png';
  }
  const lower = input.trim().toLowerCase().split(/[?#]/, 1)[0];
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.bmp')) return 'image/bmp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.tif') || lower.endsWith('.tiff')) return 'image/tiff';
  if (lower.endsWith('.heic')) return 'image/heic';
  if (lower.endsWith('.heif')) return 'image/heif';
  return undefined;
}

function audioHint(input: string | Buffer): string {
  if (Buffer.isBuffer(input)) {
    if (input.subarray(0, 4).toString('latin1') === 'RIFF' &&
        input.subarray(8, 12).toString('latin1') === 'WAVE') return 'audio/wav';
    return 'audio/mpeg';
  }
  if (input.trim().toLowerCase().split(/[?#]/, 1)[0].endsWith('.wav')) return 'audio/wav';
  return 'audio/mpeg';
}

function remoteMediaUrl(input: string | Buffer): string | undefined {
  if (typeof input !== 'string') return undefined;
  const trimmed = input.trim();
  return /^(?:https?|oss):\/\//i.test(trimmed) ? trimmed : undefined;
}

async function imageMediaUrl(input: string | Buffer): Promise<string> {
  return remoteMediaUrl(input) ?? toAtlasMediaInput(input, imageHint(input));
}

async function audioMediaUrl(input: string | Buffer): Promise<string> {
  return remoteMediaUrl(input) ?? toAtlasMediaInput(input, audioHint(input));
}

async function videoMediaUrl(input: string | Buffer): Promise<string> {
  const remote = remoteMediaUrl(input);
  if (remote) return remote;
  // The DashScope video-reference schema accepts a public HTTP(S) URL or an
  // oss:// temporary URL, not Base64. Do not silently upload a local file.
  throw new Error(
    'Bailian reference_video requires a public http(s) URL (or an oss:// temporary URL). Local video files are not supported by this endpoint.',
  );
}

function resolutionForApi(value: string | undefined, spec: BailianVideoSpec, mode?: string): string | undefined {
  if (!value?.trim()) return undefined;
  const normalized = value.trim().toLowerCase();
  if (!spec.resolutions.includes(normalized)) {
    throw new Error(`Resolution "${value}" is not supported by ${spec.id} (supported: ${spec.resolutions.join(', ')}).`);
  }
  if (normalized === '4k' && spec.id.toLowerCase() === 'happywan-prime' &&
      (mode === 'image-to-video' || mode === 'first-last-frame')) {
    throw new Error('4K resolution is not supported for HappyWan Prime image-to-video tasks.');
  }
  return normalized.toUpperCase();
}

function durationForApi(value: number | undefined, spec: BailianVideoSpec): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  if (!Number.isInteger(value)) throw new Error(`Duration for ${spec.id} must be an integer number of seconds.`);
  if (spec.family === 'happywan' && !(value === -1 || (value >= 2 && value <= 45))) {
    throw new Error('HappyWan duration must be -1 or an integer between 2 and 45 seconds.');
  }
  if (spec.family === 'wan3' && !(value === -1 || (value >= 2 && value <= 30))) {
    throw new Error('Wan 3.0 Video duration must be -1 or an integer between 2 and 30 seconds.');
  }
  if (spec.family.startsWith('happyhorse') && !(value >= 3 && value <= 15)) {
    throw new Error('HappyHorse duration must be an integer between 3 and 15 seconds.');
  }
  return value;
}

function ratioForApi(
  value: string | undefined,
  spec: BailianVideoSpec,
): string | undefined {
  if (spec.family === 'happyhorse-i2v') return undefined;
  if (!value?.trim()) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'auto') {
    return spec.family === 'happyhorse-t2v' || spec.family === 'happyhorse-r2v' ? undefined : 'adaptive';
  }
  if (normalized === 'adaptive') {
    return spec.family === 'happyhorse-t2v' || spec.family === 'happyhorse-r2v' ? undefined : 'adaptive';
  }
  if (!spec.aspectRatios.includes(normalized)) {
    throw new Error(`Aspect ratio "${value}" is not supported by ${spec.id} (supported: ${spec.aspectRatios.join(', ')}).`);
  }
  return normalized;
}

function resolveEffectiveVideoMode(opts: BailianVideoOptions, spec: BailianVideoSpec): string {
  const hasImage = Boolean(opts.image || opts.lastImage);
  let mode = normalizeVideoMode(opts.mode ?? opts.nodeMode, spec.id, hasImage);
  const allInOne = spec.family === 'happywan' || spec.family === 'wan3';
  if (allInOne && mode === 'text-to-video') {
    if (opts.video) mode = 'reference-to-video';
    else if (opts.lastImage) mode = 'first-last-frame';
    else if ((opts.referenceImages?.length ?? 0) > 0 && !opts.image) mode = 'reference-to-video';
    else if (opts.image) mode = 'image-to-video';
  }
  if (mode === 'image-to-video' && opts.lastImage && allInOne) mode = 'first-last-frame';
  if (!spec.supportedModes.includes(mode)) {
    throw new Error(`Model "${spec.id}" does not support "${mode}" (supported: ${spec.supportedModes.join(', ')}).`);
  }
  return mode;
}

async function buildMedia(opts: BailianVideoOptions, spec: BailianVideoSpec, mode: string): Promise<BailianMedia[]> {
  const media: BailianMedia[] = [];
  const seen = new Set<string>();
  const push = (type: BailianMedia['type'], url: string) => {
    const key = `${type}:${url}`;
    if (seen.has(key)) return;
    seen.add(key);
    media.push({ type, url });
  };
  const hasUnexpectedVideoInput = Boolean(opts.video || opts.audio);

  if (mode === 'text-to-video') {
    if (hasUnexpectedVideoInput || opts.image || opts.lastImage || opts.referenceImages?.length) {
      throw new Error(`Model "${spec.id}" uses text-to-video, so no media input may be supplied. Select an image/reference model mode instead.`);
    }
    return media;
  }

  if (mode === 'reference-to-video') {
    const refs: Array<string | Buffer> = [];
    if (opts.image) refs.push(opts.image);
    if (opts.lastImage) refs.push(opts.lastImage);
    refs.push(...(opts.referenceImages ?? []));
    if (!refs.length && !opts.video && !opts.audio) {
      throw new Error(`Model "${spec.id}" reference-to-video requires at least one reference input.`);
    }
    for (const ref of refs) push('reference_image', await imageMediaUrl(ref));
    if (opts.video) {
      if (!spec.supportsReferenceVideo) throw new Error(`Model "${spec.id}" does not accept reference videos.`);
      push('reference_video', await videoMediaUrl(opts.video));
    }
    if (opts.audio) {
      if (!spec.supportsReferenceAudio) throw new Error(`Model "${spec.id}" does not accept reference audio.`);
      push('reference_audio', await audioMediaUrl(opts.audio));
    }
    return media;
  }

  if (mode === 'image-to-video' || mode === 'first-last-frame') {
    if (mode === 'first-last-frame' && !spec.supportsFirstLastFrame) {
      throw new Error(`Model "${spec.id}" does not accept a last-frame image.`);
    }
    if (hasUnexpectedVideoInput) throw new Error(`Model "${spec.id}" ${mode} accepts images only.`);
    // The workflow adapter also lists the selected first/last frames inside
    // referenceImages. Those are not extra references; only reject real extras.
    const extraReferences = (opts.referenceImages ?? []).filter(
      (ref) => ref !== opts.image && ref !== opts.lastImage,
    );
    if (extraReferences.length) {
      throw new Error(`Model "${spec.id}" cannot mix reference images with ${mode} mode. Select reference-to-video instead.`);
    }
    if (mode === 'image-to-video' && opts.lastImage) {
      throw new Error(`Model "${spec.id}" image-to-video does not accept a last-frame image.`);
    }
    const first = opts.image;
    if (!first && mode === 'first-last-frame' && opts.lastImage) {
      if (!spec.supportsTailFrameOnly) {
        throw new Error(`Model "${spec.id}" first-last-frame requires a first-frame image. Standalone last-frame generation is supported only by HappyWan.`);
      }
      push('last_frame', await imageMediaUrl(opts.lastImage));
      return media;
    }
    if (!first) throw new Error(`Model "${spec.id}" ${mode} requires a first-frame image.`);
    if (mode === 'first-last-frame' && !opts.lastImage) {
      throw new Error(`Model "${spec.id}" first-last-frame requires both a first-frame and a last-frame image.`);
    }
    push('first_frame', await imageMediaUrl(first));
    if (mode === 'first-last-frame' && opts.lastImage) push('last_frame', await imageMediaUrl(opts.lastImage));
    return media;
  }

  return media;
}

function buildPayload(opts: BailianVideoOptions, spec: BailianVideoSpec, mode: string, media: BailianMedia[]): Record<string, unknown> {
  const prompt = opts.prompt.trim();
  if (!prompt && !media.length) throw new Error('Bailian video generation requires a prompt or a media input.');
  if (!prompt && spec.family === 'happyhorse-r2v') throw new Error('HappyHorse R2V requires a prompt.');
  if (!prompt && mode === 'text-to-video') throw new Error('Bailian text-to-video requires a prompt.');

  const input: Record<string, unknown> = {};
  if (prompt) input.prompt = prompt;
  if (media.length) input.media = media;

  const parameters: Record<string, unknown> = {};
  if (spec.family === 'happywan') {
    parameters.reference_task_type = mode === 'reference-to-video' ? 'reference' : 'auto';
  }
  const resolution = resolutionForApi(opts.resolution ?? spec.defaultResolution, spec, mode);
  if (resolution) parameters.resolution = resolution;
  const ratio = ratioForApi(opts.aspectRatio, spec);
  if (ratio) parameters.ratio = ratio;
  const duration = durationForApi(opts.duration ?? spec.defaultDuration, spec);
  if (duration !== undefined) parameters.duration = duration;
  if (spec.supportsAudio && typeof opts.generateAudio === 'boolean') parameters.audio = opts.generateAudio;

  const extra = opts.extraParams ?? {};
  parameters.watermark = typeof extra.watermark === 'boolean' ? extra.watermark : false;
  if ((spec.family === 'wan3' || spec.family.startsWith('happyhorse')) &&
    typeof extra.seed === 'number' && Number.isFinite(extra.seed)) {
    parameters.seed = extra.seed;
  }
  if (spec.family === 'wan3' && typeof extra.prompt_extend === 'boolean') parameters.prompt_extend = extra.prompt_extend;
  return { model: spec.id, input, parameters };
}

async function downloadBailianVideo(
  url: string,
  taskId: string,
  ffmpeg: string,
  signal: AbortSignal | undefined,
  tuning: BailianVideoTuning,
): Promise<Buffer> {
  const parsed = URL.parse(url);
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error(`Bailian video task ${taskId} succeeded without a valid video_url.`);
  }
  const attempts = tuning.maxDownloadAttempts ?? 4;
  const baseDelayMs = tuning.retryBaseDelayMs ?? 1_000;
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const { buffer } = await downloadMediaOutput(parsed.href, {
        signal: requestSignal(signal, 180_000),
      });
      await validateMp4Buffer(buffer, ffmpeg, requestSignal(signal, 60_000));
      return buffer;
    } catch (error) {
      lastError = error;
      if (signal?.aborted) throw bailianTaskAbortError(taskId, signal.reason);
      if (attempt === attempts - 1) break;
      try {
        await delay(retryDelayMs(baseDelayMs, attempt), undefined, signal ? { signal } : {});
      } catch (delayError) {
        if (signal?.aborted) throw bailianTaskAbortError(taskId, signal.reason);
        throw delayError;
      }
    }
  }
  const detail = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(`Bailian video task ${taskId} result download failed after ${attempts} attempt(s): ${detail}`, { cause: lastError });
}

export async function generateBailianVideo(
  opts: BailianVideoOptions,
  tuning: BailianVideoTuning = {},
  accepted?: VideoSubmissions,
): Promise<{ predictionId: string; outputs: Array<{ buffer: Buffer; mimeType: string }> }> {
  const spec = bailianVideoSpec(opts.model);
  if (!spec) throw new Error(`Unsupported Bailian video model "${opts.model}".`);
  if (!opts.apiKey.trim()) throw new Error('Bailian API key is missing.');
  if (!opts.baseUrl.trim()) throw new Error('Bailian Base URL is missing.');
  const origin = bailianApiOrigin(opts.baseUrl);
  // Checking the download/validation prerequisite before dispatch mirrors Ark:
  // a missing FFmpeg must fail before any paid task is submitted.
  const { ffmpeg } = await (tuning.resolveBinaries ?? resolveMediaBinaries)();
  if (!ffmpeg) throw new Error('Install FFmpeg before generating Bailian videos.');

  const mode = resolveEffectiveVideoMode(opts, spec);
  const media = await buildMedia(opts, spec, mode);
  const payload = buildPayload(opts, spec, mode, media);
  opts.signal?.throwIfAborted();
  await opts.beforeDispatch?.(undefined, {
    durationSec: opts.duration ?? spec.defaultDuration, resolution: opts.resolution ?? spec.defaultResolution,
  });
  await opts.onQueueState?.({ status: 'running', reason: 'direct' });

  const headers = {
    Authorization: `Bearer ${opts.apiKey.trim()}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'X-DashScope-Async': 'enable',
  };

  const tasks = accepted ?? new Map();
  const taskId = await submitVideoOnce(
    tasks,
    { ...opts, baseUrl: opts.baseUrl.trim(), apiKey: opts.apiKey.trim() },
    'bailian-video',
    JSON.stringify(payload),
    async (rejected) => {
      const response = await compatibleFetch(`${origin}/api/v1/services/aigc/video-generation/video-synthesis`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: requestSignal(opts.signal, 120_000),
      });
      const submitted = await readEnvelope(response);
      if (!response.ok) {
        if (isSubmissionRejected(response.status)) rejected();
        throw new Error(`Bailian video submission failed (HTTP ${response.status})${submitted.raw ? `: ${sanitizeBailianError(submitted.body, submitted.raw, opts.apiKey)}` : ''}`);
      }
      const id = typeof submitted.body?.output?.task_id === 'string' ? submitted.body.output.task_id.trim() : '';
      if (!id) {
        rejected();
        throw new Error(`Bailian video submission returned no task_id${submitted.raw ? `: ${sanitizeBailianError(submitted.body, submitted.raw, opts.apiKey)}` : ''}`);
      }
      return id;
    },
  );

  return acceptedVideo(opts, tasks, 'bailian-video', taskId, opts.signal ?? new AbortController().signal,
    context => lookupBailianVideo(context, taskId, ffmpeg, tuning));
}

export async function lookupBailianVideo(opts: VideoLookup, taskId: string, ffmpeg: string, tuning: BailianVideoTuning = {}) {
  const origin = bailianApiOrigin(opts.baseUrl);
  const apiKey = opts.apiKey ?? '';
  const maxWaitMs = tuning.maxWaitMs ?? 60 * 60_000;
  const pollIntervalMs = tuning.pollIntervalMs ?? 5_000;
  const retryBaseDelayMs = tuning.retryBaseDelayMs ?? 1_000;
  const deadline = Date.now() + maxWaitMs;
  const pollHeaders = { Authorization: `Bearer ${apiKey.trim()}`, Accept: 'application/json' };
  let consecutiveFailures = 0;
  for (;;) {
    if (opts.signal?.aborted) throw bailianTaskAbortError(taskId, opts.signal.reason);
    if (Date.now() > deadline) throw new Error(`Bailian video task ${taskId} timed out.`);
    let poll: Response;
    let result: { body: BailianEnvelope | null; raw: string };
    try {
      poll = await compatibleFetch(`${origin}/api/v1/tasks/${encodeURIComponent(taskId)}`, {
        method: 'GET',
        headers: pollHeaders,
        redirect: 'error',
        signal: requestSignal(opts.signal, 60_000),
      });
      result = await readEnvelope(poll);
    } catch (error) {
      if (opts.signal?.aborted) throw bailianTaskAbortError(taskId, opts.signal.reason);
      if (opts.once) throw error;
      const waitMs = retryDelayMs(retryBaseDelayMs, consecutiveFailures++);
      if (Date.now() + waitMs > deadline) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`Bailian video task ${taskId} lookup failed after retries: ${detail}`, { cause: error });
      }
      try {
        await delay(waitMs, undefined, opts.signal ? { signal: opts.signal } : {});
      } catch (delayError) {
        if (opts.signal?.aborted) throw bailianTaskAbortError(taskId, opts.signal.reason);
        throw delayError;
      }
      continue;
    }
    if (!poll.ok) {
      if (!opts.once && isTransientStatus(poll.status)) {
        const waitMs = retryDelayMs(retryBaseDelayMs, consecutiveFailures++);
        if (Date.now() + waitMs <= deadline) {
          try {
            await delay(waitMs, undefined, opts.signal ? { signal: opts.signal } : {});
          } catch (delayError) {
            if (opts.signal?.aborted) throw bailianTaskAbortError(taskId, opts.signal.reason);
            throw delayError;
          }
          continue;
        }
      }
      throw new Error(`Bailian video task ${taskId} lookup failed (HTTP ${poll.status})${result.raw ? `: ${sanitizeBailianError(result.body, result.raw, apiKey)}` : ''}`);
    }
    consecutiveFailures = 0;
    const output = result.body?.output;
    if (!output || typeof output.task_status !== 'string') {
      throw new Error(`Bailian video task ${taskId} returned an invalid response${result.raw ? `: ${sanitizeBailianError(result.body, result.raw, apiKey)}` : ''}`);
    }
    const status = output.task_status.toUpperCase();
    if (status === 'SUCCEEDED') {
      await opts.update('succeeded');
      const videoUrl = typeof output.video_url === 'string' ? output.video_url : '';
      if (!videoUrl) throw new Error(`Bailian video task ${taskId} succeeded without a video_url.`);
      return downloadBailianVideo(videoUrl, taskId, ffmpeg, opts.signal, tuning);
    }
    if (status === 'FAILED' || status === 'CANCELED' || status === 'UNKNOWN') {
      if (status !== 'UNKNOWN') {
        await opts.update('failed');
        if (opts.once) return;
      }
      const reason = sanitizeBailianError(result.body, result.raw, apiKey);
      const error = new Error(`Bailian video task ${taskId} ${status.toLowerCase()}${reason ? `: ${reason}` : ''}`);
      if (status !== 'UNKNOWN') opts.onTerminalError?.(error);
      throw error;
    }
    if (status !== 'PENDING' && status !== 'RUNNING') {
      throw new Error(`Bailian video task ${taskId} returned unknown status "${output.task_status}".`);
    }
    if (opts.once) return;
    await opts.onProgress?.(status.toLowerCase());
    try {
      await delay(pollIntervalMs, undefined, opts.signal ? { signal: opts.signal } : {});
    } catch (delayError) {
      if (opts.signal?.aborted) throw bailianTaskAbortError(taskId, opts.signal.reason);
      throw delayError;
    }
  }
}
