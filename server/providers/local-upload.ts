import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { readComfyUploadName } from './comfy-output.ts';
import { localFileFailure, localResponseError } from './local-diagnostics.ts';
import { buildAuthHeaders, withTimeout } from './local-http.ts';
import { LocalImageError } from './local-image.ts';
import { localImageInput } from './local-image-format.ts';

export async function resolveInputMedia(
  input: string | Buffer,
  fallbackName: string,
  signal?: AbortSignal,
  request: typeof fetch = fetch,
): Promise<{ buffer: Buffer; filename: string; mimeType: string }> {
  if (Buffer.isBuffer(input)) {
    return localImageInput(input, fallbackName);
  }
  const trimmed = input.trim();
  if (trimmed.startsWith('data:')) {
    const match = /^data:([^;,]+);base64,(.+)$/i.exec(trimmed);
    if (!match) throw new Error('Invalid data URL for local video input media');
    return localImageInput(Buffer.from(match[2], 'base64'), fallbackName, match[1]);
  }
  if (/^https?:\/\//i.test(trimmed)) {
    const res = await request(trimmed, { signal: withTimeout(signal, 30_000) });
    if (!res.ok) throw localResponseError(res.status, `Failed to fetch input media (${res.status}): ${trimmed}`, 'input');
    const mimeType = res.headers.get('content-type')?.split(';')[0]?.trim();
    return localImageInput(Buffer.from(await res.arrayBuffer()), fallbackName, mimeType);
  }
  // Local file path
  const buf = await readFile(trimmed).catch(localFileFailure('input'));
  return localImageInput(buf, path.basename(trimmed) || fallbackName);
}

export async function uploadComfyImage(
  kind: 'image' | 'video',
  baseUrl: string,
  apiKey: string | undefined,
  media: string | Buffer,
  fallbackName: string,
  signal?: AbortSignal,
  request: typeof fetch = fetch,
): Promise<string> {
  const resolved = await resolveInputMedia(media, fallbackName, signal);
  const form = new FormData();
  const uint8 = new Uint8Array(resolved.buffer);
  form.append('image', new Blob([uint8], { type: resolved.mimeType }), resolved.filename);
  form.append('type', 'input');
  // Let ComfyUI rename collisions. Queued graphs may still reference the previous upload.

  const res = await request(`${baseUrl}/upload/image`, {
    method: 'POST',
    headers: buildAuthHeaders(apiKey),
    body: form,
    signal: withTimeout(signal, 60_000),
  });
  const name = await readComfyUploadName(res);
  if (name) return name;
  if (kind === 'image') throw new LocalImageError('backend_response');
  const { LocalVideoError } = await import('./local-video-preflight.ts');
  throw new LocalVideoError('response');
}
