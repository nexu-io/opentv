import { MissingProviderCredentialsError } from './errors.ts';
import { compatHeaders, compatibleFetch, cleanBaseUrl } from './compatible.ts';
import { MAX_SPEECH_BYTES, readSpeechResponse, validateSpeechAudio, validateSpeechInput } from './compatible-speech.ts';
import { isArkPlanEndpoint, isArkProvider, isQwenNativeEndpoint } from '../../shared/compatible-provider.ts';
import { readBoundedResponse } from '../projects/prism-templates.ts';
import { speechVoiceState } from '../../shared/speech-voices.ts';
import type { ModelDescriptor } from '../../shared/types.ts';

const ARK_PLAN_TTS_ENDPOINT = 'https://openspeech.bytedance.com/api/v3/plan/tts/unidirectional';
const ARK_PLAN_TTS_RESOURCE_ID = 'seed-tts-2.0';
const ARK_PLAN_TTS_FINISHED = 20000000;
// Base64 plus NDJSON framing can exceed the decoded limit by roughly a third.
const MAX_ARK_PLAN_BYTES = Math.ceil(MAX_SPEECH_BYTES / 3) * 4 + 1024 * 1024;
const MAX_SPEECH_METADATA_BYTES = 1024 * 1024;

function isArkPlanSpeech(model: ModelDescriptor): boolean {
  return /^(?:doubao-seed-tts-2\.0|seed-tts-2\.0)$/i.test(model.id);
}

function isQwenSpeech(model: ModelDescriptor, baseUrl: string): boolean {
  return isQwenNativeEndpoint(baseUrl) && /^qwen-audio-[\d.]+-tts-(?:flash|plus)$/i.test(model.id);
}

async function readSpeechJson(response: Response, limit: number, signal: AbortSignal): Promise<Record<string, any> | undefined> {
  const raw = await readBoundedResponse(response, limit).catch(() => {
    signal.throwIfAborted();
    // fail-open: the caller reports a sanitized failure instead of upstream details.
    return undefined;
  });
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw.toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed as Record<string, any> : undefined;
  } catch {
    // fail-open: malformed upstream payloads map to a sanitized failure.
    return undefined;
  }
}

async function sendArkPlanSpeech(opts: {
  apiKey?: string;
  input: string;
  voice?: string;
  signal: AbortSignal;
}): Promise<{ buffer: Buffer; mimeType: string }> {
  const apiKey = opts.apiKey?.trim();
  if (!apiKey) throw new MissingProviderCredentialsError('Ark API key is missing.');
  const res = await compatibleFetch(ARK_PLAN_TTS_ENDPOINT, {
    method: 'POST',
    headers: {
      'User-Agent': 'OpenTV/1.0',
      'X-Api-Key': apiKey,
      'X-Api-Resource-Id': ARK_PLAN_TTS_RESOURCE_ID,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      req_params: {
        text: opts.input,
        speaker: opts.voice,
        audio_params: { format: 'mp3', sample_rate: 24000 },
      },
    }),
    redirect: 'error',
    signal: opts.signal,
  });
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`Ark TTS failed (HTTP ${res.status}).`);
  }
  const reader = res.body?.getReader();
  if (!reader) throw new Error('Ark TTS did not return audio.');
  const chunks: Buffer[] = [];
  let decodedBytes = 0;
  let rawBytes = 0;
  let finished = false;
  let pending = '';
  const decoder = new TextDecoder();
  const tooLarge = () => new Error('Ark TTS response exceeds the audio size limit.');
  const handleLine = (text: string) => {
    const line = text.trim();
    if (!line) return;
    let frame: { code?: number; data?: string };
    try {
      frame = JSON.parse(line);
    } catch {
      // fail-open: skip non-JSON keepalive lines from the event stream.
      return;
    }
    if (frame.code === ARK_PLAN_TTS_FINISHED) {
      finished = true;
      return;
    }
    if (frame.code !== undefined && frame.code !== 0) throw new Error('Ark TTS failed.');
    if (typeof frame.data === 'string' && frame.data) {
      // Each NDJSON frame is an independent base64 string; decode separately so
      // padding at a frame boundary cannot truncate or shift the following audio.
      const audio = Buffer.from(frame.data, 'base64');
      decodedBytes += audio.byteLength;
      if (decodedBytes > MAX_SPEECH_BYTES) throw tooLarge();
      chunks.push(audio);
    }
  };
  try {
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_ARK_PLAN_BYTES) throw tooLarge();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      rawBytes += value.byteLength;
      if (rawBytes > MAX_ARK_PLAN_BYTES) throw tooLarge();
      pending += decoder.decode(value, { stream: true });
      let newline = pending.indexOf('\n');
      while (newline >= 0) {
        handleLine(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        newline = pending.indexOf('\n');
      }
    }
    pending += decoder.decode();
    handleLine(pending);
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  if (!finished || !chunks.length) throw new Error('Ark TTS did not return audio.');
  return validateSpeechAudio(Buffer.concat(chunks, decodedBytes), 'mp3', opts.signal);
}

async function sendQwenSpeech(opts: {
  baseUrl: string;
  apiKey?: string;
  model: ModelDescriptor;
  input: string;
  voice?: string;
  format: string;
  signal: AbortSignal;
}): Promise<{ buffer: Buffer; mimeType: string }> {
  const res = await compatibleFetch(`${opts.baseUrl}/services/audio/tts/SpeechSynthesizer`, {
    method: 'POST',
    headers: compatHeaders(opts.apiKey, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      model: opts.model.id,
      input: { text: opts.input, voice: opts.voice, format: opts.format, sample_rate: 24000 },
    }),
    redirect: 'error',
    signal: opts.signal,
  });
  const failure = new Error(`Qwen TTS failed (HTTP ${res.status}).`);
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => undefined);
    throw failure;
  }
  const payload = await readSpeechJson(res, MAX_SPEECH_METADATA_BYTES, opts.signal);
  const url = typeof payload?.output?.audio?.url === 'string' ? payload.output.audio.url : '';
  const audioUrl = URL.parse(url);
  if (!audioUrl || !['http:', 'https:'].includes(audioUrl.protocol)) throw failure;
  const audioRes = await compatibleFetch(audioUrl.href, { signal: opts.signal, redirect: 'follow' });
  if (audioRes.status !== 200) {
    await audioRes.body?.cancel().catch(() => undefined);
    throw new Error(`Qwen TTS audio download failed (HTTP ${audioRes.status}).`);
  }
  const type = audioRes.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (type && !type.startsWith('audio/') && type !== 'application/octet-stream') {
    await audioRes.body?.cancel().catch(() => undefined);
    throw failure;
  }
  const buffer = await readBoundedResponse(audioRes, MAX_SPEECH_BYTES).catch(() => {
    opts.signal.throwIfAborted();
    throw new Error('Qwen TTS audio download failed.');
  });
  return validateSpeechAudio(buffer, opts.format, opts.signal, type);
}

export async function generateCompatibleSpeech(opts: {
  baseUrl: string;
  apiKey?: string;
  model: ModelDescriptor;
  input: string;
  voice?: string;
  responseFormat?: string;
  beforeDispatch?: () => Promise<void>;
  signal?: AbortSignal;
}): Promise<{ buffer: Buffer; mimeType: string }> {
  const baseUrl = cleanBaseUrl(opts.baseUrl);
  const { model } = opts;
  const arkProvider = isArkProvider(model.providerId, baseUrl);
  const arkSpeech = arkProvider && isArkPlanEndpoint(baseUrl) && isArkPlanSpeech(model);
  if (arkProvider && !arkSpeech) {
    throw new Error(`Provider "${model.providerId}" does not support compatible TTS for "${model.id}".`);
  }
  validateSpeechInput(model, opts.input);
  const { voice, blocked } = speechVoiceState(model, { voiceId: opts.voice });
  if (blocked) throw new Error(`Invalid TTS voice for ${model.id}.`);
  opts.signal?.throwIfAborted();
  await opts.beforeDispatch?.();
  opts.signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(120_000);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const format = opts.responseFormat?.trim() || 'mp3';
  if (arkSpeech) {
    return sendArkPlanSpeech({ apiKey: opts.apiKey, input: opts.input, voice, signal });
  }
  if (isQwenSpeech(model, baseUrl)) {
    if (!opts.apiKey?.trim()) throw new MissingProviderCredentialsError('Qwen AI API key is missing.');
    return sendQwenSpeech({ baseUrl, apiKey: opts.apiKey, model, input: opts.input, voice, format, signal });
  }
  const res = await compatibleFetch(`${baseUrl}/audio/speech`, {
    method: 'POST',
    headers: compatHeaders(opts.apiKey, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      model: model.id,
      input: opts.input,
      voice,
      response_format: format,
    }),
    redirect: 'error',
    signal,
  });
  return readSpeechResponse(res, format, signal);
}
