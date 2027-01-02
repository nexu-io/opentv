import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { AgentRuntime } from '../server/agents/runtime.ts';
import { MAX_READ_TEXT_BYTES } from '../server/agents/project-read.ts';
import { TurnProgress } from '../server/agents/turn-progress.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { ProviderService } from '../server/providers/store.ts';

test('read_canvas_file reads project text files while writes stay in assets/scripts', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'opentv-read-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const projectStore = new ProjectStore(home);
  const providers = new ProviderService(path.join(home, 'config.json'));
  const runtime = new AgentRuntime({ projectStore, providers });
  const { project } = await projectStore.createProject({ name: 'Read tools' });
  const session = await runtime.createSession(project.id, { agentId: 'opentv-native', modelId: 'test' });
  const dir = await projectStore.resolveProjectRoot(project.id);
  await mkdir(path.join(dir, 'canvases'), { recursive: true });
  await mkdir(path.join(dir, 'agent/sessions'), { recursive: true });
  await mkdir(path.join(dir, 'assets/videos'), { recursive: true });
  await writeFile(path.join(dir, 'canvases/canvas-1.canvas.json'), '{"nodes":[]}');
  await writeFile(path.join(dir, 'agent/sessions/sess-1.json'), '{"secret":true}');
  await writeFile(path.join(dir, 'assets/videos/clip.mp4'), 'binary');
  await writeFile(path.join(dir, 'assets/scripts/big.md'), Buffer.alloc(MAX_READ_TEXT_BYTES + 1, 97));
  const read = (relativePath: string) => runtime.executeNativeTool(session, 'read_canvas_file', { relativePath });

  assert.deepEqual(await read('canvases/canvas-1.canvas.json'), {
    relativePath: 'canvases/canvas-1.canvas.json', content: '{"nodes":[]}',
  });
  const projectFile = await read('project.json') as { relativePath: string; content: string };
  assert.equal(projectFile.relativePath, 'project.json');
  assert.equal(JSON.parse(projectFile.content).id, project.id);
  await assert.rejects(read('agent/sessions/sess-1.json'), /Read only project text files/);
  await assert.rejects(read('assets/videos/clip.mp4'), /Read only project text files/);
  await assert.rejects(read('../outside.json'), /Read only project text files/);
  await assert.rejects(read('assets/scripts/big.md'), /too large/i);
  await assert.rejects(
    runtime.executeNativeTool(session, 'write_canvas_file', { relativePath: 'project.json', content: '{}' }),
    /Use assets\/scripts\//,
  );
  await assert.rejects(
    runtime.executeNativeTool(session, 'write_canvas_file', { relativePath: 'canvases/canvas-1.canvas.json', content: '{}' }),
    /Use assets\/scripts\//,
  );
});

test('read_tool_result treats the end offset as an empty last page and explains invalid requests', () => {
  const progress = new TurnProgress();
  const result = { canvas: { id: 'c', nodes: [{ id: 'n', data: { prompt: 'x'.repeat(5000) } }] } };
  const preview = progress.onToolResult('opentv_get_canvas', result, 'ref');
  const length = JSON.stringify(result).length;
  assert.equal(preview.originalChars, length);

  assert.deepEqual(progress.readPage({ callId: 'ref', offset: length }), {
    callId: 'ref', offset: length, text: '', nextOffset: null,
  });
  const past = progress.readPage({ callId: 'ref', offset: length + 1 });
  assert.match(String(past.error), new RegExp(`${length} chars`));
  assert.match(String(past.error), /offset 0/);
  const unknown = progress.readPage({ callId: 'other' });
  assert.match(String(unknown.error), /Unknown callId/);
  assert.match(String(progress.readPage({}).error), /Unknown callId/);
  assert.match(String(progress.readPage({ callId: 'ref', offset: -1 }).error), new RegExp(`0 to ${length}`));
});
