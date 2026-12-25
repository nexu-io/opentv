import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCanvasStore } from './helpers/canvas-store.ts';
import { canvasFixture } from './helpers/agent-context-fixture.ts';

const doc = (projectId: string, id = 'a') => ({ ...canvasFixture(id), projectId });
const history = [{ nodes: [], edges: [] }];

test('closing tabs evicts their own saved canvases and history, including after a delayed save', async t => {
  const { useAppStore: store, canvasSaves } = await loadCanvasStore(t);
  const canvases = {
    'p:a': doc('p'), 'p:b': doc('p', 'b'), 'p:c': doc('p', 'c'),
    'p:new': { ...doc('p', 'new'), revision: undefined }, 'pp:a': doc('pp'), 'q:a': doc('q'),
  };
  const histories = Object.fromEntries(Object.keys(canvases).map(key => [key, history]));
  store.setState({
    route: 'workspace', projects: ['p', 'pp', 'q'].map(id => ({ id, activeCanvasId: 'a' })),
    activeProjectId: 'pp', activeCanvasId: 'a', openProjectIds: ['p', 'q', 'pp'],
    canvases, historyPast: histories, historyFuture: histories, canvasMediaHealth: { 'p:a': {}, 'pp:a': {} },
  });
  const { closeProjectTab, handleAppEvent } = store.getState();
  const write = Promise.withResolvers<void>();
  canvasSaves.enqueue('p:c', () => write.promise);
  const saving = canvasSaves.flush('p:c');
  assert.equal(closeProjectTab('p').wasActive, false);
  for (const field of ['canvases', 'historyPast', 'historyFuture']) {
    assert.deepEqual(Object.keys(store.getState()[field]), ['p:c', 'p:new', 'pp:a', 'q:a']);
  }
  assert.equal(store.getState().getActiveCanvas(), canvases['pp:a']);
  assert.deepEqual(store.getState().canvasMediaHealth, { 'pp:a': {} });
  handleAppEvent({ type: 'canvas:updated', projectId: 'p', canvasId: 'a', payload: { canvas: doc('p') } });
  assert.equal(store.getState().canvases['p:a'], undefined);
  write.resolve();
  await saving;
  assert.equal(store.getState().canvases['p:c'], undefined);
  assert.equal(store.getState().historyPast['p:c'], undefined);
  assert.deepEqual(closeProjectTab('pp'), { wasActive: true, nextProjectId: 'q', nextCanvasId: 'a' });
  assert.equal(store.getState().canRedo, true);
  assert.equal(store.getState().getActiveCanvas(), canvases['q:a']);
  assert.equal(store.getState().historyFuture['pp:a'], undefined);
  closeProjectTab('q');
  assert.equal(store.getState().route, 'home');
  assert.deepEqual(Object.keys(store.getState().canvases), ['p:new']);
});

test('only eight saved inactive canvases survive, with recency based on actual visits', async t => {
  const { useAppStore: store, canvasSaves } = await loadCanvasStore(t);
  const write = Promise.withResolvers<void>();
  canvasSaves.enqueue('dirty:a', () => write.promise);
  store.setState({ canvases: { 'dirty:a': doc('dirty') }, openProjectIds: ['dirty'] });
  function visit(id: string) {
    const s = store.getState();
    const key = id + ':a';
    store.setState({
      activeProjectId: id, activeCanvasId: 'a', openProjectIds: [...new Set([...s.openProjectIds, id])],
      canvases: { ...s.canvases, [key]: doc(id) },
      historyPast: { ...s.historyPast, [key]: history }, historyFuture: { ...s.historyFuture, [key]: history },
    });
  }
  for (let i = 0; i < 9; i++) visit(String(i));
  visit('0');
  visit('9');
  assert.ok(store.getState().canvases['0:a']);
  assert.equal(store.getState().canvases['1:a'], undefined);
  for (let i = 10; i < 40; i++) visit(String(i));
  const state = store.getState();
  assert.equal(state.getActiveCanvas().projectId, '39');
  assert.ok(state.canvases['dirty:a']);
  assert.equal(Object.keys(state.canvases).length, 10);
  for (const field of ['historyPast', 'historyFuture']) {
    assert.equal(Object.keys(state[field]).length, 9);
    assert.equal(state[field]['1:a'], undefined);
  }
  write.resolve();
  await canvasSaves.flushAll();
  assert.equal(Object.keys(store.getState().canvases).length, 9);
});
