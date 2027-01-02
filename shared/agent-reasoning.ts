import { matchSupportedReasoning } from './agent-utils.ts';
import type { LocalAgentInfo } from './types.ts';

export function resolveEffectiveReasoning(
  agent: Pick<LocalAgentInfo, 'models' | 'modelItems'> | undefined,
  modelId: string | undefined,
  reasoning: string | undefined,
): string | undefined {
  const candidate = reasoning?.trim();
  if (!candidate || candidate === 'default') return undefined;
  const items = agent?.modelItems;
  if (!items?.length || !modelId || modelId === 'default') return candidate;
  const modelMeta = items.find((item) => item.id === modelId);
  if (!modelMeta) return candidate;
  const levels = modelMeta.reasoning;
  const matched = matchSupportedReasoning(levels, candidate);
  if (matched) return matched;
  if (levels?.length && candidate.toLowerCase() === 'max') {
    return levels.find((item) => ['xhigh', 'extra', 'ultra'].includes(item.toLowerCase()));
  }
  return undefined;
}

export function resolveSubmittedReasoning(
  effectiveReasoning: string | undefined,
  rawReasoning: string | undefined,
): string | undefined {
  return effectiveReasoning ?? (rawReasoning && rawReasoning !== 'default' ? '' : undefined);
}
