import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import JSZip from 'jszip';
import { ProjectStore } from '../server/projects/store.ts';
import { rawProcessEnv } from '../server/providers/store.ts';

const hostedHealth = { ok: true, version: '0.1.13', ffmpegAvailable: false, ffprobeAvailable: false };

async function fixture(t: TestContext) {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cli library ')));
  const profile = path.join(home, '.opentv');
  const active = path.join(home, 'server library');
  const local = path.join(home, 'OpenTVProjects');
  const runtime = path.join(profile, 'runtime.json');
  const binding = path.join(home, '.opentv.json');
  const out = path.join(home, 'final.opendesign-tv.zip');
  const env = {
    HOME: home, USERPROFILE: home, SystemRoot: rawProcessEnv().SystemRoot, OPENTV_HOME: profile,
    OPENTV_CONFIG_PATH: path.join(profile, 'config.json'), OPENTV_TELEMETRY: '0',
    OPENTV_PRISM_ENV: 'off', OPENTV_AUTO_CONNECT_MCP: '0',
  };
  const processEnv = rawProcessEnv();
  const { HOME, USERPROFILE } = processEnv;
  processEnv.HOME = processEnv.USERPROFILE = home;
  t.after(() => {
    if (HOME === undefined) delete processEnv.HOME;
    else processEnv.HOME = HOME;
    if (USERPROFILE === undefined) delete processEnv.USERPROFILE;
    else processEnv.USERPROFILE = USERPROFILE;
  });
  const cleanup: (() => Promise<void>)[] = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  await mkdir(profile);
  function cli(...args: string[]) {
    return new Promise<{ exit: number; data?: { projectsDir?: string }; error?: { code: string; message: string } }>((resolve, reject) => {
      execFile(process.execPath, ['--experimental-strip-types', path.resolve('cli/index.ts'), ...args],
        { cwd: home, env, timeout: 30_000 }, (error, stdout, stderr) => {
          try {
            resolve({ exit: Number(error?.code ?? 0), ...JSON.parse(stdout) });
          } catch {
            reject(error ?? new Error(stderr));
          }
        });
    });
  }

  async function start() {
    await new ProjectStore(local, {}, env).createProject({ id: 'same', name: 'Earlier cut' });
    await new ProjectStore(active, {}, env).createProject({ id: 'same', name: 'Current cut' });
    // Windows terminates a child immediately on kill('SIGTERM'). Dispatch the
    // signal in-process there so the real shutdown handler can clean up.
    const signalHandler = "process.on('message', () => process.emit('SIGTERM'))";
    const preload = process.platform === 'win32'
      ? ['--import=data:text/javascript,' + encodeURIComponent(signalHandler)] : [];
    const server = spawn(process.execPath, [...preload, '--experimental-strip-types', 'server/index.ts'], {
      env: { ...env, OPENTV_PROJECTS_DIR: active, OPENTV_PORT: '0' }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    const closed = once(server, 'close');
    cleanup.push(async () => {
      if (server.exitCode === null && !server.signalCode) server.kill('SIGKILL');
      await closed;
    });
    for (let i = 0; i < 300 && !existsSync(runtime) && server.exitCode === null; i++) await delay(50);
    const record = JSON.parse(await readFile(runtime, 'utf8'));
    assert.equal(record.pid, server.pid);
    assert.equal(record.projectsDir, active);
    assert.equal((await cli('project', 'use', 'same')).exit, 0);
    assert.equal((await cli('project', 'export', '--out', out)).exit, 0);
    const archive = await readFile(out);
    const original = await readFile(binding);
    assert.equal(JSON.parse(original.toString()).projectName, 'Current cut');
    assert.ok((await JSZip.loadAsync(archive)).file('current-cut/project.json'));
    return {
      record, original,
      async stop(signal: 'SIGTERM' | 'SIGKILL') {
        if (signal === 'SIGTERM' && process.platform === 'win32') server.send('stop');
        else server.kill(signal);
        const [code] = await closed;
        if (signal === 'SIGTERM') assert.equal(code, 0);
        assert.equal(existsSync(runtime), signal === 'SIGKILL');
      },
      async unchanged() {
        assert.deepEqual(await readFile(out), archive);
        assert.deepEqual(await readFile(binding), original);
      },
    };
  }
  return { home, active, local, runtime, out, binding, cli, start, cleanup };
}

test('a clean stop cannot redirect a bound project to a same-ID local copy', async t => {
  const { active, local, out, binding, cli, start } = await fixture(t);
  const { stop, unchanged, original } = await start();
  await stop('SIGTERM');
  for (const args of [
    ['project', 'export', '--out', out], ['project', 'export', 'same', '--out', out],
    ['project', 'use', 'same'], ['project', 'unuse'], ['canvas', 'list'],
    ['project', 'create', 'Other', '--use'], ['project', 'import', out, '--use'],
    ['canvas', 'create', 'Extra', '--use', '--local'],
  ]) {
    const result = await cli(...args);
    assert.equal(result.exit, 1, args.join(' '));
    assert.equal(result.error?.code, 'library_stale');
    assert.match(result.error?.message ?? '', /binding/i);
    await unchanged();
  }
  assert.equal(JSON.parse(original.toString()).projectsDir, active);
  assert.equal((await cli('project', 'export', '--out', out, '--local', '--projects-dir', active)).data?.projectsDir, active);
  assert.equal((await cli('project', 'unuse', '--projects-dir', active)).exit, 0);
  const explicit = await cli('project', 'export', 'same', '--out', out);
  assert.equal(explicit.data?.projectsDir, local);
  assert.ok((await JSZip.loadAsync(await readFile(out))).file('earlier-cut/project.json'));
  assert.equal((await cli('project', 'import', out, '--use')).exit, 0);
  assert.equal(JSON.parse(await readFile(binding, 'utf8')).projectsDir, local);
});

test('a killed server and a reused port never receive a project upload', async t => {
  const { runtime, out, cli, start, cleanup } = await fixture(t);
  const { record, stop, unchanged } = await start();
  await stop('SIGKILL');
  let response = { status: 200, body: 'ok', type: 'text/plain' };
  let firstHealthy = false;
  let bytes = 0;
  let unexpected = 0;
  const listener = createServer(async (req, res) => {
    if (req.url !== '/api/health' || req.method !== 'GET' || req.headers.authorization || req.headers['x-opentv-token']) unexpected++;
    for await (const chunk of req) bytes += chunk.length;
    if (firstHealthy) {
      firstHealthy = false;
      res.end(JSON.stringify({ ...hostedHealth, projectsDir: record.projectsDir }));
      return;
    }
    res.writeHead(response.status, { 'Content-Type': response.type }).end(response.body);
  });
  listener.listen(record.port, '127.0.0.1');
  await once(listener, 'listening');
  cleanup.push(() => new Promise<void>(resolve => listener.close(() => resolve())));
  const upload = (...args: string[]) => cli('project', 'import', out, '--use', ...args);
  for (response of [
    { status: 200, body: '<html>Unrelated</html>', type: 'text/html' },
    { status: 200, body: '{"status":"UP","service":"other"}', type: 'application/json' },
    { status: 200, body: '{"ok":true,"service":"other"}', type: 'application/json' },
    { status: 200, body: '{"ok":true,"service":"image-resizer","version":"1.2.3"}', type: 'application/json' },
    { status: 200, body: JSON.stringify({ ...hostedHealth, projectsDir: record.projectsDir, service: 'other' }), type: 'application/json' },
    { status: 200, body: '{"ok":true,"version":"1.2.3"}', type: 'application/json' },
    { status: 200, body: '{"ok":true}', type: 'application/json' },
    { status: 200, body: 'ok', type: 'text/plain' },
    { status: 200, body: 'ok from another service', type: 'text/plain' },
    { status: 404, body: 'Not found', type: 'text/plain' },
  ]) {
    for (const pid of [record.pid, process.pid]) {
      await writeFile(runtime, JSON.stringify({ ...record, pid }));
      assert.equal((await upload()).error?.code, 'library_stale');
      assert.equal((await cli('project', 'unuse')).error?.code, 'library_stale');
      const explicit = await cli('project', 'import', out, '--server-url', record.origin);
      assert.equal(explicit.error?.code, response.status === 404 ? 'STUDIO_UNHEALTHY' : 'STUDIO_UNAVAILABLE');
      assert.equal(bytes, 0);
      assert.equal(unexpected, 0);
      await unchanged();
    }
  }
  // Recheck after discovery, immediately before sending archive bytes.
  firstHealthy = true;
  response = { status: 200, body: '<html>Replaced</html>', type: 'text/html' };
  assert.equal((await upload()).error?.code, 'STUDIO_INSTANCE_CHANGED');
  await writeFile(runtime, JSON.stringify(record));
  response = { status: 200, body: '{"ok":true}', type: 'application/json' };
  assert.equal((await upload()).error?.code, 'library_stale');
  assert.equal(bytes, 0);
  assert.equal(unexpected, 0);
  await unchanged();
});

test('old bindings remain usable without silently adopting a different same-ID project', async t => {
  const { cli, binding, local, active, start, out } = await fixture(t);
  const { stop, original } = await start();
  await stop('SIGTERM');
  const legacy = JSON.parse(original.toString());
  delete legacy.projectsDir;
  const bytes = JSON.stringify(legacy);
  await writeFile(binding, bytes);
  assert.equal((await cli('project', 'export', '--out', out, '--projects-dir', active)).exit, 0);
  assert.equal((await cli('project', 'use', 'same')).error?.code, 'library_stale');
  assert.equal(await readFile(binding, 'utf8'), bytes);
  const minimal = JSON.stringify({ projectId: 'same' });
  await writeFile(binding, minimal);
  assert.equal((await cli('canvas', 'list')).exit, 0);
  assert.equal(await readFile(binding, 'utf8'), minimal);
  assert.equal((await cli('project', 'create', 'New', '--use')).exit, 0);
  assert.equal(JSON.parse(await readFile(binding, 'utf8')).projectsDir, local);
});

test('remote and legacy servers bind without a local PID or a local library', async t => {
  const { binding, local, cli, cleanup } = await fixture(t);
  let health = '';
  let requests = 0;
  const server = createServer((req, res) => {
    req.resume();
    if (req.url?.endsWith('/api/health')) return res.end(health);
    requests++;
    res.end(JSON.stringify({ result: { structuredContent: { project: { id: 'same' } } } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  // A path-prefixed URL follows the remote transport, even on a local fixture.
  const origin = 'http://127.0.0.1:' + address.port + '/studio';
  const remote = (...args: string[]) => cli(...args, '--server-url', origin);
  for (health of [JSON.stringify(hostedHealth), JSON.stringify({ ...hostedHealth, mediaBatches: true }),
    JSON.stringify({ ...hostedHealth, projectsDir: local })]) {
    assert.equal((await remote('project', 'use', 'same')).exit, 0);
    const original = await readFile(binding, 'utf8');
    assert.equal(typeof JSON.parse(original).serverId, 'string');
    assert.ok(!original.includes(origin));
    assert.equal((await remote('canvas', 'list')).exit, 0);
    const before = requests;
    assert.equal((await cli('project', 'unuse', '--local')).error?.code, 'library_stale');
    assert.equal(requests, before);
    assert.equal(await readFile(binding, 'utf8'), original);
    assert.equal((await remote('project', 'unuse')).exit, 0);
    assert.equal(existsSync(local), false);
  }
});

test('a live runtime PID and directory-free health require an OpenTV identity response before upload', async t => {
  const { runtime, out, cli, start, cleanup } = await fixture(t);
  const { record, stop, unchanged } = await start();
  await stop('SIGKILL');
  await writeFile(runtime, JSON.stringify({ ...record, pid: process.pid }));
  const requests: string[] = [];
  let bytes = 0;
  let identified = false;
  const listener = createServer(async (req, res) => {
    requests.push(req.method + ' ' + req.url);
    for await (const chunk of req) bytes += chunk.length;
    if (req.url === '/api/runtime-config' && identified) {
      identified = false;
      return res.end(JSON.stringify({ featureFlags: { hostedSkillsCatalogEnabled: true, pricingPageEnabled: true }, notices: [] }));
    }
    res.end(JSON.stringify(hostedHealth));
  });
  listener.listen(record.port, '127.0.0.1');
  await once(listener, 'listening');
  cleanup.push(() => new Promise<void>(resolve => listener.close(() => resolve())));
  const upload = () => cli('project', 'import', out, '--use');
  assert.equal((await upload()).error?.code, 'library_stale');
  const pair = ['GET /api/health', 'GET /api/runtime-config'];
  assert.deepEqual(requests.splice(0), pair);
  identified = true;
  assert.equal((await upload()).error?.code, 'STUDIO_INSTANCE_CHANGED');
  assert.deepEqual(requests, [...pair, ...pair]);
  assert.equal(bytes, 0);
  await unchanged();
});

test('a root-only binding checks linked projects after Studio stops', async t => {
  const { home, local, binding, cli, out, start } = await fixture(t);
  const { original, stop } = await start();
  await stop('SIGTERM');
  const backup = path.join(home, 'external backup');
  await rename(path.join(local, 'same'), backup);
  await new ProjectStore(local).linkFolder(backup);
  const legacy = JSON.parse(original.toString());
  delete legacy.projectsDir;
  const bytes = JSON.stringify(legacy);
  await writeFile(binding, bytes);
  const archive = await readFile(out);
  for (const args of [['export', '--out', out], ['use', 'same'], ['unuse']]) {
    const result = await cli('project', ...args);
    assert.equal(result.error?.code, 'library_stale');
    assert.match(result.error.message, /--projects-dir/);
    assert.equal(await readFile(binding, 'utf8'), bytes);
    assert.deepEqual(await readFile(out), archive);
  }
  await writeFile(binding, JSON.stringify({ ...legacy, rootDir: backup }));
  assert.equal((await cli('canvas', 'list')).exit, 0);
  const missing = JSON.stringify({ ...legacy, projectId: 'missing' });
  await writeFile(binding, missing);
  assert.equal((await cli('project', 'create', 'New', '--use')).error?.code, 'library_stale');
  assert.equal(await readFile(binding, 'utf8'), missing);
  assert.equal((await cli('project', 'use', 'same')).exit, 0);
  await writeFile(binding, missing);
  assert.equal((await cli('project', 'unuse')).exit, 0);
});

test('a binding survives the same local or remote endpoint starting to advertise its library', async t => {
  const { binding, cli, start, cleanup, active } = await fixture(t);
  const { record } = await start();
  await rm(binding);
  let hidden = true;
  const proxy = createServer((req, res) => {
    const route = req.url?.replace(/^\/studio/, '');
    if (hidden && route === '/api/health') return res.end(JSON.stringify(hostedHealth));
    const upstream = request(record.origin + route, { method: req.method, headers: { ...req.headers, host: new URL(record.origin).host } },
      response => response.pipe(res.writeHead(response.statusCode!, response.headers)));
    req.pipe(upstream);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  cleanup.push(() => new Promise<void>(resolve => proxy.close(() => resolve())));
  const address = proxy.address();
  assert.ok(address && typeof address === 'object');
  for (const prefix of ['', '/studio']) {
    const url: string = 'http://127.0.0.1:' + address.port + prefix;
    const run = (...args: string[]) => cli(...args, '--server-url', url);
    hidden = true;
    assert.equal((await run('project', 'use', 'same')).exit, 0);
    const bytes = await readFile(binding);
    assert.equal(JSON.parse(bytes.toString()).projectsDir, undefined);
    hidden = false;
    assert.equal((await run('canvas', 'list')).exit, 0);
    assert.deepEqual(await readFile(binding), bytes);
    assert.equal((await run('project', 'use', 'same')).exit, 0);
    assert.equal(JSON.parse(await readFile(binding, 'utf8')).projectsDir, active);
    // The endpoint can also stop advertising it after an upgrade.
    const reported = await readFile(binding);
    hidden = true;
    assert.equal((await run('canvas', 'list')).exit, 0);
    assert.deepEqual(await readFile(binding), reported);
    assert.equal((await run('project', 'use', 'same')).exit, 0);
    await writeFile(binding, reported);
    assert.equal((await run('project', 'unuse')).exit, 0);
    const moved = JSON.stringify({ ...JSON.parse(reported.toString()), rootDir: active + '-other' });
    await writeFile(binding, moved);
    for (const sub of [['canvas', 'list'], ['project', 'use', 'same'], ['project', 'unuse']]) {
      assert.equal((await run(...sub)).error?.code, 'library_stale');
    }
    assert.equal(await readFile(binding, 'utf8'), moved);
    await writeFile(binding, bytes);
    assert.equal((await run('project', 'unuse')).exit, 0);
    assert.equal(existsSync(binding), false);
  }
});
