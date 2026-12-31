import assert from 'node:assert/strict';
import test from 'node:test';
import { retainOrderState, settleSettingsWarnings } from '../server/workflows/node-status.ts';
import { setup } from './fixtures/media-retry.ts';
import { loadCanvasStore } from './helpers/canvas-store.ts';

for (const [kind, field, initial, edited] of [
  ['image', 'resolution', '1K', '2K'],
  ['video', 'resolution', '720p', '1080p'],
  ['video', 'durationSec', 5, 10],
] as const) {
  test(kind + ' lookup preserves changed ' + field + ' for Run Stale Nodes', async t => {
    const f = await setup(t, kind, 1);
    const [id, cid] = f.args;
    const url = f.url.split('/nodes/')[0];
    const read = () => f.store.getCanvas(id, cid);
    const { nodes } = await read();
    Object.assign(nodes[0].data, { [field]: initial });
    await f.store.updateCanvas(id, cid, { nodes });
    const generated = await f.submit();
    assert.equal(generated.status, 200, await generated.text());
    const headers = { 'content-type': 'application/json' };
    const save = async (patch: object) => {
      const canvas = await read();
      Object.assign(canvas.nodes[0].data, patch);
      const result = await f.app.request(url, { method: 'PUT', headers, body: JSON.stringify({ nodes: canvas.nodes }) });
      assert.equal(result.status, 200, await result.text());
      return (await read()).nodes[0].data;
    };
    const original = (await read()).nodes[0].data;
    assert.equal(original.takeHistory?.[0][field], initial);
    const warning = { stale: true, staleReason: 'Parameters changed', staleSince: '2026-12-01T00:00:00Z' };
    const lookup = { stale: false, staleReason: undefined, staleSince: undefined };
    assert.partialDeepStrictEqual(await save({ [field]: edited, ...warning }), warning);
    assert.partialDeepStrictEqual(await save(lookup), warning);
    assert.deepEqual(await save({ [field]: initial }), original);
    assert.partialDeepStrictEqual(await save({ [field]: edited, ...warning }), warning);
    await save(lookup);
    const reopened = await read();
    assert.partialDeepStrictEqual(reopened.nodes[0].data, warning);
    assert.equal(f.keys().length, 1);
    const { useAppStore } = await loadCanvasStore(t);
    useAppStore.setState({
      activeProjectId: id, activeCanvasId: cid, canvases: { [id + ':' + cid]: reopened }, pushToast: () => {},
      runWorkflow: async (scope: { nodeIds: string[] }) => {
        const result = await f.app.request(url + '/run?wait=1', { method: 'POST', headers, body: JSON.stringify(scope) });
        assert.equal(result.status, 200, await result.text());
      },
    });
    await useAppStore.getState().runStaleNodes();
    assert.equal(f.keys().length, 2);
    const after = (await read()).nodes[0].data;
    assert.equal(after.takeHistory?.length, 2);
    assert.equal(after.takeHistory?.[1][field], edited);
    const request = JSON.parse(f.state.requests[1].body);
    assert.equal(kind === 'image' ? request.output?.resolution ?? request.size :
      field === 'durationSec' ? request.duration : request.resolution, edited);
    assert.equal(after.settingsWarning, undefined);
    assert.equal(after.stale, false);
  });
}

test('a lookup warning belongs only to the differing settings and the same selection', () => {
  const take = { id: 'one', resolution: '720p', durationSec: 5, prompt: 'shot', createdAt: '2026-12-01' };
  const data = {
    nodeType: 'video' as const, status: 'completed' as const, label: 'Shot', resolution: '1080p', durationSec: 10,
    takeHistory: [take, { ...take, id: 'two' }], activeTakeIndex: 0, stale: false,
  };
  const node = { id: 'shot', type: data.nodeType, position: { x: 0, y: 0 }, data };
  const warning = { ...data, stale: true, staleReason: 'Parameters changed', staleSince: take.createdAt };
  const reload = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
  for (const enabled of [true, false]) {
    const kept = reload(retainOrderState(node, warning, enabled));
    assert.equal(kept.data.stale, true);
    const renamed = reload(retainOrderState({ ...kept, data: { ...kept.data, label: 'Keep', resolution: '720P' } }, kept.data, enabled));
    assert.equal(renamed.data.stale, true);
    const reverted = retainOrderState({ ...renamed, data: { ...renamed.data, durationSec: 5 } }, renamed.data, enabled);
    assert.deepEqual(reload(reverted.data), { ...data, label: 'Keep', resolution: '720P', durationSec: 5 });
    assert.deepEqual(reload(retainOrderState(kept, kept.data, enabled, true)), node);
    for (const patch of [{ activeTakeIndex: 1 }, { takeHistory: [...data.takeHistory, { ...take, id: 'three' }] }]) {
      const changed = { ...kept, data: { ...kept.data, ...patch } };
      assert.deepEqual(reload(settleSettingsWarnings([changed], [kept])[0].data), { ...data, ...patch });
    }
    for (const patch of [{ resolution: '720P', durationSec: 5 }, { resolution: undefined, durationSec: undefined },
      { resolution: '720p', mode: 'upscale' }, { takeHistory: [{ ...take, resolution: undefined, durationSec: undefined }, take] }]) {
      const incoming = { ...node, data: { ...data, ...patch } };
      assert.deepEqual(reload(retainOrderState(incoming, warning, enabled)), reload(incoming));
    }
  }
});
