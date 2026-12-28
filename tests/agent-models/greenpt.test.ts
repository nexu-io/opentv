import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isByokProviderReady, ProviderService } from '../../server/providers/store.ts';

test('GreenPT requires a key and keeps explicit text requests on the EU endpoint', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'opentv-greenpt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = new ProviderService(join(dir, 'config.json'));
  const id = 'greenpt';
  const base = 'https://api.greenpt.ai/v1';
  const preset = (await service.listProviders()).find(p => p.id === id);
  assert.ok(preset);
  assert.equal(preset.kind, 'openai-compatible');
  assert.equal(preset.baseUrl, base);
  assert.equal(preset.enabled, false);
  assert.equal(isByokProviderReady({ ...preset, enabled: true }), false);

  const models = ['deepseek-v4.1-flash-1214', 'glm-5.4'];
  const sent: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer fixture');
    if (String(url) === base + '/models') return Response.json({ data: models.map(id => ({ id })) });
    assert.equal(String(url), base + '/chat/completions');
    assert.equal(init.method, 'POST');
    sent.push(JSON.parse(String(init.body)).model);
    return Response.json({ choices: [{ message: { content: 'Scene one' } }] });
  });
  await service.upsertProvider({ id, enabled: true, apiKey: 'fixture' });
  for (const model of models) {
    const result = await service.generateText({
      providerId: id, model, requireExactProvider: true, stream: false,
      messages: [{ role: 'user', content: 'Write a scene heading.' }],
    });
    assert.equal(result.providerId, id);
    assert.equal(result.content, 'Scene one');
  }
  assert.deepEqual(sent, models);
});
