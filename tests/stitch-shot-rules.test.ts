import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { canvasSources, matchStitchAssets, resolveStitchShots, scheduleVoices, stitchSources } from '../shared/stitch-sources.ts';
import type { AssetRef, CanvasDocument } from '../shared/types.ts';
import { alignSequentialAudioTracks, ffmpegMedia, type StitchAudioInput } from '../server/media/ffmpeg.ts';
import { cloneCanvasGraph } from '../server/projects/clone-canvas-graph.ts';
import { exportProjectZip, importCanvasFromZip } from '../server/projects/archive.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { createServer } from './fixtures/server.ts';
import { makeValidPng, makeValidWav, VALID_MP4_BUFFER } from './fixtures/media.ts';
import { stitchCase, stitchCases } from './helpers/stitch-cases.ts';

const exec = promisify(execFile);
const tones = 'ABCXY';

async function fixture(t: TestContext, render = false, longVoice = 0) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stitch-rules-'));
  const server = await createServer({ projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'),
    templatesPath: path.join(root, 'templates.json'), enableWatcher: false });
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
  const { project, canvas } = await server.store.createProject({ name: 'Stitch' });
  const media: Record<string, AssetRef> = {};
  const file = path.join(root, 'clip.mp4');
  if (render) await exec('ffmpeg', ['-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=1:r=24',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]);
  const video = render ? await readFile(file) : VALID_MP4_BUFFER;
  const image = makeValidPng(640, 360);
  for (const key of tones + '1234ab') {
    const kind = tones.includes(key) ? 'audio' : /\d/.test(key) ? 'video' : 'image';
    const name = key + { audio: '.wav', video: '.mp4', image: '.png' }[kind];
    const relativePath = 'assets/' + { audio: 'audio', video: 'videos', image: 'images' }[kind] + '/' + name;
    const buffer = kind === 'audio' ? tone(key, key === 'X' && longVoice || 0.32) : kind === 'image' ? image : video;
    await writeFile(path.join(project.rootDir, relativePath), buffer);
    media[key] = { id: key, kind, relativePath, name, createdAt: '', durationSec: kind === 'audio' ? 0.32 : 1 };
  }
  return { server, project, canvas, media, video, image };
}

function tone(key: string, seconds = 0.32) {
  const wav = makeValidWav(seconds);
  const hz = 400 + 200 * tones.indexOf(key);
  for (let i = 0; i < (wav.length - 44) / 2; i++) wav.writeInt16LE(Math.round(4096 * Math.sin(i * hz * Math.PI / 4000)), 44 + 2 * i);
  return wav;
}

test('shot assignments across canvas, storyboard, export dialog and connected editor', async t => {
  const { server, project, canvas, media } = await fixture(t);
  // Inspect editor ownership before the sequential audio clock runs.
  t.mock.method(ffmpegMedia, 'alignSequentialAudioTracks', async (_clips: unknown, tracks: StitchAudioInput[]) => tracks);
  for (const row of stitchCases) {
    const source = stitchCase(row, canvas, media);
    const copy = { ...source.doc, ...cloneCanvasGraph(source.doc) };
    // Reused canvases, and copies of those copies, must export exactly like their source.
    for (const doc of [source.doc, copy, { ...copy, ...cloneCanvasGraph(copy) }]) {
      const body = { ...source.body, nodeId: source.body.nodeId && doc.nodes.find(n => n.data.label === source.body.nodeId)!.id };
      const plan = stitchSources(doc, body);
      assert.equal(plan.blocked, false, row.id);
      let captions: Array<string | undefined>;
      let tracks: StitchAudioInput[];
      if (body.nodeId) {
        const resolved = await server.executor.resolveEditorStitchInputs(project, doc, body.nodeId);
        captions = resolved.shots.map(s => s.dialogue);
        tracks = body.audioPaths?.length === 0 ? [] : resolved.audioTracks;
      } else {
        assert.ok(plan.scope === 'canvas' || plan.scope === 'explicit');
        const result = resolveStitchShots(doc.nodes, plan.paths, doc.edges);
        captions = body.generateSrt ? result.shots.map(s => s.dialogue) : [];
        const sources = body.audioPaths
          ? matchStitchAssets(doc.nodes, body.audioPaths, 'audio', result.omittedAudio)
          : doc.nodes.filter(n => n.type === 'audio')
            .flatMap(node => (node.data.outputAssets ?? []).map(asset => ({ node, asset, path: asset.relativePath })));
        tracks = sources.flatMap(entry => {
          const { omitted, clipIndex } = result.audioTrack(entry.node, entry.asset);
          return omitted && !body.audioPaths ? [] : [{ path: entry.path, clipIndex }];
        });
      }
      assert.equal([...row.clips].map((_, i) => captions[i] || '-').join('/'), row.sub, row.id + ' captions');
      // A1 means file A at cut 1, A alone means an unindexed track. Sequential overflow,
      // music and sound effects need an explicit assignment distinct from the audible result.
      const expected = row.tracks?.split(' ') ?? row.voice.split('/').flatMap((v, i) => v === '-' ? [] : [v + (i + 1)]);
      const actual = tracks.map(track => path.parse(track.path).name +
        (track.clipIndex === undefined ? '' : String(track.clipIndex + 1)));
      assert.deepEqual(actual.sort(), expected.sort(), row.id + ' audio');
    }
  }
});

test('unselected narration does not suppress music and effects on the same node', async t => {
  const { canvas, media } = await fixture(t);
  const row = stitchCases.find(r => r.id === 'G1')!;
  const { doc } = stitchCase(row, canvas, media);
  const source = doc.nodes.find(n => n.id === 'aA')!;
  const music = { ...media.X, role: 'bgm' } as const;
  const effect = { ...media.Y, role: 'sfx' } as const;
  source.data.outputAssets = [media.A, music, effect];
  const plan = canvasSources(doc.nodes, true, doc.edges);
  assert.deepEqual(plan.audioAssets, [music, effect, media.B]);
});

async function renderCase(server: Awaited<ReturnType<typeof createServer>>, doc: CanvasDocument,
  body: object, root: string, clips: string) {
  await server.store.updateCanvas(doc.projectId, doc.id, { nodes: doc.nodes, edges: doc.edges });
  const res = await server.app.request('/api/projects/' + doc.projectId + '/canvases/' + doc.id + '/stitch?wait=1', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, resolution: '720p' }),
  });
  const result = await res.json() as { asset: AssetRef };
  assert.equal(res.status, 200, JSON.stringify(result));
  const file = path.join(root, result.asset.relativePath);
  const { stdout: srt } = await exec('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:s:0', '-f', 'srt', '-']);
  const { stdout: pcm } = await exec('ffmpeg', ['-v', 'error', '-i', file, '-vn', '-ar', '8000',
    '-ac', '1', '-f', 's16le', '-'], { encoding: 'buffer' });
  const cues = new Map([...srt.matchAll(/00:00:(\d+),\d+ --> [^\n]+\n([^\r\n]+)/g)].map(m => [Number(m[1]), m[2]]));
  const sub: string[] = [], voice: string[] = [];
  let start = 0;
  for (const clip of clips) {
    sub.push(cues.get(start) ?? '-');
    const atCut = audible(pcm, start);
    const later = audible(pcm, start + 0.5);
    voice.push((atCut + (later ? '~' + later : '')) || '-');
    start += /[ab]/.test(clip) ? 3 : 1;
  }
  return { sub: sub.join('/'), voice: voice.join('/') };
}

// Measure the known synthetic tones over 100 ms, away from the cut and AAC padding.
function audible(pcm: Buffer, start: number) {
  return [...tones].filter((_, index) => {
    const hz = 400 + 200 * index;
    let real = 0, imaginary = 0;
    for (let i = 0; i < 800; i++) {
      const sample = pcm.readInt16LE((start * 8000 + 640 + i) * 2);
      real += sample * Math.cos(i * hz * Math.PI / 4000);
      imaginary += sample * Math.sin(i * hz * Math.PI / 4000);
    }
    return Math.hypot(real, imaginary) / 400 > 100;
  }).join('+');
}

test('rendered voiceovers follow cuts without moving background tracks or explicit standalone files', async t => {
  const { server, canvas, project, media } = await fixture(t, true);
  for (const id of ['B5', 'D10', 'G4', 'P7', 'M-02', 'M-05a', 'M-06a', 'M-08a', 'M-08b', 'M-12', 'E12', 'E17']) {
    const row = stitchCases.find(r => r.id === id)!;
    const { doc, body } = stitchCase(row, canvas, media);
    const actual = await renderCase(server, doc, body, project.rootDir, row.clips);
    assert.deepEqual(actual, { sub: row.sub, voice: row.voice }, id);
  }
});

test('a saved template keeps captions and the second voice at its cut on a new canvas', async t => {
  const { server, canvas, project, media } = await fixture(t, true);
  const row = stitchCases.find(r => r.id === 'E3')!;
  const { doc, body } = stitchCase(row, canvas, media);
  const saved = await server.templateStore.saveTemplate({ name: 'Two cuts', nodes: doc.nodes, edges: doc.edges });
  const copy = await server.templateStore.instantiateCanvas(server.store, project.id, saved.id);
  const nodeId = copy.canvas.nodes.find(n => n.type === 'editor')!.id;
  const actual = await renderCase(server, copy.canvas, { ...body, nodeId }, project.rootDir, row.clips);
  assert.deepEqual(actual, { sub: 'A/B', voice: '-/B' });
});

test('shared and template bundles keep shot links, captions and voices in another project', async t => {
  const { server, project, canvas, media } = await fixture(t, true);
  const { store, templateStore } = server;
  const row = stitchCases.find(r => r.id === 'E3')!;
  const { doc, body } = stitchCase({ ...row, shots: 'A1 B2 C!' }, canvas, media);
  await store.updateCanvas(project.id, canvas.id, { nodes: doc.nodes, edges: doc.edges });
  const { buffer } = await exportProjectZip(store, project.id);
  const original = Buffer.from(buffer);
  // Only the remote catalog and download are stubbed. Both paths parse the real archive.
  t.mock.method(templateStore, 'getTemplate', async () => ({ id: 'episode', bundleSha256: 'a'.repeat(64) }));
  t.mock.method(templateStore.prismCatalog, 'downloadVerifiedBundle', async () => buffer);

  for (const kind of ['shared canvas', 'bundle template']) {
    const target = (await store.createProject({ name: kind })).project;
    const copy = kind === 'shared canvas'
      ? await importCanvasFromZip(store, target.id, buffer)
      : (await templateStore.instantiateCanvas(store, target.id, 'episode')).canvas;
    const byLabel = new Map(copy.nodes.map(n => [n.data.label, n.id]));
    const shots = copy.nodes.find(n => n.type === 'script')!.data.scriptShots!;
    for (const [index, key] of ['A', 'B'].entries()) {
      assert.equal(shots[index].imageNodeId, byLabel.get('p' + key), kind);
      assert.equal(shots[index].videoNodeId, byLabel.get('v' + (index + 1)), kind);
      assert.equal(shots[index].audioNodeId, byLabel.get('a' + key), kind);
    }
    assert.equal(shots[2].visualBindingDetached, true, kind);
    assert.equal(shots[2].audioNodeId, byLabel.get('aC'), kind);
    assert.ok(resolveStitchShots(copy.nodes, body.clipPaths!, copy.edges).omittedAudio.has(shots[2].audioNodeId!), kind);
    const actual = await renderCase(server, copy, { ...body, nodeId: byLabel.get('edit') }, target.rootDir, row.clips);
    assert.deepEqual(actual, { sub: 'A/B', voice: '-/B' }, kind);
    assert.deepEqual(buffer, original);
  }
});

test('voices keep their connection order, and only those that would not play move', () => {
  const cuts = [0, 1, 2, 3];
  const plan = (voices: Array<{ durationSec: number; clipIndex?: number; scripted?: boolean }>, ends = 4) => {
    const starts = scheduleVoices(voices, cuts.slice(0, ends), ends);
    return voices.map(voice => Number(starts.get(voice)!.toFixed(3)));
  };
  const short = { durationSec: 0.3 };
  assert.deepEqual(plan([{ ...short }, { ...short }, { ...short }]), [0, 1, 2]);
  assert.deepEqual(plan([{ durationSec: 1.5 }, { ...short }]), [0, 1.5]);
  // Tied voices swap places to follow the cuts. A voice that would not play takes a gap, but overflow dialogue comes last.
  const swappedPair = [{ ...short, clipIndex: 1 }, { ...short, clipIndex: 0 }];
  assert.deepEqual(plan([...swappedPair, { ...short }], 2), [1, 0, 0.3]);
  assert.deepEqual(plan([...swappedPair, { ...short, scripted: true }], 2), [1, 0, 1.3]);
  // Opening narration that fits stays first.
  assert.deepEqual(plan([{ durationSec: 0.84 }, { ...short, clipIndex: 2 }, { ...short, clipIndex: 1 }]), [0, 2, 1]);
  assert.deepEqual(plan([{ ...short }, { ...short, clipIndex: 2 }, { ...short }, { ...short, clipIndex: 1 }]), [0, 2, 3, 1]);
  // Correctly ordered voices stay put when only padding runs over, or when a plan would lose more.
  const padded = { durationSec: 1.019 };
  assert.deepEqual(plan([{ ...padded }, { ...padded, clipIndex: 1 }, { ...padded, clipIndex: 2 }], 3), [0, 1.019, 2.038]);
  assert.deepEqual(plan([{ durationSec: 1.2 }, { ...padded, clipIndex: 1 }, { ...padded, clipIndex: 2 }], 3), [0, 1.2, 2.219]);
  assert.deepEqual(plan([{ durationSec: 0.504 }, { durationSec: 0.504, clipIndex: 1 }, { durationSec: 0.65, clipIndex: 3 }, { durationSec: 0.504 }]), [0, 1, 3, 3.65]);
  assert.deepEqual(plan([{ durationSec: 0.5 }, { durationSec: 0.8, clipIndex: 1 }, { durationSec: 0.84, clipIndex: 3 }, { durationSec: 1.5 }]), [0, 1, 3, 3.84]);
  assert.deepEqual(plan([{ durationSec: 0.24, clipIndex: 0 }, { durationSec: 0.32 }, { durationSec: 1.09 }], 3), [0, 1, 2]);
  const narration = [{ durationSec: 0.24, clipIndex: 0 }, { durationSec: 0.32 }, { durationSec: 0.32 }, { durationSec: 1.01 }];
  assert.deepEqual(plan([...narration, { ...short }]), [0, 1, 2, 3, 0.24]);
  // Encoder padding does not count as a conflict, and only the opening voice that conflicts moves.
  const swappedLines = [{ ...short, clipIndex: 2 }, { ...short, clipIndex: 1 }];
  assert.deepEqual(plan([{ durationSec: 1.019 }, ...swappedLines]), [0, 2, 1.019]);
  assert.deepEqual(plan([{ durationSec: 0.8 }, { durationSec: 0.8 }, ...swappedLines]), [0, 3, 2, 1]);
  // A closing voice that runs slightly over leaves the others in place, also when dialogue swaps.
  const nine = [0, 1, 2, 3, 4, 5, 6, 7, 8];
  const movie = [...Array.from({ length: 6 }, () => ({ ...short })), { ...short, clipIndex: 7 }, { ...short, clipIndex: 6 }, { durationSec: 1.02 }];
  const placed = scheduleVoices(movie, nine, 9);
  assert.deepEqual(movie.map(voice => placed.get(voice)), [0, 1, 2, 3, 4, 5, 7, 6, 8]);
  // Dialogue waits for opening narration that has no other place, instead of cutting it off.
  for (const durationSec of [1.1, 1.12]) {
    assert.deepEqual(plan([{ durationSec }, { ...short, clipIndex: 2 }, { ...short, clipIndex: 1 }], 3), [0, 2, durationSec]);
  }
  // A voice between two swapped ones cannot take the later one's cut.
  assert.deepEqual(plan([{ ...short, clipIndex: 1 }, { ...short }, { ...short, clipIndex: 0 }]), [1, 2, 0]);
  // Only a voice that would not play at all takes a gap. The others stay put.
  assert.deepEqual(plan([{ ...short, clipIndex: 3 }, { ...short }, { ...short }]), [3, 3.5, 0]);
  assert.deepEqual(plan([{ ...short, clipIndex: 3 }, { ...short }, { durationSec: 1.4 }]), [3, 3.5, 0]);
  assert.deepEqual(plan([{ ...short, clipIndex: 1 }, { ...short }, { durationSec: 2.5 }]), [1, 2, 3]);
  // Scripted overflow never moves ahead of earlier dialogue, even when it is cut short.
  const lines = [{ durationSec: 0.1, clipIndex: 0 }, { ...short, clipIndex: 1 }];
  assert.deepEqual(plan([...lines, { durationSec: 0.8 }], 2), [0, 1, 1.5]);
  assert.deepEqual(plan([...lines, { durationSec: 0.8 }, { durationSec: 0.8 }], 2), [0, 1, 1.5, 0.1]);
  assert.deepEqual(plan([...lines, { durationSec: 0.8, scripted: true }], 2), [0, 1, 1.5]);
  // A tied voice never leaves its cut to save a standalone recording.
  assert.deepEqual(plan([{ ...short, clipIndex: 1 }, { durationSec: 2.15 }], 3), [1, 2]);
  assert.deepEqual(plan([{ ...short, clipIndex: 1 }, { durationSec: 2.8 }], 3), [1, 2]);
  assert.deepEqual(plan([{ ...short, clipIndex: 1 }, { durationSec: 3.2 }, { ...short, clipIndex: 0 }], 3), [1, 2, 0]);
});

test('surplus sound effects follow connection order when tied voices are reordered', async () => {
  const clips = [{ path: 'a.mp4', durationSec: 2.95 }, { path: 'b.mp4', durationSec: 3 }];
  const tracks = await alignSequentialAudioTracks(clips, [
    { path: 'missing-b.wav', role: 'voiceover', clipIndex: 1 },
    ...['1', '2', '3'].map(name => ({ path: name + '.wav', role: 'sfx' as const })),
    { path: 'missing-a.wav', role: 'voiceover', clipIndex: 0 },
  ]);
  // Unreadable voices count as three seconds, so the third effect waits for the first connected voice.
  assert.deepEqual(tracks.map(track => track.startSec), [3, 0, 2.95, 5.95, 0]);
});

test('rendered template and ZIP copies keep captions and voices after shots are removed or reordered', async t => {
  // The standalone voice X runs past the picture in E22, E25, E31 and E37, but B keeps its cut. In E32 to E34 it is overflow dialogue.
  for (const id of ['D2', 'D3', 'M-08a', 'M-08b', 'E15', 'E16', 'E18', 'E19', 'E20', 'E21', 'E22', 'E23', 'E24', 'E25', 'E26', 'E27',
    'E28', 'E29', 'E31', 'E32', 'E33', 'E34', 'E37',
    'E38', 'E39', 'E40', 'E41', 'E42']) {
    const { server, project, canvas, media } = await fixture(t, true, { E22: 1.5, E25: 2.4, E31: 3.2, E32: 0.6, E33: 0.6, E34: 1.1, E37: 2.72, E38: 0.84, E39: 0.56, E40: 1.02, E41: 1.02, E42: 1.5 }[id]);
    const { store, templateStore } = server;
    const row = stitchCases.find(r => r.id === id)!;
    const { doc, body } = stitchCase(row, canvas, media);
    await store.updateCanvas(project.id, canvas.id, { nodes: doc.nodes, edges: doc.edges });
    const { buffer } = await exportProjectZip(store, project.id);
    const saved = await templateStore.saveTemplate({ name: id, nodes: doc.nodes, edges: doc.edges });
    const imported = (await store.createProject({ name: id })).project;
    for (const [target, copy] of [
      [project, (await templateStore.instantiateCanvas(store, project.id, saved.id)).canvas],
      [imported, await importCanvasFromZip(store, imported.id, buffer)],
    ] as const) {
      const nodeId = copy.nodes.find(n => n.type === 'editor')?.id;
      const actual = await renderCase(server, copy, { ...body, nodeId, generateSrt: true }, target.rootDir, row.clips);
      assert.deepEqual(actual, { sub: row.sub, voice: row.voice }, id + (target === imported ? ' ZIP' : ' template'));
    }
  }
});

test('a reused script that lost every visual never captions replacement clips', async t => {
  const { server, project, canvas, media } = await fixture(t);
  const { store, templateStore, executor } = server;
  const row = stitchCases.find(r => r.id === 'E17')!;
  const { doc } = stitchCase({ ...row, shots: 'Az Bz' }, canvas, media);
  await store.updateCanvas(project.id, canvas.id, { nodes: doc.nodes, edges: doc.edges });
  const { buffer } = await exportProjectZip(store, project.id);
  const reuse = async (graph: Pick<CanvasDocument, 'nodes' | 'edges'>) => {
    const saved = await templateStore.saveTemplate({ name: 'Copy', nodes: graph.nodes, edges: graph.edges });
    return (await templateStore.instantiateCanvas(store, project.id, saved.id)).canvas;
  };
  const captions = async (copy: CanvasDocument) => {
    const owner = await store.getProject(copy.projectId);
    const { shots } = await executor.resolveEditorStitchInputs(owner, copy, copy.nodes.find(n => n.type === 'editor')!.id);
    return shots.map(shot => shot.dialogue);
  };
  const copy = await reuse(doc);
  for (const each of [copy, await reuse(copy), await importCanvasFromZip(store, project.id, buffer)]) {
    assert.deepEqual(await captions(each), []);
    assert.equal(each.edges.length, doc.edges.length);
  }
});

test('a template project remaps surviving shot links without reassigning a removed panel by position', async t => {
  const { server, canvas, media } = await fixture(t);
  const { doc } = stitchCase({
    id: 'partial', shots: 'Ad Bz C-', voices: 'A', clips: '', sub: '', voice: '',
  }, canvas, media);
  const saved = await server.templateStore.saveTemplate({ name: 'Panels', nodes: doc.nodes, edges: doc.edges });
  const copy = await server.templateStore.instantiateProject(server.store, saved.id);
  const nodes = copy.canvas.nodes;
  const [first, missing, unbound] = nodes.find(n => n.type === 'script')!.data.scriptShots!;
  assert.equal(first.imageNodeId, nodes.find(n => n.type === 'image')!.id);
  assert.equal(first.audioNodeId, nodes.find(n => n.type === 'audio')!.id);
  assert.equal(first.videoNodeId, 'deletedA');
  assert.equal(first.visualBindingDetached, undefined);
  // Missing nodes keep their IDs, so the shot is still known to have lost its visuals.
  assert.deepEqual([missing.imageNodeId, missing.videoNodeId, missing.visualBindingDetached], ['pB', 'deletedB', undefined]);
  assert.equal(unbound.visualBindingDetached, undefined);
  assert.deepEqual(copy.template.nodes.find(n => n.type === 'script')!.data.scriptShots,
    doc.nodes.find(n => n.type === 'script')!.data.scriptShots);
});

test('comic template keeps positional captions and independent narration after offline generation', async t => {
  const { server, video, image } = await fixture(t, true);
  const { project, canvas } = await server.templateStore.instantiateProject(server.store, 'tpl-comic-changan-16x9');
  const shots = [...'ABC'].map((dialogue, i) => ({ index: i + 1, dialogue, title: dialogue,
    scene: 'Sky', visualPrompt: 'blue sky', motionPrompt: 'clouds', durationSec: 1 }));
  const executor = new WorkflowExecutor(server.store, {
    async generateText() { return { model: 'script', text: JSON.stringify({ shots }) }; },
    async generateImage() { return { model: 'image', outputs: [{ buffer: image, mimeType: 'image/png' }] }; },
    async generateVideo() { return { model: 'video', outputs: [{ buffer: video, mimeType: 'video/mp4' }] }; },
    async generateAudio() { return { model: 'audio', outputs: [{ buffer: tone('Y'), mimeType: 'audio/wav' }] }; },
  });
  for (const kind of ['script', 'image', 'video', 'audio']) {
    for (const node of canvas.nodes.filter(n => n.type === kind)) await executor.runNode(project.id, canvas.id, node.id);
  }
  const doc = await server.store.getCanvas(project.id, canvas.id);
  const generated = doc.nodes.find(n => n.type === 'script')!.data.scriptShots!;
  assert.equal(generated.length, 3);
  assert.ok(generated.every(s => !s.videoNodeId && !s.imageNodeId && !s.audioNodeId));
  const plan = canvasSources(doc.nodes, true, doc.edges);
  const body = { generateSrt: true, clipPaths: plan.sources.map(a => a.relativePath),
    audioPaths: plan.audioAssets.map(a => a.relativePath) };
  assert.deepEqual(await renderCase(server, doc, body, project.rootDir, '12'), { sub: 'A/B', voice: 'Y/-' });
});

test('boardroom template reuses the opening frame and syncs captions and narration after import', async t => {
  const { server, image, video } = await fixture(t, true);
  const { project, canvas } = await server.templateStore.instantiateProject(server.store, 'tpl-deciding-vote-9x16');
  const script = canvas.nodes.find(n => n.type === 'script')!;
  const lines = script.data.scriptShots!.map(shot => shot.dialogue);
  assert.equal(lines.length, 3);
  assert.ok(lines.every(line => line?.trim()));
  assert.equal(new Set(lines).size, 3);
  const refs: string[][] = [];
  const frames: string[] = [];
  const executor = new WorkflowExecutor(server.store, {
    async generateText() { throw new Error('Manual shots should not require a text model'); },
    async generateImage(input) {
      refs.push(input.imagePaths ?? []);
      return { model: 'image', outputs: [{ buffer: image, mimeType: 'image/png' }] };
    },
    async generateVideo(input) {
      assert.equal(input.aspectRatio, '9:16');
      assert.equal(input.durationSec, 5);
      assert.ok(input.firstFramePath);
      frames.push(input.firstFramePath);
      return { model: 'video', outputs: [{ buffer: video, mimeType: 'video/mp4' }] };
    },
    async generateAudio(input) {
      const index = lines.indexOf(input.text);
      assert.ok(index >= 0);
      return { model: 'audio', outputs: [{ buffer: tone(tones[index]), mimeType: 'audio/wav' }] };
    },
  });
  for (const kind of ['script', 'image', 'video', 'audio']) {
    for (const node of canvas.nodes.filter(n => n.type === kind)) await executor.runNode(project.id, canvas.id, node.id);
  }
  const doc = await server.store.getCanvas(project.id, canvas.id);
  const images = doc.nodes.filter(n => n.type === 'image').map(n => path.join(project.rootDir, n.data.outputAssets![0].relativePath));
  assert.deepEqual(refs, [[], [images[0]], [images[0]]]);
  assert.deepEqual(frames, images);
  const editor = doc.nodes.find(n => n.type === 'editor')!;
  assert.equal(editor.data.aspectRatio, '9:16');
  const cut = await renderCase(server, doc, { nodeId: editor.id, generateSrt: true }, project.rootDir, '123');
  assert.deepEqual(cut, { sub: lines.join('/'), voice: 'A/B/C' });
});
