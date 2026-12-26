import { fixedImageSize, legacySeedreamRatios } from './image-ratios.ts';

export const runpodModel = 'runpod-comfyui';

export function isRunpodQueue(raw: string) {
  const url = URL.parse(raw);
  // vLLM and other OpenAI-compatible workers already serve /models and /chat/completions.
  return url?.hostname.replace(/\.$/, '') === 'api.runpod.ai' &&
    !/^\/v2\/[a-zA-Z0-9_-]+\/openai\/v1\/?$/.test(url.pathname);
}

// The endpoint ID is part of the destination. Never infer it from a model, graph or job response.
export function runpodEndpoint(raw: string) {
  const id = /^https:\/\/api\.runpod\.ai(?::443)?\/v2\/([a-zA-Z0-9_-]{1,128})\/?$/.exec(raw.trim())?.[1];
  if (id) return { id, url: 'https://api.runpod.ai/v2/' + id };
}

export function runpodSize(aspect?: string, resolution?: string) {
  const ratio = !aspect || aspect === 'auto' || aspect === 'adaptive' ? '1:1' : aspect;
  if (resolution && resolution.toUpperCase() !== '1K') return;
  if (legacySeedreamRatios.some(r => r === ratio)) return fixedImageSize(ratio, '1K', false);
}
