import { isReplicateHost } from '../../shared/replicate.ts';
import { compatibleVideoModel } from '../../shared/media-model.ts';
import { referenceProtocol } from '../../shared/video-references.ts';
import { compatibleCatalog, mergeCatalogClaims, readCompatibleDeclaration } from '../../shared/compatible-capabilities.ts';
import { fluxVideo, videoUpscaleBase } from '../../shared/video-upscale.ts';
import type { CompatibleModelDeclaration, ModelDescriptor } from '../../shared/types.ts';

type Options = { baseUrl: string; apiKey?: string; signal?: AbortSignal; customModels?: ModelDescriptor[] };

type Rows = Map<string, CompatibleModelDeclaration>;
const seedance = 'bytedance/seedance-2.0';

export async function discoverVideoModels(opts: Options, rows: Rows, list: (base: string) => Promise<Rows>) {
  const protocol = 'openrouter-video-upscale';
  const base = videoUpscaleBase(opts.baseUrl, protocol);
  const prior = rows.get(fluxVideo);
  if (!base || !opts.apiKey?.trim() || (base !== 'https://openrouter.ai/api/v1' &&
      prior?.protocol !== protocol && !opts.customModels?.some(m => m.id === fluxVideo &&
        m.compatible?.source === 'manual' && m.compatible.declared?.protocol === protocol))) return rows;
  const official = base === 'https://openrouter.ai/api/v1';
  if (!official && conflicts(prior)) return rows;
  const catalog = await list(base);
  const result = new Map(rows);
  const claim = catalog.get(fluxVideo);
  if (claim && !conflicts(prior)) result.set(fluxVideo, { ...prior, ...claim });
  const references = official && catalog.get(seedance);
  const previous = rows.get(seedance);
  if (references) result.set(seedance, previous ? mergeCatalogClaims(seedance, previous, references) : references);
  return result;
}

function conflicts(value?: CompatibleModelDeclaration) {
  return value && (value.available === false || value.maxInputVideos === 0 ||
    (value.modality && value.modality !== 'video') || (value.protocol && value.protocol !== 'openrouter-video-upscale') ||
    (value.supportedModes && !value.supportedModes.includes('upscale')));
}

export function readVideoCatalog(data: Array<{ id?: string }>): Rows {
  const rows: Rows = new Map();
  const references = data.filter(row => row?.id === seedance);
  if (references.length === 1) {
    const claim = readCompatibleDeclaration(references[0]);
    rows.set(seedance, { ...claim, modality: claim.modality ?? 'video' });
  }
  const matches = data.filter(row => row?.id === fluxVideo);
  if (matches.length !== 1) return rows;
  const row = matches[0] as Record<string, unknown>;
  const claim = readCompatibleDeclaration(row);
  const { min, max } = (row.upscale_factor ?? {}) as { min?: number; max?: number };
  const output = Array.isArray(row.output_modalities) && row.output_modalities.find(v => v?.type === 'video');
  const factor = output?.supported_parameters?.upscale_factor;
  if (factor !== undefined && (factor?.type !== 'range' || !Number.isFinite(factor.min) || !Number.isFinite(factor.max))) return rows;
  if (typeof min !== 'number' || typeof max !== 'number' || !Number.isFinite(min) || !Number.isFinite(max) ||
      !Array.isArray(row.input_modalities) || (row.output_modalities !== undefined && !output) ||
      (Array.isArray(row.required_input_modalities) && row.required_input_modalities.some(v => v !== 'video')) ||
      !row.input_modalities.some(v => v?.type === 'video') || conflicts(claim)) return rows;
  return rows.set(fluxVideo, { modality: 'video', protocol: 'openrouter-video-upscale',
    upscaleRange: [Math.max(min, factor?.min ?? min), Math.min(max, factor?.max ?? max)] });
}

export function resolveModels(opts: Options & { providerId: string; defaultVideoModel?: string }, rows: Rows) {
  const models = compatibleCatalog(opts, rows);
  for (const model of models) {
    const info = model.compatible;
    if (info?.protocol !== 'openai-videos' || info.declared?.protocol === 'openai-videos' || !/\/agnes-video-/i.test(model.id)) continue;
    info.protocol = 'unsupported';
    model.available = false;
    model.supportedModes = [];
    model.categories = [];
    model.disabledReason ??= 'This channel does not support the requested generation modes.';
    model.unavailableReason ??= model.disabledReason;
  }
  if (!opts.apiKey?.trim()) {
    for (const model of models) {
      if (model.available === false) continue;
      const video = model.modality === 'video';
      const protocol = model.compatible?.protocol;
      if (isReplicateHost(opts.baseUrl)) {
        model.available = false;
        model.disabledReason = model.unavailableReason = 'Replicate requires an API token.';
        continue;
      }
      if (!video && protocol !== 'elevenlabs-sfx' && protocol !== 'elevenlabs-music') continue;
      model.available = false;
      model.disabledReason = model.unavailableReason = video ? 'Compatible videos require an API key.'
        : protocol === 'elevenlabs-music' ? 'Music generation requires an API key.' : 'Sound effects require an API key.';
    }
  }
  const selected = compatibleVideoModel(models, opts.defaultVideoModel, opts.providerId);
  if (selected?.compatible && (['runway-video', 'openai-videos'].includes(selected.compatible.protocol) ||
      referenceProtocol(selected.compatible.protocol))) {
    selected.compatible.providerDefault = true;
  }
  return models;
}
