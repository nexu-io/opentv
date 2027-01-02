import { randomInt } from 'node:crypto';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { legacySeedreamRatios } from '../../shared/image-ratios.ts';
import { runpodEndpoint, runpodModel, runpodSize } from '../../shared/runpod.ts';
import type { ModelDescriptor } from '../../shared/types.ts';
import { readBoundedResponse } from '../projects/prism-templates.ts';
import { buildComfyImageWorkflow, prepareComfyImageWorkflow } from './comfy-workflow.ts';
import { checkedImage } from './compatible-image.ts';
import { compatibleFetch } from './compatible.ts';
import type { ImageGenerationRequest } from './image-request.ts';
import { rawProcessEnv } from './store.ts';
import { isSubmissionRejected } from './video-submission.ts';

type Channel = { baseUrl: string; apiKey?: string; signal?: AbortSignal };
type Client = { url: string; id: string; key: string; signal: AbortSignal };
const requestLimit = 10_000_000;
const jobId = /^[a-zA-Z0-9_-]{1,160}$/;
const configuration = 'Set OPENTV_RUNPOD_IMAGE_WORKFLOWS to map this endpoint ID to an absolute ComfyUI API workflow path.';

function client(opts: Channel, timeout: number): Client {
  const endpoint = runpodEndpoint(opts.baseUrl);
  const key = opts.apiKey?.trim();
  if (!endpoint || !key) throw new Error('Use https://api.runpod.ai/v2/ENDPOINT_ID and a RunPod API key.');
  const deadline = AbortSignal.timeout(timeout);
  return { ...endpoint, key, signal: opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline };
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Only the server operator may authorize a graph for a destination. Never interpret
// model names, prompts, project data or provider notes as local file paths.
async function graphFor({ id, signal }: Client, env: NodeJS.ProcessEnv) {
  signal.throwIfAborted();
  let text: string;
  try {
    const map: unknown = JSON.parse(env.OPENTV_RUNPOD_IMAGE_WORKFLOWS ?? '{}');
    const path = record(map) && Object.hasOwn(map, id) && map[id];
    if (typeof path !== 'string' || !isAbsolute(path)) throw new Error();
    const file = await open(path, 'r');
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > requestLimit) throw new Error();
      text = (await file.readFile({ encoding: 'utf8', signal })).trim();
      if (!text.startsWith('{')) throw new Error();
    } finally {
      await file.close();
    }
  } catch {
    signal.throwIfAborted();
    throw new Error(configuration);
  }
  const { graph } = await prepareComfyImageWorkflow(text, undefined, 0, 0).catch(() => {
    throw new Error('Use a RunPod ComfyUI API graph with a {{PROMPT}} input and no reference images.');
  });
  if (!graph) throw new Error(configuration);
  const inputs = Object.values(graph).flatMap(node => Object.values(node.inputs));
  for (const field of ['{{WIDTH}}', '{{HEIGHT}}', '{{SEED}}']) {
    if (!inputs.includes(field)) throw new Error('The RunPod workflow needs a numeric ' + field + ' input.');
  }
  return graph;
}

export async function runpodModels(opts: Channel & { providerId: string; customModels?: ModelDescriptor[] }): Promise<ModelDescriptor[]> {
  let disabledReason: string | undefined;
  try {
    await graphFor(client(opts, 10_000), rawProcessEnv());
    if (opts.customModels?.some(m => m.id === runpodModel && m.available === false &&
        (!m.compatible || m.compatible.source === 'manual'))) disabledReason = 'The workflow is disabled.';
  } catch (error) {
    opts.signal?.throwIfAborted();
    disabledReason = error instanceof Error ? error.message : configuration;
  }
  return [{
    id: runpodModel, name: 'RunPod ComfyUI', displayName: 'RunPod ComfyUI', providerId: opts.providerId,
    providerKind: 'openai-compatible', modality: 'image', costTier: 'standard', categories: ['text-to-image'],
    supportedModes: ['text-to-image'], supportsReferenceImages: false,
    compatible: { source: 'known', protocol: 'runpod-comfyui', declared: { protocol: 'runpod-comfyui', maxInputImages: 0 } },
    capabilities: { maxInputImages: 0, supportsImageEdits: false, resolutions: ['1K'], defaultResolution: '1K',
      aspectRatios: [...legacySeedreamRatios], defaultAspectRatio: '1:1' },
    ...(disabledReason && { available: false, disabledReason, unavailableReason: disabledReason }),
  }];
}

async function call(target: Client, path: string, body?: string, rejected?: () => void) {
  const { url, key, signal } = target;
  const response = await compatibleFetch(url + path, {
    method: body !== undefined || path.startsWith('/cancel/') ? 'POST' : 'GET',
    body, redirect: 'error', signal,
    headers: { authorization: key, ...(body !== undefined && { 'Content-Type': 'application/json' }) },
  }).catch(() => {
    signal.throwIfAborted();
    throw new Error('RunPod did not confirm the request. Check the endpoint before retrying.');
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    if (isSubmissionRejected(response.status)) rejected?.();
    throw new Error('RunPod request failed (HTTP ' + response.status + ').');
  }
  try {
    const data: unknown = JSON.parse((await readBoundedResponse(response, path === '/health' ? 128_000 : 32_000_000)).toString());
    if (record(data)) return data;
  } catch {
    // Worker errors can echo input graphs, file paths and prompt text.
    signal.throwIfAborted();
  }
  throw new Error('Invalid or oversized RunPod response.');
}

export async function testRunpod(opts: Channel) {
  const target = client(opts, 15_000);
  await graphFor(target, rawProcessEnv());
  const health = await call(target, '/health');
  if (!record(health.jobs) || !record(health.workers)) throw new Error('Invalid RunPod health response.');
}

async function outputImage(output: unknown, signal: AbortSignal) {
  if (!record(output) || output.error || (output.errors !== undefined && (!Array.isArray(output.errors) || output.errors.length)) ||
      !Array.isArray(output.images) || output.images.length !== 1) throw new Error('Expected one completed RunPod image.');
  const item: unknown = output.images[0];
  if (!record(item) || item.type !== 'base64' || typeof item.data !== 'string') {
    throw new Error('Use inline base64 output from worker-comfyui 5 or later.');
  }
  const bytes = Buffer.from(item.data, 'base64');
  if (!bytes.length || bytes.toString('base64') !== item.data) throw new Error('Invalid RunPod image encoding.');
  return checkedImage(bytes, signal);
}

export async function generateRunpodImage(opts: Channel & ImageGenerationRequest & {
  model: string; descriptor?: ModelDescriptor; n?: number;
}) {
  const target = client(opts, 15 * 60_000);
  const { signal } = target;
  const size = runpodSize(opts.aspectRatio, opts.resolution);
  const seed = opts.extraParams?.seed ?? randomInt(2_147_483_647);
  if (!size || !opts.prompt.trim() || opts.model !== runpodModel || (opts.descriptor && opts.descriptor.id !== opts.model) ||
      opts.referenceImages?.length || opts.resolvedMask || (opts.n ?? 1) !== 1 || typeof seed !== 'number' || !Number.isSafeInteger(seed) ||
      Object.entries(opts.extraParams ?? {}).some(([key, value]) => key !== 'seed' && value !== undefined)) {
    throw new Error('Choose one RunPod text-to-image output and an optional integer seed.');
  }
  const graph = await graphFor(target, rawProcessEnv());
  if (opts.negativePrompt && !Object.values(graph).some(node => JSON.stringify(node.inputs).includes('{{NEGATIVE_PROMPT}}'))) {
    throw new Error('The RunPod workflow needs a {{NEGATIVE_PROMPT}} input.');
  }
  const [width, height] = size.split('x').map(Number);
  const workflow = await buildComfyImageWorkflow(graph, { width, height, seed,
    prompt: opts.prompt, negativePrompt: opts.negativePrompt }, []);
  const body = JSON.stringify({ input: { workflow } });
  if (Buffer.byteLength(body) > requestLimit) throw new Error('RunPod /run requests must fit in 10 MB.');
  signal.throwIfAborted();
  await opts.beforeDispatch?.();
  signal.throwIfAborted();
  let job = await call(target, '/run', body, opts.onDispatchRejected);
  const id = job.id;
  if (typeof id !== 'string' || !jobId.test(id)) throw new Error('RunPod job ID not confirmed. Check the endpoint before retrying.');
  let polled = false;
  try {
    while (job.status === 'IN_QUEUE' || job.status === 'IN_PROGRESS') {
      signal.throwIfAborted();
      await opts.onProgress?.(job.status);
      if (polled) await delay(2000, undefined, { signal });
      job = await call(target, '/status/' + id);
      if (job.id !== id) throw new Error('Mismatched RunPod job ID.');
      polled = true;
    }
  } catch (error) {
    if (signal.aborted) {
      try {
        await call({ ...target, signal: AbortSignal.timeout(5000) }, '/cancel/' + id);
      } catch {
        console.warn('RunPod cancellation was not confirmed. Check the endpoint for an active job.');
      }
      signal.throwIfAborted();
    }
    throw error;
  }
  if (job.status !== 'COMPLETED' || job.error) throw new Error('RunPod did not complete the image. Check the endpoint before retrying.');
  return [await outputImage(job.output, signal)];
}
