import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CanvasDocument, CanvasEdge, CanvasNode } from '../shared/types.ts';
import { loadCanvasStore } from './helpers/canvas-store.ts';

const node = (id: string, x: number): CanvasNode => ({
  id, type: 'image', position: { x, y: 0 }, data: { nodeType: 'image', label: id, status: 'idle' },
});
const edge = (source: string, target: string): CanvasEdge => ({ id: `${source}>${target}`, source, target });
const doc: CanvasDocument = {
  id: 'a', projectId: 'p', name: 'Scene', revision: 'before', createdAt: '', updatedAt: '2026-01-01T00:00:00.000Z', edges: [],
  nodes: [node('image', 10), node('other', 0)],
};
const tiles = [node('tile-1', 500), node('tile-2', 900)];

const positions = (canvas: CanvasDocument) => Object.fromEntries(canvas.nodes.map(n => [n.id, n.position.x]));

async function setup(t: TestContext) {
  const { useAppStore, api, ApiError, canvasSaves, server } = await loadCanvasStore(t);
  let disk = structuredClone(doc);
  api.saveCanvas = async (_: string, canvas: CanvasDocument) => (disk = structuredClone(canvas));
  api.getCanvas = async () => structuredClone(disk);
  useAppStore.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': structuredClone(doc) },
    refreshProjectAssets: async () => {}, refreshCanvasMediaHealth: async () => {}, pushToast() {},
  });

  const { currentWorkflowContext } = await server.ssrLoadModule('/src/store/useAppStore.ts');

  // Rendering once is enough to take the callback out of the hook.
  const { useSplitGridNode } = await server.ssrLoadModule('/src/components/canvas/useSplitGridNode.ts');
  let split: (nodeId: string, rows: number, cols: number) => Promise<void> = async () => {};
  renderToStaticMarkup(createElement(() => {
    split = useSplitGridNode();
    return null;
  }));

  const state = () => useAppStore.getState();
  return {
    state, api, ApiError,
    flush: () => canvasSaves.flushAll(),
    split: () => split('image', 1, 2),
    move: (id: string, x: number) => state().setNodes(
      state().getActiveCanvas().nodes.map((n: CanvasNode) => n.id === id ? { ...n, position: { x, y: 0 } } : n), true, true,
    ),
    /** A canvas event from the server. */
    deliver: (canvas: CanvasDocument) => currentWorkflowContext().applyRemoteCanvas('p', 'a', structuredClone(canvas)),
    remove: (ids: string[]) => state().setNodes(
      state().getActiveCanvas().nodes.filter((n: CanvasNode) => !ids.includes(n.id)), true, true,
    ),
    /** Another editor saves a change, and the event reaches this one. */
    remote(change: (disk: CanvasDocument) => CanvasDocument) {
      disk = { ...change(structuredClone(disk)), updatedAt: new Date(Date.now() + 1).toISOString() };
      currentWorkflowContext().applyRemoteCanvas('p', 'a', structuredClone(disk));
    },
    saved: () => positions(disk),
    savedEdges: () => disk.edges.map(e => e.id),
    /** What the server does: add the tiles to the canvas it has. */
    addTiles: () => {
      disk = { ...structuredClone(disk), nodes: [...disk.nodes, ...tiles], revision: 'split', updatedAt: new Date().toISOString() };
      return { ok: true, canvas: structuredClone(disk), createdNodes: structuredClone(tiles), assets: [] };
    },
    positions: () => positions(state().getActiveCanvas()),
  };
}

const added = { 'tile-1': 500, 'tile-2': 900 };

test('a grid split with empty history can be undone and redone', async t => {
  const canvas = await setup(t);
  canvas.api.splitNodeGrid = async () => canvas.addTiles();
  assert.equal(canvas.state().canUndo, false);
  await canvas.split();
  assert.deepEqual(canvas.positions(), { image: 10, other: 0, ...added });
  assert.equal(canvas.state().canUndo, true);

  canvas.state().undo();
  assert.deepEqual(canvas.positions(), { image: 10, other: 0 });
  assert.equal(canvas.state().canUndo, false);
  canvas.state().redo();
  assert.deepEqual(canvas.positions(), { image: 10, other: 0, ...added });
  await canvas.flush();
});

test('a grid split and the edit before it are separate undo steps', async t => {
  const canvas = await setup(t);
  canvas.api.splitNodeGrid = async () => canvas.addTiles();
  canvas.move('image', 100);
  await canvas.split();

  canvas.state().undo();
  assert.deepEqual(canvas.positions(), { image: 100, other: 0 });
  canvas.state().undo();
  assert.deepEqual(canvas.positions(), { image: 10, other: 0 });
  canvas.state().redo();
  assert.deepEqual(canvas.positions(), { image: 100, other: 0 });
  canvas.state().redo();
  assert.deepEqual(canvas.positions(), { image: 100, other: 0, ...added });
  await canvas.flush();
});

test('a grid split clears the redo steps from before it', async t => {
  const canvas = await setup(t);
  canvas.api.splitNodeGrid = async () => canvas.addTiles();
  canvas.move('image', 100);
  canvas.state().undo();
  assert.equal(canvas.state().canRedo, true);
  await canvas.split();
  assert.equal(canvas.state().canRedo, false);
  canvas.state().redo();
  assert.deepEqual(canvas.positions(), { image: 10, other: 0, ...added });
  await canvas.flush();
});

test('undo and redo of a grid split keep what another editor saved', async t => {
  const canvas = await setup(t);
  canvas.api.splitNodeGrid = async () => canvas.addTiles();
  await canvas.split();

  // Another editor moves one node, adds another and connects it to a tile.
  canvas.remote(disk => ({
    ...disk,
    nodes: [...disk.nodes.map(n => n.id === 'other' ? { ...n, position: { x: 88, y: 0 } } : n), node('remote-1', 200)],
    edges: [edge('image', 'remote-1'), edge('tile-1', 'remote-1'), edge('tile-2', 'other')],
  }));
  canvas.state().undo();
  await canvas.flush();
  assert.deepEqual(canvas.saved(), { image: 10, other: 88, 'remote-1': 200 });
  assert.deepEqual(canvas.savedEdges(), ['image>remote-1']);

  // After the undo it deletes that node and adds one more.
  canvas.remote(disk => ({
    ...disk, nodes: [...disk.nodes.filter(n => n.id !== 'remote-1'), node('remote-2', 300)], edges: [],
  }));
  canvas.state().redo();
  await canvas.flush();
  assert.deepEqual(canvas.saved(), { image: 10, other: 88, 'remote-2': 300, ...added });
  assert.deepEqual(canvas.savedEdges(), ['tile-2>other'], 'an edge to a deleted node stays out');

  canvas.state().undo();
  await canvas.flush();
  assert.deepEqual(canvas.saved(), { image: 10, other: 88, 'remote-2': 300 });
});

test('undo of a grid split does not restore a node that another editor deleted', async t => {
  const canvas = await setup(t);
  canvas.api.splitNodeGrid = async () => canvas.addTiles();
  await canvas.split();
  canvas.remote(disk => ({ ...disk, nodes: disk.nodes.filter(n => n.id !== 'other') }));
  canvas.state().undo();
  await canvas.flush();
  assert.deepEqual(canvas.saved(), { image: 10 });
  canvas.state().redo();
  await canvas.flush();
  assert.deepEqual(canvas.saved(), { image: 10, ...added });
});

test('undo of a grid split leaves nothing to redo when another editor deleted the tiles', async t => {
  const canvas = await setup(t);
  canvas.api.splitNodeGrid = async () => canvas.addTiles();
  await canvas.split();
  canvas.remote(disk => ({ ...disk, nodes: disk.nodes.filter(n => !(n.id in added)) }));
  canvas.state().undo();
  assert.deepEqual(canvas.positions(), { image: 10, other: 0 });
  assert.equal(canvas.state().canRedo, false);
});

/** Runs an edit after the tiles arrive and before the split response does. */
async function editBeforeResponse(canvas: Awaited<ReturnType<typeof setup>>, edit: () => void) {
  canvas.api.splitNodeGrid = async () => {
    const result = canvas.addTiles();
    canvas.deliver(result.canvas);
    assert.deepEqual(canvas.positions(), { image: 10, other: 0, ...added });
    // The edit must be newer than the response, down to the millisecond.
    await new Promise(resolve => setTimeout(resolve, 5));
    edit();
    await canvas.flush();
    return result;
  };
  await canvas.split();
}

for (const [name, edit, after] of [
  ['moving a node', c => c.move('other', 40), { image: 10, other: 40, ...added }],
  ['moving a tile', c => c.move('tile-1', 40), { image: 10, other: 0, ...added, 'tile-1': 40 }],
  ['deleting the tiles', c => c.remove(['tile-1', 'tile-2']), { image: 10, other: 0 }],
] as [string, (canvas: Awaited<ReturnType<typeof setup>>) => void, Record<string, number>][]) {
  test(`${name} before the split response is its own step after the split`, async t => {
    const canvas = await setup(t);
    await editBeforeResponse(canvas, () => edit(canvas));
    const steps = [{ image: 10, other: 0 }, { image: 10, other: 0, ...added }, after];
    assert.deepEqual(canvas.positions(), steps[2]);
    canvas.state().undo();
    assert.deepEqual(canvas.positions(), steps[1]);
    canvas.state().undo();
    assert.deepEqual(canvas.positions(), steps[0]);
    assert.equal(canvas.state().canUndo, false);
    canvas.state().redo();
    assert.deepEqual(canvas.positions(), steps[1]);
    canvas.state().redo();
    assert.deepEqual(canvas.positions(), steps[2]);
    await canvas.flush();
  });
}

test('an edit undone before the split response can still be redone', async t => {
  const canvas = await setup(t);
  await editBeforeResponse(canvas, () => {
    canvas.move('tile-1', 40);
    canvas.state().undo();
  });
  assert.equal(canvas.state().canRedo, true);
  canvas.state().redo();
  assert.deepEqual(canvas.positions(), { image: 10, other: 0, ...added, 'tile-1': 40 });
  await canvas.flush();
});

test('a split stays its own step when a move made meanwhile conflicts on save', async t => {
  const canvas = await setup(t);
  const save = canvas.api.saveCanvas;
  let conflicts = 0;
  canvas.api.splitNodeGrid = async () => {
    const result = canvas.addTiles();
    canvas.move('other', 40);
    return result;
  };
  canvas.api.saveCanvas = async (id: string, doc: CanvasDocument) => {
    if (doc.revision === 'split') return save(id, doc);
    conflicts++;
    throw new canvas.ApiError('Canvas changed', 409);
  };
  await canvas.split();
  await canvas.flush();
  assert.equal(conflicts, 1);
  assert.deepEqual(canvas.saved(), { image: 10, other: 40, ...added });

  canvas.state().undo();
  await canvas.flush();
  assert.deepEqual(canvas.saved(), { image: 10, other: 0, ...added });
  canvas.state().undo();
  await canvas.flush();
  assert.deepEqual(canvas.saved(), { image: 10, other: 0 });
});

test('undo after a redo leaves a tile that another editor restored', async t => {
  const canvas = await setup(t);
  canvas.api.splitNodeGrid = async () => canvas.addTiles();
  await canvas.split();
  canvas.state().undo();
  await canvas.flush();
  canvas.remote(disk => ({ ...disk, nodes: [...disk.nodes, node('tile-1', 77)] }));
  canvas.state().redo();
  assert.deepEqual(canvas.positions(), { image: 10, other: 0, 'tile-1': 77, 'tile-2': 900 });
  canvas.state().undo();
  assert.deepEqual(canvas.positions(), { image: 10, other: 0, 'tile-1': 77 });
  await canvas.flush();
});

test('a failed grid split leaves the history alone', async t => {
  const canvas = await setup(t);
  canvas.move('image', 100);
  canvas.state().undo();
  const { historyPast, historyFuture } = canvas.state();
  canvas.api.splitNodeGrid = async () => { throw new canvas.ApiError('Too small', 400); };
  await canvas.split();
  assert.deepEqual(canvas.state().historyPast, historyPast);
  assert.deepEqual(canvas.state().historyFuture, historyFuture);
  assert.equal(canvas.state().canUndo, false);
  assert.equal(canvas.state().canRedo, true);
  await canvas.flush();
});
