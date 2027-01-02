import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import type { AssetRef, CanvasDocument, CanvasNode, ScriptShot } from '../shared/types.ts';
import { canvasSources } from '../shared/stitch-sources.ts';
import { exportProjectZip, importCanvasFromZip } from '../server/projects/archive.ts';
import {
  DEFAULT_PRISM_OPENTV_RESOURCE_ID,
  OPENTV_PRISM_PAGE_ID,
} from '../shared/prism-templates.ts';
import { remapScriptShots } from '../server/projects/clone-connections.ts';
import { PrismTemplateCatalog } from '../server/projects/prism-templates.ts';
import { TemplateStore } from '../server/projects/templates.ts';
import { createServer } from './fixtures/server.ts';
import { makeValidPng, makeValidWav } from './fixtures/media.ts';

const exec = promisify(execFile);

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

async function inspectRenderedMp4(filePath: string) {
  const { stdout: srt } = await exec('ffmpeg', ['-v', 'error', '-i', filePath, '-map', '0:s:0', '-f', 'srt', '-']);
  const { stdout: pcm } = await exec(
    'ffmpeg',
    ['-v', 'error', '-i', filePath, '-vn', '-ar', '8000', '-ac', '1', '-f', 's16le', '-'],
    { encoding: 'buffer' },
  );
  return { srt, pcm };
}

async function setupBundleFixture(t: TestContext, clipDur = 1) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'zip-import-shots-'));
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

  const clipFile = path.join(root, 'clip.mp4');
  await exec('ffmpeg', [
    '-f', 'lavfi', '-i', `color=c=blue:s=160x90:d=${clipDur}:r=24`,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clipFile,
  ]);
  const clipBytes = await readFile(clipFile);
  const pngBytes = makeValidPng(160, 90);

  async function seedAsset(
    projectId: string,
    rootDir: string,
    relativePath: string,
    bytes: Buffer,
    meta: { kind: AssetRef['kind']; name: string; durationSec?: number; role?: AssetRef['role'] },
  ): Promise<AssetRef> {
    await writeFile(path.join(rootDir, relativePath), bytes);
    return server.store.registerExistingAsset(projectId, relativePath, {
      kind: meta.kind,
      category: meta.kind === 'audio' ? 'audio' : meta.kind === 'video' ? 'video' : 'image',
      name: meta.name,
      durationSec: meta.durationSec,
      role: meta.role,
      source: 'uploaded',
    });
  }

  async function serveBundleTemplate(zipBuffer: Buffer, templateId: string) {
    const sha256 = createHash('sha256').update(zipBuffer).digest('hex');
    const httpServer = http.createServer((req, res) => {
      const origin = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
      if (req.url === '/manifest.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          manifestVersion: '2',
          resourceId: DEFAULT_PRISM_OPENTV_RESOURCE_ID,
          environment: 'prod',
          channel: 'default',
          publicationId: `pub-${templateId}`,
          version: '1.0.0',
          defaultLocale: 'en-US',
          mainUrl: '/main.json',
        }));
        return;
      }
      if (req.url === '/main.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          mainVersion: '2',
          resourceId: DEFAULT_PRISM_OPENTV_RESOURCE_ID,
          environment: 'prod',
          channel: 'default',
          publicationId: `pub-${templateId}`,
          version: '1.0.0',
          defaultLocale: 'en-US',
          content: {
            'en-US': {
              pageId: OPENTV_PRISM_PAGE_ID,
              templates: [
                {
                  id: templateId,
                  isVisible: true,
                  name: 'Bundle Template',
                  summary: 'Bundle-backed template',
                  category: 'short-drama',
                  kind: 'short-drama',
                  aspectRatio: '16:9',
                  nodeCount: 4,
                  canvasCount: 1,
                  bundleUrl: `${origin}/objects/${sha256}.zip`,
                  bundleSha256: sha256,
                  bundleBytes: zipBuffer.length,
                },
              ],
            },
          },
        }));
        return;
      }
      if (req.url === `/objects/${sha256}.zip`) {
        res.writeHead(200, { 'content-type': 'application/zip' });
        res.end(zipBuffer);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', () => resolve()));
    t.after(async () => {
      httpServer.closeAllConnections();
      await new Promise<void>(resolve => httpServer.close(() => resolve()));
    });
    const baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
    const catalog = new PrismTemplateCatalog({
      cacheDir: path.join(root, `cache-${templateId}`),
      env: 'prod',
      channelBaseUrlOverride: baseUrl,
      extraAllowedOrigins: [baseUrl],
    });
    return new TemplateStore(path.join(root, `templates-${templateId}.json`), catalog);
  }

  async function stitchCanvas(projectId: string, canvas: CanvasDocument, body: Record<string, unknown>) {
    const res = await server.app.request(`/api/projects/${projectId}/canvases/${canvas.id}/stitch?wait=1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ generateSrt: true, resolution: '720p', ...body }),
    });
    const json = await res.json() as { asset: AssetRef };
    assert.equal(res.status, 200, JSON.stringify(json));
    const project = await server.store.getProject(projectId);
    return path.join(project.rootDir, json.asset.relativePath);
  }

  return { server, clipBytes, pngBytes, seedAsset, serveBundleTemplate, stitchCanvas };
}

for (const route of ['shared-zip', 'bundle-template'] as const) {
  test(`#940 (${route}): remaps image/video/audio shot refs, preserves detached shots, and exports two-shot captions and voice in order`, async t => {
    const { server, clipBytes, pngBytes, seedAsset, serveBundleTemplate, stitchCanvas } = await setupBundleFixture(t);
    const { project: srcProject, canvas: srcCanvas } = await server.store.createProject({ name: 'Source Bundle' });

    const img1 = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/images/p1.png', pngBytes, { kind: 'image', name: 'p1.png' });
    const img2 = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/images/p2.png', pngBytes, { kind: 'image', name: 'p2.png' });
    const vid1 = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/videos/v1.mp4', clipBytes, { kind: 'video', name: 'v1.mp4', durationSec: 1 });
    const vid2 = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/videos/v2.mp4', clipBytes, { kind: 'video', name: 'v2.mp4', durationSec: 1 });
    const voice2 = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/audio/voice2.wav', makeToneWav(600, 0.4), {
      kind: 'audio', name: 'voice2.wav', durationSec: 0.4, role: 'voiceover',
    });
    const detachedVoice = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/audio/detached.wav', makeToneWav(400, 0.4), {
      kind: 'audio', name: 'detached.wav', durationSec: 0.4, role: 'voiceover',
    });

    const shots: ScriptShot[] = [
      { id: 'shot-1', index: 1, title: 'Shot 1', scene: 'Intro', visualPrompt: 'Intro', durationSec: 1, dialogue: 'First silent cut', imageNodeId: 'orig-img-1', videoNodeId: 'orig-vid-1' },
      { id: 'shot-2', index: 2, title: 'Shot 2', scene: 'Reply', visualPrompt: 'Reply', durationSec: 1, dialogue: 'Second voiced cut', imageNodeId: 'orig-img-2', videoNodeId: 'orig-vid-2', audioNodeId: 'orig-aud-2' },
      { id: 'shot-detached', index: 3, title: 'Detached', scene: 'Cut', visualPrompt: 'Cut', durationSec: 1, dialogue: 'Detached caption', visualBindingDetached: true, audioNodeId: 'orig-aud-detached' },
    ];
    const nodes: CanvasNode[] = [
      { id: 'orig-script', type: 'script', position: { x: 0, y: 0 }, data: { label: 'Script', nodeType: 'script', status: 'completed', scriptShots: shots } },
      { id: 'orig-img-1', type: 'image', position: { x: 200, y: 0 }, data: { label: 'Panel 1', nodeType: 'image', status: 'completed', outputAssets: [img1] } },
      { id: 'orig-img-2', type: 'image', position: { x: 200, y: 150 }, data: { label: 'Panel 2', nodeType: 'image', status: 'completed', outputAssets: [img2] } },
      { id: 'orig-vid-1', type: 'video', position: { x: 400, y: 0 }, data: { label: 'Video 1', nodeType: 'video', status: 'completed', outputAssets: [vid1] } },
      { id: 'orig-vid-2', type: 'video', position: { x: 400, y: 150 }, data: { label: 'Video 2', nodeType: 'video', status: 'completed', outputAssets: [vid2] } },
      { id: 'orig-aud-2', type: 'audio', position: { x: 400, y: 300 }, data: { label: 'Voice 2', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voice2] } },
      { id: 'orig-aud-detached', type: 'audio', position: { x: 400, y: 450 }, data: { label: 'Detached Voice', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [detachedVoice] } },
    ];
    await server.store.updateCanvas(srcProject.id, srcCanvas.id, { nodes, edges: [] });

    const { buffer: zipBuffer } = await exportProjectZip(server.store, srcProject.id);
    const originalZipCopy = Buffer.from(zipBuffer);

    const { project: dstProject } = await server.store.createProject({ name: 'Target Project' });
    let imported: CanvasDocument;
    if (route === 'shared-zip') {
      imported = await importCanvasFromZip(server.store, dstProject.id, zipBuffer);
    } else {
      const templateStore = await serveBundleTemplate(zipBuffer, `tpl-two-shot-${route}`);
      imported = (await templateStore.instantiateCanvas(server.store, dstProject.id, `tpl-two-shot-${route}`)).canvas;
    }

    // Source bundle stays unchanged.
    assert.ok(zipBuffer.equals(originalZipCopy));

    const byLabel = new Map(imported.nodes.map(n => [n.data.label, n]));
    const importedScript = byLabel.get('Script')!;
    const importedShots = importedScript.data.scriptShots!;
    assert.equal(importedShots.length, 3);

    // Every imported shot points to the newly imported media node IDs, never the source IDs.
    assert.notEqual(byLabel.get('Panel 1')!.id, 'orig-img-1');
    assert.equal(importedShots[0].imageNodeId, byLabel.get('Panel 1')!.id);
    assert.equal(importedShots[0].videoNodeId, byLabel.get('Video 1')!.id);
    assert.equal(importedShots[0].audioNodeId, undefined);

    assert.equal(importedShots[1].imageNodeId, byLabel.get('Panel 2')!.id);
    assert.equal(importedShots[1].videoNodeId, byLabel.get('Video 2')!.id);
    assert.equal(importedShots[1].audioNodeId, byLabel.get('Voice 2')!.id);

    assert.equal(importedShots[2].visualBindingDetached, true);
    assert.equal(importedShots[2].imageNodeId, undefined);
    assert.equal(importedShots[2].videoNodeId, undefined);
    assert.equal(importedShots[2].audioNodeId, byLabel.get('Detached Voice')!.id);

    // Rendered two-shot export keeps both captions in order, silence on cut 1, and voice 2 on cut 2.
    const plan = canvasSources(imported.nodes, true, imported.edges);
    const mp4 = await stitchCanvas(dstProject.id, imported, {
      clipPaths: plan.sources.map(a => a.relativePath),
      audioPaths: plan.audioAssets.map(a => a.relativePath),
    });
    const { srt, pcm } = await inspectRenderedMp4(mp4);
    assert.match(srt, /00:00:00,000 --> .*\r?\nFirst silent cut[\s\S]*00:00:01,000 --> .*\r?\nSecond voiced cut/);
    assert.doesNotMatch(srt, /Detached caption/);
    assert.equal(toneAudible(pcm, 0.1, 400), false, 'detached 400Hz tone must not play on cut 1');
    assert.equal(toneAudible(pcm, 0.1, 600), false, 'cut 1 must be silent');
    assert.equal(toneAudible(pcm, 1.1, 600), true, 'cut 2 must play 600Hz voice');
    assert.equal(toneAudible(pcm, 1.1, 400), false, 'detached 400Hz tone must not play on cut 2');
  });

  for (const exportMode of ['storyboard', 'editor-1clip', 'editor-2clip', 'editor-script-edge'] as const) {
    test(`#940 (${route} / ${exportMode}): detached shot A with 1.1s narration never plays over or delays shot B's caption and voice`, async t => {
      const { server, clipBytes, seedAsset, serveBundleTemplate, stitchCanvas } = await setupBundleFixture(t);
      const { project: srcProject, canvas: srcCanvas } = await server.store.createProject({ name: 'Detached A Source' });

      const vidB = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/videos/vidB.mp4', clipBytes, { kind: 'video', name: 'vidB.mp4', durationSec: 1 });
      const vidExtra = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/videos/vidExtra.mp4', clipBytes, { kind: 'video', name: 'vidExtra.mp4', durationSec: 1 });
      // Shot A has a 1.1s narration (400Hz); Shot B has a 0.4s narration (600Hz).
      const voiceA = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/audio/voiceA.wav', makeToneWav(400, 1.1), {
        kind: 'audio', name: 'voiceA.wav', durationSec: 1.1, role: 'voiceover',
      });
      const voiceB = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/audio/voiceB.wav', makeToneWav(600, 0.4), {
        kind: 'audio', name: 'voiceB.wav', durationSec: 0.4, role: 'voiceover',
      });

      const shots: ScriptShot[] = [
        { id: 'shot-a', index: 1, title: 'Shot A', scene: 'Detached A', visualPrompt: 'A', durationSec: 1, dialogue: 'Caption A', visualBindingDetached: true, audioNodeId: 'orig-voice-a' },
        { id: 'shot-b', index: 2, title: 'Shot B', scene: 'Bound B', visualPrompt: 'B', durationSec: 1, dialogue: 'Caption B', videoNodeId: 'orig-vid-b', audioNodeId: 'orig-voice-b' },
      ];
      const nodes: CanvasNode[] = [
        { id: 'orig-script', type: 'script', position: { x: 0, y: 0 }, data: { label: 'Script', nodeType: 'script', status: 'completed', scriptShots: shots } },
        { id: 'orig-vid-b', type: 'video', position: { x: 200, y: 0 }, data: { label: 'Video B', nodeType: 'video', status: 'completed', outputAssets: [vidB] } },
        { id: 'orig-voice-a', type: 'audio', position: { x: 200, y: 150 }, data: { label: 'Voice A', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voiceA] } },
        { id: 'orig-voice-b', type: 'audio', position: { x: 200, y: 300 }, data: { label: 'Voice B', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voiceB] } },
      ];
      const edges: CanvasDocument['edges'] = [];
      if (exportMode !== 'storyboard') {
        if (exportMode === 'editor-2clip') {
          nodes.push({ id: 'orig-vid-extra', type: 'video', position: { x: 200, y: 450 }, data: { label: 'Video Extra', nodeType: 'video', status: 'completed', outputAssets: [vidExtra] } });
        }
        nodes.push({ id: 'orig-editor', type: 'editor', position: { x: 500, y: 0 }, data: { label: 'Editor', nodeType: 'editor', status: 'idle', width: 160, height: 90, aspectRatio: '16:9' } });
        edges.push(
          ...(exportMode === 'editor-script-edge' ? [{ id: 'e-script', source: 'orig-script', target: 'orig-editor' }] : []),
          { id: 'e-vb', source: 'orig-vid-b', target: 'orig-editor' },
          ...(exportMode === 'editor-2clip' ? [{ id: 'e-vx', source: 'orig-vid-extra', target: 'orig-editor' }] : []),
          { id: 'e-va', source: 'orig-voice-a', target: 'orig-editor' },
          { id: 'e-vb-aud', source: 'orig-voice-b', target: 'orig-editor' },
        );
      }
      await server.store.updateCanvas(srcProject.id, srcCanvas.id, { nodes, edges });

      const { buffer: zipBuffer } = await exportProjectZip(server.store, srcProject.id);
      const { project: dstProject } = await server.store.createProject({ name: `Dst ${route} ${exportMode}` });
      let imported: CanvasDocument;
      if (route === 'shared-zip') {
        imported = await importCanvasFromZip(server.store, dstProject.id, zipBuffer);
      } else {
        const templateStore = await serveBundleTemplate(zipBuffer, `tpl-detached-${route}-${exportMode}`);
        imported = (await templateStore.instantiateCanvas(server.store, dstProject.id, `tpl-detached-${route}-${exportMode}`)).canvas;
      }

      const byLabel = new Map(imported.nodes.map(n => [n.data.label, n]));
      // Shot A's audio node remains available on the imported canvas.
      const importedVoiceA = byLabel.get('Voice A')!;
      assert.equal(importedVoiceA.data.outputAssets?.length, 1);

      const body = exportMode === 'storyboard'
        ? { clipPaths: [byLabel.get('Video B')!.data.outputAssets![0].relativePath] }
        : { nodeId: byLabel.get('Editor')!.id };
      const mp4 = await stitchCanvas(dstProject.id, imported, body);
      const { srt, pcm } = await inspectRenderedMp4(mp4);

      assert.match(srt, /00:00:00,000 --> .*\r?\nCaption B/);
      assert.doesNotMatch(srt, /Caption A/);
      assert.equal(toneAudible(pcm, 0.1, 600), true, 'B voice (600Hz) must play during B clip at 0.1s');
      assert.equal(toneAudible(pcm, 0.1, 400), false, 'detached A voice (400Hz) must NOT play over B');
      if (exportMode === 'editor-2clip') {
        assert.equal(toneAudible(pcm, 1.1, 600), false, 'B voice must not be delayed to 1.1s after B caption ends');
      }
    });
  }
}

test('#940: remapScriptShots detaches missing visual bindings while remapping present audio nodes', () => {
  const nodes: CanvasNode[] = [
    {
      id: 'new-script',
      type: 'script',
      position: { x: 0, y: 0 },
      data: {
        label: 'Script',
        nodeType: 'script',
        status: 'completed',
        scriptShots: [
          { id: 's1', index: 1, title: 'S1', scene: '', visualPrompt: '', durationSec: 1, imageNodeId: 'missing-img', videoNodeId: 'missing-vid', audioNodeId: 'old-aud' },
          { id: 's2', index: 2, title: 'S2', scene: '', visualPrompt: '', durationSec: 1, visualBindingDetached: true, audioNodeId: 'missing-aud' },
        ],
      },
    },
  ];
  remapScriptShots(nodes, new Map([['old-aud', 'new-aud']]));
  const [s1, s2] = nodes[0].data.scriptShots!;
  assert.equal(s1.imageNodeId, undefined);
  assert.equal(s1.videoNodeId, undefined);
  assert.equal(s1.visualBindingDetached, true);
  assert.equal(s1.audioNodeId, 'new-aud');
  assert.equal(s2.visualBindingDetached, true);
  assert.equal(s2.audioNodeId, undefined);
});

for (const variant of ['voiced-b', 'silent-b'] as const) {
  test(`#940 regression (${variant}): direct script->editor keeps ordinary unbound shot A caption with A narration ahead of bound shot B`, async t => {
    const { server, clipBytes, seedAsset, stitchCanvas } = await setupBundleFixture(t);
    const { project, canvas } = await server.store.createProject({ name: `Unbound A ${variant}` });

    const vid1 = await seedAsset(project.id, project.rootDir, 'assets/videos/v1.mp4', clipBytes, {
      kind: 'video', name: 'v1.mp4', durationSec: 1,
    });
    const voiceADuration = variant === 'voiced-b' ? 0.9 : 0.4;
    const voiceA = await seedAsset(project.id, project.rootDir, 'assets/audio/voiceA.wav', makeToneWav(400, voiceADuration), {
      kind: 'audio', name: 'voiceA.wav', durationSec: voiceADuration, role: 'voiceover',
    });
    const voiceB = variant === 'voiced-b'
      ? await seedAsset(project.id, project.rootDir, 'assets/audio/voiceB.wav', makeToneWav(600, 0.4), {
          kind: 'audio', name: 'voiceB.wav', durationSec: 0.4, role: 'voiceover',
        })
      : undefined;

    const shots: ScriptShot[] = [
      { id: 'shot-a', index: 1, title: 'Shot A', scene: 'Unbound A', visualPrompt: 'A', durationSec: 1, dialogue: 'Caption A', audioNodeId: 'voice-a' },
      {
        id: 'shot-b', index: 2, title: 'Shot B', scene: 'Bound B', visualPrompt: 'B', durationSec: 1,
        dialogue: 'Caption B', videoNodeId: 'vid-1', ...(voiceB ? { audioNodeId: 'voice-b' } : {}),
      },
    ];
    const nodes: CanvasNode[] = [
      { id: 'script', type: 'script', position: { x: 0, y: 0 }, data: { label: 'Script', nodeType: 'script', status: 'completed', scriptShots: shots } },
      { id: 'vid-1', type: 'video', position: { x: 200, y: 0 }, data: { label: 'Video 1', nodeType: 'video', status: 'completed', outputAssets: [vid1] } },
      { id: 'voice-a', type: 'audio', position: { x: 200, y: 150 }, data: { label: 'Voice A', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voiceA] } },
      ...(voiceB ? [{ id: 'voice-b', type: 'audio' as const, position: { x: 200, y: 300 }, data: { label: 'Voice B', nodeType: 'audio' as const, status: 'completed' as const, audioTrackKind: 'voiceover' as const, outputAssets: [voiceB] } }] : []),
      { id: 'editor', type: 'editor', position: { x: 500, y: 0 }, data: { label: 'Editor', nodeType: 'editor', status: 'idle', width: 160, height: 90, aspectRatio: '16:9' } },
    ];
    const edges: CanvasDocument['edges'] = [
      { id: 'e-script', source: 'script', target: 'editor' },
      { id: 'e-v1', source: 'vid-1', target: 'editor' },
      { id: 'e-va', source: 'voice-a', target: 'editor' },
      ...(voiceB ? [{ id: 'e-vb', source: 'voice-b', target: 'editor' }] : []),
    ];
    const saved = await server.store.updateCanvas(project.id, canvas.id, { nodes, edges });
    const mp4 = await stitchCanvas(project.id, saved, { nodeId: 'editor' });
    const { srt, pcm } = await inspectRenderedMp4(mp4);

    assert.match(srt, /00:00:00,000 --> .*\r?\nCaption A/);
    assert.doesNotMatch(srt, /Caption B/);
    assert.equal(toneAudible(pcm, 0.1, 400), true, 'ordinary unbound A voice (400Hz) must play while A caption is shown');
    assert.equal(toneAudible(pcm, 0.1, 600), false, 'B voice (600Hz) must not play over A at 0.1s');
  });
}

test('#940 regression: direct script->editor partial export keeps detached A caption and voice when sibling B bound clip is outside selection', async t => {
  const { server, clipBytes, seedAsset, stitchCanvas } = await setupBundleFixture(t);
  const { project, canvas } = await server.store.createProject({ name: 'Partial Export Detached A' });

  const vidSelected = await seedAsset(project.id, project.rootDir, 'assets/videos/selected.mp4', clipBytes, {
    kind: 'video', name: 'selected.mp4', durationSec: 1,
  });
  const vidOutside = await seedAsset(project.id, project.rootDir, 'assets/videos/outside.mp4', clipBytes, {
    kind: 'video', name: 'outside.mp4', durationSec: 1,
  });
  const voiceA = await seedAsset(project.id, project.rootDir, 'assets/audio/voiceA.wav', makeToneWav(400, 0.5), {
    kind: 'audio', name: 'voiceA.wav', durationSec: 0.5, role: 'voiceover',
  });

  const shots: ScriptShot[] = [
    { id: 'shot-a', index: 1, title: 'Shot A', scene: 'Detached A', visualPrompt: 'A', durationSec: 1, dialogue: 'Caption A', visualBindingDetached: true, audioNodeId: 'voice-a' },
    { id: 'shot-b', index: 2, title: 'Shot B', scene: 'Outside B', visualPrompt: 'B', durationSec: 1, dialogue: 'Caption B', videoNodeId: 'vid-outside' },
  ];
  const nodes: CanvasNode[] = [
    { id: 'script', type: 'script', position: { x: 0, y: 0 }, data: { label: 'Script', nodeType: 'script', status: 'completed', scriptShots: shots } },
    { id: 'vid-selected', type: 'video', position: { x: 200, y: 0 }, data: { label: 'Selected Video', nodeType: 'video', status: 'completed', outputAssets: [vidSelected] } },
    { id: 'vid-outside', type: 'video', position: { x: 200, y: 150 }, data: { label: 'Outside Video', nodeType: 'video', status: 'completed', outputAssets: [vidOutside] } },
    { id: 'voice-a', type: 'audio', position: { x: 200, y: 300 }, data: { label: 'Voice A', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voiceA] } },
    { id: 'editor', type: 'editor', position: { x: 500, y: 0 }, data: { label: 'Editor', nodeType: 'editor', status: 'idle', width: 160, height: 90, aspectRatio: '16:9' } },
  ];
  const edges: CanvasDocument['edges'] = [
    { id: 'e-script', source: 'script', target: 'editor' },
    { id: 'e-v-sel', source: 'vid-selected', target: 'editor' },
    { id: 'e-va', source: 'voice-a', target: 'editor' },
  ];
  const saved = await server.store.updateCanvas(project.id, canvas.id, { nodes, edges });
  const mp4 = await stitchCanvas(project.id, saved, { nodeId: 'editor' });
  const { srt, pcm } = await inspectRenderedMp4(mp4);

  assert.match(srt, /00:00:00,000 --> .*\r?\nCaption A/);
  assert.doesNotMatch(srt, /Caption B/);
  assert.equal(toneAudible(pcm, 0.1, 400), true, 'detached A voice (400Hz) must survive with its caption');
});

test('#940 regression: omitted detached voiceover with missing file does not block export, while missing included audio still fails validation', async t => {
  const { server, clipBytes, seedAsset, stitchCanvas } = await setupBundleFixture(t);
  const { project, canvas } = await server.store.createProject({ name: 'Missing Detached Audio' });

  const vidB = await seedAsset(project.id, project.rootDir, 'assets/videos/vidB.mp4', clipBytes, {
    kind: 'video', name: 'vidB.mp4', durationSec: 1,
  });
  const voiceB = await seedAsset(project.id, project.rootDir, 'assets/audio/voiceB.wav', makeToneWav(600, 0.4), {
    kind: 'audio', name: 'voiceB.wav', durationSec: 0.4, role: 'voiceover',
  });
  const missingDetachedRef: AssetRef = {
    id: 'missing-detached',
    kind: 'audio',
    name: 'missing-detached.wav',
    relativePath: 'assets/audio/missing-detached.wav',
    role: 'voiceover',
    createdAt: '',
  };

  const shots: ScriptShot[] = [
    { id: 'shot-a', index: 1, title: 'Shot A', scene: 'Detached A', visualPrompt: 'A', durationSec: 1, dialogue: 'Caption A', visualBindingDetached: true, audioNodeId: 'voice-a' },
    { id: 'shot-b', index: 2, title: 'Shot B', scene: 'Bound B', visualPrompt: 'B', durationSec: 1, dialogue: 'Caption B', videoNodeId: 'vid-b', audioNodeId: 'voice-b' },
  ];
  const nodes: CanvasNode[] = [
    { id: 'script', type: 'script', position: { x: 0, y: 0 }, data: { label: 'Script', nodeType: 'script', status: 'completed', scriptShots: shots } },
    { id: 'vid-b', type: 'video', position: { x: 200, y: 0 }, data: { label: 'Video B', nodeType: 'video', status: 'completed', outputAssets: [vidB] } },
    { id: 'voice-a', type: 'audio', position: { x: 200, y: 150 }, data: { label: 'Voice A', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [missingDetachedRef] } },
    { id: 'voice-b', type: 'audio', position: { x: 200, y: 300 }, data: { label: 'Voice B', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voiceB] } },
    { id: 'editor', type: 'editor', position: { x: 500, y: 0 }, data: { label: 'Editor', nodeType: 'editor', status: 'idle', width: 160, height: 90, aspectRatio: '16:9' } },
  ];
  const edges: CanvasDocument['edges'] = [
    { id: 'e-script', source: 'script', target: 'editor' },
    { id: 'e-vb', source: 'vid-b', target: 'editor' },
    { id: 'e-va', source: 'voice-a', target: 'editor' },
    { id: 'e-vb-aud', source: 'voice-b', target: 'editor' },
  ];
  const saved = await server.store.updateCanvas(project.id, canvas.id, { nodes, edges });
  const mp4 = await stitchCanvas(project.id, saved, { nodeId: 'editor' });
  const { srt, pcm } = await inspectRenderedMp4(mp4);

  assert.match(srt, /00:00:00,000 --> .*\r?\nCaption B/);
  assert.doesNotMatch(srt, /Caption A/);
  assert.equal(toneAudible(pcm, 0.1, 600), true, 'included B voice (600Hz) must still render');

  // An included voiceover whose file is missing must still be caught by validation.
  const voiceBNode = nodes.find(n => n.id === 'voice-b')!;
  voiceBNode.data.outputAssets = [{
    ...voiceB,
    id: 'missing-included',
    name: 'missing-included.wav',
    relativePath: 'assets/audio/missing-included.wav',
  }];
  const brokenDoc = await server.store.updateCanvas(project.id, canvas.id, { nodes, edges });
  const res = await server.app.request(`/api/projects/${project.id}/canvases/${brokenDoc.id}/stitch?wait=1`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nodeId: 'editor', generateSrt: true, resolution: '720p' }),
  });
  assert.notEqual(res.status, 200, 'missing included audio must still fail export validation');
});

for (const layout of ['single-normal', 'single-reversed', 'separate-scripts'] as const) {
  test(`#940 regression (${layout}): detached shot keeps caption and narration on an unclaimed clip alongside an explicitly bound sibling`, async t => {
    const { server, clipBytes, seedAsset, stitchCanvas } = await setupBundleFixture(t);
    const { project, canvas } = await server.store.createProject({ name: `Unclaimed Clip ${layout}` });

    const vid1 = await seedAsset(project.id, project.rootDir, 'assets/videos/v1.mp4', clipBytes, {
      kind: 'video', name: 'v1.mp4', durationSec: 1,
    });
    const vid2 = await seedAsset(project.id, project.rootDir, 'assets/videos/v2.mp4', clipBytes, {
      kind: 'video', name: 'v2.mp4', durationSec: 1,
    });
    const voiceA = await seedAsset(project.id, project.rootDir, 'assets/audio/voiceA.wav', makeToneWav(400, 0.4), {
      kind: 'audio', name: 'voiceA.wav', durationSec: 0.4, role: 'voiceover',
    });
    const voiceB = await seedAsset(project.id, project.rootDir, 'assets/audio/voiceB.wav', makeToneWav(600, 0.4), {
      kind: 'audio', name: 'voiceB.wav', durationSec: 0.4, role: 'voiceover',
    });

    const shotA: ScriptShot = {
      id: 'shot-a', index: 1, title: 'Shot A', scene: 'Detached A', visualPrompt: 'A',
      durationSec: 1, dialogue: 'Caption A', visualBindingDetached: true, audioNodeId: 'voice-a',
    };
    const shotB: ScriptShot = {
      id: 'shot-b', index: 2, title: 'Shot B', scene: 'Bound B', visualPrompt: 'B',
      durationSec: 1, dialogue: 'Caption B',
      videoNodeId: layout === 'single-reversed' ? 'vid-1' : 'vid-2',
      audioNodeId: 'voice-b',
    };

    const scriptNodes: CanvasNode[] = layout === 'separate-scripts'
      ? [
          { id: 'script-a', type: 'script', position: { x: 0, y: 0 }, data: { label: 'Script A', nodeType: 'script', status: 'completed', scriptShots: [shotA] } },
          { id: 'script-b', type: 'script', position: { x: 0, y: 120 }, data: { label: 'Script B', nodeType: 'script', status: 'completed', scriptShots: [shotB] } },
        ]
      : [
          {
            id: 'script', type: 'script', position: { x: 0, y: 0 },
            data: {
              label: 'Script', nodeType: 'script', status: 'completed',
              scriptShots: layout === 'single-reversed' ? [shotB, shotA] : [shotA, shotB],
            },
          },
        ];

    const nodes: CanvasNode[] = [
      ...scriptNodes,
      { id: 'vid-1', type: 'video', position: { x: 200, y: 0 }, data: { label: 'Video 1', nodeType: 'video', status: 'completed', outputAssets: [vid1] } },
      { id: 'vid-2', type: 'video', position: { x: 200, y: 120 }, data: { label: 'Video 2', nodeType: 'video', status: 'completed', outputAssets: [vid2] } },
      { id: 'voice-a', type: 'audio', position: { x: 200, y: layout === 'single-reversed' ? 360 : 240 }, data: { label: 'Voice A', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voiceA] } },
      { id: 'voice-b', type: 'audio', position: { x: 200, y: layout === 'single-reversed' ? 240 : 360 }, data: { label: 'Voice B', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voiceB] } },
      { id: 'editor', type: 'editor', position: { x: 500, y: 0 }, data: { label: 'Editor', nodeType: 'editor', status: 'idle', width: 160, height: 90, aspectRatio: '16:9' } },
    ];
    const edges: CanvasDocument['edges'] = [
      ...scriptNodes.map((n, i) => ({ id: `e-script-${i}`, source: n.id, target: 'editor' })),
      { id: 'e-v1', source: 'vid-1', target: 'editor' },
      { id: 'e-v2', source: 'vid-2', target: 'editor' },
      { id: 'e-va', source: 'voice-a', target: 'editor' },
      { id: 'e-vb', source: 'voice-b', target: 'editor' },
    ];
    const saved = await server.store.updateCanvas(project.id, canvas.id, { nodes, edges });
    const mp4 = await stitchCanvas(project.id, saved, { nodeId: 'editor' });
    const { srt, pcm } = await inspectRenderedMp4(mp4);

    if (layout === 'single-reversed') {
      assert.match(srt, /00:00:00,000 --> .*\r?\nCaption B[\s\S]*00:00:01,000 --> .*\r?\nCaption A/);
      assert.equal(toneAudible(pcm, 0.1, 600), true, 'clip 0 must play bound B voice (600Hz)');
      assert.equal(toneAudible(pcm, 1.1, 400), true, 'unclaimed clip 1 must play detached A voice (400Hz)');
    } else {
      assert.match(srt, /00:00:00,000 --> .*\r?\nCaption A[\s\S]*00:00:01,000 --> .*\r?\nCaption B/);
      assert.equal(toneAudible(pcm, 0.1, 400), true, 'unclaimed clip 0 must play detached A voice (400Hz)');
      assert.equal(toneAudible(pcm, 1.1, 600), true, 'clip 1 must play bound B voice (600Hz)');
    }
  });
}

test('#940 regression: disconnected draft referencing a directly connected recording does not suppress inferred-caption editor narration', async t => {
  const { server, clipBytes, seedAsset, stitchCanvas } = await setupBundleFixture(t);
  const { project, canvas } = await server.store.createProject({ name: 'Disconnected Draft Audio' });

  const vid1 = await seedAsset(project.id, project.rootDir, 'assets/videos/v1.mp4', clipBytes, {
    kind: 'video', name: 'v1.mp4', durationSec: 1,
  });
  const voice = await seedAsset(project.id, project.rootDir, 'assets/audio/voice.wav', makeToneWav(400, 0.5), {
    kind: 'audio', name: 'voice.wav', durationSec: 0.5, role: 'voiceover',
  });

  const baseNodes: CanvasNode[] = [
    {
      id: 'inferred-script', type: 'script', position: { x: 0, y: 0 },
      data: {
        label: 'Main Script', nodeType: 'script', status: 'completed',
        scriptShots: [{ id: 's1', index: 1, title: 'Shot 1', scene: 'Main', visualPrompt: 'Main', durationSec: 1, dialogue: 'Inferred caption' }],
      },
    },
    { id: 'vid-1', type: 'video', position: { x: 200, y: 0 }, data: { label: 'Video 1', nodeType: 'video', status: 'completed', outputAssets: [vid1] } },
    { id: 'voice-400', type: 'audio', position: { x: 200, y: 150 }, data: { label: 'Direct Voice', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voice] } },
    { id: 'editor', type: 'editor', position: { x: 500, y: 0 }, data: { label: 'Editor', nodeType: 'editor', status: 'idle', width: 160, height: 90, aspectRatio: '16:9' } },
  ];
  const baseEdges: CanvasDocument['edges'] = [
    { id: 'e-script-v1', source: 'inferred-script', target: 'vid-1' },
    { id: 'e-v1-ed', source: 'vid-1', target: 'editor' },
    { id: 'e-voice-ed', source: 'voice-400', target: 'editor' },
  ];

  const withoutDraft = await server.store.updateCanvas(project.id, canvas.id, { nodes: baseNodes, edges: baseEdges });
  const beforeRender = await inspectRenderedMp4(await stitchCanvas(project.id, withoutDraft, { nodeId: 'editor' }));
  assert.match(beforeRender.srt, /00:00:00,000 --> .*\r?\nInferred caption/);
  assert.equal(toneAudible(beforeRender.pcm, 0.1, 400), true, 'baseline render must keep directly connected 400Hz voice');

  const draftNode: CanvasNode = {
    id: 'disconnected-draft', type: 'script', position: { x: 0, y: 300 },
    data: {
      label: 'Disconnected Draft', nodeType: 'script', status: 'completed',
      scriptShots: [{
        id: 'draft-1', index: 1, title: 'Draft A', scene: 'Draft', visualPrompt: 'Draft',
        durationSec: 1, dialogue: 'Draft caption', visualBindingDetached: true, audioNodeId: 'voice-400',
      }],
    },
  };
  const withDraft = await server.store.updateCanvas(project.id, canvas.id, {
    nodes: [...baseNodes, draftNode],
    edges: baseEdges,
  });
  const afterRender = await inspectRenderedMp4(await stitchCanvas(project.id, withDraft, { nodeId: 'editor' }));
  assert.equal(afterRender.srt, beforeRender.srt, 'adding a disconnected draft must leave captions unchanged');
  assert.equal(toneAudible(afterRender.pcm, 0.1, 400), true, 'adding a disconnected draft must not suppress directly connected 400Hz voice');
});

for (const audioOrder of [['c', 'b', 'a'], ['b', 'a', 'c']] as const) {
  test(`#940 regression: imported ZIP preserves complete bound narration when recording nodes are in ${audioOrder.join(',')} order`, async t => {
    const { server, clipBytes, seedAsset, stitchCanvas } = await setupBundleFixture(t);
    const { project: srcProject, canvas: srcCanvas } = await server.store.createProject({ name: `Out-of-order ${audioOrder.join('')}` });

    const vidA = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/videos/va.mp4', clipBytes, {
      kind: 'video', name: 'va.mp4', durationSec: 1,
    });
    const vidB = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/videos/vb.mp4', clipBytes, {
      kind: 'video', name: 'vb.mp4', durationSec: 1,
    });
    const vidC = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/videos/vc.mp4', clipBytes, {
      kind: 'video', name: 'vc.mp4', durationSec: 1,
    });
    const voiceA = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/audio/va.wav', makeToneWav(400, 0.7), {
      kind: 'audio', name: 'va.wav', durationSec: 0.7, role: 'voiceover',
    });
    const voiceB = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/audio/vb.wav', makeToneWav(600, 0.7), {
      kind: 'audio', name: 'vb.wav', durationSec: 0.7, role: 'voiceover',
    });
    const voiceC = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/audio/vc.wav', makeToneWav(800, 0.7), {
      kind: 'audio', name: 'vc.wav', durationSec: 0.7, role: 'voiceover',
    });

    const audioSpecs = {
      a: { id: 'aud-a', label: 'Voice A', asset: voiceA },
      b: { id: 'aud-b', label: 'Voice B', asset: voiceB },
      c: { id: 'aud-c', label: 'Voice C', asset: voiceC },
    };

    const audioNodes: CanvasNode[] = audioOrder.map((key, idx) => ({
      id: audioSpecs[key].id,
      type: 'audio',
      position: { x: 100 + idx * 120, y: 200 },
      data: {
        label: audioSpecs[key].label,
        nodeType: 'audio',
        status: 'completed',
        audioTrackKind: 'voiceover',
        outputAssets: [audioSpecs[key].asset],
      },
    }));

    const nodes: CanvasNode[] = [
      {
        id: 'script-1',
        type: 'script',
        position: { x: 0, y: 0 },
        data: {
          label: 'Three-shot Script',
          nodeType: 'script',
          status: 'completed',
          scriptShots: [
            { id: 'sa', index: 1, title: 'Shot A', scene: 'A', visualPrompt: 'A', durationSec: 1, dialogue: 'Caption A', videoNodeId: 'vid-a', audioNodeId: 'aud-a' },
            { id: 'sb', index: 2, title: 'Shot B', scene: 'B', visualPrompt: 'B', durationSec: 1, dialogue: 'Caption B', videoNodeId: 'vid-b', audioNodeId: 'aud-b' },
            { id: 'sc', index: 3, title: 'Shot C', scene: 'C', visualPrompt: 'C', durationSec: 1, dialogue: 'Caption C', videoNodeId: 'vid-c', audioNodeId: 'aud-c' },
          ],
        },
      },
      { id: 'vid-a', type: 'video', position: { x: 100, y: 0 }, data: { label: 'Clip A', nodeType: 'video', status: 'completed', outputAssets: [vidA] } },
      { id: 'vid-b', type: 'video', position: { x: 220, y: 0 }, data: { label: 'Clip B', nodeType: 'video', status: 'completed', outputAssets: [vidB] } },
      { id: 'vid-c', type: 'video', position: { x: 340, y: 0 }, data: { label: 'Clip C', nodeType: 'video', status: 'completed', outputAssets: [vidC] } },
      ...audioNodes,
      { id: 'editor', type: 'editor', position: { x: 600, y: 0 }, data: { label: 'Editor', nodeType: 'editor', status: 'idle', width: 160, height: 90, aspectRatio: '16:9' } },
    ];
    const edges: CanvasDocument['edges'] = [
      { id: 'e-s-ed', source: 'script-1', target: 'editor' },
      { id: 'e-va-ed', source: 'vid-a', target: 'editor' },
      { id: 'e-vb-ed', source: 'vid-b', target: 'editor' },
      { id: 'e-vc-ed', source: 'vid-c', target: 'editor' },
      ...audioOrder.map(key => ({ id: `e-${key}-ed`, source: audioSpecs[key].id, target: 'editor' })),
    ];

    await server.store.updateCanvas(srcProject.id, srcCanvas.id, { nodes, edges });
    const { buffer: zipBuffer } = await exportProjectZip(server.store, srcProject.id);
    const { project: dstProject } = await server.store.createProject({ name: `Imported ${audioOrder.join('')}` });
    const imported = await importCanvasFromZip(server.store, dstProject.id, zipBuffer);
    const importedEditor = imported.nodes.find(n => n.type === 'editor');
    assert.ok(importedEditor, 'imported canvas must have editor node');

    const { srt, pcm } = await inspectRenderedMp4(await stitchCanvas(dstProject.id, imported, { nodeId: importedEditor.id }));
    assert.match(srt, /00:00:00,000 --> .*\r?\nCaption A[\s\S]*00:00:01,000 --> .*\r?\nCaption B[\s\S]*00:00:02,000 --> .*\r?\nCaption C/);

    // Check both near the start and near the end of each 0.7s recording to rule out truncation.
    assert.equal(toneAudible(pcm, 0.1, 400), true, 'clip A start must play 400Hz');
    assert.equal(toneAudible(pcm, 0.55, 400), true, 'clip A tail must not be truncated');
    assert.equal(toneAudible(pcm, 1.1, 600), true, 'clip B start must play 600Hz');
    assert.equal(toneAudible(pcm, 1.55, 600), true, 'clip B tail must not be truncated');
    assert.equal(toneAudible(pcm, 2.1, 800), true, 'clip C start must play 800Hz');
    assert.equal(toneAudible(pcm, 2.55, 800), true, 'clip C tail must not be truncated');
  });
}

for (const variant of [
  { name: 'between-bound-direct', order: ['b', 'standalone', 'c'] as const, directScript: true },
  { name: 'after-bound-direct', order: ['b', 'c', 'standalone'] as const, directScript: true },
  { name: 'between-bound-inferred', order: ['b', 'standalone', 'c'] as const, directScript: false },
  { name: 'after-bound-inferred', order: ['c', 'b', 'standalone'] as const, directScript: false },
]) {
  test(`#940 regression (${variant.name}): imported ZIP keeps standalone narration on unclaimed clip A and aligns bound B and C`, async t => {
    const { server, clipBytes, seedAsset, stitchCanvas } = await setupBundleFixture(t);
    const { project: srcProject, canvas: srcCanvas } = await server.store.createProject({ name: `Mixed ${variant.name}` });

    const vidA = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/videos/va.mp4', clipBytes, {
      kind: 'video', name: 'va.mp4', durationSec: 1,
    });
    const vidB = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/videos/vb.mp4', clipBytes, {
      kind: 'video', name: 'vb.mp4', durationSec: 1,
    });
    const vidC = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/videos/vc.mp4', clipBytes, {
      kind: 'video', name: 'vc.mp4', durationSec: 1,
    });
    const standalone = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/audio/standalone.wav', makeToneWav(400, 0.7), {
      kind: 'audio', name: 'standalone.wav', durationSec: 0.7, role: 'voiceover',
    });
    const voiceB = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/audio/vb.wav', makeToneWav(600, 0.7), {
      kind: 'audio', name: 'vb.wav', durationSec: 0.7, role: 'voiceover',
    });
    const voiceC = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/audio/vc.wav', makeToneWav(800, 0.7), {
      kind: 'audio', name: 'vc.wav', durationSec: 0.7, role: 'voiceover',
    });

    const audioSpecs = {
      standalone: { id: 'aud-standalone', label: 'Standalone Voice', asset: standalone },
      b: { id: 'aud-b', label: 'Voice B', asset: voiceB },
      c: { id: 'aud-c', label: 'Voice C', asset: voiceC },
    };

    const audioNodes: CanvasNode[] = variant.order.map((key, idx) => ({
      id: audioSpecs[key].id,
      type: 'audio',
      position: { x: 100 + idx * 120, y: 200 },
      data: {
        label: audioSpecs[key].label,
        nodeType: 'audio',
        status: 'completed',
        audioTrackKind: 'voiceover',
        outputAssets: [audioSpecs[key].asset],
      },
    }));

    const nodes: CanvasNode[] = [
      {
        id: 'script-1',
        type: 'script',
        position: { x: 0, y: 0 },
        data: {
          label: 'Partial Bound Script',
          nodeType: 'script',
          status: 'completed',
          scriptShots: [
            { id: 'sb', index: 1, title: 'Shot B', scene: 'B', visualPrompt: 'B', durationSec: 1, dialogue: 'Caption B', videoNodeId: 'vid-b', audioNodeId: 'aud-b' },
            { id: 'sc', index: 2, title: 'Shot C', scene: 'C', visualPrompt: 'C', durationSec: 1, dialogue: 'Caption C', videoNodeId: 'vid-c', audioNodeId: 'aud-c' },
          ],
        },
      },
      { id: 'vid-a', type: 'video', position: { x: 100, y: 0 }, data: { label: 'Clip A', nodeType: 'video', status: 'completed', outputAssets: [vidA] } },
      { id: 'vid-b', type: 'video', position: { x: 220, y: 0 }, data: { label: 'Clip B', nodeType: 'video', status: 'completed', outputAssets: [vidB] } },
      { id: 'vid-c', type: 'video', position: { x: 340, y: 0 }, data: { label: 'Clip C', nodeType: 'video', status: 'completed', outputAssets: [vidC] } },
      ...audioNodes,
      { id: 'editor', type: 'editor', position: { x: 600, y: 0 }, data: { label: 'Editor', nodeType: 'editor', status: 'idle', width: 160, height: 90, aspectRatio: '16:9' } },
    ];
    const edges: CanvasDocument['edges'] = [
      ...(variant.directScript ? [{ id: 'e-s-ed', source: 'script-1', target: 'editor' }] : []),
      { id: 'e-va-ed', source: 'vid-a', target: 'editor' },
      { id: 'e-vb-ed', source: 'vid-b', target: 'editor' },
      { id: 'e-vc-ed', source: 'vid-c', target: 'editor' },
      ...variant.order.map(key => ({ id: `e-${key}-ed`, source: audioSpecs[key].id, target: 'editor' })),
    ];

    await server.store.updateCanvas(srcProject.id, srcCanvas.id, { nodes, edges });
    const { buffer: zipBuffer } = await exportProjectZip(server.store, srcProject.id);
    const { project: dstProject } = await server.store.createProject({ name: `Imported ${variant.name}` });
    const imported = await importCanvasFromZip(server.store, dstProject.id, zipBuffer);
    const importedEditor = imported.nodes.find(n => n.type === 'editor');
    assert.ok(importedEditor, 'imported canvas must have editor node');

    const { srt, pcm } = await inspectRenderedMp4(await stitchCanvas(dstProject.id, imported, { nodeId: importedEditor.id }));
    assert.match(srt, /00:00:01,000 --> .*\r?\nCaption B[\s\S]*00:00:02,000 --> .*\r?\nCaption C/);

    // Clip A (0-1s) gets standalone 400Hz; clip B (1-2s) gets 600Hz; clip C (2-3s) gets 800Hz.
    assert.equal(toneAudible(pcm, 0.1, 400), true, 'clip A start must play standalone 400Hz');
    assert.equal(toneAudible(pcm, 0.55, 400), true, 'clip A tail must not be truncated');
    assert.equal(toneAudible(pcm, 1.1, 600), true, 'clip B start must play bound 600Hz');
    assert.equal(toneAudible(pcm, 1.55, 600), true, 'clip B tail must not be truncated');
    assert.equal(toneAudible(pcm, 2.1, 800), true, 'clip C start must play bound 800Hz');
    assert.equal(toneAudible(pcm, 2.55, 800), true, 'clip C tail must not be truncated');
  });
}

for (const directScript of [true, false]) {
  test(`#940 regression (${directScript ? 'direct' : 'inferred'}): 2.3s standalone narration skips 1s clip A to land on 3s clip C so bound B stays aligned at 1s`, async t => {
    const { server, clipBytes, seedAsset, stitchCanvas } = await setupBundleFixture(t);
    const { project, canvas } = await server.store.createProject({ name: `Long Gap ${directScript}` });

    const longClipFile = path.join(project.rootDir, 'long-clip-src.mp4');
    await exec('ffmpeg', [
      '-f', 'lavfi', '-i', 'color=c=green:s=160x90:d=3:r=24',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', longClipFile,
    ]);
    const longClipBytes = await readFile(longClipFile);

    const vidA = await seedAsset(project.id, project.rootDir, 'assets/videos/va.mp4', clipBytes, {
      kind: 'video', name: 'va.mp4', durationSec: 1,
    });
    const vidB = await seedAsset(project.id, project.rootDir, 'assets/videos/vb.mp4', clipBytes, {
      kind: 'video', name: 'vb.mp4', durationSec: 1,
    });
    const vidC = await seedAsset(project.id, project.rootDir, 'assets/videos/vc.mp4', longClipBytes, {
      kind: 'video', name: 'vc.mp4', durationSec: 3,
    });
    const voiceB = await seedAsset(project.id, project.rootDir, 'assets/audio/vb.wav', makeToneWav(600, 0.7), {
      kind: 'audio', name: 'vb.wav', durationSec: 0.7, role: 'voiceover',
    });
    const longStandalone = await seedAsset(project.id, project.rootDir, 'assets/audio/long-standalone.wav', makeToneWav(400, 2.3), {
      kind: 'audio', name: 'long-standalone.wav', durationSec: 2.3, role: 'voiceover',
    });

    const nodes: CanvasNode[] = [
      {
        id: 'script-1',
        type: 'script',
        position: { x: 0, y: 0 },
        data: {
          label: 'Bound B Script',
          nodeType: 'script',
          status: 'completed',
          scriptShots: [
            { id: 'sb', index: 1, title: 'Shot B', scene: 'B', visualPrompt: 'B', durationSec: 1, dialogue: 'Caption B', videoNodeId: 'vid-b', audioNodeId: 'aud-b' },
          ],
        },
      },
      { id: 'vid-a', type: 'video', position: { x: 100, y: 0 }, data: { label: 'Clip A', nodeType: 'video', status: 'completed', outputAssets: [vidA] } },
      { id: 'vid-b', type: 'video', position: { x: 220, y: 0 }, data: { label: 'Clip B', nodeType: 'video', status: 'completed', outputAssets: [vidB] } },
      { id: 'vid-c', type: 'video', position: { x: 340, y: 0 }, data: { label: 'Clip C', nodeType: 'video', status: 'completed', outputAssets: [vidC] } },
      { id: 'aud-b', type: 'audio', position: { x: 100, y: 200 }, data: { label: 'Voice B', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voiceB] } },
      { id: 'aud-standalone', type: 'audio', position: { x: 220, y: 200 }, data: { label: 'Long Standalone', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [longStandalone] } },
      { id: 'editor', type: 'editor', position: { x: 600, y: 0 }, data: { label: 'Editor', nodeType: 'editor', status: 'idle', width: 160, height: 90, aspectRatio: '16:9' } },
    ];
    const edges: CanvasDocument['edges'] = [
      ...(directScript ? [{ id: 'e-s-ed', source: 'script-1', target: 'editor' }] : []),
      { id: 'e-va-ed', source: 'vid-a', target: 'editor' },
      { id: 'e-vb-ed', source: 'vid-b', target: 'editor' },
      { id: 'e-vc-ed', source: 'vid-c', target: 'editor' },
      { id: 'e-b-ed', source: 'aud-b', target: 'editor' },
      { id: 'e-st-ed', source: 'aud-standalone', target: 'editor' },
    ];

    const updated = await server.store.updateCanvas(project.id, canvas.id, { nodes, edges });
    const { srt, pcm } = await inspectRenderedMp4(await stitchCanvas(project.id, updated, { nodeId: 'editor' }));

    assert.match(srt, /00:00:01,000 --> .*\r?\nCaption B/);
    assert.equal(toneAudible(pcm, 0.2, 400), false, 'clip A must stay silent instead of delaying bound B');
    assert.equal(toneAudible(pcm, 1.1, 600), true, 'bound B voice (600Hz) must play aligned with clip B at 1s');
    assert.equal(toneAudible(pcm, 1.55, 600), true, 'bound B voice tail must play completely');
    assert.equal(toneAudible(pcm, 2.1, 400), true, '2.3s standalone voice (400Hz) must start on clip C at 2s');
    assert.equal(toneAudible(pcm, 4.15, 400), true, '2.3s standalone voice must play through to 4.3s without truncation');
  });
}

for (const directScript of [true, false]) {
  test(`#940 regression (${directScript ? 'direct' : 'inferred'}): multiple standalone recordings respect cumulative time so bound clip 3 stays at 2s`, async t => {
    const { server, clipBytes, seedAsset, stitchCanvas } = await setupBundleFixture(t);
    const { project, canvas } = await server.store.createProject({ name: `Multi Standalone ${directScript}` });

    const vidA = await seedAsset(project.id, project.rootDir, 'assets/videos/va.mp4', clipBytes, { kind: 'video', name: 'va.mp4', durationSec: 1 });
    const vidB = await seedAsset(project.id, project.rootDir, 'assets/videos/vb.mp4', clipBytes, { kind: 'video', name: 'vb.mp4', durationSec: 1 });
    const vidC = await seedAsset(project.id, project.rootDir, 'assets/videos/vc.mp4', clipBytes, { kind: 'video', name: 'vc.mp4', durationSec: 1 });
    const vidD = await seedAsset(project.id, project.rootDir, 'assets/videos/vd.mp4', clipBytes, { kind: 'video', name: 'vd.mp4', durationSec: 1 });
    const st1 = await seedAsset(project.id, project.rootDir, 'assets/audio/st1.wav', makeToneWav(400, 1.4), {
      kind: 'audio', name: 'st1.wav', durationSec: 1.4, role: 'voiceover',
    });
    const st2 = await seedAsset(project.id, project.rootDir, 'assets/audio/st2.wav', makeToneWav(800, 0.8), {
      kind: 'audio', name: 'st2.wav', durationSec: 0.8, role: 'voiceover',
    });
    const voiceC = await seedAsset(project.id, project.rootDir, 'assets/audio/vc.wav', makeToneWav(600, 0.7), {
      kind: 'audio', name: 'vc.wav', durationSec: 0.7, role: 'voiceover',
    });

    const nodes: CanvasNode[] = [
      {
        id: 'script-1',
        type: 'script',
        position: { x: 0, y: 0 },
        data: {
          label: 'Bound C Script',
          nodeType: 'script',
          status: 'completed',
          scriptShots: [
            { id: 'sc', index: 1, title: 'Shot C', scene: 'C', visualPrompt: 'C', durationSec: 1, dialogue: 'Caption C', videoNodeId: 'vid-c', audioNodeId: 'aud-c' },
          ],
        },
      },
      { id: 'vid-a', type: 'video', position: { x: 100, y: 0 }, data: { label: 'Clip A', nodeType: 'video', status: 'completed', outputAssets: [vidA] } },
      { id: 'vid-b', type: 'video', position: { x: 200, y: 0 }, data: { label: 'Clip B', nodeType: 'video', status: 'completed', outputAssets: [vidB] } },
      { id: 'vid-c', type: 'video', position: { x: 300, y: 0 }, data: { label: 'Clip C', nodeType: 'video', status: 'completed', outputAssets: [vidC] } },
      { id: 'vid-d', type: 'video', position: { x: 400, y: 0 }, data: { label: 'Clip D', nodeType: 'video', status: 'completed', outputAssets: [vidD] } },
      { id: 'aud-st1', type: 'audio', position: { x: 100, y: 200 }, data: { label: 'Standalone 1', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [st1] } },
      { id: 'aud-c', type: 'audio', position: { x: 200, y: 200 }, data: { label: 'Voice C', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voiceC] } },
      { id: 'aud-st2', type: 'audio', position: { x: 300, y: 200 }, data: { label: 'Standalone 2', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [st2] } },
      { id: 'editor', type: 'editor', position: { x: 600, y: 0 }, data: { label: 'Editor', nodeType: 'editor', status: 'idle', width: 160, height: 90, aspectRatio: '16:9' } },
    ];
    const edges: CanvasDocument['edges'] = [
      ...(directScript ? [{ id: 'e-s-ed', source: 'script-1', target: 'editor' }] : []),
      { id: 'e-va-ed', source: 'vid-a', target: 'editor' },
      { id: 'e-vb-ed', source: 'vid-b', target: 'editor' },
      { id: 'e-vc-ed', source: 'vid-c', target: 'editor' },
      { id: 'e-vd-ed', source: 'vid-d', target: 'editor' },
      { id: 'e-st1-ed', source: 'aud-st1', target: 'editor' },
      { id: 'e-c-ed', source: 'aud-c', target: 'editor' },
      { id: 'e-st2-ed', source: 'aud-st2', target: 'editor' },
    ];

    const updated = await server.store.updateCanvas(project.id, canvas.id, { nodes, edges });
    const { srt, pcm } = await inspectRenderedMp4(await stitchCanvas(project.id, updated, { nodeId: 'editor' }));

    assert.match(srt, /00:00:02,000 --> .*\r?\nCaption C/);
    assert.equal(toneAudible(pcm, 0.1, 400), true, 'standalone 1 (400Hz) must play from 0s');
    assert.equal(toneAudible(pcm, 1.25, 400), true, 'standalone 1 tail must play through 1.4s');
    assert.equal(toneAudible(pcm, 2.1, 600), true, 'bound C (600Hz) must start at 2s aligned with Caption C');
    assert.equal(toneAudible(pcm, 2.55, 600), true, 'bound C tail must finish cleanly');
    assert.equal(toneAudible(pcm, 3.1, 800), true, 'standalone 2 (800Hz) must move to clip D at 3s instead of delaying C');
    assert.equal(toneAudible(pcm, 3.65, 800), true, 'standalone 2 tail must finish cleanly');
  });
}

test('#940 regression: 1.1s standalone before 0.9s bound clip B keeps playable order instead of truncating after video end', async t => {
  const { server, clipBytes, seedAsset, stitchCanvas } = await setupBundleFixture(t);
  const { project, canvas } = await server.store.createProject({ name: 'Tight 2-Clip Fit' });

  const vidA = await seedAsset(project.id, project.rootDir, 'assets/videos/va.mp4', clipBytes, { kind: 'video', name: 'va.mp4', durationSec: 1 });
  const vidB = await seedAsset(project.id, project.rootDir, 'assets/videos/vb.mp4', clipBytes, { kind: 'video', name: 'vb.mp4', durationSec: 1 });
  const st = await seedAsset(project.id, project.rootDir, 'assets/audio/st.wav', makeToneWav(400, 1.1), {
    kind: 'audio', name: 'st.wav', durationSec: 1.1, role: 'voiceover',
  });
  const voiceB = await seedAsset(project.id, project.rootDir, 'assets/audio/vb.wav', makeToneWav(600, 0.9), {
    kind: 'audio', name: 'vb.wav', durationSec: 0.9, role: 'voiceover',
  });

  const nodes: CanvasNode[] = [
    {
      id: 'script-1',
      type: 'script',
      position: { x: 0, y: 0 },
      data: {
        label: 'Bound B Script',
        nodeType: 'script',
        status: 'completed',
        scriptShots: [
          { id: 'sb', index: 1, title: 'Shot B', scene: 'B', visualPrompt: 'B', durationSec: 1, dialogue: 'Caption B', videoNodeId: 'vid-b', audioNodeId: 'aud-b' },
        ],
      },
    },
    { id: 'vid-a', type: 'video', position: { x: 100, y: 0 }, data: { label: 'Clip A', nodeType: 'video', status: 'completed', outputAssets: [vidA] } },
    { id: 'vid-b', type: 'video', position: { x: 220, y: 0 }, data: { label: 'Clip B', nodeType: 'video', status: 'completed', outputAssets: [vidB] } },
    { id: 'aud-st', type: 'audio', position: { x: 100, y: 200 }, data: { label: 'Standalone 1.1s', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [st] } },
    { id: 'aud-b', type: 'audio', position: { x: 220, y: 200 }, data: { label: 'Voice B 0.9s', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voiceB] } },
    { id: 'editor', type: 'editor', position: { x: 500, y: 0 }, data: { label: 'Editor', nodeType: 'editor', status: 'idle', width: 160, height: 90, aspectRatio: '16:9' } },
  ];
  const edges: CanvasDocument['edges'] = [
    { id: 'e-s-ed', source: 'script-1', target: 'editor' },
    { id: 'e-va-ed', source: 'vid-a', target: 'editor' },
    { id: 'e-vb-ed', source: 'vid-b', target: 'editor' },
    { id: 'e-st-ed', source: 'aud-st', target: 'editor' },
    { id: 'e-b-ed', source: 'aud-b', target: 'editor' },
  ];

  const updated = await server.store.updateCanvas(project.id, canvas.id, { nodes, edges });
  const { srt, pcm } = await inspectRenderedMp4(await stitchCanvas(project.id, updated, { nodeId: 'editor' }));

  assert.match(srt, /00:00:01,000 --> .*\r?\nCaption B/);
  assert.equal(toneAudible(pcm, 0.1, 400), true, '1.1s standalone (400Hz) must start at 0s');
  assert.equal(toneAudible(pcm, 0.95, 400), true, '1.1s standalone tail must remain audible through 1.1s');
  assert.equal(toneAudible(pcm, 1.15, 600), true, '0.9s bound B (600Hz) must play after standalone');
  assert.equal(toneAudible(pcm, 1.85, 600), true, '0.9s bound B tail must remain audible through end of video');
});

for (const directScript of [true, false]) {
  test(`#940 regression (${directScript ? 'direct' : 'inferred'}): moving an earlier standalone recording does not truncate a later 1.8s recording`, async t => {
    const { server, clipBytes, seedAsset, stitchCanvas } = await setupBundleFixture(t);
    const { project, canvas } = await server.store.createProject({ name: `Preserve Later ${directScript}` });

    const vidA = await seedAsset(project.id, project.rootDir, 'assets/videos/va.mp4', clipBytes, { kind: 'video', name: 'va.mp4', durationSec: 1 });
    const vidB = await seedAsset(project.id, project.rootDir, 'assets/videos/vb.mp4', clipBytes, { kind: 'video', name: 'vb.mp4', durationSec: 1 });
    const vidC = await seedAsset(project.id, project.rootDir, 'assets/videos/vc.mp4', clipBytes, { kind: 'video', name: 'vc.mp4', durationSec: 1 });
    const vidD = await seedAsset(project.id, project.rootDir, 'assets/videos/vd.mp4', clipBytes, { kind: 'video', name: 'vd.mp4', durationSec: 1 });
    const st1 = await seedAsset(project.id, project.rootDir, 'assets/audio/st1.wav', makeToneWav(400, 1.05), {
      kind: 'audio', name: 'st1.wav', durationSec: 1.05, role: 'voiceover',
    });
    const voiceB = await seedAsset(project.id, project.rootDir, 'assets/audio/vb.wav', makeToneWav(600, 0.7), {
      kind: 'audio', name: 'vb.wav', durationSec: 0.7, role: 'voiceover',
    });
    const st2 = await seedAsset(project.id, project.rootDir, 'assets/audio/st2.wav', makeToneWav(800, 1.8), {
      kind: 'audio', name: 'st2.wav', durationSec: 1.8, role: 'voiceover',
    });

    const nodes: CanvasNode[] = [
      {
        id: 'script-1',
        type: 'script',
        position: { x: 0, y: 0 },
        data: {
          label: 'Bound B Script',
          nodeType: 'script',
          status: 'completed',
          scriptShots: [
            { id: 'sb', index: 1, title: 'Shot B', scene: 'B', visualPrompt: 'B', durationSec: 1, dialogue: 'Caption B', videoNodeId: 'vid-b', audioNodeId: 'aud-b' },
          ],
        },
      },
      { id: 'vid-a', type: 'video', position: { x: 100, y: 0 }, data: { label: 'Clip A', nodeType: 'video', status: 'completed', outputAssets: [vidA] } },
      { id: 'vid-b', type: 'video', position: { x: 200, y: 0 }, data: { label: 'Clip B', nodeType: 'video', status: 'completed', outputAssets: [vidB] } },
      { id: 'vid-c', type: 'video', position: { x: 300, y: 0 }, data: { label: 'Clip C', nodeType: 'video', status: 'completed', outputAssets: [vidC] } },
      { id: 'vid-d', type: 'video', position: { x: 400, y: 0 }, data: { label: 'Clip D', nodeType: 'video', status: 'completed', outputAssets: [vidD] } },
      { id: 'aud-st1', type: 'audio', position: { x: 100, y: 200 }, data: { label: 'Standalone 1.05s', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [st1] } },
      { id: 'aud-b', type: 'audio', position: { x: 200, y: 200 }, data: { label: 'Voice B', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voiceB] } },
      { id: 'aud-st2', type: 'audio', position: { x: 300, y: 200 }, data: { label: 'Final 1.8s', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [st2] } },
      { id: 'editor', type: 'editor', position: { x: 600, y: 0 }, data: { label: 'Editor', nodeType: 'editor', status: 'idle', width: 160, height: 90, aspectRatio: '16:9' } },
    ];
    const edges: CanvasDocument['edges'] = [
      ...(directScript ? [{ id: 'e-s-ed', source: 'script-1', target: 'editor' }] : []),
      { id: 'e-va-ed', source: 'vid-a', target: 'editor' },
      { id: 'e-vb-ed', source: 'vid-b', target: 'editor' },
      { id: 'e-vc-ed', source: 'vid-c', target: 'editor' },
      { id: 'e-vd-ed', source: 'vid-d', target: 'editor' },
      { id: 'e-st1-ed', source: 'aud-st1', target: 'editor' },
      { id: 'e-b-ed', source: 'aud-b', target: 'editor' },
      { id: 'e-st2-ed', source: 'aud-st2', target: 'editor' },
    ];

    const updated = await server.store.updateCanvas(project.id, canvas.id, { nodes, edges });
    const { srt, pcm } = await inspectRenderedMp4(await stitchCanvas(project.id, updated, { nodeId: 'editor' }));

    assert.match(srt, /00:00:01,000 --> .*\r?\nCaption B/);
    assert.equal(toneAudible(pcm, 0.1, 400), true, 'first standalone (400Hz) must play from 0s');
    assert.equal(toneAudible(pcm, 1.15, 600), true, 'bound B (600Hz) must play after first standalone');
    assert.equal(toneAudible(pcm, 2.1, 800), true, 'final 1.8s standalone (800Hz) must start at 2s');
    assert.equal(toneAudible(pcm, 3.65, 800), true, 'final 1.8s standalone tail must play through 3.8s without truncation');
  });
}

for (const overflowDur of [2.2, 2.99, 3.5]) {
  test(`#940 regression (${overflowDur}s overflow): bound clip 3 stays aligned at 2s while longer standalone fills the time before it`, async t => {
    const { server, clipBytes, seedAsset, stitchCanvas } = await setupBundleFixture(t);
    const { project, canvas } = await server.store.createProject({ name: `Overflow ${overflowDur}` });

    const vidA = await seedAsset(project.id, project.rootDir, 'assets/videos/va.mp4', clipBytes, { kind: 'video', name: 'va.mp4', durationSec: 1 });
    const vidB = await seedAsset(project.id, project.rootDir, 'assets/videos/vb.mp4', clipBytes, { kind: 'video', name: 'vb.mp4', durationSec: 1 });
    const vidC = await seedAsset(project.id, project.rootDir, 'assets/videos/vc.mp4', clipBytes, { kind: 'video', name: 'vc.mp4', durationSec: 1 });
    const vidD = await seedAsset(project.id, project.rootDir, 'assets/videos/vd.mp4', clipBytes, { kind: 'video', name: 'vd.mp4', durationSec: 1 });
    const voiceC = await seedAsset(project.id, project.rootDir, 'assets/audio/vc.wav', makeToneWav(600, 0.7), {
      kind: 'audio', name: 'vc.wav', durationSec: 0.7, role: 'voiceover',
    });
    const longSt = await seedAsset(project.id, project.rootDir, 'assets/audio/st.wav', makeToneWav(400, overflowDur), {
      kind: 'audio', name: 'st.wav', durationSec: overflowDur, role: 'voiceover',
    });

    const nodes: CanvasNode[] = [
      {
        id: 'script-1',
        type: 'script',
        position: { x: 0, y: 0 },
        data: {
          label: 'Bound C Script',
          nodeType: 'script',
          status: 'completed',
          scriptShots: [
            { id: 'sc', index: 1, title: 'Shot C', scene: 'C', visualPrompt: 'C', durationSec: 1, dialogue: 'Caption C', videoNodeId: 'vid-c', audioNodeId: 'aud-c' },
          ],
        },
      },
      { id: 'vid-a', type: 'video', position: { x: 100, y: 0 }, data: { label: 'Clip A', nodeType: 'video', status: 'completed', outputAssets: [vidA] } },
      { id: 'vid-b', type: 'video', position: { x: 200, y: 0 }, data: { label: 'Clip B', nodeType: 'video', status: 'completed', outputAssets: [vidB] } },
      { id: 'vid-c', type: 'video', position: { x: 300, y: 0 }, data: { label: 'Clip C', nodeType: 'video', status: 'completed', outputAssets: [vidC] } },
      { id: 'vid-d', type: 'video', position: { x: 400, y: 0 }, data: { label: 'Clip D', nodeType: 'video', status: 'completed', outputAssets: [vidD] } },
      { id: 'aud-c', type: 'audio', position: { x: 100, y: 200 }, data: { label: 'Voice C', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voiceC] } },
      { id: 'aud-st', type: 'audio', position: { x: 200, y: 200 }, data: { label: `Overflow ${overflowDur}s`, nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [longSt] } },
      { id: 'editor', type: 'editor', position: { x: 600, y: 0 }, data: { label: 'Editor', nodeType: 'editor', status: 'idle', width: 160, height: 90, aspectRatio: '16:9' } },
    ];
    const edges: CanvasDocument['edges'] = [
      { id: 'e-s-ed', source: 'script-1', target: 'editor' },
      { id: 'e-va-ed', source: 'vid-a', target: 'editor' },
      { id: 'e-vb-ed', source: 'vid-b', target: 'editor' },
      { id: 'e-vc-ed', source: 'vid-c', target: 'editor' },
      { id: 'e-vd-ed', source: 'vid-d', target: 'editor' },
      { id: 'e-c-ed', source: 'aud-c', target: 'editor' },
      { id: 'e-st-ed', source: 'aud-st', target: 'editor' },
    ];

    const updated = await server.store.updateCanvas(project.id, canvas.id, { nodes, edges });
    const { srt, pcm } = await inspectRenderedMp4(await stitchCanvas(project.id, updated, { nodeId: 'editor' }));

    assert.match(srt, /00:00:02,000 --> .*\r?\nCaption C/);
    assert.equal(toneAudible(pcm, 0.2, 400), true, 'overflow standalone must play where most of it can be heard');
    assert.equal(toneAudible(pcm, 1.85, 400), true, 'overflow standalone must play until bound C starts');
    assert.equal(toneAudible(pcm, 2.1, 400), false, 'overflow standalone must stop when bound C starts');
    assert.equal(toneAudible(pcm, 2.1, 600), true, 'bound C (600Hz) must remain aligned at 2s');
    assert.equal(toneAudible(pcm, 2.55, 600), true, 'bound C tail must play cleanly');
  });
}

for (const directScript of [true, false]) {
  test(`#940 regression (${directScript ? 'direct' : 'inferred'}): 3s/1s/1s/1s clips keep individually synchronized bound C at 4s`, async t => {
    const { server, clipBytes, seedAsset, stitchCanvas } = await setupBundleFixture(t);
    const { project, canvas } = await server.store.createProject({ name: `PerLine Sync ${directScript}` });

    const clip3File = path.join(project.rootDir, 'clip-3s-src.mp4');
    await exec('ffmpeg', [
      '-f', 'lavfi', '-i', 'color=c=red:s=160x90:d=3:r=24',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip3File,
    ]);
    const clip3Bytes = await readFile(clip3File);

    const vidA = await seedAsset(project.id, project.rootDir, 'assets/videos/va.mp4', clip3Bytes, { kind: 'video', name: 'va.mp4', durationSec: 3 });
    const vidB = await seedAsset(project.id, project.rootDir, 'assets/videos/vb.mp4', clipBytes, { kind: 'video', name: 'vb.mp4', durationSec: 1 });
    const vidC = await seedAsset(project.id, project.rootDir, 'assets/videos/vc.mp4', clipBytes, { kind: 'video', name: 'vc.mp4', durationSec: 1 });
    const vidD = await seedAsset(project.id, project.rootDir, 'assets/videos/vd.mp4', clipBytes, { kind: 'video', name: 'vd.mp4', durationSec: 1 });
    const voiceB = await seedAsset(project.id, project.rootDir, 'assets/audio/vb.wav', makeToneWav(500, 0.7), {
      kind: 'audio', name: 'vb.wav', durationSec: 0.7, role: 'voiceover',
    });
    const voiceC = await seedAsset(project.id, project.rootDir, 'assets/audio/vc.wav', makeToneWav(600, 0.7), {
      kind: 'audio', name: 'vc.wav', durationSec: 0.7, role: 'voiceover',
    });
    const st = await seedAsset(project.id, project.rootDir, 'assets/audio/st.wav', makeToneWav(400, 1.25), {
      kind: 'audio', name: 'st.wav', durationSec: 1.25, role: 'voiceover',
    });

    const nodes: CanvasNode[] = [
      {
        id: 'script-1',
        type: 'script',
        position: { x: 0, y: 0 },
        data: {
          label: 'Bound BC Script',
          nodeType: 'script',
          status: 'completed',
          scriptShots: [
            { id: 'sb', index: 1, title: 'Shot B', scene: 'B', visualPrompt: 'B', durationSec: 1, dialogue: 'Caption B', videoNodeId: 'vid-b', audioNodeId: 'aud-b' },
            { id: 'sc', index: 2, title: 'Shot C', scene: 'C', visualPrompt: 'C', durationSec: 1, dialogue: 'Caption C', videoNodeId: 'vid-c', audioNodeId: 'aud-c' },
          ],
        },
      },
      { id: 'vid-a', type: 'video', position: { x: 100, y: 0 }, data: { label: 'Clip A 3s', nodeType: 'video', status: 'completed', outputAssets: [vidA] } },
      { id: 'vid-b', type: 'video', position: { x: 200, y: 0 }, data: { label: 'Clip B', nodeType: 'video', status: 'completed', outputAssets: [vidB] } },
      { id: 'vid-c', type: 'video', position: { x: 300, y: 0 }, data: { label: 'Clip C', nodeType: 'video', status: 'completed', outputAssets: [vidC] } },
      { id: 'vid-d', type: 'video', position: { x: 400, y: 0 }, data: { label: 'Clip D', nodeType: 'video', status: 'completed', outputAssets: [vidD] } },
      { id: 'aud-b', type: 'audio', position: { x: 100, y: 200 }, data: { label: 'Voice B', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voiceB] } },
      { id: 'aud-c', type: 'audio', position: { x: 200, y: 200 }, data: { label: 'Voice C', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voiceC] } },
      { id: 'aud-st', type: 'audio', position: { x: 300, y: 200 }, data: { label: 'Standalone 1.25s', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [st] } },
      { id: 'editor', type: 'editor', position: { x: 600, y: 0 }, data: { label: 'Editor', nodeType: 'editor', status: 'idle', width: 160, height: 90, aspectRatio: '16:9' } },
    ];
    const edges: CanvasDocument['edges'] = [
      ...(directScript ? [{ id: 'e-s-ed', source: 'script-1', target: 'editor' }] : []),
      { id: 'e-va-ed', source: 'vid-a', target: 'editor' },
      { id: 'e-vb-ed', source: 'vid-b', target: 'editor' },
      { id: 'e-vc-ed', source: 'vid-c', target: 'editor' },
      { id: 'e-vd-ed', source: 'vid-d', target: 'editor' },
      { id: 'e-b-ed', source: 'aud-b', target: 'editor' },
      { id: 'e-c-ed', source: 'aud-c', target: 'editor' },
      { id: 'e-st-ed', source: 'aud-st', target: 'editor' },
    ];

    const updated = await server.store.updateCanvas(project.id, canvas.id, { nodes, edges });
    const { srt, pcm } = await inspectRenderedMp4(await stitchCanvas(project.id, updated, { nodeId: 'editor' }));

    assert.match(srt, /00:00:04,000 --> .*\r?\nCaption C/);
    assert.equal(toneAudible(pcm, 4.1, 600), true, 'bound C (600Hz) must remain synchronized at 4.0s');
    assert.equal(toneAudible(pcm, 4.55, 600), true, 'bound C tail must finish within clip C');
  });
}

for (const directScript of [true, false]) {
  test(`#940 regression (${directScript ? 'direct' : 'inferred'}): inaccurate stored clip durationSec=2 on a 1s clip does not truncate final 1.8s recording`, async t => {
    const { server, clipBytes, seedAsset, stitchCanvas } = await setupBundleFixture(t);
    const { project, canvas } = await server.store.createProject({ name: `Stale Duration ${directScript}` });

    const vidA = await seedAsset(project.id, project.rootDir, 'assets/videos/va.mp4', clipBytes, { kind: 'video', name: 'va.mp4', durationSec: 1 });
    const vidB = await seedAsset(project.id, project.rootDir, 'assets/videos/vb.mp4', clipBytes, { kind: 'video', name: 'vb.mp4', durationSec: 1 });
    const vidC = await seedAsset(project.id, project.rootDir, 'assets/videos/vc.mp4', clipBytes, { kind: 'video', name: 'vc.mp4', durationSec: 1 });
    // Stored metadata claims 2s, but actual footage is 1s.
    const vidD = await seedAsset(project.id, project.rootDir, 'assets/videos/vd.mp4', clipBytes, { kind: 'video', name: 'vd.mp4', durationSec: 2 });
    const st1 = await seedAsset(project.id, project.rootDir, 'assets/audio/st1.wav', makeToneWav(400, 1.05), {
      kind: 'audio', name: 'st1.wav', durationSec: 1.05, role: 'voiceover',
    });
    const voiceB = await seedAsset(project.id, project.rootDir, 'assets/audio/vb.wav', makeToneWav(600, 0.7), {
      kind: 'audio', name: 'vb.wav', durationSec: 0.7, role: 'voiceover',
    });
    const st2 = await seedAsset(project.id, project.rootDir, 'assets/audio/st2.wav', makeToneWav(800, 1.8), {
      kind: 'audio', name: 'st2.wav', durationSec: 1.8, role: 'voiceover',
    });

    const nodes: CanvasNode[] = [
      {
        id: 'script-1',
        type: 'script',
        position: { x: 0, y: 0 },
        data: {
          label: 'Bound B Script',
          nodeType: 'script',
          status: 'completed',
          scriptShots: [
            { id: 'sb', index: 1, title: 'Shot B', scene: 'B', visualPrompt: 'B', durationSec: 1, dialogue: 'Caption B', videoNodeId: 'vid-b', audioNodeId: 'aud-b' },
          ],
        },
      },
      { id: 'vid-a', type: 'video', position: { x: 100, y: 0 }, data: { label: 'Clip A', nodeType: 'video', status: 'completed', outputAssets: [vidA] } },
      { id: 'vid-b', type: 'video', position: { x: 200, y: 0 }, data: { label: 'Clip B', nodeType: 'video', status: 'completed', outputAssets: [vidB] } },
      { id: 'vid-c', type: 'video', position: { x: 300, y: 0 }, data: { label: 'Clip C', nodeType: 'video', status: 'completed', outputAssets: [vidC] } },
      { id: 'vid-d', type: 'video', position: { x: 400, y: 0 }, data: { label: 'Clip D', nodeType: 'video', status: 'completed', outputAssets: [vidD] } },
      { id: 'aud-st1', type: 'audio', position: { x: 100, y: 200 }, data: { label: 'Standalone 1.05s', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [st1] } },
      { id: 'aud-b', type: 'audio', position: { x: 200, y: 200 }, data: { label: 'Voice B', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voiceB] } },
      { id: 'aud-st2', type: 'audio', position: { x: 300, y: 200 }, data: { label: 'Final 1.8s', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [st2] } },
      { id: 'editor', type: 'editor', position: { x: 600, y: 0 }, data: { label: 'Editor', nodeType: 'editor', status: 'idle', width: 160, height: 90, aspectRatio: '16:9' } },
    ];
    const edges: CanvasDocument['edges'] = [
      ...(directScript ? [{ id: 'e-s-ed', source: 'script-1', target: 'editor' }] : []),
      { id: 'e-va-ed', source: 'vid-a', target: 'editor' },
      { id: 'e-vb-ed', source: 'vid-b', target: 'editor' },
      { id: 'e-vc-ed', source: 'vid-c', target: 'editor' },
      { id: 'e-vd-ed', source: 'vid-d', target: 'editor' },
      { id: 'e-st1-ed', source: 'aud-st1', target: 'editor' },
      { id: 'e-b-ed', source: 'aud-b', target: 'editor' },
      { id: 'e-st2-ed', source: 'aud-st2', target: 'editor' },
    ];

    const updated = await server.store.updateCanvas(project.id, canvas.id, { nodes, edges });
    const { srt, pcm } = await inspectRenderedMp4(await stitchCanvas(project.id, updated, { nodeId: 'editor' }));

    assert.match(srt, /00:00:01,000 --> .*\r?\nCaption B/);
    assert.equal(toneAudible(pcm, 2.1, 800), true, 'final 1.8s recording (800Hz) must start at 2s');
    assert.equal(toneAudible(pcm, 3.65, 800), true, 'final 1.8s recording must survive inaccurate durationSec metadata');
  });
}

test('#940 regression: imported ZIP with 1s/1s/3s/1s clips restores C caption/voice and packs trailing 2.9s standalone recording after C finishes', async t => {
  const { server, clipBytes, seedAsset, stitchCanvas } = await setupBundleFixture(t);
  const { project: srcProject, canvas: srcCanvas } = await server.store.createProject({ name: 'ZIP Same-Clip Pack' });

  const clip3File = path.join(srcProject.rootDir, 'clip-3s-pack.mp4');
  await exec('ffmpeg', [
    '-f', 'lavfi', '-i', 'color=c=purple:s=160x90:d=3:r=24',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip3File,
  ]);
  const clip3Bytes = await readFile(clip3File);

  const vidA = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/videos/va.mp4', clipBytes, { kind: 'video', name: 'va.mp4', durationSec: 1 });
  const vidB = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/videos/vb.mp4', clipBytes, { kind: 'video', name: 'vb.mp4', durationSec: 1 });
  const vidC = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/videos/vc.mp4', clip3Bytes, { kind: 'video', name: 'vc.mp4', durationSec: 3 });
  const vidD = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/videos/vd.mp4', clipBytes, { kind: 'video', name: 'vd.mp4', durationSec: 1 });
  const voiceC = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/audio/vc.wav', makeToneWav(600, 0.7), {
    kind: 'audio', name: 'vc.wav', durationSec: 0.7, role: 'voiceover',
  });
  const longSt = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/audio/st.wav', makeToneWav(400, 2.9), {
    kind: 'audio', name: 'st.wav', durationSec: 2.9, role: 'voiceover',
  });

  const nodes: CanvasNode[] = [
    {
      id: 'script-1',
      type: 'script',
      position: { x: 0, y: 0 },
      data: {
        label: 'Bound C Script',
        nodeType: 'script',
        status: 'completed',
        scriptShots: [
          { id: 'sc', index: 1, title: 'Shot C', scene: 'C', visualPrompt: 'C', durationSec: 3, dialogue: 'Caption C', videoNodeId: 'vid-c', audioNodeId: 'aud-c' },
        ],
      },
    },
    { id: 'vid-a', type: 'video', position: { x: 100, y: 0 }, data: { label: 'Clip A', nodeType: 'video', status: 'completed', outputAssets: [vidA] } },
    { id: 'vid-b', type: 'video', position: { x: 200, y: 0 }, data: { label: 'Clip B', nodeType: 'video', status: 'completed', outputAssets: [vidB] } },
    { id: 'vid-c', type: 'video', position: { x: 300, y: 0 }, data: { label: 'Clip C 3s', nodeType: 'video', status: 'completed', outputAssets: [vidC] } },
    { id: 'vid-d', type: 'video', position: { x: 400, y: 0 }, data: { label: 'Clip D', nodeType: 'video', status: 'completed', outputAssets: [vidD] } },
    { id: 'aud-c', type: 'audio', position: { x: 100, y: 200 }, data: { label: 'Voice C', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voiceC] } },
    { id: 'aud-st', type: 'audio', position: { x: 200, y: 200 }, data: { label: 'Final 2.9s', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [longSt] } },
    { id: 'editor', type: 'editor', position: { x: 600, y: 0 }, data: { label: 'Editor', nodeType: 'editor', status: 'idle', width: 160, height: 90, aspectRatio: '16:9' } },
  ];
  const edges: CanvasDocument['edges'] = [
    { id: 'e-s-ed', source: 'script-1', target: 'editor' },
    { id: 'e-va-ed', source: 'vid-a', target: 'editor' },
    { id: 'e-vb-ed', source: 'vid-b', target: 'editor' },
    { id: 'e-vc-ed', source: 'vid-c', target: 'editor' },
    { id: 'e-vd-ed', source: 'vid-d', target: 'editor' },
    { id: 'e-c-ed', source: 'aud-c', target: 'editor' },
    { id: 'e-st-ed', source: 'aud-st', target: 'editor' },
  ];

  await server.store.updateCanvas(srcProject.id, srcCanvas.id, { nodes, edges });
  const { buffer: zipBuffer } = await exportProjectZip(server.store, srcProject.id);
  const { project: dstProject } = await server.store.createProject({ name: 'Imported ZIP Pack' });
  const imported = await importCanvasFromZip(server.store, dstProject.id, zipBuffer);
  const importedEditor = imported.nodes.find(n => n.type === 'editor');
  assert.ok(importedEditor, 'imported canvas must have editor node');

  const { srt, pcm } = await inspectRenderedMp4(await stitchCanvas(dstProject.id, imported, { nodeId: importedEditor.id }));
  assert.match(srt, /00:00:02,000 --> .*\r?\nCaption C/);
  assert.equal(toneAudible(pcm, 2.1, 600), true, 'bound C (600Hz) must play aligned at 2.0s');
  assert.equal(toneAudible(pcm, 2.55, 600), true, 'bound C tail must finish cleanly at 2.7s');
  assert.equal(toneAudible(pcm, 2.8, 400), true, '2.9s standalone (400Hz) must start after C inside clip C');
  assert.equal(toneAudible(pcm, 5.45, 400), true, '2.9s standalone tail must play through 5.6s without truncation');
});

for (const { clipDur = 1, boundDur, standaloneDur } of [
  { boundDur: 0.8, standaloneDur: 1 },
  { boundDur: 0.8, standaloneDur: 1.01 },
  { boundDur: 0.8, standaloneDur: 1.15 },
  { boundDur: 1.0, standaloneDur: 1.01 },
  { boundDur: 0.8, standaloneDur: 1.201 },
  // The canvas order keeps over 500 ms of every recording here, yet cuts most of the narration.
  { boundDur: 0.4, standaloneDur: 1.01 },
  { clipDur: 3, boundDur: 2, standaloneDur: 3.01 },
  { clipDur: 3, boundDur: 2.5, standaloneDur: 3.4 },
]) {
  for (const boundFirst of [true, false]) {
    test(`#940 regression: rendered ZIP export preserves ${standaloneDur}s standalone narration and ${boundDur}s bound B on ${clipDur}s clips (${boundFirst ? 'bound-first' : 'standalone-first'})`, async t => {
      const { server, clipBytes, seedAsset, stitchCanvas } = await setupBundleFixture(t, clipDur);
      const { project: srcProject, canvas: srcCanvas } = await server.store.createProject({ name: 'ZIP Narration Order' });

      const vidA = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/videos/va.mp4', clipBytes, { kind: 'video', name: 'va.mp4', durationSec: clipDur });
      const vidB = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/videos/vb.mp4', clipBytes, { kind: 'video', name: 'vb.mp4', durationSec: clipDur });
      const voiceB = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/audio/vb.wav', makeToneWav(800, boundDur), {
        kind: 'audio', name: 'vb.wav', durationSec: boundDur, role: 'voiceover',
      });
      const standalone = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/audio/st.wav', makeToneWav(400, standaloneDur), {
        kind: 'audio', name: 'st.wav', durationSec: standaloneDur, role: 'voiceover',
      });

      // Recording order follows canvas position in an editor and node order in the storyboard, not edge order.
      const audBound: CanvasNode = { id: 'aud-b', type: 'audio', position: { x: boundFirst ? 100 : 200, y: 200 }, data: { label: 'Voice B', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voiceB] } };
      const audStandalone: CanvasNode = { id: 'aud-st', type: 'audio', position: { x: boundFirst ? 200 : 100, y: 200 }, data: { label: 'Standalone', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [standalone] } };
      const nodes: CanvasNode[] = [
        {
          id: 'script-1',
          type: 'script',
          position: { x: 0, y: 0 },
          data: {
            label: 'Bound B Script',
            nodeType: 'script',
            status: 'completed',
            scriptShots: [
              { id: 'sb', index: 1, title: 'Shot B', scene: 'B', visualPrompt: 'B', durationSec: clipDur, dialogue: 'Caption B', videoNodeId: 'vid-b', audioNodeId: 'aud-b' },
            ],
          },
        },
        { id: 'vid-a', type: 'video', position: { x: 100, y: 0 }, data: { label: 'Clip A', nodeType: 'video', status: 'completed', outputAssets: [vidA] } },
        { id: 'vid-b', type: 'video', position: { x: 200, y: 0 }, data: { label: 'Clip B', nodeType: 'video', status: 'completed', outputAssets: [vidB] } },
        ...(boundFirst ? [audBound, audStandalone] : [audStandalone, audBound]),
        { id: 'editor', type: 'editor', position: { x: 500, y: 0 }, data: { label: 'Editor', nodeType: 'editor', status: 'idle', width: 160, height: 90, aspectRatio: '16:9' } },
      ];
      const edges: CanvasDocument['edges'] = [
        { id: 'e-s-ed', source: 'script-1', target: 'editor' },
        { id: 'e-va-ed', source: 'vid-a', target: 'editor' },
        { id: 'e-vb-ed', source: 'vid-b', target: 'editor' },
        { id: 'e-b-ed', source: 'aud-b', target: 'editor' },
        { id: 'e-st-ed', source: 'aud-st', target: 'editor' },
      ];

      await server.store.updateCanvas(srcProject.id, srcCanvas.id, { nodes, edges });
      const { buffer: zipBuffer } = await exportProjectZip(server.store, srcProject.id);
      const { project: dstProject } = await server.store.createProject({ name: 'Imported ZIP Narration Order' });
      const imported = await importCanvasFromZip(server.store, dstProject.id, zipBuffer);
      const importedEditor = imported.nodes.find(n => n.type === 'editor');
      assert.ok(importedEditor, 'imported canvas must have editor node');

      // The storyboard's Stitch All sends the paths of its clips and recordings instead of an editor.
      const stitchAll = canvasSources(imported.nodes, true, imported.edges);
      const requests = {
        editor: { nodeId: importedEditor.id },
        storyboard: { clipPaths: stitchAll.sources.map(a => a.relativePath), audioPaths: stitchAll.audioAssets.map(a => a.relativePath) },
      };
      const boundAudibleEnd = Math.min(2 * clipDur, standaloneDur + boundDur);
      for (const [from, body] of Object.entries(requests)) {
        const { srt, pcm } = await inspectRenderedMp4(await stitchCanvas(dstProject.id, imported, body));
        assert.match(srt, new RegExp(`00:00:0${clipDur},000 --> .*\\r?\\nCaption B`), from);
        assert.equal(toneAudible(pcm, 0.1, 400), true, `${from}: standalone (400Hz) must start on clip A`);
        assert.equal(toneAudible(pcm, standaloneDur - 0.12, 400), true, `${from}: standalone ${standaloneDur}s tail must survive in full`);
        assert.equal(toneAudible(pcm, standaloneDur + 0.08, 800), true, `${from}: bound B (800Hz) must start inside clip B right after standalone`);
        assert.equal(toneAudible(pcm, boundAudibleEnd - 0.12, 800), true, `${from}: bound B (800Hz) must survive through its audible end within clip B`);
      }
    });
  }
}
