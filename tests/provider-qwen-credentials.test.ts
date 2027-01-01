import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { applyQwenEnvKey } from '../server/providers/qwen-credentials.ts';
import { ProviderService } from '../server/providers/store.ts';
import type { ProviderConfig } from '../shared/types.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';

const qwenEndpoint = 'https://cn-beijing.maas.qianwenaiapi.com/api/v1';

test('DashScope environment key applies only to the trusted Qwen provider', () => {
  const env = { DASHSCOPE_API_KEY: 'dummy-dashscope-key' };
  const base = { id: 'qwen-ai', kind: 'openai-compatible' as const, name: 'Qwen', enabled: true, baseUrl: qwenEndpoint };
  const trusted: ProviderConfig = { ...base };
  applyQwenEnvKey(trusted, env);
  assert.equal(trusted.apiKey, 'dummy-dashscope-key');
  const changedUrl: ProviderConfig = { ...base, baseUrl: 'https://gateway.example/v1' };
  applyQwenEnvKey(changedUrl, env);
  assert.equal(changedUrl.apiKey, undefined);
  const otherKind: ProviderConfig = { ...base, kind: 'fal' };
  applyQwenEnvKey(otherKind, env);
  assert.equal(otherKind.apiKey, undefined);
});

test('ProviderService only inherits DASHSCOPE_API_KEY for the verified Qwen endpoint', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'qwen-env-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const environment = manageOpenDesignFixture(t, home);
  environment.setEnvironment({ HOME: home, USERPROFILE: home, DASHSCOPE_API_KEY: 'dummy-dashscope-key', OPENTV_TELEMETRY: '0' });
  const cases: Array<{ provider: ProviderConfig; expected: boolean }> = [
    { provider: { id: 'qwen-ai', kind: 'openai-compatible', name: 'Qwen', enabled: true, baseUrl: qwenEndpoint }, expected: true },
    { provider: { id: 'qwen-ai', kind: 'openai-compatible', name: 'Qwen', enabled: true, baseUrl: 'https://gateway.example/v1' }, expected: false },
    { provider: { id: 'qwen-ai', kind: 'fal', name: 'Qwen', enabled: true, baseUrl: qwenEndpoint }, expected: false },
  ];
  for (const [index, { provider, expected }] of cases.entries()) {
    const config = path.join(home, `config-${index}.json`);
    await writeFile(config, JSON.stringify({ providers: [provider] }));
    const diagnostics = await new ProviderService(config).listProviderDiagnostics();
    assert.equal(diagnostics[0].hasApiKey, expected, JSON.stringify(provider));
  }
});
