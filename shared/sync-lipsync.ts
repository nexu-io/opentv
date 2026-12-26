import { isReplicateHost, replicateBase, syncLip } from './replicate.ts';
import type { ModelDescriptor, ProviderConfig } from './types.ts';

export function isSyncHost(baseUrl: string) {
  return URL.parse(baseUrl)?.hostname.replace(/\.$/, '') === 'api.sync.so';
}

export function syncEndpoint(baseUrl: string) {
  const url = URL.parse(baseUrl);
  if (!url || url.protocol !== 'https:' || url.username || url.password || /[?#\\]/.test(baseUrl)) return;
  const prefix = url.pathname.replace(/\/+$/, '');
  if (isSyncHost(baseUrl)) {
    if (url.port || (prefix && prefix !== '/v2')) return;
    url.hostname = 'api.sync.so';
  }
  if (/\/v\d+$/i.test(prefix) && !prefix.endsWith('/v2')) return;
  return url.origin + prefix + (prefix.endsWith('/v2') ? '' : '/v2');
}

export function syncDestination(provider?: ProviderConfig, model?: ModelDescriptor) {
  if (!provider?.enabled || provider.kind !== 'openai-compatible' || !provider.baseUrl ||
      !(provider.hasApiKey || provider.apiKey?.trim()) || model?.providerId !== provider.id ||
      model.modality !== 'video' || model.available === false || model.compatible?.protocol !== 'sync-lipsync' ||
      !model.supportedModes?.includes('lipsync') || model.capabilities?.maxInputVideos !== 1) return;
  const replicate = isReplicateHost(provider.baseUrl);
  const endpoint = replicate
    ? model.id === syncLip && replicateBase(provider.baseUrl) : syncEndpoint(provider.baseUrl);
  if (!endpoint) return;
  return {
    host: new URL(endpoint).host, replicate,
    binding: JSON.stringify([provider.id, provider.name, provider.updatedAt, provider.baseUrl, model.compatible.protocol, model.id]),
  };
}

// A routing hint only. Always compare the entire binding with syncDestination before sending.
export function syncBindingProvider(binding: string, modelId?: string): string {
  const fields: unknown = JSON.parse(binding);
  if (Array.isArray(fields) && fields.length === 6) {
    const [providerId, , , , protocol, model] = fields;
    if (typeof providerId === 'string' && protocol === 'sync-lipsync' && model === modelId) return providerId;
  }
  throw new Error('Invalid Sync binding.');
}
