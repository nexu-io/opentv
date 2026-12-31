import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { ProjectStore } from '../server/projects/store.ts';
import { resolveMediaBinaries, videoEncoderArgs } from '../server/media/ffmpeg.ts';
import {
  applyShotContinuity,
  directorSeams,
  parseShotContinuityFields,
  seamTransition,
} from '../server/workflows/shot-continuity.ts';
import { WorkflowExecutor as Executor, type ProviderGatewayLike } from '../server/workflows/executor.ts';
import type { ScriptShot } from '../shared/types.ts';

const exec = promisify(execFile);

function shot(index: number, extra: Partial<ScriptShot> = {}): ScriptShot {
  return {
    id: `shot-${index}`,
    index,
    title: `镜头${index}`,
    scene: '村口',
    visualPrompt: `Scene ${index} keyframe`,
    motionPrompt: `Move ${index}`,
    durationSec: 5,
    ...extra,
  };
}

describe('director shot continuity', () => {
  it('parses bounded continuity fields and drops malformed cues', () => {
    const parsed = parseShotContinuityFields({
      scene_id: '  village-gate ',
      handoff: 'continue',
      cut_to_next: {
        kind: 'action',
        leadOut: '  The old man  holds out the brush. ',
        nextFrame: 'Ma Liang grips the brush.',
        match: 'Brush centre frame.',
      },
    });
    assert.equal(parsed.sceneId, 'village-gate');
    assert.equal(parsed.handoff, 'continue');
    assert.deepEqual(parsed.cutToNext, {
      kind: 'action',
      leadOut: 'The old man holds out the brush.',
      nextFrame: 'Ma Liang grips the brush.',
      match: 'Brush centre frame.',
    });
    assert.deepEqual(parseShotContinuityFields({ handoff: 'jump', cutToNext: { kind: 'action', leadOut: 'x' } }), {});
    assert.deepEqual(parseShotContinuityFields({ cutToNext: { ...parsed.cutToNext, nextFrame: '   ' } }), {});
    assert.deepEqual(parseShotContinuityFields({ sceneId: 'x'.repeat(200) }).sceneId?.length, 80);
  });

  it('connects only adjacent shots in one scene with a shared cast', () => {
    const shots = [
      shot(1, { sceneId: 'gate', scene: '村口', characters: ['马良', '老人'], handoff: 'reset' }),
      shot(2, { sceneId: 'gate', scene: '村口', characters: ['马良'], handoff: 'continue' }),
      shot(3, { sceneId: 'gate', scene: '村口', characters: ['县官'], handoff: 'reverse' }),
      shot(4, { sceneId: 'court', scene: '大堂', characters: ['马良'], handoff: 'continue' }),
      shot(5, { scene: '大堂', characters: ['马良'] }),
      shot(6, { scene: '大堂', characters: ['马良'], handoff: 'reset' }),
    ];
    const seams = directorSeams(shots);
    // 1→2 continues (shared cast). 2→3 breaks (unrelated cast). 3→4 breaks by sceneId.
    // 4→5 breaks because only one side declares a sceneId. 5→6 resets and never connects.
    assert.deepEqual(seams, [{ left: 0, right: 1, handoff: 'continue' }]);
  });

  it('falls back to the scene text when neither shot declares a sceneId', () => {
    const shots = [
      shot(1, { scene: '县衙 大堂', characters: ['马良', '县官'] }),
      shot(2, { scene: '县衙 大堂', characters: ['马良'], handoff: 'continue' }),
      shot(3, { scene: '海边', characters: ['马良'], handoff: 'continue' }),
    ];
    assert.deepEqual(directorSeams(shots), [{ left: 0, right: 1, handoff: 'continue' }]);
  });

  it('compiles outgoing cues into the left motion prompt and opening pose into the right prompts', () => {
    const cut = {
      kind: 'action' as const,
      leadOut: 'The old man holds out the brush.',
      nextFrame: 'Ma Liang grips the brush.',
      match: 'Brush centre frame.',
    };
    const shots = [
      shot(1, { sceneId: 'gate', characters: ['马良', '老人'], cutToNext: cut }),
      shot(2, { sceneId: 'gate', characters: ['马良'], handoff: 'continue' }),
      shot(3, { sceneId: 'gate', characters: ['马良', '老人'], handoff: 'reverse', cutToNext: cut }),
      shot(4, { sceneId: 'sea', characters: ['马良'] }),
    ];
    const before = structuredClone(shots);
    const seams = applyShotContinuity(shots);
    assert.deepEqual(seams.map(seam => [seam.left, seam.right, seam.handoff]), [[0, 1, 'continue'], [1, 2, 'reverse']]);
    assert.equal(seams[0].cut?.leadOut, cut.leadOut);
    assert.equal(seams[1].cut, undefined, 'shot 2 has no cutToNext of its own');
    // Outgoing cues land in the left shot's motion prompt only.
    assert.ok(shots[0].motionPrompt?.includes(cut.leadOut));
    assert.ok(shots[0].motionPrompt?.includes(cut.match));
    assert.ok(!shots[0].visualPrompt.includes(cut.leadOut));
    assert.equal(shots[0].visualPrompt, before[0].visualPrompt);
    assert.ok(!shots[1].motionPrompt?.includes('Before the cut'), 'no phantom cut cue on shot 2');
    // The incoming side of a continuous handoff opens on the cut pose and inherits the final frame.
    assert.ok(shots[1].visualPrompt.includes(cut.nextFrame));
    assert.ok(shots[1].visualPrompt.includes(cut.match));
    assert.ok(shots[1].visualPrompt.includes("previous shot's final frame"));
    assert.ok(shots[1].motionPrompt?.startsWith('Opening composition:'));
    assert.ok(shots[1].motionPrompt?.includes('Continue the movement'));
    assert.ok(shots[1].motionPrompt?.includes('Move 2'));
    // A reverse angle without cut cues still shares the scene and moment, from a new camera.
    assert.ok(shots[2].visualPrompt.includes('Continuity: same location'));
    assert.ok(shots[2].motionPrompt?.startsWith('Opening: same location and moment'));
    assert.ok(shots[2].motionPrompt?.includes('Same moment, new angle'));
    assert.ok(shots[2].motionPrompt?.includes('Move 3'));
    // The cut on shot 3 points at a scene break, so it joins no seam and is dropped.
    assert.equal(shots[2].cutToNext, undefined);
    assert.equal(shots[3].visualPrompt, before[3].visualPrompt);
    assert.equal(shots[3].motionPrompt, before[3].motionPrompt);
    assert.equal(shots[0].motionPrompt?.match(/Before the cut/g)?.length, 1);
  });

  it('maps seams to editor transitions: none for continuous handoffs, dissolve for reverse angles, fade for breaks', () => {
    assert.deepEqual(seamTransition({ left: 0, right: 1, handoff: 'continue' }), {});
    assert.deepEqual(seamTransition({ left: 0, right: 1, handoff: 'reverse' }), { transitionIn: 'dissolve', transitionDurationSec: 0.4 });
    assert.deepEqual(seamTransition(undefined), { transitionIn: 'fade', transitionDurationSec: 0.5 });
  });
});

async function makeStore(prefix: string) {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Continuity', kind: 'video' });
  return { root, store, project, canvas };
}

function directorProviders(text: string): ProviderGatewayLike & { generateImage: () => Promise<never>; generateVideo: () => Promise<never>; generateAudio: () => Promise<never> } {
  return {
    async generateText() { return { text, model: 'mock-text' }; },
    async generateImage() { throw new Error('Unexpected image generation'); },
    async generateVideo() { throw new Error('Unexpected video generation'); },
    async generateAudio() { throw new Error('Unexpected audio generation'); },
  };
}

describe('director auto-wiring continuity', () => {
  it('wires a continuous handoff to the previous clip final frame and gives breaks a transition', async t => {
    const { root, store, project, canvas } = await makeStore('opentv-director-seam-');
    t.after(() => rm(root, { recursive: true, force: true }));
    const cut = {
      kind: 'action', leadOut: 'The old man holds out the brush.',
      nextFrame: 'Ma Liang grips the brush.', match: 'Brush centre frame.',
    };
    const shots = [
      {
        index: 1, title: '赠笔', scene: '山村村口', sceneId: 'village-gate', characters: ['马良', '老人'], handoff: 'reset',
        visualPrompt: 'wide shot of the village gate at dusk', motionPrompt: 'slow push in', dialogue: '好孩子。', durationSec: 5,
        cutToNext: cut,
      },
      {
        index: 2, title: '接笔', scene: '山村村口', sceneId: 'village-gate', characters: ['马良', '老人'], handoff: 'continue',
        visualPrompt: 'close shot of Ma Liang', motionPrompt: 'he lifts the brush', dialogue: '它活了！', durationSec: 5,
        cutToNext: { ...cut, nextFrame: 'A brush glows in the court.' },
      },
      {
        index: 3, title: '县衙', scene: '县衙大堂', sceneId: 'court-hall', characters: ['马良', '县官'], handoff: 'reset',
        visualPrompt: 'court hall at night', motionPrompt: 'pan right', dialogue: '抓起来！', durationSec: 5,
      },
    ];
    const { node: dirNode } = await store.addNode(project.id, canvas.id, {
      id: 'dir-1', type: 'director', position: { x: 40, y: 40 },
      data: { label: 'AI 导演台', prompt: '神笔马良', autoCreateWorkflow: true },
    });
    const executor = new Executor(store, directorProviders(JSON.stringify({ title: '神笔马良', shots })));
    const res = await executor.runNode(project.id, canvas.id, dirNode.id);
    const nodes = new Map(res.canvas.nodes.map(node => [node.id, node]));
    const script = nodes.get('dir-1')!.data.scriptShots!;
    assert.equal(script.length, 3);
    assert.equal(script[0].cutToNext?.leadOut, cut.leadOut);
    assert.equal(script[1].handoff, 'continue');
    // The cue on shot 2 points at a scene break, so it is not a valid cut and must not stick around.
    assert.equal(script[1].cutToNext, undefined);
    assert.equal(script[2].sceneId, 'court-hall');

    const vid = (n: number) => script[n - 1].videoNodeId!;
    const img = (n: number) => script[n - 1].imageNodeId!;
    assert.deepEqual(script.map(s => s.videoNodeId), [vid(1), vid(2), vid(3)]);
    assert.equal(nodes.get(img(2))!.data.continuityFromNodeId, vid(1));
    assert.equal(nodes.get(img(1))!.data.continuityFromNodeId, undefined);
    assert.equal(nodes.get(img(3))!.data.continuityFromNodeId, undefined);

    const continuityEdge = res.canvas.edges.find(edge => edge.id === `continuity-${vid(1)}-${img(2)}`);
    assert.ok(continuityEdge, 'the continuous handoff shot waits for the previous clip');
    assert.equal(continuityEdge.source, vid(1));
    assert.equal(continuityEdge.target, img(2));
    assert.equal(continuityEdge.targetHandle, undefined);

    assert.equal(nodes.get(vid(1))!.data.transitionIn, undefined);
    assert.equal(nodes.get(vid(2))!.data.transitionIn, undefined);
    assert.equal(nodes.get(vid(3))!.data.transitionIn, 'fade');
    assert.equal(nodes.get(vid(3))!.data.transitionDurationSec, 0.5);

    const img1Prompt = nodes.get(img(1))!.data.prompt!;
    const img2Prompt = nodes.get(img(2))!.data.prompt!;
    const vid1Prompt = nodes.get(vid(1))!.data.prompt!;
    const vid2Prompt = nodes.get(vid(2))!.data.prompt!;
    const img3Prompt = nodes.get(img(3))!.data.prompt!;
    assert.ok(vid1Prompt.includes(`Before the cut: ${cut.leadOut}`));
    assert.ok(!img1Prompt.includes(cut.leadOut));
    assert.ok(img2Prompt.includes(`Opening composition: ${cut.nextFrame}`));
    assert.ok(img2Prompt.includes(cut.match));
    assert.ok(img2Prompt.includes("previous shot's final frame"));
    assert.ok(vid2Prompt.includes('Continue the movement'));
    assert.ok(vid2Prompt.includes('he lifts the brush'));
    assert.ok(vid2Prompt.includes(cut.nextFrame));
    assert.ok(!img3Prompt.includes(cut.nextFrame));
    assert.ok(!vid2Prompt.includes('A brush glows in the court'));
    assert.equal(script[1].visualPrompt, img2Prompt);
  });

  it('marks reverse angles inside one scene with a dissolve instead of frame inheritance', async t => {
    const { root, store, project, canvas } = await makeStore('opentv-director-reverse-');
    t.after(() => rm(root, { recursive: true, force: true }));
    const shots = [
      { index: 1, title: '马良', scene: '大堂', sceneId: 'hall', characters: ['马良', '县官'], visualPrompt: 'Ma Liang glares', motionPrompt: 'hold', durationSec: 5 },
      { index: 2, title: '县官', scene: '大堂', sceneId: 'hall', characters: ['马良', '县官'], handoff: 'reverse', visualPrompt: 'The magistrate points', motionPrompt: 'he shouts', durationSec: 5 },
    ];
    const { node: dirNode } = await store.addNode(project.id, canvas.id, {
      id: 'dir-2', type: 'director', position: { x: 40, y: 40 },
      data: { label: '导演台', prompt: '县衙对峙', autoCreateWorkflow: true },
    });
    const executor = new Executor(store, directorProviders(JSON.stringify({ shots })));
    await executor.runNode(project.id, canvas.id, dirNode.id);
    const saved = await store.getCanvas(project.id, canvas.id);
    const script = saved.nodes.find(n => n.id === dirNode.id)!.data.scriptShots!;
    const img2 = saved.nodes.find(n => n.id === script[1].imageNodeId)!;
    const vid2 = saved.nodes.find(n => n.id === script[1].videoNodeId)!;
    const vid1 = saved.nodes.find(n => n.id === script[0].videoNodeId)!;
    assert.equal(img2.data.continuityFromNodeId, undefined);
    assert.equal(vid2.data.transitionIn, 'dissolve');
    assert.equal(vid2.data.transitionDurationSec, 0.4);
    assert.equal(saved.edges.some(edge => edge.id.startsWith(`continuity-${vid1.id}`)), false);
    assert.ok(img2.data.prompt?.includes('Opening: same location and moment as the previous shot'));
    assert.ok(!img2.data.prompt?.includes("previous shot's final frame"));
    assert.ok(img2.data.prompt?.includes('Continuity: same location'));
    assert.ok(vid2.data.prompt?.includes('Same moment, new angle'));
    assert.ok(img2.data.prompt?.includes('The magistrate points'));
  });

  it('hands clip transitions stored on video nodes to the editor stitch inputs', async t => {
    const { ffmpeg, ffprobe } = await resolveMediaBinaries();
    if (!ffmpeg || !ffprobe) { t.skip('ffmpeg is not available'); return; }
    const { root, store, project, canvas } = await makeStore('opentv-editor-transition-');
    t.after(() => rm(root, { recursive: true, force: true }));
    const clipPath = path.join(root, 'clip.mp4');
    await exec(ffmpeg, [
      '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x120:r=24:d=1',
      ...await videoEncoderArgs(ffmpeg, 160, 120, 24), clipPath,
    ]);
    const buffer = await readFile(clipPath);
    const assets = await Promise.all([1, 2].map(i => store.saveAssetBuffer(project.id, {
      buffer, filename: `clip-${i}.mp4`, kind: 'video', durationSec: 1, source: 'generated',
    })));
    const refs = assets.map(asset => ({
      id: asset.id, relativePath: asset.relativePath, kind: 'video' as const, name: asset.name, createdAt: asset.createdAt,
    }));
    for (const [i, ref] of refs.entries()) {
      const { node } = await store.addNode(project.id, canvas.id, {
        id: `vid-${i + 1}`, type: 'video', position: { x: 40, y: 40 + i * 260 },
        data: {
          label: `镜头${i + 1}`, nodeType: 'video', status: 'completed', durationSec: 1,
          outputAssets: [ref], ...(i === 1 ? { transitionIn: 'fade', transitionDurationSec: 0.5 } : {}),
        },
      });
      void node;
    }
    const editor = await store.addNode(project.id, canvas.id, {
      id: 'editor-1', type: 'editor', position: { x: 520, y: 40 },
      data: { label: '成片', nodeType: 'editor', status: 'idle', aspectRatio: '16:9', resolution: '720p' },
    });
    for (const id of ['vid-1', 'vid-2']) {
      await store.connectNodes(project.id, canvas.id, { source: id, target: editor.node.id });
    }
    const saved = await store.getCanvas(project.id, canvas.id);
    const executor = new Executor(store, directorProviders('{}'));
    const inputs = await executor.resolveEditorStitchInputs(project, saved, editor.node.id);
    assert.deepEqual(inputs.clips.map(clip => clip.transitionIn), [undefined, 'fade']);
    assert.deepEqual(inputs.clips.map(clip => clip.transitionDurationSec), [undefined, 0.5]);
  });

  it('opens a text-to-image shot on the previous clip final frame without calling the image model', async t => {
    const { ffmpeg } = await resolveMediaBinaries();
    const { root, store, project, canvas } = await makeStore('opentv-director-tail-');
    t.after(() => rm(root, { recursive: true, force: true }));
    const videoPath = path.join(root, 'prev.mp4');
    if (ffmpeg) {
      await exec(ffmpeg, [
        '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=160x120:r=24:d=1',
        ...await videoEncoderArgs(ffmpeg, 160, 120, 24), videoPath,
      ]);
    }
    const asset = await store.saveAssetBuffer(project.id, {
      buffer: ffmpeg ? await readFile(videoPath) : Buffer.from('fake-video'),
      filename: 'prev.mp4', kind: 'video', durationSec: 1, source: 'uploaded',
    });
    const ref = { id: asset.id, relativePath: asset.relativePath, kind: 'video' as const, name: asset.name, createdAt: asset.createdAt };
    const { node: prev } = await store.addNode(project.id, canvas.id, {
      id: 'prev-vid', type: 'video', position: { x: 40, y: 40 },
      data: { label: '上一镜', nodeType: 'video', status: 'completed', outputAssets: [ref] },
    });
    const { node: nextImg } = await store.addNode(project.id, canvas.id, {
      id: 'next-img', type: 'image', position: { x: 420, y: 40 },
      data: {
        label: '下一镜关键帧', nodeType: 'image', status: 'idle',
        prompt: 'close shot of Ma Liang', mode: 'text-to-image', aspectRatio: '16:9',
        continuityFromNodeId: prev.id,
      },
    });
    await store.connectNodes(project.id, canvas.id, { source: prev.id, target: nextImg.id, sourceHandle: 'out_video' });
    let imageCalls = 0;
    const executor = new Executor(store, {
      async generateText() { throw new Error('Unexpected text generation'); },
      async generateImage() { imageCalls++; return { outputs: [], model: 'mock-image' }; },
      async generateVideo() { throw new Error('Unexpected video generation'); },
      async generateAudio() { throw new Error('Unexpected audio generation'); },
    });
    const res = await executor.runNode(project.id, canvas.id, nextImg.id);
    const saved = res.canvas.nodes.find(n => n.id === nextImg.id)!;
    if (!ffmpeg) {
      assert.equal(imageCalls, 1, 'without ffmpeg the keyframe falls back to the image model');
      return;
    }
    assert.equal(imageCalls, 0);
    assert.equal(saved.data.status, 'completed');
    assert.equal(saved.data.outputAssets?.length, 1);
    assert.equal(saved.data.outputAssets?.[0].kind, 'image');
    assert.equal(saved.data.model, 'local:previous-frame');
  });
});
