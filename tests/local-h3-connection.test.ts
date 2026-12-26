import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { testLocalVideoConnection } from '../server/providers/local-video.ts';
import { createServer } from './fixtures/server.ts';

const engines = ['comfyui', 'freevideo', 'sglang', 'tela'] as const;
const id = 'local-minimax-h3';

test('Test & Connect keeps a working Local H3 provider when a different URL returns an HTML fallback', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'local-connect-'));
  const configPath = join(dir, 'config.json');
  const calls: string[] = [];
  const backend = createHttpServer((req, res) => {
    req.resume();
    calls.push(req.url ?? '');
    if (req.url === '/working/object_info') {
      return res.end(JSON.stringify({ FreeVideoGenerate: {}, SaveVideo: {} }));
    }
    if (req.url === '/working/prompt') {
      res.statusCode = 400;
      return res.end('{}');
    }
    if (req.url === '/working/system_stats') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ system: {}, devices: [] }));
    }
    res.setHeader('Content-Type', 'text/html');
    res.end('<html><title>private fallback page</title></html>');
  });
  backend.listen(0, '127.0.0.1');
  await once(backend, 'listening');
  t.after(() => {
    backend.close();
    backend.closeAllConnections();
  });
  const address = backend.address();
  assert.ok(address && typeof address === 'object');
  const url = 'http://127.0.0.1:' + address.port;
  const server = await createServer({
    configPath, projectsDir: join(dir, 'projects'), enableWatcher: false, writeRuntimeState: false,
  });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const connect = (engine: string, baseUrl: string) => server.app.request('/api/local-h3/connect', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ engine, baseUrl, verify: true }),
  });
  assert.equal((await connect('comfyui', url + '/working')).status, 200);
  const before = await readFile(configPath, 'utf8');
  assert.equal((await server.providers.listProviders()).find(p => p.id === id)?.baseUrl, url + '/working');
  await assert.rejects(server.providers.generateVideo({
    requiredProviderId: id, model: 'local/minimax-h3-fl2va', prompt: 'Rain',
  }), { code: 'local_video_invalid_request' });
  assert.deepEqual(calls.slice(-2), ['/working/object_info', '/working/prompt']);
  for (const engine of engines) {
    const response = await connect(engine, url + '/wrong');
    assert.equal(response.status, 400, engine);
    const message = await response.text();
    assert.match(message, /system_stats|v1\/models/);
    assert.doesNotMatch(message, /private fallback page/);
    assert.equal(await readFile(configPath, 'utf8'), before);
  }
});

for (const engine of engines) {
  test(engine + ' checks the response shape without requiring optional server metadata', async t => {
    const comfy = engine === 'comfyui' || engine === 'freevideo';
    const valid = comfy ? { devices: [] } : { data: [] };
    let body = '';
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (url.endsWith('/health')) return new Response(null, { status: 404 });
      return new Response(body);
    });
    const check = () => testLocalVideoConnection({
      id, kind: 'local-video', name: 'Test', enabled: true, baseUrl: 'http://127.0.0.1:8188', notes: 'engine=' + engine,
    });
    for (const invalid of ['{"private":', 'null', '{}', JSON.stringify(comfy ? { data: [] } : { system: {} }),
      JSON.stringify({ ...valid, error: 'private' })]) {
      body = invalid;
      const result = await check();
      assert.equal(result.ok, false);
      assert.doesNotMatch(result.message, /private/);
    }
    body = JSON.stringify(valid);
    assert.equal((await check()).ok, true);
  });
}

test('ComfyUI distinguishes reachable servers from missing built-in video nodes on a LAN port', async t => {
  const baseUrl = 'http://192.168.1.21:8189/comfy';
  const provider = { id, kind: 'local-video', name: 'Test', enabled: true, baseUrl, notes: 'engine=comfyui' } as const;
  const requests: string[] = [];
  let catalog: Record<string, unknown> = { KSampler: {}, SaveVideo: {} };
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requests.push(url);
    return Response.json(url.endsWith('/system_stats') ? { system: {} } : catalog);
  });
  const result = await testLocalVideoConnection(provider, {});
  assert.deepEqual(result.missingVideoNodes, ['MiniMaxH3Loader', 'MiniMaxH3Sampler']);
  assert.deepEqual(requests, [baseUrl + '/system_stats', baseUrl + '/object_info']);
  assert.match(result.message, /FreeVideo.*h3-ncnn-vulkan.*OPENTV_LOCAL_H3_WORKFLOW/);
  requests.length = 0;
  const custom = await testLocalVideoConnection(provider, { OPENTV_LOCAL_H3_WORKFLOW: 'custom.json' });
  assert.equal(custom.missingVideoNodes, undefined);
  assert.deepEqual(requests, [baseUrl + '/system_stats']);
  catalog = { FreeVideoGenerate: {}, SaveVideo: {} };
  assert.equal((await testLocalVideoConnection(provider, {})).missingVideoNodes, undefined);
});
