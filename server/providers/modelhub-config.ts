export const DEFAULT_MODELHUB_BASE_URL = 'https://modelhub.cc';

export function modelHubBaseUrl(baseUrl?: string): string {
  const cleaned = (baseUrl?.trim() || DEFAULT_MODELHUB_BASE_URL).replace(/\/+$/, '');
  return cleaned.replace(/\/v1$/i, '');
}
