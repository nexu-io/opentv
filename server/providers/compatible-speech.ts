import { isArkProvider, isElevenLabsHost } from '../../shared/compatible-provider.ts';
import { speechVoiceState } from '../../shared/speech-voices.ts';
import { elevenLabsSpeechRequest } from './elevenlabs-speech.ts';
import { NodeValidationError } from '../../shared/node-validation.ts';
import type { ModelDescriptor } from '../../shared/types.ts';
import { validateProviderMediaInput } from '../media/validate-media.ts';
import { readBoundedResponse } from '../projects/prism-templates.ts';

// Allow long, uncompressed WAV responses while bounding both memory and temporary storage.
const MAX_SPEECH_BYTES = 64 * 1024 * 1024;

export function isSpeechRequest(mode?: string, track?: string): boolean {
  return (!track || track === 'voiceover') &&
    (!mode?.trim() || /^(?:text-to-speech|tts|speech|voiceover)$/i.test(mode.trim().replaceAll('_', '-')));
}

export function validateSpeechInput(model: ModelDescriptor, input: string): void {
  const protocol = model.compatible?.protocol;
  if (model.providerKind !== 'openai-compatible' || model.modality !== 'audio' || model.available === false ||
      !model.categories.includes('TEXT-TO-SPEECH') || !model.supportedModes?.includes('text-to-speech') ||
      (protocol !== 'openai-speech' && protocol !== 'elevenlabs-speech')) {
    throw new Error(`Provider "${model.providerId}" does not support compatible TTS for "${model.id}".`);
  }
  if (!input.trim()) throw new Error('Speech text is empty.');
  // Count the exact string sent, including whitespace used for pacing.
  const max = model.capabilities?.maxTextLength ?? 4096;
  if (!Number.isSafeInteger(max) || max < 1 || Array.from(input).length > max) {
    throw new Error(`Compatible TTS input exceeds ${max} characters.`);
  }
}

export type CompatibleSpeechRequest = {
  baseUrl: string;
  apiKey?: string;
  model: ModelDescriptor;
  input: string;
  voice?: string;
  responseFormat?: string;
  beforeDispatch?: () => Promise<void>;
  signal?: AbortSignal;
};

export function prepareSpeechRequest(opts: CompatibleSpeechRequest, baseUrl: string) {
  const { model } = opts;
  if (isArkProvider(model.providerId, baseUrl)) {
    throw new Error(`Provider "${model.providerId}" does not support compatible TTS for "${model.id}".`);
  }
  validateSpeechInput(model, opts.input);
  const { voice, blocked } = speechVoiceState(model, { voiceId: opts.voice });
  if (blocked) throw new Error(`Invalid TTS voice for ${model.id}.`);
  const direct = model.compatible?.protocol === 'elevenlabs-speech';
  if (direct !== isElevenLabsHost(baseUrl)) throw new Error('The TTS model does not match this endpoint.');
  const format = opts.responseFormat?.trim() || 'mp3';
  const native = direct ? elevenLabsSpeechRequest(opts, model.id, voice, format) : undefined;
  return { voice, native, format };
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
