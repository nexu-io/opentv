// Run against a stable per-user NSIS installation on a disposable Windows VM.
import { agentTestEnv } from './fixture.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { enable, preview } from '../../server/agent-models/engine/index.ts';
import { setupMcpHost } from '../../server/mcp/hosts.ts';
import { installManagedCliShim } from '../../server/mcp/cli-shim.ts';

const [installation, report] = process.argv.slice(2);
assert.equal(process.platform, 'win32');
const root = resolve(installation);
const profile = await mkdtemp(join(resolve(report), 'agent-profile-'));
const home = join(profile, '.opentv');
const env = {
  ...agentTestEnv(profile),
  CODEX_HOME: join(profile, '.codex'), CLAUDE_CONFIG_DIR: join(profile, '.claude'),
  HERMES_HOME: join(profile, '.hermes'), OPENTV_REQUIRE_NSIS_LOG: '1',
};
assert.equal(env.OPENTV_DISPOSABLE_USER, '1');
const options = { env, home, repoRoot: join(root, 'resources/app-server'), nodeBinary: join(root, 'OpenTV.exe') };
const configFile = join(env.CODEX_HOME, 'config.toml');
const original = 'model = "keep"\n';
await mkdir(env.CODEX_HOME);
await writeFile(configFile, original);
const { launcherPath } = await setupMcpHost({ ...options, host: 'codex', configFile });
const { shimPath, binDir } = await installManagedCliShim(options);
const model = join(profile, 'model.json');
await writeFile(model, '{"model":"original"}\n');
const plan = async () => [{ file: model, format: 'json', edits: [{ path: ['model'], value: 'managed' }] }];
const { signature } = await preview(profile, 'codex', plan, 'test');
await enable(profile, 'codex', 'test', plan, 'test', signature, async () => true);

const text = file => readFile(file, 'utf8');
const state = async () => JSON.parse(await text(join(home, 'install-state.json')));
const disabled = join(home, 'cli-auto-install-disabled');
assert.ok((await state()).hosts.codex && !(await state()).autoConnectDisabled);
assert.match(await text(configFile), /mcp_servers/);
assert.equal(JSON.parse(await text(model)).model, 'managed');
assert.ok(existsSync(launcherPath) && existsSync(shimPath) && !existsSync(disabled));

async function snapshot() {
  const files = new Map();
  for (const entry of await readdir(profile, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const file = join(entry.parentPath, entry.name);
      files.set(file, await readFile(file));
    }
  }
  return files;
}
function run(...args) {
  execFileSync('pwsh', ['-NoProfile', '-File', join(import.meta.dirname, 'windows.ps1'), ...args,
    '-Root', root, '-Report', resolve(report)], { env, stdio: 'inherit', timeout: 120_000 });
}
const before = await snapshot();
for (const action of [['Rollback'], ['Uninstall', '-ExecutableLock', 'Persistent']]) {
  run(...action);
  const after = await snapshot();
  const changed = [...new Set([...before.keys(), ...after.keys()])]
    .filter(file => !after.has(file) || !before.get(file)?.equals(after.get(file)));
  assert.deepEqual(changed, [], 'Aborted uninstall changed the agent profile');
  console.log(action.at(-1), before.size, 'profile files byte-identical');
}
run('Uninstall', '-ExecutableLock', 'Transient');
assert.equal(await text(configFile), original);
assert.equal(await text(model), '{"model":"original"}\n');
assert.equal((await state()).autoConnectDisabled, true);
assert.equal(await text(disabled), '1\n');
for (const file of [launcherPath, shimPath, join(binDir, 'opentv'), join(home, 'cli-state.json')]) {
  assert.ok(!existsSync(file), 'Managed file survived cleanup: ' + file);
}
console.log('Transient lock released, MCP and model restored, CLI removed, auto-install disabled');
