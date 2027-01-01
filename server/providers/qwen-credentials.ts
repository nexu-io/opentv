import type { ProviderConfig } from '../../shared/types.ts';
import { isQwenNativeEndpoint } from '../../shared/compatible-provider.ts';

// Only the saved Qwen provider on a verified native endpoint may inherit the
// environment key; a changed URL or another provider kind must never receive it.
export function applyQwenEnvKey(provider: ProviderConfig, env: NodeJS.ProcessEnv): void {
  if (provider.id !== 'qwen-ai' || provider.kind !== 'openai-compatible' || provider.apiKey?.trim()) return;
  if (!isQwenNativeEndpoint(provider.baseUrl)) return;
  const key = env.DASHSCOPE_API_KEY?.trim();
  if (key) provider.apiKey = key;
}
