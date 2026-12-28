import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CanvasDocument, CanvasNode } from '../shared/types.ts';
import { loadCanvasStore } from './helpers/canvas-store.ts';

const node = (id: string, x: number): CanvasNode => ({
  id, type: 'image', position: { x, y: 0 }, data: { nodeType: 'image', label: id, status: 'idle' },
});
const doc: CanvasDocument = {
  id: 'a', projectId: 'p', name: 'Scene', createdAt: '', updatedAt: '2026-01-01T00:00:00.000Z', edges: [],
  nodes: [node('image', 10), node('other', 0)],
};
const tiles = [node('tile-1', 500), node('tile-2', 900)];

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
    /** What the server does: add the tiles to the canvas it has. */
    addTiles: () => {
      disk = { ...structuredClone(disk), nodes: [...disk.nodes, ...tiles], updatedAt: new Date().toISOString() };
      return { ok: true, canvas: structuredClone(disk), createdNodes: structuredClone(tiles), assets: [] };
    },
    positions: () => Object.fromEntries(state().getActiveCanvas().nodes.map((n: CanvasNode) => [n.id, n.position.x])),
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

test('an edit made after the tiles arrive but before the split finishes survives its undo', async t => {
  const canvas = await setup(t);
  canvas.api.splitNodeGrid = async () => {
    const result = canvas.addTiles();
    canvas.deliver(result.canvas);
    assert.deepEqual(canvas.positions(), { image: 10, other: 0, ...added });
    // The edit must be newer than the response, down to the millisecond.
    await new Promise(resolve => setTimeout(resolve, 5));
    canvas.move('other', 40);
    await canvas.flush();
    return result;
  };
  await canvas.split();
  assert.deepEqual(canvas.positions(), { image: 10, other: 40, ...added });

  canvas.state().undo();
  assert.deepEqual(canvas.positions(), { image: 10, other: 40 });
  canvas.state().undo();
  assert.deepEqual(canvas.positions(), { image: 10, other: 0 }, 'the tiles stay removed');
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
