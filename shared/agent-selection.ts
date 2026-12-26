import type { LocalAgentInfo } from './types.ts';

// Keep in sync with BUILTIN_LOCAL_AGENTS in server/agents/discovery.ts.
// Every discovered built-in agent must stay selectable and persistable as the
// default Agent; otherwise settings silently fall back to the native Agent and
// the canvas composer cannot resolve that Agent's model catalog.
export const SUPPORTED_BUILTIN_AGENT_IDS = [
  'agy',
  'codex',
  'dsh',
  'claude',
  'kimi',
  'opencode',
  'gemini',
  'cursor-agent',
  'copilot',
  'qwen',
  'pi',
  'hermes',
  'kiro',
  'kilo',
  'vibe',
  'amp',
  'devin',
  'grok-build',
  'codebuddy',
  'qoder',
  'trae-cli',
  'mimo',
  'aider',
  'atomcode',
  'deepseek',
  'reasonix',
  'openclaude',
  'cline',
  'bob',
] as const;

const supported = new Set<string>(SUPPORTED_BUILTIN_AGENT_IDS);

export function normalizeAgentId(value?: string): string {
  const id = value?.trim();
  if (id === 'deepseek-harness') return 'dsh';
  if (id === 'antigravity') return 'agy';
  return !id || id === 'builtin' ? 'opentv-native' : id;
}

export function defaultAgentId(value?: string): string {
  const id = normalizeAgentId(value);
  return supported.has(id) ? id : 'opentv-native';
}

export function selectableAgents(agents: LocalAgentInfo[]) {
  return agents.filter(agent => !agent.isCustom && supported.has(agent.id));
}

export function selectCliModels(agent?: Pick<LocalAgentInfo, 'models'>, selected?: string, preferred?: string, savedWithoutDiscovery?: string) {
  // A cold start without discovery has no catalog. Keep only the saved model for this CLI.
  const ids = agent?.models ?? (savedWithoutDiscovery ? [savedWithoutDiscovery] : []);
  const selectedModelId = [selected, preferred].find(id => id && ids.includes(id)) ?? ids[0] ?? '';
  return {
    textModels: ids.map(id => ({ id, displayName: id })),
    selectedModelId,
  };
}
