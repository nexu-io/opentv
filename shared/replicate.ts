import type { ModelDescriptor } from './types.ts';

export const fluxSchnell = 'black-forest-labs/flux-schnell';
export const seedanceLite = 'bytedance/seedance-1-lite';
export const syncLip = 'sync/lipsync-2';
export const fluxRatios = ['1:1', '16:9', '21:9', '3:2', '2:3', '4:5', '5:4', '3:4', '4:3', '9:16', '9:21'];
export const seedanceRatios = ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9', '9:21'];
export const seedanceResolutions = ['480p', '720p'];
export const seedanceDurations = [4, 5, 6, 7, 8, 9, 10, 11, 12];

export function isReplicateHost(raw: string) {
  return URL.parse(raw)?.hostname.replace(/\.$/, '') === 'api.replicate.com';
}

// Never derive prediction or upload paths from an untrusted catalog or a response URL.
export function replicateBase(raw: string) {
  if (/^https:\/\/api\.replicate\.com(?::443)?(?:\/v1)?\/?$/i.test(raw.trim())) return 'https://api.replicate.com/v1';
}

export function replicateCatalog(channel: { providerId: string; baseUrl: string; customModels?: ModelDescriptor[] }) {
  if (!replicateBase(channel.baseUrl)) return [];
  function entry(id: string, displayName: string, protocol: 'replicate-images' | 'replicate-video' | 'sync-lipsync',
    supportedModes: string[], capabilities: NonNullable<ModelDescriptor['capabilities']>): ModelDescriptor {
    const modality = protocol === 'replicate-images' ? 'image' : 'video';
    const { maxInputImages = 0, maxInputVideos = 0, maxInputAudio = 0 } = capabilities;
    const blocked = channel.customModels?.some(m => m.id === id && (!m.compatible || m.compatible.source === 'manual') &&
      (m.available === false || m.modality !== modality || m.compatible?.declared?.available === false ||
        (m.compatible?.declared?.protocol && m.compatible.declared.protocol !== protocol)));
    return {
      id, name: displayName, displayName, providerKind: 'openai-compatible', providerId: channel.providerId,
      modality, supportedModes, categories: [...supportedModes], costTier: 'standard', capabilities,
      supportsReferenceImages: false, supportsAudioOutput: false,
      compatible: { source: 'known', protocol, audioControl: 'unsupported',
        declared: { protocol, modality, maxInputImages, maxInputVideos, maxInputAudios: maxInputAudio } },
      ...(blocked && { available: false, disabledReason: 'Check the manual Replicate model settings.' }),
    };
  }
  return [
    entry(fluxSchnell, 'FLUX.1 schnell', 'replicate-images', ['text-to-image'], {
      maxInputImages: 0, supportsImageEdits: false, aspectRatios: [...fluxRatios], defaultAspectRatio: '1:1',
      resolutions: ['1K'], defaultResolution: '1K',
    }),
    entry(seedanceLite, 'Seedance 1 Lite', 'replicate-video', ['text-to-video', 'image-to-video'], {
      maxInputImages: 1, supportsFirstFrame: true, aspectRatios: [...seedanceRatios], defaultAspectRatio: '16:9',
      resolutions: [...seedanceResolutions], defaultResolution: '720p', durations: [...seedanceDurations], defaultDuration: 5,
    }),
    entry(syncLip, 'Sync Lipsync 2', 'sync-lipsync', ['lipsync'], {
      maxInputImages: 0, maxInputVideos: 1, maxInputAudio: 1,
    }),
  ];
}
