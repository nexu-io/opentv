import { bailianVideoSpec, isBailianVideoNode } from './bailian.ts';
import type { NormalizedVideoMode, ResolvedNodeValidationInput } from './node-validation.ts';

export interface BailianVideoValidationIssue {
  code: 'video_frame_reference_conflict' | 'video_last_frame_unsupported' |
    'video_flf_missing_first_frame' | 'video_ref_missing_image' | 'video_ref_media_unsupported' |
    'video_ref_video_url_required';
  modelName?: string;
}

/** Return null when the request is not a Bailian model and should use the generic validator. */
export function bailianVideoValidationIssue(
  input: ResolvedNodeValidationInput,
  videoMode: NormalizedVideoMode,
): BailianVideoValidationIssue | 'valid' | null {
  if (!isBailianVideoNode(input.node, input.models)) return null;
  const spec = bailianVideoSpec(input.node.data.model ?? '');
  if (!spec) return null;
  if (
    (videoMode === 'image-to-video' || videoMode === 'first-last-frame') &&
    input.hasExtraReference && (input.hasDirectFirstFrame || input.hasDirectLastFrame)
  ) {
    return { code: 'video_frame_reference_conflict', modelName: spec.displayName };
  }
  if (videoMode === 'image-to-video' && input.hasDirectLastFrame && !spec.supportedModes.includes('first-last-frame')) {
    return { code: 'video_last_frame_unsupported' };
  }
  if (videoMode === 'first-last-frame' && !input.hasDirectFirstFrame && input.hasDirectLastFrame) {
    return spec.supportsTailFrameOnly ? 'valid' : { code: 'video_flf_missing_first_frame' };
  }
  if (videoMode === 'reference-to-video') {
    if (
      (input.directVideoCount > 0 && !spec.supportsReferenceVideo) ||
      (input.directAudioCount > 0 && !spec.supportsReferenceAudio)
    ) {
      return { code: 'video_ref_media_unsupported' };
    }
    // Canvas and workflow reference videos are local files, which this native
    // endpoint cannot accept; only public http(s)/oss URLs work, so flag it before dispatch.
    if (input.directVideoCount > 0) return { code: 'video_ref_video_url_required' };
    const hasReferenceMedia = spec.supportsReferenceAudio && input.directAudioCount > 0;
    if (input.directImageCount < 1 && !hasReferenceMedia) return { code: 'video_ref_missing_image' };
    return 'valid';
  }
  return null;
}
