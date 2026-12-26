import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ffmpegMedia, type StitchOptions } from '../server/media/ffmpeg.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { createServer } from './fixtures/server.ts';
import { VALID_MP4_BUFFER, VALID_PNG_BUFFER, VALID_WAV_BUFFER } from './fixtures/media.ts';

test('localization template reuses one take and burns each dub into its own cut after import', async t => {
  const root = await mkdtemp(join(tmpdir(), 'opentv-dubs-'));
  const server = await createServer({
    projectsDir: join(root, 'projects'), configPath: join(root, 'config.json'),
    templatesPath: join(root, 'templates.json'), enableWatcher: false,
  });
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
  const { project, canvas } = await server.templateStore.instantiateProject(server.store, 'tpl-leave-a-light-on');
  const lines = canvas.nodes.flatMap(n => n.data.scriptShots?.map(s => s.dialogue) ?? []);
  assert.equal(lines.length, 4);
  assert.equal(new Set(lines).size, 4);
  assert.ok(lines.every(line => line?.trim()));

  const voices = new Map<string, string>();
  const dubs = new Map<string, string>();
  const cuts: string[] = [];
  const sources: string[] = [];
  t.mock.method(ffmpegMedia, 'stitchClips', async (options: StitchOptions) => {
    const { clips, keepClipAudio, burnSubtitles, subtitlesSrt, outputPath } = options;
    assert.equal(clips.length, 1);
    assert.equal(keepClipAudio, true);
    assert.equal(burnSubtitles, true);
    const spoken = dubs.get(clips[0].path);
    assert.ok(spoken);
    assert.deepEqual(subtitlesSrt?.trim().split(/\r?\n/).slice(2), [spoken]);
    cuts.push(spoken);
    await writeFile(outputPath, VALID_MP4_BUFFER);
    return { outputPath, width: 720, height: 1280, durationSec: 5, hasAudio: true, sizeBytes: VALID_MP4_BUFFER.length };
  });

  let voice = '', dub = '';
  let portraits = 0, takes = 0;
  const executor = new WorkflowExecutor(server.store, {
    async generateText() { throw new Error('Unexpected text generation'); },
    async generateImage(input) {
      assert.match(input.prompt, /ferry captain/);
      portraits++;
      return { model: 'image', outputs: [{ buffer: VALID_PNG_BUFFER, mimeType: 'image/png' }] };
    },
    async generateAudio(input) {
      assert.ok(input.text);
      voice = input.text;
      return { model: 'tts', outputs: [{ buffer: VALID_WAV_BUFFER, mimeType: 'audio/wav' }] };
    },
    async generateVideo(input) {
      if (input.mode === 'lipsync') {
        assert.ok(input.videoPath && input.audioPath);
        sources.push(input.videoPath);
        dub = voices.get(input.audioPath) ?? '';
        assert.ok(dub);
      } else {
        assert.ok(input.firstFramePath);
        takes++;
        dub = '';
      }
      return { model: 'video', outputs: [{ buffer: VALID_MP4_BUFFER, mimeType: 'video/mp4' }] };
    },
  });
  for (const kind of ['text', 'script', 'image', 'audio', 'video', 'editor']) {
    for (const n of canvas.nodes.filter(n => n.type === kind)) {
      const { node } = await executor.runNode(project.id, canvas.id, n.id);
      const file = node.data.outputAssets?.[0];
      if (file && kind === 'audio') voices.set(join(project.rootDir, file.relativePath), voice);
      if (file && kind === 'video' && dub) dubs.set(join(project.rootDir, file.relativePath), dub);
    }
  }
  assert.equal(portraits, 1);
  assert.equal(takes, 1);
  assert.equal(sources.length, 4);
  assert.equal(new Set(sources).size, 1);
  assert.deepEqual(cuts.sort(), lines.sort());
});
