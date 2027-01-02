import { resolveMediaBinaries } from '../media/ffmpeg.ts';
import { withMediaBuffer } from '../media/media-buffer.ts';
import { decodeWithFfmpeg, inspectLocalVideoOutput } from '../media/validate-media.ts';
import { localImageMime } from './local-image-format.ts';
import { hasCompleteRange } from './local-output-download.ts';
import { localFailure, localResponseError } from './local-diagnostics.ts';
import type { LocalMediaOutput } from './local-video.ts';

function invalidVideoError(message = 'Local H3 returned an empty video file.') {
  const error = Object.assign(new Error(message), { code: 'LOCAL_OUTPUT_INVALID' });
  return localFailure(error, 'output');
}

export function requireVideoBytes(buffer: Buffer) {
  if (!buffer.length) throw invalidVideoError();
  return buffer;
}

export function isVideoErrorDocument(buffer: Buffer) {
  // A proxy can return a document with HTTP 200 and even a video MIME type.
  // Check only the prefix, without decoding the clip or restricting its container.
  const prefix = buffer.toString('utf8', 0, 512).trimStart();
  return !prefix.includes('\0') && /^(?:\{|\[|<[a-z!?])/i.test(prefix);
}

async function requireDecoder(signal?: AbortSignal) {
  const { ffmpeg, ffprobe } = await resolveMediaBinaries();
  signal?.throwIfAborted();
  if (!ffmpeg) {
    throw localFailure(Object.assign(new Error('Install FFmpeg or set FFMPEG_PATH to verify local video downloads.'), {
      code: 'FFMPEG_UNAVAILABLE',
    }), 'output');
  }
  return { ffmpeg, ffprobe };
}

// A trailer byte inside a color table or a data block is not the end of the GIF.
// Walk the block boundaries before asking FFmpeg to decode the image data.
function completeGif(buffer: Buffer) {
  if (localImageMime(buffer) !== 'image/gif' || buffer.length < 13) return false;
  const screenWidth = buffer.readUInt16LE(6), screenHeight = buffer.readUInt16LE(8);
  const palette = (flags: number) => flags & 0x80 ? 6 << (flags & 7) : 0;
  let offset = 13 + palette(buffer[10]), image = false;
  while (offset < buffer.length) {
    const block = buffer[offset++];
    if (block === 0x3b) return image && offset === buffer.length;
    if (block === 0x21) offset++; // extension label
    else if (block === 0x2c) {
      // FFmpeg can clip an out-of-bounds frame or skip it with only a warning.
      if (offset + 9 > buffer.length) return false;
      const left = buffer.readUInt16LE(offset), top = buffer.readUInt16LE(offset + 2);
      const width = buffer.readUInt16LE(offset + 4), height = buffer.readUInt16LE(offset + 6);
      if (!width || !height || left + width > screenWidth || top + height > screenHeight) return false;
      offset += 9 + palette(buffer[offset + 8]); // descriptor and local color table
      const codeSize = buffer[offset++]; // GIF89a Appendix F, including two-color images
      if (codeSize < 2 || codeSize > 8 || !buffer[offset]) return false;
      image = true;
    } else return false;
    while (buffer[offset]) offset += 1 + buffer[offset];
    offset++; // sub-block terminator
  }
  return false;
}

export async function validGifOutput(buffer: Buffer, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!completeGif(buffer)) return false;
  const { ffmpeg } = await requireDecoder(signal);
  const result = await withMediaBuffer(buffer, 'image', file => decodeWithFfmpeg(ffmpeg, file, 'image', buffer, signal, 'gif'));
  return result.ok;
}

export async function validateVideo(buffer: Buffer, signal?: AbortSignal) {
  signal?.throwIfAborted();
  requireVideoBytes(buffer);
  // Metadata alone cannot prove that a clip contains decodable frames.
  const { ffmpeg, ffprobe } = await requireDecoder(signal);
  let check;
  try {
    check = await inspectLocalVideoOutput(buffer, { ffmpeg, ffprobe }, signal);
  } catch {
    signal?.throwIfAborted();
    throw invalidVideoError('Could not check the downloaded video. Check temporary storage and retry.');
  }
  signal?.throwIfAborted();
  if (!check.ok) throw invalidVideoError('Cannot decode local video. Check the output and FFmpeg codec support.');
}

export interface LocalVideoJob {
  id?: string;
  status?: unknown;
  url?: string;
  video_url?: string;
  output_url?: string;
  outputs?: string[];
  data?: Array<{ b64_json?: string; url?: string } | null>;
  error?: unknown;
}

function readVideoItems(job: LocalVideoJob) {
  const items: Array<string | { buffer: Buffer; mimeType: string }> = [];
  const data = Array.isArray(job.data) ? job.data : [];
  for (const item of data) {
    if (typeof item?.b64_json === 'string' && item.b64_json) {
      items.push({ buffer: Buffer.from(item.b64_json, 'base64'), mimeType: 'video/mp4' });
    } else if (typeof item?.url === 'string' && item.url.trim()) {
      items.push(item.url);
    }
  }
  // All placeholders can still be waiting for polling or a separate download.
  // Once a result is present, skipping any slot would shift later files.
  if (items.length) {
    if (items.length !== data.length) throw invalidVideoError();
    return items;
  }

  // Keep the existing precedence for jobs that expose more than one result shape.
  const single = job.url || job.video_url || job.output_url;
  const urls = single ? [single] : job.outputs;
  if (!Array.isArray(urls) || urls.every(url => url == null || url === '')) return [];
  if (urls.some(url => typeof url !== 'string' || !url.trim())) {
    throw invalidVideoError('Local H3 returned an incomplete video URL list.');
  }
  return urls;
}

export async function readDirectVideoOutputs(
  job: LocalVideoJob, engine: 'SGLang' | 'Tela', baseUrl: string, signal: AbortSignal | undefined,
  download: (url: string, sameOrigin: boolean) => Promise<Response>,
) {
  const videos = readVideoItems(job);
  if (!videos.length) return null;
  const base = new URL(baseUrl + '/');
  const outputs: LocalMediaOutput[] = [];
  for (const video of videos) {
    signal?.throwIfAborted();
    if (typeof video !== 'string') {
      await validateVideo(video.buffer, signal);
      outputs.push(video);
      continue;
    }
    const url = new URL(video, base);
    const response = await download(url.href, url.origin === base.origin);
    if (!response.ok) {
      await response.body?.cancel();
      throw localResponseError(response.status, `Failed to download ${engine} video (${response.status})`, 'output');
    }
    outputs.push(await readLocalVideoDownload(response, url.href, signal));
  }
  signal?.throwIfAborted();
  return outputs;
}

const genericDownloadTypes = new Set([
  'application/octet-stream', 'application/x-octet-stream', 'binary/octet-stream', 'application/binary',
  'application/x-binary', 'application/download', 'application/x-download', 'application/force-download',
]);

export function isGenericDownloadType(type: string) {
  return !type || genericDownloadTypes.has(type);
}

const binaryVideoTypes = new Set(['application/mp4', 'application/ogg', 'application/x-matroska']);

export async function readLocalVideoDownload(response: Response, sourceUrl: string, signal?: AbortSignal) {
  const mimeType = response.headers.get('content-type')?.split(';')[0].trim() || 'video/mp4';
  const type = mimeType.toLowerCase();
  if (!type.startsWith('video/') && !isGenericDownloadType(type) && !binaryVideoTypes.has(type)) {
    await response.body?.cancel();
    throw invalidVideoError('Local H3 returned an incompatible video content type.');
  }
  const buffer = await readLocalOutputBytes(response);
  await validateVideo(buffer, signal);
  return { buffer, mimeType, sourceUrl };
}

// A failed arrayBuffer() loses every byte already received. Keep enough of
// the decoded body to identify an interrupted download with a stale filename.
async function readOutputBody(response: Response, onIncomplete?: (prefix: Buffer) => void) {
  if (!onIncomplete || !response.body) return Buffer.from(await response.arrayBuffer());
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } catch (error) {
    onIncomplete(Buffer.concat(chunks, Math.min(size, 128)));
    throw error;
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

export async function readLocalOutputBytes(response: Response, onIncomplete?: (prefix: Buffer) => void) {
  const buffer = await readOutputBody(response, onIncomplete);
  // These requests fetch whole files. A 206 is usable only if it covers every byte.
  if (!hasCompleteRange(response, buffer.length)) {
    // A signature can identify a missing batch item, but never return the fragment as media.
    onIncomplete?.(buffer.subarray(0, 128));
    throw invalidVideoError('Local H3 returned an incomplete media download.');
  }
  return buffer;
}
