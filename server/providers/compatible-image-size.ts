import { readErrorBody } from './error-body.ts';

function rejectsSize(body: unknown) {
  if (!body || typeof body !== 'object' && typeof body !== 'string') return false;
  if (typeof body === 'string' && (/^\s*[[{]/.test(body) || Buffer.byteLength(body) >= 4096)) return false;
  const envelope = typeof body === 'string' ? { message: body } : body;
  const error = 'error' in envelope ? envelope.error : envelope;
  const fields = typeof error === 'string' ? { message: error } : error;
  if (!fields || typeof fields !== 'object') return false;
  const { message, code, type, param } = fields as Record<string, unknown>;
  const detail = [message, code, type].filter(value => typeof value === 'string').join(' ');
  if (/moderation|policy|safety|content.filter|content.violation|nsfw|blocked|balance|billing|credit|quota|payment|funds|insufficient|审核|余额|计费|安全|违规|欠费/i.test(detail)) return false;
  if (/\b(?:file|payload|request|batch|upload|input|body|mask|reference|attachment)[ _-](?:image[ _-])?size\b/i.test(detail)) return false;
  if (param != null) return param === 'size';
  const reason = detail.replace(/[_'"`]/g, ' ').replace(/\s+/g, ' ').trim();
  return /\b(?:unsupported|invalid(?: value for)?|unrecognized|unknown|unexpected|does not support) (?:(?:image|output|field|parameter|argument|request argument)[: ]+)?size\b/i.test(reason) ||
    /(?:^|[:.] |\b(?:image|output|parameter|field) )size\b[: ]+(?:(?:parameter|field) )?(?:is )?(?:not supported|unsupported|unknown|invalid|not allowed|not permitted|must be one of)\b/i.test(reason) ||
    /(?:不支持|未知)(?:的)?(?:参数|字段)?[：: ]*\bsize\b|\bsize\b(?:参数|字段)?不支持|不支持(?:的)?(?:图片|输出)?尺寸|(?:图片|输出)尺寸不支持/i.test(reason);
}

// Both attempts belong to one dispatch and share its cancellation and timeout budget.
export async function sendSizedImage(
  send: (body: string | FormData) => Promise<Response>, body: string | FormData,
  signal: AbortSignal, withoutSize?: () => string | FormData,
) {
  const response = await send(body);
  if (!withoutSize || (response.status !== 400 && response.status !== 422)) return response;
  const error = await readErrorBody(response.clone(), { allowText: true });
  if (!rejectsSize(error)) return response;
  await response.body?.cancel();
  signal.throwIfAborted();
  console.warn('[compatible] Image gateway rejected size. Retrying once without size.');
  return send(withoutSize());
}
