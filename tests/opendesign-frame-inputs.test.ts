import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callOpenTvMcpTool, createDefaultMcpDeps } from '../server/mcp/tools.ts';
import { VALID_PNG_BUFFER } from './fixtures/media.ts';
import { createTv104Fixture, PLUS_MEDIA_MODELS } from './helpers/opendesign-workspace-fixture.ts';

for (const [source, batchCount, atlas] of [
  ['in', 4, 'keyless'], ['in', 2, 'keyless'], ['in', 4, 'configured'],
  ['in', 4], ['in', 2], ['first_frame', 4], ['first_frame', 1], ['locked', 4], ['locked', 1], ['wired', 1],
] as const) {
  const legacy = source === 'in';
  const pair = legacy || source === 'first_frame';
  const modelId = atlas === 'configured' ? 'kwaivgi/kling-v3.0-pro/image-to-video' : 'frame-pair';
  const input = legacy ? `bare ${modelId} model with legacy in` : source;
  const route = atlas ? `${atlas} AtlasCloud` : 'OpenDesign';
  test(`${route} checks ${input} batch of ${batchCount} before generation`, async t => {
    const { studio, state } = await createTv104Fixture(t);
    const { store, providers, executor } = studio;
    state.plusModels = PLUS_MEDIA_MODELS.map(model => model.model === 'magi-2'
      ? { ...model, model: modelId, display_name: 'Frame Pair' } : model);
    await providers.setActiveOpenDesignWorkspace('ws_plus');
    if (atlas === 'configured') await providers.upsertProvider({ id: 'atlascloud', apiKey: 'fixture-key', enabled: true });
    const { project, canvas } = await store.createProject({ name: 'Frame inputs' });
    const providerId = 'opendesign-account';
    await store.addNode(project.id, canvas.id, {
      id: 'video', type: 'video',
      data: { label: 'Video', status: 'idle',
        ...(legacy ? { model: modelId, providerId: atlas ? 'atlascloud' : undefined } : { providerId, model: 'opendesign:frame-pair' }),
        mode: pair ? 'first-last-frame' : 'image-to-video', prompt: 'waves' },
    });
    if (!pair) {
      await store.updateProject(project.id, { entities: [{ id: 'hero', name: 'Hero', kind: 'character',
        description: '', visualPrompt: '', refNodeId: source }] });
      await store.updateCanvas(project.id, canvas.id, { consistencyLock: { locked: true, characterIds: ['hero'] } });
    }
    for (const id of legacy ? [source] : [pair ? 'last_frame' : 'first_frame', source]) {
      await store.addNode(project.id, canvas.id, {
        id, type: 'image',
        data: { label: id, status: 'idle', providerId, model: 'opendesign:nano-banana-3',
          mode: 'text-to-image', prompt: id, batchCount: id === source ? batchCount : 1 },
      });
      if (id === 'locked') continue;
      await store.connectNodes(project.id, canvas.id, { source: id, target: 'video', targetHandle: id === 'wired' ? 'ref_image' : id });
    }
    const deps = createDefaultMcpDeps({ projectsRoot: store.projectsRoot, configPath: providers.configPath });
    const result = await callOpenTvMcpTool('opentv_validate_canvas', { projectId: project.id, canvasId: canvas.id },
      { ...deps, providers, executor, skipToolCallTracking: true });
    const report = result.structuredContent as { valid: boolean; issues: Array<{ nodeId: string; code: string }> };
    const image = t.mock.method(providers, 'generateImage', async () => ({
      providerId, modelId: 'opendesign:nano-banana-3', outputs: [{ buffer: VALID_PNG_BUFFER, mimeType: 'image/png' }],
    }));
    const video = t.mock.method(providers, 'generateVideo');
    const run = executor.runWorkflow(project.id, canvas.id, { all: true });
    if (batchCount === 4 && atlas !== 'configured') {
      await assert.rejects(run, { code: 'video_frame_reference_conflict' });
      assert.equal(image.mock.callCount(), 0);
      assert.equal(video.mock.callCount(), 0);
      // MCP only sees the saved provider. Execution resolves the keyless fallback.
      if (atlas === 'keyless') return;
      assert.equal(report.valid, false);
      assert.equal(report.issues[0].nodeId, 'video');
      assert.equal(report.issues[0].code, 'video_frame_reference_conflict');
      return;
    }
    await run;
    assert.equal(report.valid, true, JSON.stringify(report.issues));
    assert.equal(image.mock.callCount(), legacy ? batchCount : 2);
    const { nodes } = await store.getCanvas(project.id, canvas.id);
    const frame = (id: string, index = 0) => nodes.find(n => n.id === id)!.data.outputAssets![index].relativePath;
    const [request] = video.mock.calls[0].arguments;
    assert.ok(String(request.image).endsWith(frame(legacy ? source : 'first_frame')));
    if (legacy) assert.ok(String(request.lastImage).endsWith(frame(source, 1)));
    else if (pair) assert.ok(String(request.lastImage).endsWith(frame('last_frame')));
    else {
      assert.equal(request.lastImage, undefined);
      assert.equal(request.referenceImages?.filter(path => String(path).endsWith(frame(source))).length, 1);
    }
    assert.equal(state.videoSubmissions.length, atlas === 'configured' ? 0 : 1);
    assert.equal(state.atlasSubmissions, atlas === 'configured' ? 1 : 0);
  });
}
