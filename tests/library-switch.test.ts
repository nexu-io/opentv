import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { desktopDrafts } from '../desktop/src/canvasDrafts.ts';
import { manageLibrary, prepareLibrary, repair } from '../desktop/src/libraryService.ts';
import { createMaintenance } from '../desktop/src/maintenance.ts';
import { waitForSidecar } from '../desktop/src/sidecar-ipc.ts';
import { quiesce, stopPaused } from '../desktop/src/sidecarQuiesce.ts';
import { LibraryWriter } from '../server/projects/library-lock.ts';
import { requireProjectsLocation, resolveProjectsLocation } from '../server/projects/location.ts';
import { rawProcessEnv } from '../server/providers/store.ts';
import type { LibraryCommand } from '../shared/library-contract.ts';

async function fixture(t: TestContext) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'library switch ')));
  t.mock.method(os, 'homedir', () => home);
  const profile = path.join(home, '.opentv');
  const env = {
    HOME: home, USERPROFILE: home, TMP: home, TEMP: home, TMPDIR: home, SystemRoot: rawProcessEnv().SystemRoot,
    OPENTV_HOME: profile, OPENTV_CONFIG_PATH: path.join(profile, 'config.json'), OPENTV_TELEMETRY: '0',
    PATH: '', CI: 'true', OPENTV_PRISM_ENV: 'off', OPENTV_DESKTOP_APP: '1', PORT: '0',
  };
  const target = path.join(home, '新 作品');
  const current = requireProjectsLocation(env);
  const { configPath: file, dir: old } = current;
  const owner = {};
  const children: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const close of children) await close();
    await fs.rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  await Promise.all([old, target, profile].map(dir => fs.mkdir(dir)));
  let child: ChildProcess | undefined;
  let ready: Awaited<ReturnType<typeof waitForSidecar>>;
  async function start() {
    const location = requireProjectsLocation(env);
    const processHandle = fork(new URL('../server/index.ts', import.meta.url), [], {
      cwd: home, execArgv: ['--experimental-strip-types'], timeout: 45000,
      env: { ...env, OPENTV_PROJECTS_DIR: location.dir, OPENTV_PROJECTS_DIR_SOURCE: location.source,
        OPENTV_PROJECTS_REVISION: String(location.revision) },
    });
    const done = once(processHandle, 'close');
    children.push(async () => {
      if (processHandle.connected) processHandle.send('opentv:shutdown');
      await done;
    });
    child = processHandle;
    ready = await waitForSidecar(child, '', 20000);
  }
  async function create(id: string) {
    const headers = { 'Content-Type': 'application/json', ...(ready.apiToken && { 'X-OpenTV-Token': ready.apiToken }) };
    const health = await fetch(ready.url + '/api/health?media=0', { headers });
    assert.equal((await health.json()).projectsDir, requireProjectsLocation(env).dir);
    const response = await fetch(ready.url + '/api/projects', {
      method: 'POST', headers, body: JSON.stringify({ id, name: id }),
    });
    assert.equal(response.status, 201);
    assert.equal((await response.json()).project.id, id);
  }
  const options: Parameters<typeof manageLibrary>[3] = {
    env, maintenance: createMaintenance(), protectedDirs: [profile], trusted: () => true,
    detect: async () => 'fixed', pick: async () => target, save: work => work(),
    checkDrafts() {}, relaunch() {}, restore: start,
    sidecar: {
      async quiesce() {
        if (!child) return { state: 'idle', async resume() {}, async stopForSwitch() { return true; } };
        const owner = child;
        return { ...await quiesce(owner, false), stopForSwitch: () => stopPaused(owner) };
      },
    },
  };
  const send = (command: LibraryCommand) => manageLibrary(requireProjectsLocation(env), owner, command, options);
  async function commit(action: 'choose' | 'back' = 'choose') {
    const result = await send({ action });
    assert.ok(result.plan, result.error);
    return send({ action: 'commit', id: result.plan.id });
  }
  return { env, home, profile, old, target, file, owner, options, start, create, send, commit };
}

async function snapshot(dir: string) {
  const files = new Map<string, Buffer>();
  for (const name of await fs.readdir(dir, { recursive: true })) {
    const full = path.join(dir, name);
    if ((await fs.stat(full)).isFile()) files.set(name, await fs.readFile(full));
  }
  return files;
}

test('real sidecars stop and restart across a verified switch and return without touching either library', async t => {
  const f = await fixture(t);
  await f.start();
  await f.create('original');
  await fs.writeFile(path.join(f.old, '.linked-projects.json'), JSON.stringify([{ id: 'offline', rootDir: path.join(f.home, 'offline') }]));
  const original = await snapshot(f.old);
  const explicit = new LibraryWriter(requireProjectsLocation(f.env, { projectsRoot: f.target }));
  const { plan } = await f.send({ action: 'choose' });
  assert.equal(plan?.projects, 1);
  assert.equal(plan?.links, 1);
  assert.deepEqual(await f.send({ action: 'commit', id: plan!.id }), {});
  assert.equal(resolveProjectsLocation(f.env).ok, false);
  assert.throws(() => explicit.enter(), { code: 'library_busy' });
  assert.throws(() => new LibraryWriter(requireProjectsLocation({ ...f.env, OPENTV_PROJECTS_DIR: f.old })), { code: 'library_busy' });
  assert.equal((await prepareLibrary(f.file, f.env)).dir, f.target);
  await f.start();
  await f.create('new-project');
  assert.ok((await snapshot(f.target)).has(path.join('new-project', 'project.json')));
  assert.deepEqual(await snapshot(f.old), original);
  assert.deepEqual(await f.commit('back'), {});
  assert.equal((await prepareLibrary(f.file, f.env)).dir, f.old);
  await f.start();
  assert.deepEqual(await snapshot(f.old), original);
  assert.ok((await snapshot(f.target)).has(path.join('new-project', 'project.json')));
});

test('restart, commit and managed tool errors restore a writable old service and allow retry', async t => {
  const f = await fixture(t);
  await f.start();
  f.options.relaunch = () => { throw new Error('restart'); };
  assert.equal((await f.commit()).error, 'restart');
  await f.create('after-restart-failure');
  f.options.relaunch = () => {};
  const rename = fs.rename;
  const fault = t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (to === f.file) throw new Error('disk full');
    await rename(from, to);
  });
  assert.equal((await f.commit()).error, 'failed');
  fault.mock.restore();
  await f.create('after-commit-failure');
  const custom = path.join(f.profile, 'run-mcp.mjs');
  await fs.writeFile(custom, 'hand edited');
  const failed = await f.commit();
  assert.equal(failed.error, 'tools');
  assert.deepEqual(failed.tools, ['MCP']);
  assert.ok(failed.retry);
  await f.create('after-tool-failure');
  assert.equal(await fs.readFile(custom, 'utf8'), 'hand edited');
  await fs.unlink(custom);
  f.options.pick = async () => assert.fail('Retry uses the native choice');
  const retry = await f.send({ action: 'retry', id: failed.retry });
  assert.ok(retry.plan);
  assert.deepEqual(await f.send({ action: 'commit', id: retry.plan.id }), {});
  assert.equal((await prepareLibrary(f.file, f.env)).dir, f.target);
});

test('native choice and plan cancellation, forged sender, paths, replay, overrides, drafts and target races', async t => {
  const f = await fixture(t);
  const { options, send } = f;
  const call = (command: unknown) => manageLibrary(requireProjectsLocation(f.env), f.owner, command, options);
  assert.equal((await call({ action: 'choose', path: f.target })).error, 'failed');
  options.trusted = () => false;
  assert.equal((await call({ action: 'choose' })).error, 'failed');
  options.trusted = () => true;
  options.pick = async () => undefined;
  assert.deepEqual(await send({ action: 'choose' }), {});
  options.pick = async () => f.target;
  const { plan } = await send({ action: 'choose' });
  assert.ok(plan);
  assert.equal((await call({ action: 'commit', id: plan.id, path: f.home })).error, 'failed');
  assert.deepEqual(await send({ action: 'cancel', id: plan.id }), {});
  assert.equal((await send({ action: 'commit', id: plan.id })).error, 'failed');
  const override = requireProjectsLocation({ ...f.env, OPENTV_PROJECTS_DIR: f.target });
  assert.equal((await manageLibrary(override, f.owner, { action: 'choose' }, options)).error, 'failed');
  const db = desktopDrafts(f.profile, 'test');
  try {
    const key = ['other', f.old, 'project', 'canvas', 'writer'] as const;
    db.run({ action: 'put', key: [...key], payload: 'pending', writeId: 'write' });
    options.checkDrafts = () => { if (db.hasDrafts()) throw Object.assign(new Error(), { problem: 'drafts' }); };
    assert.equal((await f.commit()).error, 'drafts');
    assert.equal(db.run({ action: 'read', key: [...key] }).payload, 'pending');
  } finally {
    db.close();
  }
  options.checkDrafts = () => {};
  options.save = async () => {};
  assert.equal((await f.commit()).error, 'drafts');
  options.save = work => work();
  const selected = await send({ action: 'choose' });
  await fs.writeFile(path.join(f.target, '.other'), 'keep');
  assert.equal((await send({ action: 'commit', id: selected.plan!.id })).error, 'nonempty');
  assert.equal(requireProjectsLocation(f.env).dir, f.old);
});

test('reject unsafe targets with a reason before stopping the service', async t => {
  const f = await fixture(t);
  const choose = async (dir: string) => {
    f.options.pick = async () => dir;
    return (await f.send({ action: 'choose' })).error;
  };
  assert.equal(await choose(path.parse(f.home).root), 'root');
  assert.equal(await choose('\\\\server\\share'), 'network');
  assert.equal(await choose(f.profile), 'protected');
  assert.equal(await choose(f.old), 'nested');
  assert.equal(await choose(f.home), 'nested');
  const nested = path.join(f.old, 'nested');
  await fs.mkdir(nested);
  assert.equal(await choose(nested), 'nested');
  assert.equal(await choose(path.join(f.home, 'OneDrive', 'work')), 'cloud');
  for (const kind of ['removable', 'network', 'unknown', 'cloud'] as const) {
    f.options.detect = async () => kind;
    assert.equal(await choose(f.target), kind);
  }
  f.options.detect = async () => 'fixed';
  t.mock.method(fs, 'open', async () => { throw new Error('read-only'); });
  assert.equal(await choose(f.target), 'writable');
});

test('missing, replaced and corrupt preferences never initialize a folder and recovery checks identity', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.commit(), {});
  await prepareLibrary(f.file, f.env);
  const renamed = f.target + ' moved';
  await fs.rename(f.target, renamed);
  await assert.rejects(prepareLibrary(f.file, f.env), { code: 'library_missing' });
  await assert.rejects(fs.stat(f.target), { code: 'ENOENT' });
  await fs.mkdir(f.target);
  await assert.rejects(prepareLibrary(f.file, f.env), { code: 'library_replaced' });
  const detect = f.options.detect;
  await assert.rejects(repair(f.file, f.env, 'locate', f.target, detect), { code: 'library_replaced' });
  assert.deepEqual(await fs.readdir(f.target), []);
  await repair(f.file, f.env, 'locate', renamed, detect);
  assert.equal(requireProjectsLocation(f.env).dir, renamed);
  await fs.writeFile(f.file, '{');
  await assert.rejects(prepareLibrary(f.file, f.env));
  await fs.unlink(f.file);
  await assert.rejects(prepareLibrary(f.file, f.env));
});

test('a failed first boot can only roll back the exact verified library and list', async t => {
  const { rollbackLaunch, recoverySource } = await import('../desktop/src/libraryService.ts');
  const f = await fixture(t);
  assert.deepEqual(await f.commit(), {});
  const digest = recoverySource(f.file)?.pendingList;
  assert.ok(digest);
  const pendingFile = path.join(f.target, '.unrecognized');
  await fs.writeFile(pendingFile, 'unrelated');
  await assert.rejects(prepareLibrary(f.file, f.env), { code: 'library_stale' });
  assert.equal(resolveProjectsLocation(f.env).ok, false);
  await fs.unlink(pendingFile);
  const location = await prepareLibrary(f.file, f.env);
  await assert.rejects(rollbackLaunch(location, 'stale', f.env));
  assert.equal(requireProjectsLocation(f.env).dir, f.target);
  await rollbackLaunch(location, digest, f.env);
  await f.start();
  await f.create('restored');
  assert.equal(requireProjectsLocation(f.env).dir, f.old);
  assert.deepEqual(await fs.readdir(f.target), []);
});

test('offline recovery returns to the registered root but never trusts a replacement or a corrupt backup', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.commit(), {});
  await prepareLibrary(f.file, f.env);
  await fs.rename(f.target, f.target + ' offline');
  await fs.rename(f.old, f.old + ' offline');
  await fs.mkdir(f.old);
  const back = () => repair(f.file, f.env, 'back', undefined, f.options.detect);
  await assert.rejects(back(), { code: 'library_replaced' });
  await fs.rmdir(f.old);
  await fs.rename(f.old + ' offline', f.old);
  await back();
  assert.equal(requireProjectsLocation(f.env).dir, f.old);
  await assert.rejects(fs.stat(f.target), { code: 'ENOENT' });
  await fs.writeFile(f.file, '{');
  await fs.writeFile(f.file + '.previous', '{');
  await assert.rejects(back());
  await assert.rejects(fs.stat(f.target), { code: 'ENOENT' });
});

test('busy sidecar, broken metadata or a missing canvas halt the switch', async t => {
  const f = await fixture(t);
  f.options.sidecar.quiesce = async () => ({ state: 'unavailable', async resume() {}, async stopForSwitch() { return false; } });
  assert.equal((await f.commit()).error, 'busy');
  const dir = path.join(f.old, 'project');
  await fs.mkdir(dir);
  const file = path.join(dir, 'project.json');
  await fs.writeFile(file, '{');
  assert.equal((await f.send({ action: 'choose' })).error, 'list');
  await fs.writeFile(file, JSON.stringify({
    id: 'project', name: 'project', updatedAt: new Date().toISOString(), canvases: [{ id: 'canvas', file: 'missing.json' }],
  }));
  assert.equal((await f.send({ action: 'choose' })).error, 'list');
  assert.equal(requireProjectsLocation(f.env).dir, f.old);
});
