import { setTimeout as delay } from 'node:timers/promises';
import type { LocalGenerationResult, LocalImageGenerationOptions } from './local-video.ts';
import { buildAuthHeaders, withTimeout } from './local-http.ts';
import { LocalImageError, localImageFetch } from './local-image.ts';
import { downloadLocalImage } from './local-image-output.ts';
import { uploadComfyImage } from './local-upload.ts';

// Standalone FreeVideo exposes a native image generation API instead of ComfyUI image nodes.
export async function freeVideoImageInfo(baseUrl: string, apiKey?: string, signal?: AbortSignal) {
  try {
    const response = await localImageFetch(`${baseUrl}/freevideo/image-gen`, {
      method: 'GET', headers: buildAuthHeaders(apiKey, { Accept: 'application/json' }), redirect: 'error',
      signal: withTimeout(signal, 8_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return;
    }
    const info = await response.json().catch(() => {
      // fail-open: non-JSON metadata means the native image API is unavailable.
      return null;
    });
    return info?.ready === true && typeof info?.token === 'string' ? info as { ready: true; token: string } : undefined;
  } catch {
    // fail-open: engines without the native image API fall back to ComfyUI image discovery.
    signal?.throwIfAborted();
    return;
  }
}

export async function generateViaFreeVideoImage(
  opts: LocalImageGenerationOptions & { width: number; height: number },
  baseUrl: string,
  token: string,
  signal?: AbortSignal,
): Promise<LocalGenerationResult> {
  const headers = { ...buildAuthHeaders(opts.apiKey, { 'Content-Type': 'application/json' }), 'X-FreeVideo-Image': token };
  const images: string[] = [];
  for (const [i, ref] of (opts.referenceImages ?? []).entries()) {
    images.push(await uploadComfyImage('image', baseUrl, opts.apiKey, ref, `ref_${i + 1}.png`, signal));
  }
  const body = {
    prompt: opts.prompt, width: opts.width, height: opts.height,
    seed: opts.seed ?? Math.floor(Math.random() * 2_147_483_647),
    ...(images.length ? { images } : {}),
  };
  const startRes = await localImageFetch(`${baseUrl}/freevideo/image-gen/generate`, {
    method: 'POST', headers, body: JSON.stringify(body), signal: withTimeout(signal, 30_000), redirect: 'error',
  });
  const started = await startRes.json().catch(() => {
    // fail-open: a non-JSON start response is reported as an invalid request below.
    return {};
  });
  if (!started.job) throw new LocalImageError('invalid_request', startRes.status);
  const deadline = Date.now() + 15 * 60_000;
  let pollDelay = 300;
  let finished: { file: string } | undefined;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const statusRes = await localImageFetch(`${baseUrl}/freevideo/image-gen/status`, {
      method: 'POST', headers, body: JSON.stringify({ job: started.job }),
      signal: withTimeout(signal, 15_000), redirect: 'error',
    });
    const state = await statusRes.json().catch(() => {
      // fail-open: an unknown poll payload keeps polling until the deadline.
      return {};
    });
    if (state.phase === 'complete' && typeof state.file === 'string') {
      finished = state;
      break;
    }
    if (state.phase === 'failed' || state.phase === 'cancelled') throw new LocalImageError('invalid_request');
    await delay(pollDelay, undefined, { signal });
    pollDelay = Math.min(1500, Math.round(pollDelay * 1.5));
  }
  if (!finished) throw new LocalImageError('engine_not_ready');
  const file = finished.file.replace(/^freevideo-image\//, '');
  const qs = new URLSearchParams({ filename: file, subfolder: 'freevideo-image', type: 'output' });
  const output = await downloadLocalImage(`${baseUrl}/view?${qs}`, {
    headers: buildAuthHeaders(opts.apiKey), signal: withTimeout(signal, 120_000),
  }, 'local');
  return { outputs: [output], predictionId: started.job };
}
