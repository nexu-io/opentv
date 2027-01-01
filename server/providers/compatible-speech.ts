import { NodeValidationError } from '../../shared/node-validation.ts';
import type { ModelDescriptor } from '../../shared/types.ts';
import { validateProviderMediaInput } from '../media/validate-media.ts';
import { readBoundedResponse } from '../projects/prism-templates.ts';

// Allow long, uncompressed WAV responses while bounding both memory and temporary storage.
export const MAX_SPEECH_BYTES = 64 * 1024 * 1024;

export function isSpeechRequest(mode?: string, track?: string): boolean {
  return (!track || track === 'voiceover') &&
    (!mode?.trim() || /^(?:text-to-speech|tts|speech|voiceover)$/i.test(mode.trim().replaceAll('_', '-')));
}

export function validateSpeechInput(model: ModelDescriptor, input: string): void {
  const protocol = model.compatible?.protocol;
  if (model.providerKind !== 'openai-compatible' || model.modality !== 'audio' || model.available === false ||
      !model.categories.includes('TEXT-TO-SPEECH') || !model.supportedModes?.includes('text-to-speech') ||
      protocol !== 'openai-speech') {
    throw new Error(`Provider "${model.providerId}" does not support compatible TTS for "${model.id}".`);
  }
  if (!input.trim()) throw new Error('Speech text is empty.');
  // Count the exact string sent, including whitespace used for pacing.
  const max = model.capabilities?.maxTextLength ?? 4096;
  if (!Number.isSafeInteger(max) || max < 1 || Array.from(input).length > max) {
    throw new Error(`Compatible TTS input exceeds ${max} characters.`);
  }
}

export async function validateSpeechAudio(
  buffer: Buffer,
  format: string,
  signal: AbortSignal,
  type?: string,
  failure = 'Compatible TTS failed. Expected binary audio.',
): Promise<{ buffer: Buffer; mimeType: string }> {
  signal.throwIfAborted();
  try {
    await validateProviderMediaInput(buffer, 'audio', { signal, label: 'TTS', selfContained: true });
  } catch (error) {
    signal.throwIfAborted();
    // Invalid provider output must not be reported as a problem with the user's input.
    if (error instanceof NodeValidationError) throw new Error(failure);
    throw error;
  }
  signal.throwIfAborted();
  const mimeType = type?.startsWith('audio/') ? type : format === 'wav' ? 'audio/wav' : 'audio/mpeg';
  return { buffer, mimeType };
}

export async function readSpeechResponse(response: Response, format: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const failure = `Compatible TTS failed (HTTP ${response.status}). Expected binary audio.`;
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (response.status !== 200 || (type && !type.startsWith('audio/') && type !== 'application/octet-stream')) {
    // Gateway errors can echo the request body and credentials, even on HTTP 200.
    await response.body?.cancel().catch(() => undefined);
    signal.throwIfAborted();
    throw new Error(failure);
  }
  const buffer = await readBoundedResponse(response, MAX_SPEECH_BYTES);
  signal.throwIfAborted();
  return validateSpeechAudio(buffer, format, signal, type, failure);
}
