import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callOpenTvMcpTool, createDefaultMcpDeps } from '../server/mcp/tools.ts';
import { VALID_PNG_BUFFER } from './fixtures/media.ts';
import { createTv104Fixture, PLUS_MEDIA_MODELS } from './helpers/opendesign-workspace-fixture.ts';

for (const batchCount of [4, 1]) {
  test(`OpenDesign checks a first-frame batch of ${batchCount} and a separate last frame before generation`, async t => {
    const { studio, state } = await createTv104Fixture(t);
    const { store, providers, executor } = studio;
    state.plusModels = PLUS_MEDIA_MODELS.map(model => model.model === 'magi-2'
      ? { ...model, model: 'frame-pair', display_name: 'Frame Pair' } : model);
    await providers.setActiveOpenDesignWorkspace('ws_plus');
    const { project, canvas } = await store.createProject({ name: 'Frame inputs' });
    const providerId = 'opendesign-account';
    await store.addNode(project.id, canvas.id, {
      id: 'video', type: 'video',
      data: { label: 'Video', status: 'idle', providerId, model: 'opendesign:frame-pair',
        mode: 'first-last-frame', prompt: 'waves' },
    });
    for (const id of ['last_frame', 'first_frame']) {
      await store.addNode(project.id, canvas.id, {
        id, type: 'image',
        data: { label: id, status: 'idle', providerId, model: 'opendesign:nano-banana-3',
          mode: 'text-to-image', prompt: id, batchCount: id === 'first_frame' ? batchCount : 1 },
      });
      await store.connectNodes(project.id, canvas.id, { source: id, target: 'video', targetHandle: id });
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
    if (batchCount === 4) {
      await assert.rejects(run, /2/);
      assert.equal(image.mock.callCount(), 0);
      assert.equal(video.mock.callCount(), 0);
      assert.equal(report.valid, false);
      assert.equal(report.issues[0].nodeId, 'video');
      assert.equal(report.issues[0].code, 'video_frame_reference_conflict');
      return;
    }
    await run;
    assert.equal(report.valid, true, JSON.stringify(report.issues));
    assert.equal(image.mock.callCount(), 2);
    const { nodes } = await store.getCanvas(project.id, canvas.id);
    const frame = (id: string) => nodes.find(n => n.id === id)!.data.outputAssets![0].relativePath;
    const [request] = video.mock.calls[0].arguments;
    assert.ok(String(request.image).endsWith(frame('first_frame')));
    assert.ok(String(request.lastImage).endsWith(frame('last_frame')));
    assert.equal(state.videoSubmissions.length, 1);
  });
}
