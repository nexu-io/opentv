import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';
import { createServer } from './fixtures/server.ts';
import { invalidateOpenDesignStatusCache } from '../server/providers/opendesign.ts';

test('only an unchanged local profile receives a verified implicit workspace recovery hint', async t => {
  const home = await mkdtemp(join(tmpdir(), 'home-recovery-'));
  const fixture = manageOpenDesignFixture(t, home);
  fixture.setEnvironment({ HOME: home, USERPROFILE: home, AMR_HOME: home, OPENTV_VELA_BIN: join(home, 'no-vela'), OPENTV_TELEMETRY: '0' });
  const signIn = async (id: string) => writeFile(join(home, 'config.json'), JSON.stringify({
    profiles: { prod: { controlKey: randomUUID(), user: { id } } },
  }));
  await signIn('creator');
  const server = await createServer({ projectsDir: join(home, 'projects'), configPath: join(home, 'studio.json'),
    enableWatcher: false, writeRuntimeState: false, prismCatalog: { env: 'off' } });
  fixture.trackStudio(server);
  t.mock.method(globalThis, 'fetch', async (url: string) => String(url).endsWith('/api/v1/workspaces')
    ? Response.json({ items: [{ workspaceId: 'one', workspaceName: 'One', workspaceType: 'personal',
      isDefault: true, role: 'owner', memberStatus: 'active', lifecycleState: 'active' }] })
    : new Response(null, { status: 503 }));
  async function hint(include = true) {
    const response = await server.app.request('/api/projects', {
      headers: { host: 'localhost', ...(include && { 'X-OpenTV-Draft-Scope': '1' }) },
    });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.draftScope, undefined);
    return data.recoveryScope;
  }
  assert.equal(await hint(), undefined);
  const account = await server.providers.getAccountStatus(true);
  assert.ok(account.accountScope);
  assert.equal(await hint(), account.accountScope);
  assert.equal(await hint(false), undefined);
  invalidateOpenDesignStatusCache();
  assert.equal(await hint(), undefined);
  await server.providers.getAccountStatus(true);
  assert.equal(await hint(), account.accountScope);
  await signIn('creator');
  assert.equal(await hint(), undefined);
  await signIn('other');
  assert.equal(await hint(), undefined);
});
