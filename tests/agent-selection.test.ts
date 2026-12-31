import assert from 'node:assert/strict';
import test from 'node:test';
import { SUPPORTED_BUILTIN_AGENT_IDS, defaultAgentId, selectCliModels, selectableAgents } from '../shared/agent-selection.ts';
import { BUILTIN_LOCAL_AGENTS } from '../server/agents/discovery.ts';
import { normalizeDefaultAgent } from '../server/providers/user-settings.ts';

test('selection allowlist covers every discovered built-in agent', () => {
  assert.deepEqual(
    [...SUPPORTED_BUILTIN_AGENT_IDS].sort(),
    BUILTIN_LOCAL_AGENTS.map(agent => agent.id).sort(),
  );
  const agents = ['grok-build', 'opencode', 'codex', 'custom-agent'].map((id, i) => ({
    id, label: id, bin: id, installed: i < 3, supportsMcp: true,
    models: id === 'grok-build' ? ['hy4-flash', 'deepseek-v4.1-flash'] : [id],
    ...(id === 'custom-agent' ? { isCustom: true } : {}),
  }));
  assert.deepEqual(selectableAgents(agents).map(agent => agent.id), ['grok-build', 'opencode', 'codex']);
});

test('default agent preserves built-in local agents and their models', () => {
  assert.equal(defaultAgentId('grok-build'), 'grok-build');
  assert.equal(defaultAgentId('opencode'), 'opencode');
  assert.equal(defaultAgentId('deepseek-harness'), 'dsh');
  assert.equal(defaultAgentId('unknown-agent'), 'opentv-native');
  assert.deepEqual(
    normalizeDefaultAgent({ agentId: 'grok-build', modelId: 'deepseek-v4.1-flash', reasoning: 'high' }),
    { agentId: 'grok-build', modelId: 'deepseek-v4.1-flash', reasoning: 'high' },
  );
  assert.deepEqual(normalizeDefaultAgent({ agentId: 'unknown-agent', modelId: 'saved' }), { agentId: 'opentv-native' });
  const grok = { models: ['hy4-flash', 'deepseek-v4.1-flash'] };
  assert.equal(selectCliModels(grok, 'deepseek-v4.1-flash').selectedModelId, 'deepseek-v4.1-flash');
  assert.equal(selectCliModels(grok, 'stale', 'hy4-flash').selectedModelId, 'hy4-flash');
});
