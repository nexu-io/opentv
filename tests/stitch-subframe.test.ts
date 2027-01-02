import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { buildEditorSrt, resolveMediaBinaries, stitchClips, videoEncoderArgs } from '../server/media/ffmpeg.ts';

const exec = promisify(execFile);
const { ffmpeg, ffprobe } = await resolveMediaBinaries();

test('sub-frame overrides preserve surrounding shots and caption cuts', { skip: !ffmpeg || !ffprobe }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-subframe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const width = 160, height = 120, fps = 24;
  const encoder = await videoEncoderArgs(ffmpeg!, width, height, fps);
  const source = async (color: string, audio: boolean) => {
    const file = path.join(root, color + audio + '.mp4');
    await exec(ffmpeg!, [
      '-v', 'error', '-f', 'lavfi', '-i', `color=${color}:s=${width}x${height}:r=${fps}:d=1`,
      ...(audio ? ['-f', 'lavfi', '-i', 'sine=duration=1', '-c:a', 'aac'] : []),
      ...encoder, '-pix_fmt', 'yuv420p', file,
    ]);
    return file;
  };
  for (const audio of [false, true]) {
    const red = { path: await source('red', audio), durationSec: 0.5 };
    const green = { path: await source('green', audio), durationSec: 0.0001 };
    const blue = { path: await source('blue', audio), durationSec: 1 };
    for (const mode of audio ? ['disabled', 'muted', 'enabled'] : ['silent']) {
      const render = async (index: number, caption: boolean) => {
        const clips = [red, blue];
        const tiny = { ...green, muted: mode === 'muted' };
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
