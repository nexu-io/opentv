import assert from 'node:assert/strict';
import { unlink, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { singleProjectInputs } from '../server/projects/source-access.ts';
import { formatMediaInputDiagnostics } from '../shared/node-validation.ts';
import { VALID_PNG_BUFFER } from './fixtures/media.ts';
import { createTv104Fixture, PLUS_MEDIA_MODELS } from './helpers/opendesign-workspace-fixture.ts';

for (const scenario of ['missing', 'empty', 'corrupt', 'cross_project', 'mixed', 'shared', 'recover'] as const) {
  test(`HappyWan saved frame preflight handles ${scenario}`, async t => {
    const { studio, state } = await createTv104Fixture(t);
    const { store, providers, executor } = studio;
    state.plusModels = PLUS_MEDIA_MODELS.map(model => model.model === 'magi-2'
      ? { ...model, model: 'shared-shot', capabilities: { ...model.capabilities, max_input_images: 4 } }
      : model.model === 'happywan' ? { ...model, capabilities: { ...model.capabilities, max_input_images: 2 } } : model);
    await providers.setActiveOpenDesignWorkspace('ws_plus');
    const { project, canvas } = await store.createProject({ name: 'Frame preflight' });
    const ids = [project.id, canvas.id] as const;
    const providerId = 'opendesign-account';
    const saved = await store.saveAssetBuffer(project.id, { filename: 'start.png', kind: 'image',
      role: 'first_frame', buffer: VALID_PNG_BUFFER });
    const path = await store.resolveAssetAbsolutePath(project.id, saved.relativePath);
    const reason = scenario === 'shared' || scenario === 'mixed' || scenario === 'recover' ? 'corrupt' : scenario;
    if (reason === 'missing') await unlink(path);
    else if (reason === 'cross_project') saved.sourceProjectId = (await store.createProject({ name: 'Other' })).project.id;
    else await writeFile(path, reason === 'empty' ? Buffer.alloc(0) : Buffer.from('broken image'));
    const inputAssets = [saved];
    if (scenario === 'mixed') inputAssets.push({ ...saved, id: 'missing', name: 'missing.png', relativePath: 'assets/missing.png' });
    const expected = formatMediaInputDiagnostics(inputAssets.map(({ name, relativePath }, index) => ({
      name, relativePath, kind: 'image', reason: index ? 'missing' : reason,
    })), 'zh-CN');
    await store.addNode(...ids, { id: 'batch', type: 'image', data: {
      providerId, model: 'opendesign:nano-banana-3', prompt: 'Beach', batchCount: scenario === 'recover' ? 1 : 4,
    } });
    await store.addNode(...ids, { id: 'saved', type: 'image', data: { status: 'completed', outputAssets: inputAssets } });
    await store.addNode(...ids, { id: 'shot', type: 'video', data: {
      providerId, model: 'opendesign:happywan', mode: 'first-last-frame', prompt: 'Waves',
    } });
    await store.connectNodes(...ids, { source: 'saved', target: 'shot', targetHandle: 'first_frame' });
    await store.connectNodes(...ids, { source: 'batch', target: 'shot', targetHandle: 'last_frame' });
    if (scenario === 'shared') {
      await store.addNode(...ids, { id: 'other', type: 'video', data: {
        providerId, model: 'opendesign:shared-shot', mode: 'image-to-video', prompt: 'Surf',
      } });
      await store.connectNodes(...ids, { source: 'batch', target: 'other', targetHandle: 'first_frame' });
    }
    const image = t.mock.method(providers, 'generateImage', async () => {
      if (scenario === 'recover') await writeFile(path, VALID_PNG_BUFFER);
      return { providerId, modelId: 'opendesign:nano-banana-3', outputs: [{ buffer: VALID_PNG_BUFFER, mimeType: 'image/png' }] };
    });
    const video = t.mock.method(providers, 'generateVideo');
    const options = { all: true, canAccessProject: singleProjectInputs(project.id) };
    await assert.rejects(executor.runWorkflow(...ids, options), { code: expected.code });
    assert.equal(image.mock.callCount(), 0);
    assert.equal(video.mock.callCount(), 0);
    const { job, canvas: result } = await executor.runWorkflow(...ids, { ...options, stopOnError: false });
    const data = (id: string) => result.nodes.find(node => node.id === id)!.data;
    const count = scenario === 'shared' ? 4 : scenario === 'recover' ? 1 : 0;
    assert.equal(image.mock.callCount(), count);
    assert.equal(data('batch').outputAssets?.length ?? 0, count);
    assert.equal(video.mock.callCount(), count ? 1 : 0);
    if (scenario === 'recover') assert.equal(job.status, 'completed', job.error);
    else {
      assert.equal(job.status, 'error');
      assert.equal(data('shot').errorMessage, expected.message);
      if (scenario === 'shared') assert.equal(data('other').status, 'completed');
    }
  });
}
