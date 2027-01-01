export const DEFAULT_LOCAL_H3_URL = 'http://127.0.0.1:8188';

export function cleanHttpBaseUrl(baseUrl?: string): string {
  const trimmed = (baseUrl || DEFAULT_LOCAL_H3_URL).trim().replace(/\/+$/, '');
  return trimmed || DEFAULT_LOCAL_H3_URL;
}

export function buildAuthHeaders(apiKey?: string, extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { 'User-Agent': 'OpenTV/1.0', ...extra };
  if (apiKey?.trim()) headers.Authorization = `Bearer ${apiKey.trim()}`;
  return headers;
}

export function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const t = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, t]) : t;
}
