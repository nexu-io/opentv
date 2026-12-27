import type { ModelDescriptor } from './types.ts';

export type BailianVideoFamily = 'happywan' | 'happyhorse-t2v' | 'happyhorse-i2v' | 'happyhorse-r2v' | 'wan3';

export interface BailianVideoSpec {
  id: string;
  family: BailianVideoFamily;
  name: string;
  displayName: string;
  description: string;
  supportedModes: string[];
  categories: string[];
  aspectRatios: string[];
  defaultAspectRatio: string;
  resolutions: string[];
  defaultResolution: string;
  durations: number[];
  defaultDuration: number;
  supportsAudio: boolean;
  supportsFirstLastFrame: boolean;
  supportsTailFrameOnly: boolean;
  supportsReferenceImages: boolean;
  supportsReferenceVideo: boolean;
  supportsReferenceAudio: boolean;
}

// Token Plan may echo video IDs without modality metadata. Keep text discovery
// and replace only known video rows with the native DashScope descriptors.
export function bailianVideoCatalog(
  models: ModelDescriptor[],
  opts: { providerId: string; baseUrl: string; apiKey?: string; defaultVideoModel?: string },
  authRejectedStatus?: number,
): ModelDescriptor[] {
  if (!isBailianBaseUrl(opts.baseUrl)) return models;
  const merged = new Map(models.map(model => [model.id, model]));
  const specs = new Map(BAILIAN_VIDEO_SPECS.map(spec => [spec.id, spec]));
  for (const model of models) {
    const spec = bailianVideoSpec(model.id);
    if (spec) specs.set(model.id, spec);
  }
  for (const spec of specs.values()) {
    const model = bailianVideoDescriptor(spec, opts.providerId);
    if (spec.id === opts.defaultVideoModel) model.compatible!.providerDefault = true;
    if (authRejectedStatus || !opts.apiKey?.trim()) {
      model.available = false;
      model.disabledReason = model.unavailableReason = authRejectedStatus
        ? `Provider rejected the API key (HTTP ${authRejectedStatus}).` : 'Compatible videos require an API key.';
    }
    merged.set(spec.id, model);
  }
  return [...merged.values()];
}

// The native adapter accepts a single audio track via the workflow's audioPath.
// Leave mixed inputs and reference links to the regular review checks.
export function bailianReferenceAudio(model: ModelDescriptor, refs?: import('./video-references.ts').VideoReferences) {
  if (model.compatible?.protocol === 'bailian-video' && bailianVideoSpec(model.id)?.supportsReferenceAudio &&
      refs && !refs.links.length && !refs.videos.length && refs.audio.length === 1) return refs.audio[0];
}

function integerRange(start: number, end: number): number[] {
  return Array.from({ length: end - start + 1 }, (_, index) => start + index);
}

const HAPPYWAN_MODES = [
  'text-to-video',
  'image-to-video',
  'first-last-frame',
  'reference-to-video',
];
const HAPPYWAN_CATEGORIES = [
  'TEXT-TO-VIDEO',
  'IMAGE-TO-VIDEO',
  'FIRST-LAST-FRAME',
  'REFERENCE-TO-VIDEO',
];
const HAPPYWAN_RATIOS = ['adaptive', '16:9', '9:16', '1:1', '4:3', '3:4', '21:9'];
const HAPPYWAN_DURATIONS = integerRange(2, 45);
const HAPPYHORSE_SHORT_DURATIONS = integerRange(3, 15);
const WAN3_DURATIONS = integerRange(2, 30);
const VIDEO_RESOLUTIONS = ['480p', '720p', '1080p'];

const HAPPYWAN_SPEC: BailianVideoSpec = {
  id: 'happywan',
  family: 'happywan',
  name: 'HappyWan (Bailian)',
  displayName: 'HappyWan · Bailian',
  description:
    'All-in-one Bailian video model: text/image/first-last-frame/reference generation (2–45s, native audio).',
  supportedModes: HAPPYWAN_MODES,
  categories: HAPPYWAN_CATEGORIES,
  aspectRatios: HAPPYWAN_RATIOS,
  defaultAspectRatio: 'adaptive',
  resolutions: VIDEO_RESOLUTIONS,
  defaultResolution: '1080p',
  durations: HAPPYWAN_DURATIONS,
  defaultDuration: 5,
  supportsAudio: true,
  supportsFirstLastFrame: true,
  supportsTailFrameOnly: true,
  supportsReferenceImages: true,
  supportsReferenceVideo: true,
  supportsReferenceAudio: true,
};

const HAPPYHORSE_T2V_SPEC: BailianVideoSpec = {
  id: 'happyhorse-1.1-t2v',
  family: 'happyhorse-t2v',
  name: 'HappyHorse 1.1 T2V (Bailian)',
  displayName: 'HappyHorse 1.1 T2V · Bailian',
  description: 'Bailian HappyHorse 1.1 text-to-video (3–15s).',
  supportedModes: ['text-to-video'],
  categories: ['TEXT-TO-VIDEO'],
  aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '4:5', '5:4', '9:21', '21:9'],
  defaultAspectRatio: '16:9',
  resolutions: VIDEO_RESOLUTIONS,
  defaultResolution: '1080p',
  durations: HAPPYHORSE_SHORT_DURATIONS,
  defaultDuration: 5,
  supportsAudio: false,
  supportsFirstLastFrame: false,
  supportsTailFrameOnly: false,
  supportsReferenceImages: false,
  supportsReferenceVideo: false,
  supportsReferenceAudio: false,
};

const HAPPYHORSE_I2V_SPEC: BailianVideoSpec = {
  id: 'happyhorse-1.1-i2v',
  family: 'happyhorse-i2v',
  name: 'HappyHorse 1.1 I2V (Bailian)',
  displayName: 'HappyHorse 1.1 I2V · Bailian',
  description: 'Bailian HappyHorse 1.1 first-frame image-to-video; the output follows the input image ratio (3–15s).',
  supportedModes: ['image-to-video'],
  categories: ['IMAGE-TO-VIDEO'],
  aspectRatios: ['adaptive'],
  defaultAspectRatio: 'adaptive',
  resolutions: VIDEO_RESOLUTIONS,
  defaultResolution: '1080p',
  durations: HAPPYHORSE_SHORT_DURATIONS,
  defaultDuration: 5,
  supportsAudio: false,
  supportsFirstLastFrame: false,
  supportsTailFrameOnly: false,
  supportsReferenceImages: false,
  supportsReferenceVideo: false,
  supportsReferenceAudio: false,
};

const HAPPYHORSE_R2V_SPEC: BailianVideoSpec = {
  id: 'happyhorse-1.1-r2v',
  family: 'happyhorse-r2v',
  name: 'HappyHorse 1.1 R2V (Bailian)',
  displayName: 'HappyHorse 1.1 R2V · Bailian',
  description: 'Bailian HappyHorse 1.1 reference-to-video with up to nine reference images (3–15s).',
  supportedModes: ['reference-to-video'],
  categories: ['REFERENCE-TO-VIDEO'],
  aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '4:5', '5:4', '9:21', '21:9'],
  defaultAspectRatio: '16:9',
  resolutions: VIDEO_RESOLUTIONS,
  defaultResolution: '1080p',
  durations: HAPPYHORSE_SHORT_DURATIONS,
  defaultDuration: 5,
  supportsAudio: false,
  supportsFirstLastFrame: false,
  supportsTailFrameOnly: false,
  supportsReferenceImages: true,
  supportsReferenceVideo: false,
  supportsReferenceAudio: false,
};

const WAN3_SPEC: BailianVideoSpec = {
  id: 'wan3.0-video',
  family: 'wan3',
  name: 'Wan 3.0 Video (Bailian)',
  displayName: 'Wan 3.0 Video · Bailian',
  description:
    'All-in-one Bailian Wan 3.0 video model: text/image/first-last-frame/reference generation (2–30s).',
  supportedModes: HAPPYWAN_MODES,
  categories: HAPPYWAN_CATEGORIES,
  aspectRatios: HAPPYWAN_RATIOS,
  defaultAspectRatio: 'adaptive',
  resolutions: VIDEO_RESOLUTIONS,
  defaultResolution: '1080p',
  durations: WAN3_DURATIONS,
  defaultDuration: 5,
  supportsAudio: true,
  supportsFirstLastFrame: true,
  supportsTailFrameOnly: false,
  supportsReferenceImages: true,
  supportsReferenceVideo: true,
  supportsReferenceAudio: true,
};

/** Token Plan video models documented at help.aliyun.com/zh/model-studio/token-plan-video-generation. */
export const BAILIAN_VIDEO_SPECS: readonly BailianVideoSpec[] = [
  HAPPYWAN_SPEC,
  HAPPYHORSE_T2V_SPEC,
  HAPPYHORSE_I2V_SPEC,
  HAPPYHORSE_R2V_SPEC,
  WAN3_SPEC,
];

export function isBailianBaseUrl(baseUrl?: string): boolean {
  if (!baseUrl?.trim()) return false;
  let url: URL;
  try {
    url = new URL(baseUrl.trim());
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  return /^(?:[a-z0-9-]+\.)*maas\.aliyuncs\.com$/.test(host);
}

export function bailianApiOrigin(baseUrl: string): string {
  return new URL(baseUrl.trim()).origin;
}

export function bailianVideoSpec(modelId: string): BailianVideoSpec | undefined {
  const id = modelId.trim();
  if (!id) return undefined;
  const exact = BAILIAN_VIDEO_SPECS.find((spec) => spec.id === id);
  if (exact) return exact;
  if (/^happywan(?:-prime(?:-us)?)?$/i.test(id)) {
    if (/^happywan-prime/i.test(id)) {
      return {
        ...HAPPYWAN_SPEC, id,
        name: 'HappyWan Prime (Bailian)',
        displayName: 'HappyWan Prime · Bailian',
        description: 'HappyWan Prime video model with 4K support for text-to-video (2–45s, native audio).',
        ...(id.toLowerCase() === 'happywan-prime' ? { resolutions: [...HAPPYWAN_SPEC.resolutions, '4k'] } : {}),
      };
    }
    return { ...HAPPYWAN_SPEC, id };
  }
  if (/^wan3(?:\.\d+)?-video(?:[-_.]|$)/i.test(id)) return { ...WAN3_SPEC, id };
  const horse = /^happyhorse-([\d.]+)-(t2v|i2v|r2v)$/i.exec(id);
  if (horse) {
    const version = horse[1];
    const suffix = horse[2].toLowerCase();
    let spec = suffix === 't2v' ? HAPPYHORSE_T2V_SPEC : suffix === 'i2v' ? HAPPYHORSE_I2V_SPEC : HAPPYHORSE_R2V_SPEC;
    if (version === '1.0' && suffix === 'r2v') spec = { ...spec, resolutions: ['720p', '1080p'] };
    return { ...spec, id };
  }
  return undefined;
}

const NON_BAILIAN_VIDEO_PROVIDER_IDS = new Set([
  'atlascloud', 'opendesign-account', 'fal', 'wavespeed', 'local-video', 'volcengine-ark',
]);

/**
 * True only when a canvas node should be treated as the native Bailian video
 * model. A matching model name alone is not enough when the node is pinned to
 * another provider (for example the AtlasCloud `happywan` alias); when a loaded
 * catalog is available it decides which provider actually serves the model.
 */
export function isBailianVideoNode(
  node: { data: { model?: string; providerId?: string } },
  models?: readonly ModelDescriptor[],
): boolean {
  if (!bailianVideoSpec(node.data.model ?? '')) return false;
  const providerId = node.data.providerId?.trim();
  if (!providerId || NON_BAILIAN_VIDEO_PROVIDER_IDS.has(providerId)) return false;
  if (models?.length) {
    return models.some(model => model.providerId === providerId && model.id === node.data.model &&
      model.compatible?.protocol === 'bailian-video');
  }
  return true;
}

// Curated AtlasCloud aliases that reuse a Bailian model's legacy name. Provider
// preflight may receive the resolved canonical ID while the node stays pinned to
// a Bailian provider, so those names must not be treated as another protocol.
const BAILIAN_CURATED_ALIAS = /^alibaba\/happywan(?:-prime)?\/image-to-video$/i;

/** A documented Bailian video model ID, or its curated canonical alias form. */
export function isBailianVideoModelName(modelId: string): boolean {
  return Boolean(bailianVideoSpec(modelId)) || BAILIAN_CURATED_ALIAS.test(modelId.trim());
}

export function bailianVideoDescriptor(spec: BailianVideoSpec, providerId: string): ModelDescriptor {
  return {
    id: spec.id,
    name: spec.name,
    displayName: spec.displayName,
    providerId,
    providerKind: 'openai-compatible',
    modality: 'video',
    compatible: { source: 'known', protocol: 'bailian-video', declared: {} },
    categories: [...spec.categories],
    description: spec.description,
    costTier: 'standard',
    supportedModes: [...spec.supportedModes],
    supportsAudioOutput: spec.supportsAudio,
    supportsFirstLastFrame: spec.supportsFirstLastFrame,
    supportsReferenceImages: spec.supportsReferenceImages,
    capabilities: {
      aspectRatios: [...spec.aspectRatios],
      defaultAspectRatio: spec.defaultAspectRatio,
      resolutions: [...spec.resolutions],
      defaultResolution: spec.defaultResolution,
      durations: [...spec.durations],
      defaultDuration: spec.defaultDuration,
    },
  };
}

export function listBailianVideoModels(providerId: string): ModelDescriptor[] {
  return BAILIAN_VIDEO_SPECS.map((spec) => bailianVideoDescriptor(spec, providerId));
}
