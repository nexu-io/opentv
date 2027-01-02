import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { buildEditorSrt, ffmpegMedia, resolveMediaBinaries, stitchClips, videoEncoderArgs } from '../server/media/ffmpeg.ts';

const exec = promisify(execFile);
const { ffmpeg, ffprobe } = await resolveMediaBinaries();

test('caption probe fallback respects the output frame duration', async t => {
  t.mock.method(ffmpegMedia, 'probeMedia', async () => { throw new Error('probe unavailable'); });
  const srt = await buildEditorSrt([{}, { dialogue: 'Blue' }], [
    { path: 'tiny.mp4', durationSec: 0.0001 }, { path: 'blue.mp4', durationSec: 1 },
  ], undefined, undefined, { fps: 25 });
  assert.match(srt, /00:00:00,040 -->/);
});

test('sub-frame overrides preserve surrounding shots and caption cuts', { skip: !ffmpeg || !ffprobe }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-subframe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const width = 160, height = 120, fps = 24;
  const encoder = await videoEncoderArgs(ffmpeg!, width, height, fps);
  const source = async (color: string, audio: boolean, rate = fps, single = false) => {
    const file = path.join(root, `${color}-${audio}-${rate}-${single}.mp4`);
    await exec(ffmpeg!, [
      '-v', 'error', '-f', 'lavfi', '-i', `color=${color}:s=${width}x${height}:r=${rate}:d=1`,
      ...(audio ? ['-f', 'lavfi', '-i', 'sine=duration=1', '-c:a', 'aac'] : []),
      ...(single ? ['-frames:v', '1'] : []), ...encoder, '-pix_fmt', 'yuv420p', file,
    ]);
    return file;
  };
  for (const audio of [false, true]) {
    const red = { path: await source('red', audio), durationSec: 0.5 };
    const green = { path: await source('green', audio), durationSec: 0.0001 };
    const blue = { path: await source('blue', audio), durationSec: 1 };
    for (const mode of audio ? ['disabled', 'muted', 'enabled'] : ['silent']) {
      const render = async (index: number, caption: boolean, short?: { path: string; trimStartSec?: number }) => {
        const clips = short && index === 0 ? [blue] : [red, blue];
        const tiny = { ...green, ...short, muted: mode === 'muted' };
        if (index >= 0) clips.splice(index, 0, tiny);
        const options = { width, height, fps, keepClipAudio: mode !== 'disabled' };
        const subtitlesSrt = caption ? await buildEditorSrt(
          clips.map(c => ({ dialogue: c === blue ? 'Blue' : '' })), clips, undefined, undefined, options,
        ) : undefined;
        const outputPath = path.join(root, `${mode}-${index}-${caption}.mp4`);
        const result = await stitchClips({ ...options, clips, outputPath, subtitlesSrt });
        // Sample each decoded frame without duplicating frames across timestamp gaps.
        const { stdout } = await exec(ffmpeg!, [
          '-v', 'error', '-i', outputPath, '-map', '0:v:0', '-vf', 'scale=1:1', '-vsync', '0',
          '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-',
        ], { encoding: 'buffer' });
        let frames = '';
        for (let i = 0; i < stdout.length; i += 3) {
          const [r, g, b] = stdout.subarray(i, i + 3);
          frames += r > 200 ? 'R' : b > 200 ? 'B' : g > 90 ? 'G' : '?';
        }
        assert.ok(Math.abs(result.durationSec - frames.length / fps) < 1 / fps, `${result.durationSec}s for ${frames}`);
        if (caption) {
          const srt = await readFile(result.srtPath!, 'utf8');
          const start = Number(/00:00:00,(\d+) --> .*\nBlue/.exec(srt)?.[1]);
          assert.equal(start, Math.round(frames.indexOf('B') * 1000 / fps));
        }
        return frames;
      };
      const control = await render(-1, false);
      assert.equal(control, 'R'.repeat(12) + 'B'.repeat(24));
      if (!audio) {
        for (const short of [
          { path: await source('green', false, 60, true) },
          { path: await source('green', false, 60), trimStartSec: 59 / 60 },
          { path: green.path, trimStartSec: 0.99 },
        ]) {
          for (const index of [0, 1]) {
            await t.test(`short source at index ${index}, trim ${short.trimStartSec ?? 0}`, async () => {
              const expected = 'R'.repeat(index * 12) + 'G' + 'B'.repeat(24);
              assert.equal(await render(index, false, short), expected);
              assert.equal(await render(index, true, short), expected);
            });
          }
        }
        await t.test('an empty video segment preserves the movie and sidecar', async () => {
          const outputPath = path.join(root, 'existing.mp4');
          const result = await stitchClips({ width, height, fps, outputPath, clips: [blue],
            subtitles: [{ startSec: 0, endSec: 1, text: 'Original' }] });
          const movie = await readFile(outputPath), captions = await readFile(result.srtPath!);
          for (const clips of [[green, blue], [red, green, blue]]) {
            await assert.rejects(stitchClips({ width, height, fps, outputPath,
              clips: clips.map(c => c === green ? { ...c, trimStartSec: 2 } : c) }));
            assert.deepEqual(await readFile(outputPath), movie);
            assert.deepEqual(await readFile(result.srtPath!), captions);
          }
        });
      }
      for (const index of [0, 1, 2]) {
        await t.test(`${mode} with tiny clip at index ${index}`, async () => {
          const cut = [0, 12, 36][index];
          const expected = control.slice(0, cut) + 'G' + control.slice(cut);
          assert.equal(await render(index, false), expected);
          assert.equal(await render(index, true), expected);
        });
      }
    }
  }
});
