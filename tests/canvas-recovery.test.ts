import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CanvasDocument, CanvasNode } from '../shared/types.ts';
import { loadCanvasStore } from './helpers/canvas-store.ts';

function node(id: string, x = 0): CanvasNode {
  return { id, type: 'image', position: { x, y: 0 }, data: { nodeType: 'image', label: id, status: 'idle' } };
}

for (const action of ['undo', 'redo'] as const) {
  test(`recovered ${action} preserves later remote edits through save and reopen`, async t => {
    const { useAppStore, api, canvasSaves, ApiError } = await loadCanvasStore(t);
    const base: CanvasDocument = {
      projectId: 'p', id: 'a', name: 'Scene', revision: 'one', createdAt: '', updatedAt: '',
      nodes: [node('local'), node('moved'), node('deleted')], edges: [],
    };
    let disk = { ...base, revision: 'two', name: 'Renamed' };
    let writes = 0;
    api.getCanvas = async () => structuredClone(disk);
    api.updateProject = async () => {};
    api.saveCanvas = async (_: string, doc: CanvasDocument) => {
      if (doc.revision !== disk.revision) throw new ApiError('conflict', 409);
      disk = { ...structuredClone(doc), revision: String(++writes) };
      return structuredClone(disk);
    };
    useAppStore.setState({
      activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': base },
      loadSessions: async () => {}, refreshCanvasMediaHealth: async () => {},
    });
    const state = useAppStore.getState();
    state.setNodes([node('local', 10), ...base.nodes.slice(1)], true, true);
    assert.ok(await canvasSaves.flushAll());
    assert.equal(disk.name, 'Renamed');
    assert.equal(disk.nodes[0].position.x, 10);
    if (action === 'redo') {
      state.undo();
      assert.ok(await canvasSaves.flushAll());
      assert.equal(disk.nodes[0].position.x, 0);
    }

    const remote = [node('moved', 20), node('added')];
    disk = {
      ...disk, revision: 'remote', name: 'Latest', nodes: [disk.nodes[0], ...remote],
      edges: [{ id: 'link', source: 'moved', target: 'added' }],
      groups: [{ id: 'frame', name: 'Frame', color: '#112233', nodeIds: ['moved', 'added'] }],
    };
    state.handleAppEvent({ type: 'canvas:updated', projectId: 'p', canvasId: 'a', payload: { canvas: structuredClone(disk) } });
    assert.deepEqual(state.getActiveCanvas(), disk);
    const expected = { ...disk, nodes: [node('local', action === 'undo' ? 0 : 10), ...remote] };
    function check(doc: CanvasDocument) {
      assert.deepEqual(doc.nodes, expected.nodes);
      assert.deepEqual(doc.edges, expected.edges);
      assert.deepEqual(doc.groups, expected.groups);
      assert.equal(doc.name, expected.name);
    }
    state[action]();
    assert.ok(await canvasSaves.flushAll());
    assert.notEqual(disk.revision, 'remote');
    check(disk);
    assert.ok((await state.openCanvas('p', 'a')).ok);
    check(state.getActiveCanvas());
  });
}
