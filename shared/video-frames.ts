import copy from './compatible-failure.json' with { type: 'json' };
import { lockedReferenceImages } from './canvas-inputs.ts';
import { matchOpenDesignModel } from './model-capabilities.ts';
import { resolveModelAlias } from './model-presets.ts';
import type { AssetRole, CanvasDocument, CanvasNode, ModelDescriptor, StoryEntity } from './types.ts';

export function plannedImageInputPaths(source: CanvasNode, mode?: string) {
  const path = `__planned_image__:${source.id}`;
  if (source.type !== 'image' || (mode !== 'image-to-video' && mode !== 'first-last-frame')) return [path];
  const count = Math.max(1, Math.min(4, Math.round(source.data.batchCount ?? 1)));
  // Keep the first output's identity when a consistency lock also references this source.
  return Array.from({ length: count }, (_, index) => index ? `__planned_image__:${index}:${source.id}` : path);
}

export function frameImageLimitError(model: ModelDescriptor, first: string | undefined,
  last: string | undefined, images: readonly string[], locale = 'zh-CN') {
  const limit = model.capabilities?.maxInputImages;
  if (limit === undefined || !first) return;
  // Each frame occupies a slot, even when both use the same file. Only extra references count again.
  const references = new Set(images);
  references.delete(first);
  if (last) references.delete(last);
  if (1 + Number(Boolean(last)) + references.size <= limit) return;
  const messages = copy[locale as keyof typeof copy] ?? copy['en-US'];
  return limit === 1 ? messages.single_image : messages.image_limit.replace('{limit}', String(limit));
}

export function canvasFrameIssue(canvas: CanvasDocument | undefined, node: CanvasNode, mode: string | undefined,
  options: { models?: readonly ModelDescriptor[]; entities?: readonly StoryEntity[]; plannedUpstreamNodeIds?: ReadonlySet<string>; locale?: string },
  entries: readonly { key: string }[], first?: string, last?: string) {
  const { models, entities, plannedUpstreamNodeIds, locale } = options;
  const { model: raw, providerId } = node.data;
  if ((mode !== 'first-last-frame' && mode !== 'image-to-video') || !raw || !models) return;
  const account = matchOpenDesignModel(raw, resolveModelAlias(raw), 'video', models.filter(m =>
    m.providerKind === 'opendesign-account' && (!providerId || m.providerId === providerId)));
  if (!account) return;
  const images = entries.map(entry => entry.key);
  // Locks add references only after frame selection. First/last mode uses their prompts alone.
  if (mode === 'image-to-video' && canvas && plannedUpstreamNodeIds?.size) {
    for (const source of lockedReferenceImages(canvas, entities)) {
      if (plannedUpstreamNodeIds.has(source.id)) images.push(...plannedImageInputPaths(source, mode));
    }
  }
  const message = frameImageLimitError(account, first, mode === 'first-last-frame' ? last : undefined, images, locale);
  if (message) return { nodeId: node.id, nodeType: node.type, mode, code: 'video_frame_reference_conflict' as const, message };
}

// Legacy ordering cannot establish the two named positions required by Runway.
export function explicitFrameIssue(entries: readonly { role?: AssetRole; targetHandle?: string }[]) {
  const roles = entries.map(({ role, targetHandle }) => targetHandle && targetHandle !== 'in'
    ? targetHandle : role === 'end_frame' ? 'last_frame' : role);
  if (!roles.includes('first_frame')) return roles.includes('last_frame') ? 'video_flf_missing_first_frame' : 'video_flf_missing_frames';
  if (!roles.includes('last_frame')) return 'video_flf_missing_last_frame';
  if (roles.length !== 2) return 'video_frame_reference_conflict';
}

export function resolveFirstLastFrameEntries<
  T extends { key: string; role?: AssetRole; targetHandle?: string },
>(entries: readonly T[]): { firstFrame?: T; lastFrame?: T } {
  if (entries.length === 0) return {};

  const handleFirst = entries.find((entry) => entry.targetHandle === 'first_frame');
  const handleLast = entries.find((entry) => entry.targetHandle === 'last_frame');

  // Only legacy handles (absent or 'in') and local inputAssets (no handle) participate in
  // implicit first/last frame fallback; semantic 'ref_image' and unknown handles never do.
  const legacyEntries = entries.filter(
    (entry) => !entry.targetHandle || entry.targetHandle === 'in',
  );

  const dedupeByKey = (list: readonly T[]): T[] => {
    const out: T[] = [];
    const seen = new Set<string>();
    for (const item of list) {
      if (!seen.has(item.key)) {
        seen.add(item.key);
        out.push(item);
      }
    }
    return out;
  };

  const uniqueLegacy = dedupeByKey(legacyEntries);

  const explicitRoleEnd = legacyEntries.find((entry) => entry.role === 'end_frame');
  const explicitRoleFirst = legacyEntries.find((entry) => entry.role === 'first_frame');

  const endBoundaryKey = (handleLast ?? explicitRoleEnd)?.key;
  const firstFrame =
    handleFirst ??
    explicitRoleFirst ??
    uniqueLegacy.find((entry) => entry.key !== endBoundaryKey);

  const roleEndAfterFirst = legacyEntries.find(
    (entry) =>
      entry.role === 'end_frame' &&
      entry !== firstFrame &&
      (entry.key !== firstFrame?.key || firstFrame?.role === 'first_frame' || firstFrame?.targetHandle === 'first_frame'),
  );

  const lastFrame =
    handleLast ??
    roleEndAfterFirst ??
    (firstFrame
      ? uniqueLegacy.find((entry) => entry.key !== firstFrame.key)
      : undefined);

  return { firstFrame, lastFrame };
}
