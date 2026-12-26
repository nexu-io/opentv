import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { rawProcessEnv } from '../server/providers/store.ts';
import { readPreference } from '../server/projects/location.ts';

function snapshot(dir: string) {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(1024 * 1024);
  for (const name of fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort()) {
    hash.update(name);
    const full = path.join(dir, name);
    if (!fs.lstatSync(full).isFile()) continue;
    const fd = fs.openSync(full, 'r');
    try {
      for (let n; (n = fs.readSync(fd, buffer));) hash.update(buffer.subarray(0, n));
    } finally { fs.closeSync(fd); }
  }
  return hash.digest('hex');
}

function fixture(t: TestContext) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), '迁移 copy ')));
  const profile = path.join(home, '.opentv');
  const file = path.join(profile, 'projects-location.json');
  const source = path.join(home, 'OpenTVProjects');
  const target = path.join(home, '新 库');
  const linked = path.join(home, 'external');
  const env = { HOME: home, USERPROFILE: home, SystemRoot: rawProcessEnv().SystemRoot, OPENTV_HOME: profile,
    TMPDIR: home, TEMP: home, TMP: home, OPENTV_CONFIG_PATH: path.join(profile, 'config.json'), PATH: '',
    OPENTV_PRISM_ENV: 'off', OPENTV_AUTO_CONNECT_MCP: '0', OPENTV_TELEMETRY: '0', CI: 'true' };
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  for (const dir of [profile, source, target, linked]) fs.mkdirSync(dir);
  const write = (rel: string, data: unknown) => {
    const full = path.join(source, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, JSON.stringify(data));
  };
  const read = (rel: string) => JSON.parse(fs.readFileSync(path.join(target, rel), 'utf8'));
  const updatedAt = new Date().toISOString();
  const text = path.join(source, 'a');
  fs.writeFileSync(path.join(linked, 'project.json'), JSON.stringify({ id: 'linked', name: 'link', updatedAt, rootDir: linked }));
  write('.linked-projects.json', [{ id: 'linked', rootDir: linked }, { id: 'offline', rootDir: path.join(home, 'offline') }]);
  for (const id of ['a', 'b']) {
    const canvases = ['one', 'two'].map(page => ({ id: page, file: 'canvases/' + page + '.canvas.json' }));
    write(id + '/project.json', { id, name: id, updatedAt, canvases, activeCanvasId: 'one', description: text, rootDir: path.join(source, id) });
    for (const page of canvases) write(id + '/' + page.file, {
      id: page.id, projectId: id, nodes: [{ data: { inputAssets: [{ sourceProjectId: 'a', relativePath: 'assets/x' }] } }], edges: [],
    });
    write(id + '/assets/x', 'content');
    write(id + '/assets-index.json', { 'assets/x': { relativePath: 'assets/x' } });
    write(id + '/sessions/history.json', { text });
    write(id + '/agent/sessions/记录.json', { text });
  }
  write('a/.opentv.json', { projectId: 'a', rootDir: text });
  write('.user-materials.json', { text });
  write('.remake-library/test', { text });
  fs.mkdirSync(path.join(source, '.empty'));
  function run(action: string, fault = '', killed = false) {
    const args = ['--experimental-strip-types'];
    if (fault === 'full') args.push('--import', new URL('./fixtures/migration-full.mjs', import.meta.url).href);
    if (fault === 'midfile') args.push('--import', new URL('./fixtures/migration-interrupt.mjs', import.meta.url).href);
    args.push(fileURLToPath(new URL('./fixtures/migration-process.ts', import.meta.url)), action, fault, target);
    const out = spawnSync(process.execPath, args, { env, cwd: home, encoding: 'utf8', timeout: 90000 });
    assert.ifError(out.error);
    if (killed) {
      assert.equal(out.stdout, fault, out.stderr);
      if (process.platform === 'win32') assert.notEqual(out.status, 0);
      else assert.equal(out.signal, 'SIGKILL');
      return;
    }
    assert.equal(out.status, 0, out.stderr);
    return JSON.parse(out.stdout);
  }
  return { file, source, target, linked, run, read, write };
}

test('copy, verify, restart through a real sidecar and retain the source and external project', t => {
  const { source, target, linked, run, read } = fixture(t);
  const marked = path.join(source, 'a/assets/x');
  if (process.platform === 'win32') fs.writeFileSync(marked + ':Zone.Identifier', '[ZoneTransfer]\r\nZoneId=3\r\n');
  if (process.platform === 'darwin') spawnSync('/usr/bin/xattr', ['-w', 'com.apple.quarantine', '0081;0;test;', marked]);
  // Restoring an older mtime also moves the creation time on macOS.
  for (const name of ['a', 'a/assets/x']) fs.utimesSync(path.join(source, name), 1e9, 1e9);
  const before = snapshot(source);
  const external = snapshot(linked);
  const { plan, result } = run('start');
  assert.deepEqual(plan.problems, []);
  assert.equal(plan.projects, 2);
  assert.equal(plan.links, 2);
  assert.ok(plan.files > 10 && plan.required > plan.bytes && plan.free > plan.required);
  assert.equal(result.status, 'pendingRestart', JSON.stringify(result));
  const location = run('restart');
  assert.equal(location.dir, target);
  assert.equal(location.knownRoots.at(-1).path, source);
  assert.equal(read('a/project.json').rootDir, path.join(target, 'a'));
  assert.equal(read('a/project.json').description, path.join(source, 'a'));
  assert.equal(read('a/.opentv.json').rootDir, path.join(target, 'a'));
  assert.equal(read('.linked-projects.json')[0].rootDir, linked);
  for (const name of fs.readdirSync(source, { recursive: true, encoding: 'utf8' })) {
    const original = path.join(source, name);
    if (fs.statSync(original).isDirectory()) assert.ok(fs.statSync(path.join(target, name)).isDirectory());
    else if (!['project.json', '.opentv.json'].includes(path.basename(name))) {
      assert.deepEqual(fs.readFileSync(path.join(target, name)), fs.readFileSync(original));
    }
  }
  assert.equal(snapshot(source), before);
  assert.equal(snapshot(linked), external);
});

for (const phase of ['planning', 'stopping', 'copying', 'verifying', 'switching', 'restarting', 'prepared', 'abandoning']) {
  test('SIGKILL during ' + phase + ' leaves a safe restart', t => {
    const { file, source, target, run } = fixture(t);
    const before = snapshot(source);
    if (phase === 'prepared') assert.equal(run('start').result.status, 'pendingRestart');
    if (phase === 'abandoning') run('start', 'switching', true);
    run(phase === 'prepared' ? 'restart' : phase === 'abandoning' ? 'abandon' : 'start', phase, true);
    assert.equal(snapshot(source), before);
    if (phase === 'prepared' || phase === 'restarting') {
      assert.equal(readPreference(file)?.ok, false);
      assert.equal(run('restart').dir, target);
    } else {
      assert.equal(readPreference(file), undefined);
      if (phase === 'abandoning') assert.equal(run('abandon').result.status, 'abandoned');
      else {
        const { result } = run(['planning', 'stopping'].includes(phase) ? 'start' : 'resume');
        assert.equal(result.status, 'pendingRestart', JSON.stringify(result));
        if (['verifying', 'switching'].includes(phase)) assert.ok(result.reused > 0);
      }
    }
    assert.equal(snapshot(source), before);
  });
}

for (const fault of ['full', 'change', 'corrupt', 'gone', 'cancel', 'drafts']) {
  test('refuses to switch on ' + fault, t => {
    const { file, source, run } = fixture(t);
    const before = snapshot(source);
    const { result, plan } = run('start', fault);
    if (fault === 'drafts') assert.equal(plan.problems[0].code, 'drafts');
    else {
      assert.equal(result.status, fault === 'cancel' ? 'cancelled' : 'failed', JSON.stringify(result));
      if (fault === 'full') assert.equal(result.problems[0].code, 'ENOSPC');
    }
    assert.equal(readPreference(file), undefined);
    if (fault === 'change') fs.unlinkSync(path.join(source, 'new'));
    assert.equal(snapshot(source), before);
  });
}

test('abandon preserves foreign, replaced and edited files without traversing a replacement directory', t => {
  const { target, run, source, linked } = fixture(t);
  const before = snapshot(source);
  run('start', 'switching', true);
  fs.writeFileSync(path.join(target, 'foreign'), 'keep');
  fs.writeFileSync(path.join(target, 'a/assets/x'), 'edited');
  fs.renameSync(path.join(target, 'b'), path.join(target, 'replaced'));
  fs.symlinkSync(linked, path.join(target, 'b'), 'junction');
  const external = snapshot(linked);
  const { result } = run('abandon');
  assert.equal(result.status, 'abandoned');
  assert.ok(result.problems.length);
  assert.equal(snapshot(linked), external);
  assert.equal(fs.readFileSync(path.join(target, 'a/assets/x'), 'utf8'), 'edited');
  assert.equal(fs.readFileSync(path.join(target, 'foreign'), 'utf8'), 'keep');
  assert.ok(!fs.existsSync(path.join(target, '.user-materials.json')));
  assert.equal(snapshot(source), before);
});

test('plan lists unsupported entries, newer schemas, missing media and malformed inactive canvases', t => {
  const { write, run, linked, source } = fixture(t);
  write('a/canvases/two.canvas.json', { schemaVersion: 99 });
  write('b/assets-index.json', { schemaVersion: 99 });
  fs.symlinkSync(linked, path.join(source, 'alias'), 'junction');
  fs.linkSync(path.join(source, '.user-materials.json'), path.join(source, 'hard'));
  fs.unlinkSync(path.join(source, 'a/assets/x'));
  const { plan } = run('plan');
  const files = plan.problems.map((p: { file: string }) => p.file);
  for (const rel of ['alias', 'hard', 'a/canvases/two.canvas.json', 'b/assets-index.json', 'a/assets-index.json']) {
    assert.ok(files.includes(rel), JSON.stringify(plan.problems));
  }
});

test('plan refuses files whose content is offline', { skip: process.platform !== 'win32' }, t => {
  const { source, run } = fixture(t);
  const out = spawnSync(path.join(rawProcessEnv().SystemRoot!, 'System32', 'attrib.exe'), ['+O', path.join(source, 'a/assets/x')]);
  assert.equal(out.status, 0, String(out.stderr));
  assert.deepEqual(run('plan').plan.problems, [{ code: 'attributes', file: path.join('a', 'assets', 'x') }]);
});

for (const fault of ['unplug', 'corrupt', 'extra']) {
  test('the first boot rolls back before admitting writes on ' + fault, t => {
    const { run, target, source } = fixture(t);
    const before = snapshot(source);
    const { plan, result } = run('start');
    assert.equal(result.status, 'pendingRestart');
    if (fault === 'unplug') fs.renameSync(target, target + '-gone');
    if (fault === 'corrupt') fs.writeFileSync(path.join(target, 'a/assets/x'), 'bad bytes');
    if (fault === 'extra') fs.writeFileSync(path.join(target, 'a/assets/new'), 'foreign');
    const restored = run('prepare');
    assert.equal(restored.dir, source);
    assert.deepEqual(restored.status, { copy: plan.id, result: 'rolledBack' });
    if (fault === 'unplug') {
      fs.renameSync(target + '-gone', target);
      assert.equal(run('resume').result.status, 'pendingRestart');
      assert.equal(run('restart').dir, target);
    }
    assert.equal(snapshot(source), before);
  });
}

test('checks new drafts and foreign target entries again after preview', t => {
  const { source, run, target } = fixture(t);
  const before = snapshot(source);
  assert.equal(run('start', 'intruder').result.problems[0].code, 'nonempty');
  assert.equal(fs.readFileSync(path.join(target, 'other'), 'utf8'), 'keep');
  assert.equal(run('plan').plan.problems[0].code, 'nonempty');
  fs.unlinkSync(path.join(target, 'other'));
  assert.equal(run('start', 'lateDraft').result.problems[0].code, 'drafts');
  assert.equal(run('plan').plan.problems[0].code, 'drafts');
  assert.equal(snapshot(source), before);
});

test('a short write can be resumed and a later edit cannot be reused', t => {
  const { source, target, run } = fixture(t);
  const before = snapshot(source);
  assert.equal(run('start', 'full').result.problems[0].code, 'ENOSPC');
  run('resume', 'switching', true);
  const asset = path.join(target, 'a/assets/x');
  fs.writeFileSync(asset, 'edited');
  assert.equal(run('resume').result.problems[0].code, 'changed');
  assert.equal(fs.readFileSync(asset, 'utf8'), 'edited');
  assert.equal(snapshot(source), before);
});

test('refuses unreadable files and keeps a long, nested tree intact', t => {
  const { source, run, write } = fixture(t);
  const name = 'nested/'.repeat(37) + 'clip';
  write(name, 'long');
  const before = snapshot(source);
  if (process.platform === 'win32') {
    assert.ok(run('plan').plan.problems.some((p: { code: string }) => p.code === 'unsupportedName'));
  } else {
    const file = path.join(source, name);
    fs.chmodSync(file, 0);
    try {
      assert.ok(run('plan').plan.problems.some((p: { file: string }) => p.file === name));
    } finally { fs.chmodSync(file, 0o600); }
    assert.equal(run('start').result.status, 'pendingRestart');
  }
  assert.equal(snapshot(source), before);
});

test('a live sidecar drains before the copy and reopens every canvas and indexed asset', t => {
  const { source, target, run } = fixture(t);
  const before = snapshot(source);
  const { result } = run('start', 'live');
  assert.equal(result.status, 'pendingRestart', JSON.stringify(result));
  assert.equal(run('restart').dir, target);
  assert.equal(snapshot(source), before);
});

test('a registration overlapping the destination blocks even the write probe', t => {
  const { source, target, run, write } = fixture(t);
  write('.linked-projects.json', [{ id: 'linked', rootDir: target }]);
  const before = snapshot(source);
  const original = fs.statSync(target, { bigint: true }).mtimeNs;
  assert.equal(run('plan').plan.problems[0].code, 'registry');
  assert.equal(fs.statSync(target, { bigint: true }).mtimeNs, original);
  assert.equal(snapshot(source), before);
});

for (const edit of [false, true]) {
  test('SIGKILL after a partial write ' + (edit ? 'protects a later edit' : 'reuses earlier files'), t => {
    const { source, target, run } = fixture(t);
    const clip = 'large.mp4';
    fs.writeFileSync(path.join(source, clip), Buffer.alloc(2 * 1024 * 1024, 9));
    const before = snapshot(source);
    run('start', 'midfile', true);
    const partial = path.join(target, clip);
    assert.equal(fs.statSync(partial).size, 4096);
    if (edit) {
      fs.writeFileSync(partial, 'edited');
      assert.equal(run('resume').result.problems[0].code, 'changed');
      assert.equal(run('abandon').result.status, 'abandoned');
      assert.equal(fs.readFileSync(partial, 'utf8'), 'edited');
    } else {
      const existing = path.join(target, 'a/assets/x');
      const original = fs.statSync(existing, { bigint: true });
      const { result } = run('resume');
      assert.equal(result.status, 'pendingRestart');
      assert.ok(result.reused > 0);
      assert.equal(fs.statSync(existing, { bigint: true }).ino, original.ino);
      assert.equal(fs.statSync(existing, { bigint: true }).ctimeNs, original.ctimeNs);
      assert.deepEqual(fs.readFileSync(partial), fs.readFileSync(path.join(source, clip)));
    }
    assert.equal(snapshot(source), before);
  });
}
