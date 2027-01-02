import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import type { AssetRef, CanvasNode } from '../shared/types.ts';
import { canvasSources } from '../shared/stitch-sources.ts';
import { alignSequentialAudioTracks, resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { exportProjectZip, importCanvasFromZip } from '../server/projects/archive.ts';
import { orderIndexedVoiceovers, planReplacedCaptions, planVoiceovers, type VoiceoverLine } from '../server/workflows/editor-shots.ts';
import { createServer } from './fixtures/server.ts';
import { makeValidPng, makeValidWav } from './fixtures/media.ts';

const exec = promisify(execFile);

test('mixed narration fits across canvas orders even when delayed dialogue ends at the cut', () => {
  for (const [a, b, c] of [[1600, 1000, 2400], [1600, 900, 2500], [1700, 800, 2600]]) {
    const dialogue = [a, b, c].map((ms, clipIndex) => ({ ms, clipIndex }));
    for (const order of [dialogue, dialogue.toReversed()]) for (let i = 0; i <= order.length; i++) {
      const lines: VoiceoverLine[] = [...order];
      lines.splice(i, 0, { ms: 2600 });
      let free = 0;
      const plan = planVoiceovers(lines, [0, 3000, 5000, 9000]);
      for (const [line, start, plays = line.ms] of plan) {
        assert.equal(plays, line.ms);
        assert.ok(start >= free);
        free = start + plays;
        assert.ok(free <= [3000, 5000, 9000][line.clipIndex ?? 2], JSON.stringify(plan));
      }
    }
  }
});

test('single bound recording with standalone narration fits in full across both canvas orders', () => {
  const b: VoiceoverLine = { ms: 2000, clipIndex: 1 };
  const x: VoiceoverLine = { ms: 4000 };
  for (const order of [[b, x], [x, b]]) {
    assert.deepEqual(planVoiceovers(order, [0, 1000, 6000]), [[x, 0], [b, 4000]]);
  }
});

test('voiceover planners reject invalid clip indices before calculating timing', () => {
  for (const plan of [planVoiceovers, planReplacedCaptions]) for (const clipIndex of [-1, 1, 2, 0.5, NaN]) {
    assert.throws(() => plan([{ ms: 500, clipIndex }], [0, 1000]), /clip index/i);
  }
});

function makeToneWav(hz: number, durationSec: number): Buffer {
  const wav = makeValidWav(durationSec);
  for (let i = 0; i < (wav.length - 44) / 2; i++) {
    wav.writeInt16LE(Math.round(4096 * Math.sin((i * hz * Math.PI) / 4000)), 44 + 2 * i);
  }
  return wav;
}

function toneAudible(pcm: Buffer, startSec: number, hz: number): boolean {
  const sampleOffset = Math.round(startSec * 8000);
  if ((sampleOffset + 800) * 2 > pcm.length) return false;
  let real = 0;
  let imaginary = 0;
  for (let i = 0; i < 800; i++) {
    const sample = pcm.readInt16LE((sampleOffset + i) * 2);
    real += sample * Math.cos((i * hz * Math.PI) / 4000);
    imaginary += sample * Math.sin((i * hz * Math.PI) / 4000);
  }
  return Math.hypot(real, imaginary) / 400 > 100;
}

const HZ: Record<string, number> = { O: 1200, M: 1400, B: 400, X: 600, Y: 800, Z: 1000 };

interface ExportCase {
  conflict?: boolean;
  direct?: boolean;
  clips: number[];
  /** Name and seconds, in canvas order. O belongs to the first clip, M to the second and B to the last. */
  voices: Array<[string, number]>;
  starts: Record<string, number>;
  /** Starts on the storyboard route, where it sorts the dialogue by clip and the editor does not. */
  storyboard?: Record<string, number>;
  /** Seconds of a recording that play if there is no time for all of it. */
  plays?: Record<string, number>;
  /** Recording of a scripted shot without a clip. */
  overflow?: string;
  /** Manually timed captions of B, in seconds from the start of its clip. */
  captions?: Array<[number, number]>;
  /** Manually timed caption of O. */
  opening?: [number, number];
  /** Manually timed caption of another speaker in the clip of B. */
  other?: [number, number];
  /** Replacement for all captions, in seconds from the start of the export. */
  replacement?: [number, number];
}

const cases: ExportCase[] = [
  { clips: [5, 1], voices: [['B', 4]], starts: {}, conflict: true, direct: true },
  { clips: [5, 1], voices: [['O', 1], ['X', 1], ['B', 4]], starts: { O: 0 }, conflict: true, direct: true },
  { clips: [5, 1, 1], voices: [['M', 4]], starts: { M: 5 }, conflict: true, direct: true },
  { clips: [1, 5], voices: [['B', 2], ['X', 4]], starts: { X: 0, B: 4 }, direct: true },
  { clips: [1, 5], voices: [['X', 4], ['B', 2]], starts: { X: 0, B: 4 }, direct: true },
  { clips: [3, 2, 4], voices: [['O', 1.6], ['M', 1], ['B', 2.4], ['X', 2.6]], starts: { O: 0, M: 3, X: 4, B: 6.6 }, direct: true },
  { clips: [3, 2, 4], voices: [['B', 2.5], ['X', 2.6], ['M', 0.9], ['O', 1.6]], starts: { O: 0, M: 3, X: 3.9, B: 6.5 }, direct: true },
  { clips: [1, 2, 2], voices: [['B', 1], ['M', 1], ['O', 0.8]], starts: { O: 0, M: 1, B: 3 }, captions: [[0, 1]], opening: [0, 0.8], direct: true },
  { clips: [2, 2, 2], voices: [['M', 2.8], ['O', 0.8], ['B', 1.2]], starts: { O: 0, M: 2, B: 4.8 }, replacement: [4.8, 6], direct: true },
  // B can wait and still finish in its clip. The first two waits are below 500 ms. In the last two, B waits
  // for longer than the narration that this saves.
  ...([[3, 4, 3.2, 3.4], [3, 4, 3.2, 3.49], [3, 4, 3.2, 3.51], [3, 4, 3.2, 3.6], [2, 4, 1.9, 3.6], [3, 6, 2.9, 5.8]])
    .flatMap(([first, second, dialogue, narration]) =>
      ([[['B', dialogue], ['Z', narration]], [['Z', narration], ['B', dialogue]]] as Array<Array<[string, number]>>)
        .map(voices => ({ clips: [first, second], voices, starts: { Z: 0, B: narration } }))),
  // Shorter narration takes the time before the dialogue if an earlier recording is too long for it.
  { clips: [2, 4], voices: [['B', 1.2], ['Z', 2.8], ['Y', 0.6], ['X', 0.6]], starts: { Y: 0, X: 0.6, B: 2, Z: 3.2 } },
  { clips: [2, 4], voices: [['B', 1.2], ['Z', 2.8], ['Y', 1.2]], starts: { Y: 0, B: 2, Z: 3.2 } },
  // An opening line fills its whole clip, so it outlasts its automatic caption without being delayed.
  { clips: [1, 2, 4], voices: [['O', 1], ['B', 1.9], ['Z', 3.6]], starts: { O: 0, Z: 1, B: 4.6 } },
  { clips: [1, 2, 4], voices: [['O', 1], ['Z', 3.6], ['B', 1.9]], starts: { O: 0, Z: 1, B: 4.6 } },
  // A manually timed caption ends with its recording. Narration that does not fit cannot delay it. It plays where
  // most of it can be heard, and stops when the dialogue starts.
  { clips: [3, 4], voices: [['B', 1.9], ['Z', 4.4]], starts: { Z: 0, B: 3 }, plays: { Z: 3 }, captions: [[0, 1.9]] },
  ...[4.4, 4.5, 4.51].map(dialogue => ({
    clips: [5, 5], voices: [['B', dialogue], ['Z', 5.1]] as Array<[string, number]>, starts: { Z: 0, B: 5 }, plays: { Z: 5 }, captions: [[0, dialogue]] as Array<[number, number]>,
  })),
  // The longer recording gets the longer gap if the shorter one still plays in full.
  { clips: [2, 3], voices: [['B', 1.2], ['Y', 0.6], ['Z', 3.8]], starts: { Z: 0, B: 2, Y: 3.2 }, plays: { Z: 2 } },
  { clips: [1, 1], voices: [['B', 0.5], ['Z', 1.2]], starts: { Z: 0, B: 1 }, plays: { Z: 1 }, replacement: [1, 1.5] },
  { clips: [1, 1], voices: [['B', 1], ['Z', 1.01]], starts: { Z: 0, B: 1 }, plays: { Z: 1 }, captions: [[0, 1]] },
  { clips: [1, 1], voices: [['Z', 1.01], ['B', 1]], starts: { Z: 0, B: 1.01 }, captions: [[0, 1]] },
  { clips: [2, 2], voices: [['B', 2], ['Z', 2.01]], starts: { Z: 0, B: 2 }, plays: { Z: 2 }, captions: [[0, 2]] },
  { clips: [1, 1], voices: [['B', 1], ['Z', 1.36]], starts: { Z: 0, B: 1 }, plays: { Z: 1 } },
  { clips: [1, 1], voices: [['Z', 1.36], ['B', 1]], starts: { Z: 0, B: 1.36 } },
  { clips: [3, 6], voices: [['Z', 3.9], ['B', 1.9]], starts: { B: 3, Z: 4.9 }, captions: [[0, 1.9]] },
  // A manually timed caption appears only once the narration ends. The dialogue must not play before it.
  { clips: [3, 6], voices: [['Z', 4.8], ['B', 1]], starts: { Z: 0, B: 4.8 }, captions: [[1.8, 2.8]] },
  { clips: [3, 6], voices: [['Z', 4.8], ['B', 1]], starts: { Z: 0, B: 4.8 }, captions: [[1.8, 2.3], [2.3, 2.8]] },
  { clips: [2, 3], voices: [['Z', 2.6], ['B', 0.8]], starts: { Z: 0, B: 2.6 }, captions: [[0.6, 1.4]] },
  // Replacement subtitles are timed for the canvas order, so the dialogue stays there.
  { clips: [3, 6], voices: [['B', 1.9], ['Z', 4.4]], starts: { B: 3, Z: 4.9 }, replacement: [3, 4.9] },
  // Captions of two speakers in one clip: the dialogue stays with its own, also when they touch or it is shorter.
  ...([[1, [0, 1], [2, 3]], [1, [1, 2], [2, 3]], [0.6, [0, 1], [2, 3]], [0.6, [1, 2], [2, 3]]] as Array<[number, [number, number], [number, number]]>)
    .map(([dialogue, other, own]) => ({
      clips: [3, 3], voices: [['Z', 3], ['Y', 2], ['B', dialogue]] as Array<[string, number]>, starts: { Z: 0, Y: 3, B: 5 }, captions: [own], other,
    })),
  // With replacement subtitles, narration that would be cut fills the time before the dialogue.
  { clips: [1, 1], voices: [['B', 1], ['Z', 1]], starts: { Z: 0, B: 1 }, replacement: [1, 2] },
  { clips: [2, 3], voices: [['B', 1.5], ['Z', 1.9], ['Y', 1.4]], starts: { Z: 0, B: 2, Y: 3.5 }, replacement: [2, 3.5] },
  // Narration that is too long for that time gives up its tail, and the dialogue stays in sync.
  { clips: [1, 1], voices: [['B', 1], ['Z', 1.01]], starts: { Z: 0, B: 1 }, plays: { Z: 1 }, replacement: [1, 2] },
  { clips: [2, 2], voices: [['B', 2], ['Z', 2.01]], starts: { Z: 0, B: 2 }, plays: { Z: 2 }, replacement: [2, 4] },
  { clips: [2, 2], voices: [['Z', 0.8], ['B', 2], ['Y', 3]], starts: { Z: 0, Y: 0.8, B: 2 }, plays: { Y: 1.2 }, replacement: [2, 4] },
  // Narration that is heard in full stays where the replacement subtitles were timed for it.
  { clips: [2, 3], voices: [['B', 1.5], ['Y', 1.4], ['Z', 1.9]], starts: { Z: 0, B: 2, Y: 3.5 }, replacement: [2, 3.5] },
  // The editor plays its recordings in the order of the canvas, although O belongs to an earlier clip than B.
  { clips: [3, 3], voices: [['B', 1], ['Z', 1], ['O', 0.8]], starts: { B: 3, Z: 4, O: 5 }, storyboard: { O: 0, Z: 3, B: 4 }, replacement: [3, 4] },
  // There, B plays in its own caption. Moving O to its clip must not put B in the caption of the other speaker.
  { clips: [3, 3], voices: [['B', 0.8], ['Z', 1], ['O', 0.8]], starts: { O: 0, B: 3, Z: 3.8 }, storyboard: { O: 0, Z: 3, B: 4 }, captions: [[0, 0.8]], other: [1, 2] },
  { clips: [3, 3], voices: [['B', 0.8], ['Z', 2], ['O', 0.8]], starts: { O: 0, B: 3, Z: 3.8 }, storyboard: { O: 0, Z: 3, B: 5 }, captions: [[0, 0.8]], other: [2, 3] },
  // Scripted dialogue without a clip follows the dialogue that has one.
  ...[['B', 'X', 'O'], ['X', 'B', 'O'], ['O', 'B', 'X']].map(order => ({
    clips: [3, 3], voices: order.map((id): [string, number] => [id, { O: 2, B: 1.5, X: 1.2 }[id]!]), starts: { O: 0, B: 3, X: 4.5 }, overflow: 'X',
  })),
  // An opening line that is longer than its clip plays there, too. It gives up only its overrun, or delays B by it.
  ...[5, 5.01, 5.1].map(opening => ({
    clips: [5, 5], voices: [['B', 4.4], ['O', opening]] as Array<[string, number]>, starts: { O: 0, B: 5 }, storyboard: { O: 0, B: opening }, plays: { O: 5 },
    captions: [[0, 4.4]] as Array<[number, number]>, opening: [0, 5] as [number, number],
  })),
  // Played after M, it would leave no time for B. So it returns to its clip, whether or not that lets more of it play.
  ...([[5.01], [5.01, [[0, 4]], [0, 5]], [5.6]] as Array<[number, Array<[number, number]>?, [number, number]?]>).map(([sec, captions, opening]) => ({
    clips: [5, 5, 5], voices: [['M', 5], ['O', sec], ['B', 4]] as Array<[string, number]>, starts: { O: 0, M: 5, B: 10 },
    storyboard: { O: 0, M: sec, B: 5 + sec }, plays: { O: 5 }, ...(captions ? { captions, opening } : {}),
  })),
  { clips: [5, 5, 5], voices: [['M', 5], ['O', 5], ['B', 4]], starts: { O: 0, M: 5, B: 10 }, replacement: [10, 14] },
  // O gives up only what M and B need to end in their clips, or all that runs past its clip if the captions of M are timed.
  { clips: [5, 5, 5], voices: [['M', 4.1], ['O', 6], ['B', 0.8]], starts: { O: 0, M: 5.9, B: 10 }, storyboard: { O: 0, M: 6, B: 10.1 }, plays: { O: 5.9 } },
  { clips: [5, 5, 5], voices: [['M', 4.1], ['O', 6], ['B', 0.8]], starts: { O: 0, M: 5, B: 10 }, storyboard: { O: 0, M: 6, B: 10.1 }, replacement: [10, 10.8], plays: { O: 5 } },
];

for (const { clips, voices, starts, storyboard, plays, captions, opening, other, overflow, replacement, conflict, direct } of cases) {
  const total = clips.reduce((sum, sec) => sum + sec, 0);
  const last = clips.length - 1;
  test(`#940: ZIP export of ${clips.join('s+')}s clips ${conflict ? 'rejects' : 'plays'} ${voices.map(([id, sec]) => `${id} ${sec}s`).join(', ')} ${captions ? `with captions at ${captions.map(cue => cue.join('–')).join(', ')} s${other ? ` and another speaker's at ${other.join('–')} s` : ''}` : replacement ? 'with replacement subtitles' : conflict ? 'before rendering' : 'in full'}`, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'editor-voice-order-'));
    const server = await createServer({
      projectsDir: path.join(root, 'projects'),
      configPath: path.join(root, 'config.json'),
      templatesPath: path.join(root, 'templates.json'),
      enableWatcher: false,
    });
    t.after(async () => {
      await server.close();
      await rm(root, { recursive: true, force: true });
    });
    const { project, canvas } = await server.store.createProject({ name: 'Voiceover Order' });
    const media = async (id: string, x: number, kind: 'audio' | 'video', bytes: Buffer, durationSec: number): Promise<CanvasNode> => {
      const relativePath = `assets/${kind === 'audio' ? 'audio' : 'videos'}/${id}.${kind === 'audio' ? 'wav' : 'mp4'}`;
      await writeFile(path.join(project.rootDir, relativePath), bytes);
      const asset = await server.store.registerExistingAsset(project.id, relativePath, {
        kind, category: kind, name: path.basename(relativePath), durationSec, source: 'uploaded',
        ...(kind === 'audio' ? { role: 'voiceover' as const } : {}),
      });
      return {
        id, type: kind, position: { x, y: kind === 'audio' ? 200 : 0 },
        data: { label: id, nodeType: kind, status: 'completed', outputAssets: [asset], ...(kind === 'audio' ? { audioTrackKind: 'voiceover' } : {}) },
      };
    };

    const inputs: CanvasNode[] = [{
      id: 'script', type: 'script', position: { x: 0, y: 0 },
      data: {
        label: 'Script', nodeType: 'script', status: 'completed',
        scriptShots: [
          ...(starts.O === undefined ? [] : [{ id: 'so', index: 1, title: 'O', scene: 'O', visualPrompt: 'O', durationSec: clips[0], dialogue: 'Caption O', videoNodeId: 'clip-0', audioNodeId: 'O',
            ...(opening ? { lines: [{ startSec: opening[0], endSec: opening[1], text: 'Caption O', speakerName: 'O' }] } : {}) }]),
          ...(starts.M === undefined ? [] : [{ id: 'sm', index: 2, title: 'M', scene: 'M', visualPrompt: 'M', durationSec: clips[1], dialogue: 'Caption M', videoNodeId: 'clip-1', audioNodeId: 'M' }]),
          ...(voices.some(([id]) => id === 'B') ? [{
            id: 'sb', index: last + 1, title: 'B', scene: 'B', visualPrompt: 'B', durationSec: clips[last], dialogue: 'Caption B', videoNodeId: `clip-${last}`, audioNodeId: 'B',
            ...(captions ? {
              lines: [
                ...(other ? [{ startSec: other[0], endSec: other[1], text: 'Caption A', speakerName: 'A' }] : []),
                ...captions.map(([startSec, endSec]) => ({ startSec, endSec, text: 'Caption B', speakerName: 'B' })),
              ],
            } : {}),
          }] : []),
          ...(overflow ? [{ id: 'sx', index: last + 2, title: overflow, scene: overflow, visualPrompt: overflow, durationSec: 1, dialogue: `Caption ${overflow}`, audioNodeId: overflow }] : []),
        ],
      },
    }];
    for (const [i, sec] of clips.entries()) {
      const file = path.join(root, `clip-${i}.mp4`);
      await exec('ffmpeg', ['-f', 'lavfi', '-i', `color=c=blue:s=160x90:d=${sec}:r=24`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]);
      inputs.push(await media(`clip-${i}`, 100 * (i + 1), 'video', await readFile(file), sec));
    }
    for (const [i, [id, sec]] of voices.entries()) inputs.push(await media(id, 100 * (i + 1), 'audio', makeToneWav(HZ[id], sec), sec));
    const original = await server.store.updateCanvas(project.id, canvas.id, {
      nodes: [...inputs, { id: 'editor', type: 'editor', position: { x: 900, y: 0 }, data: { label: 'Editor', nodeType: 'editor', status: 'idle', width: 160, height: 90, aspectRatio: '16:9' } }],
      edges: inputs.map(({ id }) => ({ id: `e-${id}`, source: id, target: 'editor' })),
    });

    const { buffer } = await exportProjectZip(server.store, project.id);
    const { project: target } = await server.store.createProject({ name: 'Imported Voiceover Order' });
    const imported = await importCanvasFromZip(server.store, target.id, buffer);
    const stitchAll = canvasSources(imported.nodes, true, imported.edges);
    const requests = {
      ...(direct ? { direct: { nodeId: 'editor' } } : {}),
      editor: { nodeId: imported.nodes.find(node => node.type === 'editor')!.id },
      storyboard: { clipPaths: stitchAll.sources.map(a => a.relativePath), audioPaths: stitchAll.audioAssets.map(a => a.relativePath) },
    };
    const time = (sec: number) => `00:00:${sec.toFixed(3).padStart(6, '0').replace('.', ',')}`;
    // Both supported formats replace the captions on the canvas.
    const formats = replacement ? [
      { subtitles: [{ startSec: replacement[0], endSec: replacement[1], text: 'Caption B' }] },
      { subtitlesSrt: `1\n${replacement.map(time).join(' --> ')}\nCaption B\n` },
    ] : [{}];
    for (const [route, body] of Object.entries(requests)) for (const subtitles of formats) {
      const [projectId, canvasId] = route === 'direct' ? [project.id, original.id] : [target.id, imported.id];
      const res = await server.app.request(`/api/projects/${projectId}/canvases/${canvasId}/stitch?wait=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ generateSrt: true, resolution: '720p', ...body, ...subtitles }),
      });
      const payload = await res.json() as { asset?: AssetRef };
      if (conflict) {
        assert.equal(res.status, 400, route);
        assert.match(JSON.stringify(payload), /voiceover.*(final clip|remaining video)/i);
        assert.equal(payload.asset, undefined);
        if (route === 'direct') {
          const muted = await server.app.request(`/api/projects/${projectId}/canvases/${canvasId}/stitch?wait=1`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...body, audioPaths: [], resolution: '720p' }),
          });
          assert.equal(muted.status, 200, await muted.text());
        }
        continue;
      }
      assert.equal(res.status, 200, JSON.stringify(payload));
      const output = path.join((await server.store.getProject(projectId))!.rootDir, payload.asset!.relativePath);
      const { stdout: srt } = await exec('ffmpeg', ['-v', 'error', '-i', output, '-map', '0:s:0', '-f', 'srt', '-']);
      const { stdout: pcm } = await exec('ffmpeg', ['-v', 'error', '-i', output, '-vn', '-ar', '8000', '-ac', '1', '-f', 's16le', '-'], { encoding: 'buffer' });

      const shown = total - clips[last];
      for (const [from, to] of replacement ? [replacement] : (captions ?? [[0, clips[last] - 0.15]]).map(cue => cue.map(sec => shown + sec))) {
        assert.match(srt, new RegExp(`${time(from)} --> ${time(to)}\\r?\\nCaption B`), route);
      }
      const expected = route === 'storyboard' ? storyboard ?? starts : starts;
      for (const [id, full] of voices) {
        const sec = plays?.[id] ?? full;
        for (const at of [0.05, sec / 2, sec - 0.15].filter(at => expected[id] + at + 0.1 < total)) {
          const others = Object.keys(expected).filter(other => other !== id && toneAudible(pcm, expected[id] + at, HZ[other]));
          assert.ok(toneAudible(pcm, expected[id] + at, HZ[id]), `${route}: ${id} must be audible ${at.toFixed(2)} s after its start at ${expected[id]} s`);
          assert.deepEqual(others, [], `${route}: no recording may overlap ${id}`);
        }
      }
    }
  });
}

test('#940: dialogue that is cut returns to its own clip before narration fills the time there', () => {
  const [opening, next, first, second]: VoiceoverLine[] = [{ ms: 1010, clipIndex: 0 }, { ms: 1200, clipIndex: 1 }, { ms: 1200 }, { ms: 1500 }];
  const plan = planVoiceovers([next, first, second, opening], [0, 1000, 2000, 3000]);
  assert.deepEqual(plan.slice(0, 3), [[opening, 0, 1000], [next, 1000], [first, 2200]]);
});

test('#940: dialogue is never silent because dialogue of another clip overruns or plays late', () => {
  const orders = <T>(items: T[]): T[][] => items.length < 2 ? [items]
    : items.flatMap((item, i) => orders(items.toSpliced(i, 1)).map(rest => [item, ...rest]));
  for (const clip of [1000, 2000, 5000]) for (const overrun of [0, 10, 40, 60, 100, 400, 600]) for (const manual of [false, true]) {
    const bounds = [0, clip, 2 * clip, 3 * clip];
    const lines = [clip + overrun, clip, clip * 0.8].map((ms, clipIndex): VoiceoverLine => ({ ms, clipIndex, ...(manual ? { cues: [[0, Math.min(ms, clip)]] } : {}) }));
    for (const order of orders(lines)) {
      for (const plan of [planVoiceovers(order, bounds), planReplacedCaptions(order, bounds) ?? []]) {
        for (const [line, start, plays = line.ms] of plan) {
          const label = JSON.stringify({ clip, overrun, manual, order, plan });
          const heard = Math.min(plays, 3 * clip - start);
          assert.ok(heard >= line.ms - Math.max(50, overrun), `dialogue was cut: ${label}`);
          assert.ok(start >= bounds[line.clipIndex!] && start <= bounds[line.clipIndex!] + overrun, `dialogue left its clip: ${label}`);
        }
      }
    }
  }
});

test('#940: an overrun gives up no more than later dialogue needs', () => {
  const bounds = [0, 5000, 10_000, 15_000];
  const starts = (ms: number[], cues: boolean) => planVoiceovers([1, 0, 2].map((clipIndex): VoiceoverLine =>
    ({ ms: ms[clipIndex], clipIndex, ...(cues ? { cues: [[0, Math.min(ms[clipIndex], 5000)]] } : {}) })), bounds)
    .map(([{ clipIndex, ms: whole }, start, plays = whole]) => [clipIndex, start, plays]);
  assert.deepEqual(starts([6000, 4100, 800], false), [[0, 0, 5900], [1, 5900, 4100], [2, 10_000, 800]]);
  assert.deepEqual(starts([6000, 4100, 800], true), [[0, 0, 5000], [1, 5000, 4100], [2, 10_000, 800]]);
  // Cutting 2 s off the first would cost more than the last has, so the captioned one waits.
  assert.deepEqual(starts([7000, 3000, 800], true), [[0, 0, 7000], [1, 7000, 3000], [2, 10_000, 800]]);
});

test('#940: dialogue stays in its clip under replacement subtitles if narration fits elsewhere', () => {
  const [first, second, ...narration]: VoiceoverLine[] = [{ ms: 269, clipIndex: 0 }, { ms: 719, clipIndex: 1 }, { ms: 1143 }, { ms: 495 }, { ms: 1455 }];
  const plan = planReplacedCaptions([first, ...narration, second], [0, 4000, 5000, 6000])!;
  const end = new Map(plan.map(([line, start, plays = line.ms]) => [line, [start, plays]]));
  assert.deepEqual([end.get(first), end.get(second)], [[0, 269], [4000, 719]]);
  for (const line of narration) assert.equal(end.get(line)![1], line.ms);
});

test('#940: recordings that fit around synchronized dialogue are never cut, over generated durations and orders', () => {
  let reordered = 0;
  for (const clips of [[2, 4], [3, 4], [2, 2, 3], [4, 1, 2]]) {
    const bounds = clips.reduce((cuts, sec) => [...cuts, cuts.at(-1)! + sec * 1000], [0]);
    const end = bounds.at(-1)!;
    for (let clipIndex = 0; clipIndex < clips.length; clipIndex++) {
      for (const share of [300, 600, 900]) for (const before of [500, 900, 1500, 2100]) {
        for (const later of [600, 1300, 1900, 2800]) {
          const bound: VoiceoverLine = { ms: Math.max(500, clips[clipIndex] * share), clipIndex };
          const after = bounds[clipIndex] + bound.ms;
          if (2 * before > bounds[clipIndex] || after + later > end) continue;
          const [x, y, z]: VoiceoverLine[] = [{ ms: before }, { ms: before }, { ms: later }];
          for (const order of [[bound, z, y, x], [z, bound, y, x], [z, y, x, bound], [y, z, bound, x], [x, y, bound, z]]) {
            const plan = planVoiceovers(order, bounds);
            const label = JSON.stringify({ clips, order });
            assert.deepEqual(new Set(plan.map(([line]) => line)), new Set(order), label);
            assert.ok(plan.every(([line, start]) => start + line.ms <= end + 50), `a recording was cut: ${label}`);
            const narration = plan.map(([line]) => line).filter(line => line !== bound);
            if (narration.some((line, i) => line !== order.filter(other => other !== bound)[i])) reordered++;
          }
        }
      }
    }
  }
  assert.ok(reordered > 10, `expected the generated range to exercise reordering, got ${reordered}`);
});

test('#940: every recording plays in full if some order allows it with the dialogue within its caption', () => {
  const orders = <T>(items: T[]): T[][] => items.length < 2 ? [items]
    : items.flatMap((item, i) => orders(items.toSpliced(i, 1)).map(rest => [item, ...rest]));
  let possible = 0;
  for (const [clipIndex, bounds] of [[1, [0, 2000, 6000]], [1, [0, 3000, 9000]], [1, [0, 1000, 4000, 6000]], [2, [0, 1000, 3000, 7000]]] as const) {
    const caption = bounds[clipIndex + 1] - 150;
    for (let dialogue = 700; dialogue <= 3100; dialogue += 400) for (let narration = 600; narration <= 6000; narration += 300) {
      for (const extra of [undefined, 500, 1100, 'opening'] as const) {
        const bound: VoiceoverLine = { ms: dialogue, clipIndex };
        // An opening line fills the first clip, so it only stays in sync if it plays first.
        const opening: VoiceoverLine | undefined = extra === 'opening' ? { ms: bounds[1], clipIndex: 0 } : undefined;
        const lines = [...(opening ? [opening] : []), bound, { ms: narration }, ...(typeof extra === 'number' ? [{ ms: extra }] : [])];
        const played = orders(lines).filter(order => !opening || order.indexOf(opening) < order.indexOf(bound));
        const fits = played.some(order => {
          let free = 0;
          return (!opening || order[0] === opening) && order.every(line => {
            const start = line === bound ? Math.max(free, bounds[clipIndex]) : free;
            free = start + line.ms;
            return free <= (line === bound ? caption : bounds.at(-1)!);
          });
        });
        if (!fits) continue;
        possible++;
        for (const order of played) {
          for (const [line, start] of planVoiceovers(order, [...bounds])) {
            const label = JSON.stringify({ bounds, order, line, start });
            assert.ok(start + line.ms <= bounds.at(-1)! + 50, `a recording was cut: ${label}`);
            // Narration that the canvas puts before the dialogue may hold it up for longer.
            if (line === bound && order.find(other => other !== opening) === bound && (!opening || order[0] === opening)) assert.ok(start >= bounds[clipIndex] && start + line.ms <= caption, `dialogue left its caption: ${label}`);
          }
        }
      }
    }
  }
  assert.ok(possible > 100, `expected the generated range to have many such cases, got ${possible}`);
});

test('#940: dialogue is never moved past its manually timed caption', () => {
  let reordered = 0;
  for (const bounds of [[0, 3000, 7000], [0, 2000, 5000, 9000]]) for (const captionMs of [900, 1900, 2600]) {
    for (let dialogue = 700; dialogue <= captionMs; dialogue += 300) for (let narration = 500; narration <= 6000; narration += 250) {
      for (const extra of [500, 1800, 3500]) for (const at of [0, 1, 2]) {
        const bound: VoiceoverLine = { ms: dialogue, clipIndex: 1, cues: [[0, captionMs]] };
        const order = ([{ ms: narration }, { ms: extra }] as VoiceoverLine[]).toSpliced(at, 0, bound);
        // In canvas order, only the narration before it can hold up the dialogue.
        const [first, second] = order;
        const ready = at === 0 ? 0 : at === 1 ? Math.max(500, first.ms)
          : Math.max(Math.max(500, first.ms), bounds[1]) + Math.max(500, second.ms);
        const plan = planVoiceovers(order, bounds);
        const start = plan.find(([line]) => line === bound)![1];
        const latest = Math.max(ready, bounds[1], bounds[1] + captionMs - dialogue);
        assert.ok(start <= latest, JSON.stringify({ bounds, order, plan }));
        if (plan.some(([line], i) => line !== order[i])) reordered++;
      }
    }
  }
  assert.ok(reordered > 100, `expected the generated range to exercise reordering, got ${reordered}`);
});

test('#940: dialogue never matches its manually timed captions less than in canvas order', () => {
  // Speech outside the captions, plus the time by which it starts before the first one.
  const off = ({ ms, cues }: VoiceoverLine, start: number) => {
    const shown = cues!.reduce((sum, [from, to]) => sum + Math.max(0, Math.min(to, start + ms) - Math.max(from, start)), 0);
    return Math.max(0, cues![0][0] - start) + ms - shown;
  };
  let reordered = 0;
  for (const cues of [[[1800, 2800]], [[600, 1100], [1100, 2000]], [[0, 700], [1900, 2900]], [[300, 3500]]] as Array<Array<[number, number]>>) {
    for (const dialogue of [700, 1000, 1900]) for (let narration = 500; narration <= 6500; narration += 150) {
      for (const extra of [500, 1800, 3500]) for (const at of [0, 1, 2]) {
        const bounds = [0, 3000, 7000, 11000];
        const bound: VoiceoverLine = { ms: dialogue, clipIndex: 1, cues };
        const order = ([{ ms: narration }, { ms: extra }] as VoiceoverLine[]).toSpliced(at, 0, bound);
        const startOf = (plan: Array<[VoiceoverLine, number, number?]>) => plan.find(([line]) => line === bound)![1] - bounds[1];
        // Canvas order, with narration in the next free clip.
        let [free, slot] = [0, 0];
        const before = order.map((line): [VoiceoverLine, number] => {
          const start = Math.max(free, line === bound ? bounds[1] : bounds[slot]);
          free = start + line.ms;
          slot = line === bound ? Math.max(slot, 2) : slot + 1;
          return [line, start];
        });
        const plan = planVoiceovers(order, bounds);
        assert.ok(off(bound, startOf(plan)) <= off(bound, startOf(before)), JSON.stringify({ order, before, plan }));
        if (plan.some(([line], i) => line !== order[i])) reordered++;
      }
    }
  }
  assert.ok(reordered > 100, `expected the generated range to exercise reordering, got ${reordered}`);
});

/** Starts in canvas order, with narration in the next free clip. */
function canvasStarts(order: VoiceoverLine[], bounds: number[]): number[] {
  let [free, slot] = [0, 0];
  return order.map(({ ms, clipIndex }) => {
    const start = Math.max(free, bounds.slice(0, -1)[clipIndex ?? slot] ?? 0);
    free = start + Math.max(500, ms);
    slot = clipIndex === undefined ? slot + 1 : Math.max(slot, clipIndex + 1);
    return start;
  });
}

test('#940: dialogue that fits its manually timed caption never moves to that of another speaker', () => {
  let fitting = 0;
  const bounds = [0, 3000, 7000];
  for (const cues of [[[0, 1000], [2000, 3000]], [[1000, 2000], [2000, 3000]], [[0, 1200], [1200, 2200], [2600, 3600]]] as Array<Array<[number, number]>>) {
    for (const dialogue of [500, 700, 1000]) for (let first = 500; first <= 3500; first += 250) for (let second = 500; second <= 3500; second += 250) {
      const bound: VoiceoverLine = { ms: dialogue, clipIndex: 1, cues };
      for (const order of [[{ ms: first }, { ms: second }, bound], [{ ms: first + second }, bound], [{ ms: first }, bound, { ms: second }], [bound, { ms: first }, { ms: second, clipIndex: 0 }]] as VoiceoverLine[][]) {
        const before = canvasStarts(order, bounds)[order.indexOf(bound)] - bounds[1];
        const own = cues.find(([from, to]) => from <= before && before + dialogue <= to);
        if (!own) continue;
        fitting++;
        const start = planVoiceovers(order, bounds).find(([line]) => line === bound)![1] - bounds[1];
        assert.ok(start >= own[0] && start + dialogue <= own[1], JSON.stringify({ order, before, start }));
      }
    }
  }
  assert.ok(fitting > 100, `expected the generated range to have many such cases, got ${fitting}`);
});

test('#940: with replacement subtitles only cut recordings move, and they fill the time before the dialogue', () => {
  let filled = 0;
  for (const bounds of [[0, 2000, 5000], [0, 3000, 5000], [0, 1000, 4000, 6000]]) {
    const end = bounds.at(-1)!;
    for (let clipIndex = 1; clipIndex < bounds.length - 1; clipIndex++) for (const dialogue of [600, 1000, 1900]) {
      for (let narration = 500; narration <= 3000; narration += 100) for (const extra of [0, 700, 1500]) {
        const bound: VoiceoverLine = { ms: dialogue, clipIndex };
        const order: VoiceoverLine[] = [bound, ...(extra ? [{ ms: extra }] : []), { ms: narration }];
        const starts = canvasStarts(order, bounds);
        const plan = planReplacedCaptions(order, bounds);
        const cut = order.filter((line, i) => starts[i] + line.ms > end);
        const label = JSON.stringify({ bounds, order, starts, plan });
        if (!cut.length) {
          assert.equal(plan, undefined, label);
          continue;
        }
        const planned = new Map(order.map((line, i) => [line, plan?.find(([placed]) => placed === line)![1] ?? starts[i]]));
        if (starts[0] + dialogue <= end) assert.equal(planned.get(bound), starts[0], label);
        for (const [line, start, plays = line.ms] of plan ?? []) {
          const next = plan!.map(([, at]) => at).filter(at => at > start).sort((a, b) => a - b)[0] ?? end;
          assert.ok(next === end || start + plays <= next, `recordings overlap: ${label}`);
        }
        if (cut.length > 1 || cut[0] === bound || cut[0].ms > bounds[clipIndex]) continue;
        filled++;
        assert.ok(planned.get(cut[0])! + cut[0].ms <= bounds[clipIndex], label);
        for (const [i, line] of order.entries()) if (line !== cut[0]) assert.equal(planned.get(line), starts[i], label);
      }
    }
  }
  assert.ok(filled > 100, `expected the generated range to have many such cases, got ${filled}`);
});

test('#940: planning hundreds of recordings does not search every order', () => {
  const bounds = Array.from({ length: 41 }, (_, i) => i * 3000);
  for (const count of [100, 200, 400]) {
    let reads = 0;
    const line = (ms: number, clipIndex?: number): VoiceoverLine => ({ get ms() { reads++; return ms; }, clipIndex });
    const lines = [line(1900, 1), line(1900, 20), ...Array.from({ length: count }, (_, i) => line(700 + (i * 7919) % 2600))];
    assert.equal(planVoiceovers(lines, bounds).length, lines.length);
    assert.ok(reads < 5_000_000, `${count} recordings took ${reads} steps`);
  }
});

test('#940: narration keeps the canvas order if every recording can be heard that way', () => {
  const [z, y, x]: VoiceoverLine[] = [{ ms: 2800 }, { ms: 600 }, { ms: 600 }];
  const bound: VoiceoverLine = { ms: 1200, clipIndex: 1 };
  assert.deepEqual(planVoiceovers([z, bound, y, x], [0, 2000, 6000]), [[z, 0], [bound, 2800], [y, 4000], [x, 4600]]);
});

test('#940: a recording is never dropped to cut less of the others', () => {
  const [s1, s2, s3] = [300, 4000, 700].map(ms => ({ ms, clipIndex: undefined }));
  const bound = { ms: 1600, clipIndex: 1 };
  const plan = planVoiceovers([s1, s2, bound, s3], [0, 2000, 6000]);
  for (const [line, start] of plan) assert.ok(6000 - start >= line.ms * 0.4, `${line.ms} ms recording starts at ${start}`);
});

test('#940: a cancelled export stops probing the remaining clips and recordings', { skip: process.platform === 'win32' }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'editor-voice-cancel-'));
  const { ffprobe } = await resolveMediaBinaries();
  const log = path.join(root, 'probes.log');
  const wrapper = path.join(root, 'ffprobe');
  await writeFile(wrapper, `#!/bin/sh\necho probe >> "${log}"\nexec "${ffprobe}" "$@"\n`);
  await chmod(wrapper, 0o755);
  const env = t.mock.property(process, 'env');
  env.env = { ...env.env, FFPROBE_PATH: wrapper };
  t.after(() => rm(root, { recursive: true, force: true }));
  const probes = async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean).length;

  const picture = path.join(root, 'still.png');
  await writeFile(picture, makeValidPng(160, 90));
  const clip = path.join(root, 'clip.mp4');
  await exec('ffmpeg', ['-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=1:r=24', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip]);
  const voice = path.join(root, 'voice.wav');
  await writeFile(voice, makeToneWav(400, 0.5));
  const voiceover = { path: voice, role: 'voiceover' as const };
  const tracks = [{ ...voiceover, clipIndex: 1 }, voiceover, voiceover];
  const videos = Array.from({ length: 12 }, () => ({ path: clip }));

  for (const [name, run] of Object.entries({
    'planning clips': (signal: AbortSignal) => orderIndexedVoiceovers(tracks, videos, signal),
    'planning recordings': (signal: AbortSignal) => orderIndexedVoiceovers(tracks, [{ path: picture }, { path: picture }], signal),
    'aligning clips': (signal: AbortSignal) => alignSequentialAudioTracks(videos, tracks, signal),
    'aligning recordings': (signal: AbortSignal) => alignSequentialAudioTracks([{ path: picture }], tracks, signal),
  })) {
    await writeFile(log, '');
    const controller = new AbortController();
    const cancelled = assert.rejects(run(controller.signal), { name: 'AbortError' }, name);
    while (!await probes()) await new Promise(resolve => setTimeout(resolve, 2));
    controller.abort();
    await cancelled;
    assert.ok(await probes() <= 2, `${name}: ${await probes()} probes started`);
  }
});
