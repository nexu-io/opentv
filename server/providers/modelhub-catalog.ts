import { sanitizeProviderErrorMessage } from '../../shared/provider-errors.ts';
import type { ModelCapabilities, ModelDescriptor, ModelModality } from '../../shared/types.ts';
import { readBoundedResponse } from '../projects/prism-templates.ts';
import { compatibleFetch } from './compatible.ts';
import { readErrorBody } from './error-body.ts';
import { modelHubBaseUrl } from './modelhub-config.ts';

export type ModelHubFetcher = (url: string, init: RequestInit) => Promise<Response>;

export interface ModelHubParameter {
  name: string;
  type?: string;
  required?: boolean;
  default?: unknown;
  accepted_values?: unknown[];
  description?: string;
}

interface ModelHubModelRow {
  id?: string;
  display_name?: string;
  media_type?: string;
  provider?: string;
  description?: string;
  pricing?: {
    kind?: string;
    unit?: string;
    resolutions?: Record<string, { min?: number; max?: number }>;
    modes?: Record<string, number>;
  };
  parameters?: ModelHubParameter[];
}

interface ModelHubPricingTier {
  spec?: string;
  resolution?: string;
  credits_min?: number;
  credits_max?: number;
  usd_min?: number;
  usd_max?: number;
}

interface ModelHubPricingRow {
  slug?: string;
  name?: string;
  modality?: string;
  unit?: string;
  pricing?: { kind?: string; unit?: string; tiers?: ModelHubPricingTier[] };
  specs?: {
    resolutions?: string[];
    durations?: number[];
    min_duration?: number;
    max_duration?: number;
    ratios?: string[];
    modes?: string[];
    supports_generate_audio?: boolean;
    qualities?: string[];
    max_output_count?: number;
    supports_reference_image?: boolean;
  };
}

export interface ModelHubModelSpec {
  id: string;
  modality: 'video' | 'image' | 'audio';
  parameters: ModelHubParameter[];
  resolutions?: string[];
  durations?: number[];
  ratios?: string[];
  modes?: string[];
  qualities?: string[];
  supportsGenerateAudio?: boolean;
  supportsReferenceImage?: boolean;
}

const CATALOG_TTL_MS = 15 * 60_000;
const CATALOG_CACHE_LIMIT = 8;
const MAX_CATALOG_BYTES = 2 * 1024 * 1024;
const DEFAULT_CREDITS_PER_USD = 600;

interface CachedCatalogEntry {
  fetchedAt: number;
  models: ModelDescriptor[];
  specs: Map<string, ModelHubModelSpec>;
}

const catalogByOrigin = new Map<string, CachedCatalogEntry>();

export function freshModelHubSpecs(baseUrl?: string): Map<string, ModelHubModelSpec> | undefined {
  const origin = modelHubBaseUrl(baseUrl);
  const entry = catalogByOrigin.get(origin);
  if (!entry) return undefined;
  if (Date.now() - entry.fetchedAt >= CATALOG_TTL_MS) {
    catalogByOrigin.delete(origin);
    return undefined;
  }
  return entry.specs;
}

function rememberCatalog(origin: string, entry: CachedCatalogEntry) {
  for (const [key, value] of catalogByOrigin) {
    if (Date.now() - value.fetchedAt >= CATALOG_TTL_MS) catalogByOrigin.delete(key);
  }
  catalogByOrigin.delete(origin);
  catalogByOrigin.set(origin, entry);
  while (catalogByOrigin.size > CATALOG_CACHE_LIMIT) {
    const oldest = catalogByOrigin.keys().next().value;
    if (oldest === undefined) break;
    catalogByOrigin.delete(oldest);
  }
}

export function modelHubHeaders(apiKey?: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...(apiKey?.trim() ? { Authorization: `Bearer ${apiKey.trim()}` } : {}),
    'User-Agent': 'OpenTV/1.0',
    ...extra,
  };
}

export function modelHubSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export function cleanModelHubError(raw: unknown, apiKey?: string): string {
  const text = typeof raw === 'string' ? raw
    : raw instanceof Error ? raw.message
    : JSON.stringify(raw ?? '');
  return sanitizeProviderErrorMessage(text, apiKey).slice(0, 300);
}

export async function readModelHubErrorDetail(res: Response, apiKey?: string): Promise<string> {
  const body = await readErrorBody(res) as { message?: unknown; error?: unknown } | undefined;
  const nested = body?.error && typeof body.error === 'object'
    ? (body.error as { message?: unknown }).message
    : body?.error;
  return cleanModelHubError(body?.message ?? nested ?? '', apiKey);
}

export async function readModelHubJson(res: Response, apiKey?: string): Promise<any> {
  const text = (await readBoundedResponse(res, MAX_CATALOG_BYTES)).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`ModelHub returned a non-JSON response (${res.status}): ${cleanModelHubError(text, apiKey)}`);
  }
}

function stringValues(values?: unknown[]): string[] | undefined {
  if (!Array.isArray(values)) return undefined;
  const list = values.map((v) => String(v).trim()).filter(Boolean);
  return list.length ? [...new Set(list)] : undefined;
}

function numberValues(values?: unknown[]): number[] | undefined {
  if (!Array.isArray(values)) return undefined;
  const list = values.map((v) => Number(v)).filter((n) => Number.isFinite(n) && n > 0);
  return list.length ? [...new Set(list)].sort((a, b) => a - b) : undefined;
}

function findParam(params: ModelHubParameter[], name: string): ModelHubParameter | undefined {
  return params.find((p) => p.name === name);
}

function minUsdPrice(row: ModelHubModelRow, pricing: ModelHubPricingRow | undefined, creditsPerUsd: number): number | undefined {
  const tiers = pricing?.pricing?.tiers;
  if (Array.isArray(tiers) && tiers.length) {
    const usdValues = tiers
      .map((tier) => typeof tier.usd_min === 'number' && Number.isFinite(tier.usd_min)
        ? tier.usd_min
        : typeof tier.credits_min === 'number' && Number.isFinite(tier.credits_min)
          ? tier.credits_min / creditsPerUsd
          : undefined)
      .filter((v): v is number => v !== undefined && v > 0);
    if (usdValues.length) return Math.round(Math.min(...usdValues) * 10_000) / 10_000;
  }
  const resolutions = row.pricing?.resolutions;
  if (resolutions && typeof resolutions === 'object') {
    const credits = Object.values(resolutions)
      .map((entry) => entry?.min)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
    if (credits.length) return Math.round((Math.min(...credits) / creditsPerUsd) * 10_000) / 10_000;
  }
  const modes = row.pricing?.modes;
  if (modes && typeof modes === 'object') {
    const credits = Object.values(modes).filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
    if (credits.length) return Math.round((Math.min(...credits) / creditsPerUsd) * 10_000) / 10_000;
  }
  return undefined;
}

function formatPriceLabel(modality: 'video' | 'image' | 'audio', priceUsd?: number): string {
  if (priceUsd === undefined) return 'ModelHub BYOK';
  const unit = modality === 'image' ? 'img' : 's';
  const formatted = priceUsd >= 0.1 ? priceUsd.toFixed(2) : priceUsd.toFixed(3);
  return `ModelHub · from $${formatted}/${unit}`;
}

function buildDescriptor(
  row: ModelHubModelRow,
  modality: 'video' | 'image' | 'audio',
  pricing: ModelHubPricingRow | undefined,
  creditsPerUsd: number,
): { descriptor: ModelDescriptor; spec: ModelHubModelSpec } {
  const id = row.id!.trim();
  const parameters = Array.isArray(row.parameters) ? row.parameters : [];
  const resolutions = pricing?.specs?.resolutions?.length
    ? [...new Set(pricing.specs.resolutions)]
    : stringValues(findParam(parameters, 'resolution')?.accepted_values);
  const durations = pricing?.specs?.durations?.length
    ? [...new Set(pricing.specs.durations)].sort((a, b) => a - b)
    : numberValues(findParam(parameters, 'duration')?.accepted_values);
  const ratios = pricing?.specs?.ratios?.length
    ? [...new Set(pricing.specs.ratios)]
    : stringValues(findParam(parameters, 'ratio')?.accepted_values);
  const modes = pricing?.specs?.modes?.length
    ? [...new Set(pricing.specs.modes)]
    : stringValues(findParam(parameters, 'functionMode')?.accepted_values);
  const qualities = pricing?.specs?.qualities?.length
    ? [...new Set(pricing.specs.qualities)]
    : stringValues(findParam(parameters, 'quality')?.accepted_values);
  const supportsGenerateAudio = pricing?.specs?.supports_generate_audio ?? Boolean(findParam(parameters, 'generate_audio'));
  const supportsReferenceImage = pricing?.specs?.supports_reference_image ?? Boolean(findParam(parameters, 'images'));

  const spec: ModelHubModelSpec = {
    id,
    modality,
    parameters,
    ...(resolutions ? { resolutions } : {}),
    ...(durations ? { durations } : {}),
    ...(ratios ? { ratios } : {}),
    ...(modes ? { modes } : {}),
    ...(qualities ? { qualities } : {}),
    supportsGenerateAudio,
    supportsReferenceImage,
  };

  const priceUsd = minUsdPrice(row, pricing, creditsPerUsd);
  const displayName = pricing?.name?.trim()
    || row.display_name?.replace(/\s*自动路由\s*$/, '').trim()
    || id;
  const defaultRes = typeof findParam(parameters, 'resolution')?.default === 'string'
    ? String(findParam(parameters, 'resolution')?.default)
    : resolutions?.[0];
  const defaultDur = Number(findParam(parameters, 'duration')?.default);
  const defaultRatio = typeof findParam(parameters, 'ratio')?.default === 'string'
    ? String(findParam(parameters, 'ratio')?.default)
    : ratios?.includes('16:9') ? '16:9' : ratios?.[0];

  let supportedModes: string[];
  let capabilities: ModelCapabilities;
  if (modality === 'video') {
    const hasFirstLast = !modes || modes.includes('first_last_frames');
    const hasOmni = !modes || modes.includes('omni_reference');
    supportedModes = [
      'text-to-video',
      'image-to-video',
      ...(hasFirstLast ? ['first-last-frame'] : []),
      ...(hasOmni ? ['reference-to-video'] : []),
    ];
    capabilities = {
      supportsFirstFrame: true,
      ...(resolutions ? { resolutions } : {}),
      ...(defaultRes ? { defaultResolution: defaultRes } : {}),
      ...(durations ? { durations } : {}),
      ...(Number.isFinite(defaultDur) && defaultDur > 0 ? { defaultDuration: defaultDur } : durations?.[0] ? { defaultDuration: durations[0] } : {}),
      ...(ratios ? { aspectRatios: ratios } : {}),
      ...(defaultRatio ? { defaultAspectRatio: defaultRatio } : {}),
    };
  } else if (modality === 'image') {
    supportedModes = supportsReferenceImage ? ['text-to-image', 'image-to-image'] : ['text-to-image'];
    capabilities = {
      supportsImageEdits: supportsReferenceImage,
      ...(resolutions ? { resolutions } : {}),
      ...(defaultRes ? { defaultResolution: defaultRes } : {}),
      ...(ratios ? { aspectRatios: ratios } : {}),
      ...(defaultRatio ? { defaultAspectRatio: defaultRatio } : {}),
    };
  } else {
    supportedModes = ['text-to-speech', 'text-to-sfx'];
    capabilities = { acceptsVoiceId: true, voiceRequired: false };
  }

  const descriptor: ModelDescriptor = {
    id: `modelhub:${id}`,
    name: id,
    displayName,
    providerId: 'modelhub',
    providerKind: 'modelhub',
    modality: modality as ModelModality,
    categories: [modality.toUpperCase()],
    ...(row.description?.trim() ? { description: row.description.trim() } : {}),
    costTier: priceUsd !== undefined && priceUsd <= 0.04 ? 'budget-10x' : 'standard',
    ...(priceUsd !== undefined ? { priceUsd } : {}),
    priceLabel: formatPriceLabel(modality, priceUsd),
    supportedModes,
    capabilities,
    ...(modality === 'video' ? {
      supportsAudioOutput: supportsGenerateAudio,
      supportsFirstLastFrame: !modes || modes.includes('first_last_frames'),
      supportsReferenceImages: !modes || modes.includes('omni_reference'),
    } : {}),
    ...(modality === 'image' ? { supportsReferenceImages: supportsReferenceImage } : {}),
  };
  return { descriptor, spec };
}

async function fetchPricingMap(
  origin: string,
  fetcher: ModelHubFetcher,
  signal?: AbortSignal,
): Promise<{ bySlug: Map<string, ModelHubPricingRow>; creditsPerUsd: number }> {
  const bySlug = new Map<string, ModelHubPricingRow>();
  let creditsPerUsd = DEFAULT_CREDITS_PER_USD;
  try {
    const res = await fetcher(`${origin}/api/pricing`, {
      headers: modelHubHeaders(undefined, { Accept: 'application/json' }),
      redirect: 'manual',
      signal: modelHubSignal(signal, 10_000),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { bySlug, creditsPerUsd };
    }
    const json = await readModelHubJson(res) as {
      currency?: { international?: { credits_per_unit?: unknown } };
      models?: ModelHubPricingRow[];
    };
    const rate = Number(json?.currency?.international?.credits_per_unit);
    if (Number.isFinite(rate) && rate > 0) creditsPerUsd = rate;
    if (Array.isArray(json?.models)) {
      for (const item of json.models) {
        if (typeof item?.slug === 'string' && item.slug.trim()) bySlug.set(item.slug.trim(), item);
      }
    }
  } catch (error) {
    signal?.throwIfAborted();
    // fail-open: pricing enrichment is optional; /v1/models remains authoritative for the catalog.
    void error;
  }
  return { bySlug, creditsPerUsd };
}

export async function listModelHubModels(options: {
  apiKey?: string;
  baseUrl?: string;
  forceRefresh?: boolean;
  preview?: boolean;
  signal?: AbortSignal;
  fetcher?: ModelHubFetcher;
  onCatalogError?: (error: unknown) => void;
} = {}): Promise<ModelDescriptor[]> {
  const origin = modelHubBaseUrl(options.baseUrl);
  const cached = !options.preview && !options.forceRefresh ? catalogByOrigin.get(origin) : undefined;
  if (cached && Date.now() - cached.fetchedAt < CATALOG_TTL_MS) return cached.models;

  const fetcher = options.fetcher ?? compatibleFetch;
  try {
    const [modelsRes, pricing] = await Promise.all([
      fetcher(`${origin}/v1/models`, {
        headers: modelHubHeaders(options.apiKey, { Accept: 'application/json' }),
        redirect: 'manual',
        signal: modelHubSignal(options.signal, 12_000),
      }),
      fetchPricingMap(origin, fetcher, options.signal),
    ]);
    if (!modelsRes.ok) {
      const detail = await readModelHubErrorDetail(modelsRes, options.apiKey);
      throw new Error(`ModelHub catalog HTTP ${modelsRes.status}${detail ? `: ${detail}` : ''}`);
    }
    const json = await readModelHubJson(modelsRes, options.apiKey) as { data?: ModelHubModelRow[] };
    if (!Array.isArray(json?.data)) throw new Error('ModelHub catalog returned an invalid model list.');

    const models: ModelDescriptor[] = [];
    const specs = new Map<string, ModelHubModelSpec>();
    for (const row of json.data) {
      if (!row?.id || (row.media_type !== 'video' && row.media_type !== 'image' && row.media_type !== 'audio')) {
        continue;
      }
      const { descriptor, spec } = buildDescriptor(row, row.media_type, pricing.bySlug.get(row.id.trim()), pricing.creditsPerUsd);
      specs.set(spec.id, spec);
      models.push(descriptor);
    }
    if (!options.preview) {
      rememberCatalog(origin, { fetchedAt: Date.now(), models, specs });
    }
    return models;
  } catch (error) {
    options.signal?.throwIfAborted();
    options.onCatalogError?.(error);
    return cached && Date.now() - cached.fetchedAt < CATALOG_TTL_MS ? cached.models : [];
  }
}

export async function verifyModelHubApiKey(options: {
  apiKey: string;
  baseUrl?: string;
  signal?: AbortSignal;
  fetcher?: ModelHubFetcher;
}): Promise<void> {
  const origin = modelHubBaseUrl(options.baseUrl);
  const fetcher = options.fetcher ?? compatibleFetch;
  const res = await fetcher(`${origin}/v1/videos/tasks/00000000-0000-0000-0000-000000000000`, {
    headers: modelHubHeaders(options.apiKey, { Accept: 'application/json' }),
    redirect: 'manual',
    signal: modelHubSignal(options.signal, 12_000),
  });
  if (res.status === 401 || res.status === 403) {
    const detail = await readModelHubErrorDetail(res, options.apiKey);
    throw new Error(`ModelHub auth HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
  }
  await res.body?.cancel().catch(() => {});
}
