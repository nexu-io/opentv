import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { UserSettingsConfig } from '../shared/types.ts';
import { normalizeDefaultAgent } from '../server/providers/user-settings.ts';
import { storeFixture } from './fixtures/account-store.ts';

const key = 'opentv.agent.lastSelection.v1';

test('Settings waits for confirmation and remembers the server fallback without claiming success', async t => {
  const { vite, store: { useAppStore }, storage } = await storeFixture(t);
  const { api } = await vite.ssrLoadModule('/src/api/client.ts');
  const { setDefaultAgent } = useAppStore.getState();
  const pending = Promise.withResolvers<void>();
  api.updateSettings = async ({ defaultAgent }: UserSettingsConfig) => {
    await pending.promise;
    return { defaultAgent: normalizeDefaultAgent(defaultAgent) };
  };
  const saving = setDefaultAgent('opencode', 'other', 'high');
  assert.equal(storage.has(key), false);
  assert.equal(useAppStore.getState().lastAgentSelection, null);
  pending.resolve();
  assert.equal(await saving, false);
  assert.deepEqual(useAppStore.getState().lastAgentSelection, { agentId: 'opentv-native' });
  assert.deepEqual(JSON.parse(storage.get(key)!), { agentId: 'opentv-native' });
});

test('Settings accepts canonical aliases and keeps the last confirmed choice on failure', async t => {
  const { vite, store: { useAppStore }, storage } = await storeFixture(t);
  const { api } = await vite.ssrLoadModule('/src/api/client.ts');
  const { setDefaultAgent } = useAppStore.getState();
  api.updateSettings = async ({ defaultAgent }: UserSettingsConfig) => ({ defaultAgent: normalizeDefaultAgent(defaultAgent) });
  assert.equal(await setDefaultAgent('deepseek-harness', 'model', 'high'), true);
  const confirmed = { agentId: 'dsh', modelId: 'model', reasoning: 'high' };
  api.updateSettings = async () => { throw new Error('save failed'); };
  assert.equal(await setDefaultAgent('codex'), false);
  assert.deepEqual(useAppStore.getState().lastAgentSelection, confirmed);
  assert.deepEqual(JSON.parse(storage.get(key)!), confirmed);
});

test('old local selections cannot override chat defaults with unsupported Agents', async t => {
  const { vite } = await storeFixture(t);
  const { normalizeRememberedSelection } = await vite.ssrLoadModule('/src/utils/agentSelectionMemory.ts');
  assert.equal(normalizeRememberedSelection({ agentId: 'opencode', modelId: 'obsolete' }), null);
  assert.deepEqual(normalizeRememberedSelection({ agentId: 'antigravity', modelId: 'ok' }),
    { agentId: 'agy', modelId: 'ok' });
});

test('Settings remembers a server-adjusted model without confirming the requested one', async t => {
  const { vite, store: { useAppStore }, storage } = await storeFixture(t);
  const { api } = await vite.ssrLoadModule('/src/api/client.ts');
  const confirmed = { agentId: 'codex', modelId: 'available' };
  api.updateSettings = async () => ({ defaultAgent: confirmed });
  assert.equal(await useAppStore.getState().setDefaultAgent('codex', 'unavailable', 'high'), false);
  assert.deepEqual(useAppStore.getState().lastAgentSelection, confirmed);
  assert.deepEqual(JSON.parse(storage.get(key)!), confirmed);
});
