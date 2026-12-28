import copy from './modelhub-failure.json' with { type: 'json' };
import { byokBalanceMessage, imagineArtFailureMessage } from './imagineart-failure.ts';

const workflow = /^\d+ 个节点失败，跳过 \d+ 个依赖节点。请重试 .*? · /s;
const insufficient = /\binsufficient[_\s]*(?:balance|credits?|quota)\b/i;
const providerDetail = /^(?:OpenDesign|WaveSpeed|AtlasCloud|fal\.ai|ImagineArt|OpenAI|Gemini|Anthropic|Compatible)\b[:：\s]/i;
const errorDetail = /^[\w.-]+[:：]|\b(?:HTTP\s*\d{3}|error|failed|failure|rejected|denied|timeout|payment required)\b|insufficient[_\s]|失败[:：]|错误[:：]/i;

export function modelHubFailure(message: string) {
  const raw = message.trim();
  const prefix = workflow.exec(raw);
  if (!prefix) return directFailure(raw);
  const fields = raw.slice(prefix[0].length).split(' · ');
  for (const [index, field] of fields.entries()) {
    const failure = directFailure(field);
    if (failure) {
      if (failure === 'balance' && !field.includes(':') && index + 1 < fields.length) continue;
      return failure;
    }
    if (providerDetail.test(field) || errorDetail.test(field)) return;
  }
}

function directFailure(raw: string) {
  if (!raw.startsWith('ModelHub ')) return;
  if (/^ModelHub catalog HTTP 402\b/.test(raw)) return 'balance';
  const submit = /^ModelHub submit error \((4\d\d)\)(?::|$)/.exec(raw);
  if (submit && submit[1] !== '408' && submit[1] !== '409') {
    if (submit[1] === '402' || insufficient.test(raw)) return 'balance';
    return;
  }
  if (/checks the same generation/.test(raw)) return 'lookup';
  if (/may already have been charged|^ModelHub submission (?:result is|outcome) unknown/.test(raw) ||
      (/^ModelHub (?:poll |output download |generation |submit error |(?:image|video|audio) generation )/.test(raw) &&
        (insufficient.test(raw) || /\bHTTP\s*402\b|\(402\)|timed out/i.test(raw)))) return 'order';
}

export function modelHubFailureMessage(raw: string, zh: boolean) {
  const failure = modelHubFailure(raw);
  if (failure === 'balance') return byokBalanceMessage('ModelHub', zh);
  if (failure) return copy[failure][zh ? 'zh' : 'en'];
}

export function byokFailureMessage(raw: string, zh: boolean) {
  return imagineArtFailureMessage(raw, zh) ?? modelHubFailureMessage(raw, zh);
}
