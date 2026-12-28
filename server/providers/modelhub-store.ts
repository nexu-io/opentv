import type { ModelDescriptor, ModelModality, ProviderConfig, ProviderKind, VideoOrder } from '../../shared/types.ts';
import { buildProviderConnectionFailure } from '../../shared/provider-errors.ts';
import { checkSavedKey } from './desktop-secrets.ts';
import { MissingProviderCredentialsError, VideoRecoveryAccessError } from './errors.ts';
import { DEFAULT_MODELHUB_BASE_URL, modelHubBaseUrl } from './modelhub-config.ts';
import type { ModelHubMediaOptions, ModelHubMediaOutput } from './modelhub.ts';
import type { VideoOrderUpdate, VideoReceipt } from './media-recovery.ts';
import { forgetFailedVideo, videoChannelHash, type VideoSubmissions } from './video-submission.ts';

export function modelHubDefaultProvider(env: NodeJS.ProcessEnv, now: string): ProviderConfig {
  const apiKey = env.MODELHUB_API_KEY?.trim() || '';
  return {
    id: 'modelhub',
    kind: 'modelhub',
    name: 'ModelHub',
    enabled: Boolean(apiKey),
    baseUrl: DEFAULT_MODELHUB_BASE_URL,
    ...(apiKey ? { apiKey } : {}),
    defaultVideoModel: 'modelhub:seedance-2.6-flash',
    defaultImageModel: 'modelhub:gpt-image-2.6-flare',
    notes: 'Multi-model video, image, and audio gateway (Seedance 2.6/2.5/2.0, HappyWan, Kling, GPT Image, Seedream, Seed Audio).',
    updatedAt: now,
  };
}

export async function testModelHubConnection(
  apiKey: string | undefined,
  baseUrl: string | undefined,
  started: number,
  catalogOnly?: boolean,
) {
  const mod = await import('./modelhub.ts');
  if (!catalogOnly) {
    if (!apiKey?.trim()) {
      return {
        models: [] as ModelDescriptor[],
        failure: { ok: false, message: 'ModelHub API key is required.', latencyMs: Date.now() - started },
      };
    }
    try {
      await mod.verifyModelHubApiKey({ apiKey: apiKey.trim(), baseUrl });
    } catch (error) {
      return {
        models: [] as ModelDescriptor[],
        failure: buildProviderConnectionFailure(error, {
          providerKind: 'modelhub',
          baseUrl,
          apiKey,
          latencyMs: Date.now() - started,
        }),
      };
    }
  }
  let catalogError: unknown;
  const models = await mod.listModelHubModels({
    apiKey,
    baseUrl,
    preview: true,
    onCatalogError: (error) => { catalogError = error; },
  });
  const failure = catalogError !== undefined
    ? buildProviderConnectionFailure(catalogError, {
        providerKind: 'modelhub',
        baseUrl,
        apiKey,
        latencyMs: Date.now() - started,
      })
    : undefined;
  return { models, failure };
}

export function resolveModelHubModel(
  providers: ProviderConfig[],
  pinned: ProviderConfig | undefined,
  pickProvider: (id: string, kind: ProviderKind) => ProviderConfig | undefined,
  resolvedId: string,
  modality: ModelModality,
): { model: ModelDescriptor; provider: ProviderConfig } {
  if (pinned?.kind !== 'modelhub') checkSavedKey(providers, 'modelhub');
  const provider = pinned?.kind === 'modelhub' ? pinned : pickProvider('modelhub', 'modelhub');
  if (!provider?.apiKey?.trim()) throw new MissingProviderCredentialsError('ModelHub API key is missing.');
  return {
    model: {
      id: resolvedId,
      name: resolvedId.replace(/^modelhub:/, ''),
      displayName: resolvedId.replace(/^modelhub:/, ''),
      providerId: provider.id,
      providerKind: 'modelhub',
      modality,
      categories: [],
      costTier: 'standard',
    },
    provider,
  };
}

interface ModelHubBaseRequest {
  prompt: string;
  mode?: string;
  aspectRatio?: string;
  resolution?: string;
  extraParams?: Record<string, unknown>;
  saveToPath?: string;
  signal?: AbortSignal;
  idempotencyKey?: string;
  beforeDispatch?: () => Promise<void>;
  onDispatchRejected?: () => void;
  onTerminalError?: (error: unknown) => void;
  onProgress?: (status: string) => void | Promise<void>;
  onReceipt?: (receipt: VideoReceipt) => Promise<void>;
}

type SaveOutputs<T> = (outputs: T[], saveToPath?: string) => Promise<T[]>;

async function finishModelHub<T>(
  provider: ProviderConfig,
  model: ModelDescriptor,
  res: { urls: string[]; predictionId?: string; outputs?: ModelHubMediaOutput[] },
  req: ModelHubBaseRequest,
  save: SaveOutputs<T>,
  modality: 'image' | 'video' | 'audio',
) {
  const { downloadModelHubOutput } = await import('./modelhub.ts');
  const downloaded = res.outputs?.length
    ? res.outputs
    : await Promise.all(res.urls.map((u) => downloadModelHubOutput(u, { apiKey: provider.apiKey, modality, signal: req.signal })));
  return {
    modelId: model.id,
    providerId: provider.id,
    predictionId: res.predictionId,
    estimatedCostUsd: 0,
    outputs: await save(downloaded as T[], req.saveToPath),
  };
}

function modelHubImageOptions(
  provider: ProviderConfig,
  model: ModelDescriptor,
  req: ModelHubBaseRequest & { referenceImages?: Array<string | Buffer> },
): ModelHubMediaOptions {
  if (!provider.apiKey?.trim()) throw new MissingProviderCredentialsError('ModelHub API key is missing.');
  return {
    apiKey: provider.apiKey,
    model: model.id,
    modality: 'image',
    prompt: req.prompt,
    mode: req.mode,
    images: req.referenceImages,
    aspectRatio: req.aspectRatio,
    resolution: req.resolution,
    extraParams: req.extraParams,
    baseUrl: provider.baseUrl,
    signal: req.signal,
    providerId: provider.id,
    idempotencyKey: req.idempotencyKey,
    beforeDispatch: req.beforeDispatch,
    onDispatchRejected: req.onDispatchRejected,
    onProgress: req.onProgress,
  };
}

export async function validateModelHubImage(
  provider: ProviderConfig,
  model: ModelDescriptor,
  req: ModelHubBaseRequest & { referenceImages?: Array<string | Buffer> },
) {
  await (await import('./modelhub.ts')).prepareModelHubRequest(modelHubImageOptions(provider, model, req));
}

export async function generateModelHubImage<T>(
  provider: ProviderConfig,
  model: ModelDescriptor,
  req: ModelHubBaseRequest & { referenceImages?: Array<string | Buffer> },
  save: SaveOutputs<T>,
) {
  const res = await (await import('./modelhub.ts')).generateModelHubMedia(modelHubImageOptions(provider, model, req));
  return finishModelHub(provider, model, res, req, save, 'image');
}

type ModelHubVideoRequest = ModelHubBaseRequest & {
  referenceImages?: Array<string | Buffer>;
  lastImage?: string | Buffer;
  audio?: string | Buffer;
  video?: string | Buffer;
  references?: { videos?: string[]; audio?: string[] };
  duration?: number;
  generateAudio?: boolean;
};

function modelHubVideoOptions(
  provider: ProviderConfig,
  model: ModelDescriptor,
  req: ModelHubVideoRequest,
  image: string | Buffer | undefined,
): ModelHubMediaOptions {
  if (!provider.apiKey?.trim()) throw new MissingProviderCredentialsError('ModelHub API key is missing.');
  const references = req.referenceImages ?? [];
  const withoutFirst = image && references[0] === image ? references.slice(1) : references;
  const lastAt = req.lastImage ? withoutFirst.indexOf(req.lastImage) : -1;
  const extraReferences = lastAt >= 0 ? withoutFirst.filter((_, i) => i !== lastAt) : withoutFirst;
  return {
    apiKey: provider.apiKey,
    model: model.id,
    modality: 'video',
    prompt: req.prompt,
    mode: req.mode,
    image,
    images: extraReferences,
    lastImage: req.lastImage,
    video: req.video,
    videos: req.references?.videos,
    audio: req.audio,
    audios: req.references?.audio,
    aspectRatio: req.aspectRatio,
    resolution: req.resolution,
    duration: req.duration,
    generateAudio: req.generateAudio,
    extraParams: req.extraParams,
    baseUrl: provider.baseUrl,
    signal: req.signal,
    providerId: provider.id,
    idempotencyKey: req.idempotencyKey,
    beforeDispatch: req.beforeDispatch,
    onDispatchRejected: req.onDispatchRejected,
    onTerminalError: req.onTerminalError,
    onProgress: req.onProgress,
    onReceipt: req.onReceipt,
  };
}

export async function validateModelHubVideo(
  provider: ProviderConfig,
  model: ModelDescriptor,
  req: ModelHubVideoRequest,
  image: string | Buffer | undefined,
) {
  await (await import('./modelhub.ts')).prepareModelHubRequest(modelHubVideoOptions(provider, model, req, image));
}

export async function generateModelHubVideo<T>(
  provider: ProviderConfig,
  model: ModelDescriptor,
  req: ModelHubVideoRequest,
  image: string | Buffer | undefined,
  save: SaveOutputs<T>,
  tasks: VideoSubmissions,
) {
  const res = await (await import('./modelhub.ts')).generateModelHubMedia(modelHubVideoOptions(provider, model, req, image), tasks);
  return finishModelHub(provider, model, res, req, save, 'video');
}

export async function generateModelHubAudio<T>(
  provider: ProviderConfig,
  model: ModelDescriptor,
  req: ModelHubBaseRequest & { voice?: string; duration?: number },
  save: SaveOutputs<T>,
) {
  if (!provider.apiKey?.trim()) throw new MissingProviderCredentialsError('ModelHub API key is missing.');
  const res = await (await import('./modelhub.ts')).generateModelHubMedia({
    apiKey: provider.apiKey,
    model: model.id,
    modality: 'audio',
    prompt: req.prompt,
    voice: req.voice,
    duration: req.duration,
    extraParams: req.extraParams,
    baseUrl: provider.baseUrl,
    signal: req.signal,
    providerId: provider.id,
    idempotencyKey: req.idempotencyKey,
    beforeDispatch: req.beforeDispatch,
    onDispatchRejected: req.onDispatchRejected,
    onProgress: req.onProgress,
  });
  return finishModelHub(provider, model, res, req, save, 'audio');
}

export async function recoverModelHubVideo(
  order: VideoOrder,
  provider: ProviderConfig | undefined,
  tasks: VideoSubmissions,
  update: VideoOrderUpdate,
  signal?: AbortSignal,
) {
  const { compatible, taskId, take } = order;
  const model = take.modelId;
  const baseUrl = modelHubBaseUrl(provider?.baseUrl);
  const apiKey = provider?.apiKey;
  if (compatible?.protocol !== 'modelhub-video' || !provider?.enabled || provider.kind !== 'modelhub' ||
      provider.id !== compatible.providerId || !apiKey?.trim() || !model ||
      provider.id !== take.providerId ||
      videoChannelHash(provider.id, 'modelhub-video', baseUrl, apiKey) !== order.accountHash ||
      typeof taskId !== 'string' || !taskId.trim() || taskId === '.' || taskId === '..') {
    throw new VideoRecoveryAccessError(403);
  }
  signal?.throwIfAborted();
  return (await import('./modelhub.ts')).lookupModelHubVideo({
    baseUrl,
    apiKey,
    model,
    signal: signal ?? new AbortController().signal,
    once: true,
    update: async (status, cost, upscaleNeedsReview, failureMessage) => {
      if (status === 'failed') forgetFailedVideo(tasks, order.accountHash, taskId);
      if (order.status !== status) await update(status, cost, upscaleNeedsReview, failureMessage);
    },
  }, taskId);
}

export function checkModelHubPreflight(modelId: string | undefined, providerId: string | undefined, modality: ModelModality) {
  if (modality === 'text' && (providerId === 'modelhub' || modelId?.startsWith('modelhub:'))) {
    throw new MissingProviderCredentialsError('Provider "modelhub" does not support text generation.');
  }
}
