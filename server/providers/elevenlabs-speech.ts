import { readBoundedResponse } from '../projects/prism-templates.ts';
import type { compatibleFetch } from './compatible.ts';

const base = 'https://api.elevenlabs.io/v1';
const identifier = /^[a-zA-Z0-9_-]{1,128}$/;

function headers(opts: { baseUrl: string; apiKey?: string }) {
  const key = opts.apiKey?.trim();
  if (!key || !/^[!-~]+$/.test(key) ||
      !/^https:\/\/api\.elevenlabs\.io(?::443)?(?:\/v1)?\/*$/i.test(opts.baseUrl.trim())) {
    throw new Error('Check your ElevenLabs endpoint and dedicated API key.');
  }
  return { 'xi-api-key': key };
}

export async function elevenLabsModels(opts: { baseUrl: string; apiKey?: string }, signal: AbortSignal, request: typeof compatibleFetch) {
  return request(base + '/models', { headers: headers(opts), signal, redirect: 'error' });
}

// /v1/models includes transcription and conversion models. Never infer TTS
// from the model name, nor pass unrelated catalog fields to gateway discovery.
export async function elevenLabsModelRows(response: Response) {
  const bytes = await readBoundedResponse(response, 4 * 1024 * 1024);
  let rows: unknown;
  try {
    rows = JSON.parse(bytes.toString());
  } catch {
    // JSON.parse errors can contain fragments of the remote response.
    throw new Error('Invalid ElevenLabs model catalog.');
  }
  if (!Array.isArray(rows)) return;
  return rows.filter(row => row?.can_do_text_to_speech === true &&
    typeof row.model_id === 'string' && identifier.test(row.model_id))
    .map(row => ({ id: row.model_id as string, modality: 'audio', protocol: 'elevenlabs-speech' }));
}

export function elevenLabsSpeechRequest(opts: { baseUrl: string; apiKey?: string; input: string },
  model: string, voice: string | undefined, format: string) {
  if (!voice || !identifier.test(voice)) throw new Error('Select a valid ElevenLabs voice ID.');
  if (format !== 'mp3' || !identifier.test(model)) throw new Error('Invalid ElevenLabs model or audio format.');
  return {
    url: base + '/text-to-speech/' + voice + '?output_format=mp3_44100_128',
    headers: { ...headers(opts), 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: opts.input, model_id: model }),
  };
}
