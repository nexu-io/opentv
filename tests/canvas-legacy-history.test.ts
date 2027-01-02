import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadCanvasStore } from './helpers/canvas-store.ts';
import { decodeDraft, type DraftKey } from '../shared/canvas-drafts.ts';
import type { CanvasDocument } from '../shared/types.ts';

const key: DraftKey = ['local', '/films', 'p', 'a', 'writer'];
const node = (id: string, x = 0) => ({ id, type: 'text', data: {}, position: { x, y: 0 } });
const saved = { projectId: 'p', id: 'a', name: 'Scene', revision: 'one', nodes: [node('move'), node('delete')], edges: [] };
const edited = { ...saved, name: 'Edited', nodes: [...saved.nodes, node('local')] };
const snapshot = ({ name, nodes, edges }: typeof saved) => ({ fields: { name }, nodes, edges });

for (const undo of [true, false]) for (const ambiguous of [false, true]) {
  test(`legacy recovery ${undo ? 'Undo' : 'Redo'} ${ambiguous ? 'behind a graph edit ' : ''}keeps newer saved changes after reopening`, async t => {
    const { useAppStore, api, canvasSaves } = await loadCanvasStore(t);
    const canvas = undo ? edited : saved;
    const target = undo ? saved : edited;
    const steps = ambiguous ? [{ nodes: target.nodes, edges: [] }, snapshot({ ...saved, name: 'Unknown' })] : [snapshot(target)];
    const draft = decodeDraft(key, JSON.stringify({
      base: target, canvas, past: undo ? steps.reverse() : [], future: undo ? [] : steps,
    }));
    assert.ok(draft);
    useAppStore.setState({
      activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': target },
      accountStatus: { signedIn: false }, projects: [{ id: 'p', rootDir: '/films' }],
      refreshCanvasMediaHealth: async () => {}, loadSessions: async () => {},
    });
    const state = useAppStore.getState();
    let disk = target;
    api.saveCanvas = async (_: string, doc: CanvasDocument) => (disk = JSON.parse(JSON.stringify(doc)));
    api.getCanvas = async () => structuredClone(disk);
    api.updateProject = async () => {};
    if (!undo) {
      assert.equal(state.restoreCanvasDraft(key, draft, target, () => false), false);
      assert.ok(await canvasSaves.flushAll());
      assert.equal(disk, target);
      assert.deepEqual(state.getActiveCanvas(), target);
    }
    let prompts = 0;
    assert.ok(state.restoreCanvasDraft(key, draft, target, (removesCards: boolean) => {
      assert.ok(removesCards);
      prompts++;
      return true;
    }));
    assert.equal(prompts, Number(!undo));
    assert.ok(await canvasSaves.flushAll());
    assert.deepEqual(disk.nodes, canvas.nodes);
    assert.equal(disk.name, canvas.name);
    for (const reverse of [undo, !undo]) {
      const remote = [node('move', reverse === undo ? 90 : 100), node('added')];
      disk = { ...disk, revision: reverse === undo ? 'two' : 'three', nodes: [...remote, ...disk.nodes.filter(n => n.id === 'local')] };
      assert.ok((await state.openCanvas('p', 'a')).ok);
      if (reverse) state.undo();
      else state.redo();
      assert.ok(await canvasSaves.flushAll());
      assert.ok((await state.openCanvas('p', 'a')).ok);
      const live = state.getActiveCanvas();
      assert.deepEqual(live.nodes, reverse ? remote : [...remote, node('local')]);
      assert.equal(live.name, ambiguous ? canvas.name : reverse ? saved.name : edited.name);
      if (reverse === undo) assert.equal(undo ? useAppStore.getState().canUndo : useAppStore.getState().canRedo, false);
    }
  });
}

test('a recorded recovery base takes precedence over the draft and damaged comparisons stop replay', async t => {
  const { server } = await loadCanvasStore(t);
  const { replayHistory } = await server.ssrLoadModule('/src/store/reconcileCanvas.ts');
  const { recoverDraft } = await server.ssrLoadModule('/src/store/canvasDrafts.ts');
  const canvas = { ...edited, nodes: [...edited.nodes, node('new')] };
  const entry = { ...snapshot(saved), recoveryBase: snapshot(edited) };
  const damaged = { ...entry, recoveryBase: { nodes: null } };
  const result = recoverDraft({ canvas, past: [damaged, entry], future: [damaged] }, saved);
  assert.deepEqual(result.canvas, canvas);
  assert.deepEqual(result.past, [entry]);
  assert.deepEqual(result.future, []);
  assert.deepEqual(replayHistory(canvas, result.past[0]).edit.nodes, [...saved.nodes, node('new')]);
});

const legacy = snapshot({ ...saved, name: 'Before recovery' });

async function replayModules(t: Parameters<typeof loadCanvasStore>[0]) {
  const { server } = await loadCanvasStore(t);
  const { recoverDraft } = await server.ssrLoadModule('/src/store/canvasDrafts.ts');
  const { replayHistory } = await server.ssrLoadModule('/src/store/reconcileCanvas.ts');
  return { recoverDraft, replayHistory };
}

test('a lock-only draft keeps incoming saves ahead of stale recovery history', async t => {
  const { recoverDraft } = await replayModules(t);
  const current = { ...saved, viewport: { x: 0, y: 0, zoom: 1 }, nodes: [node('move', 80), node('added')] };
  const canvas = { ...current, consistencyLock: { locked: true, characterIds: ['actor'] } };
  const raw = { canvas, base: current, past: [snapshot(saved)], future: [] };
  const recovered = recoverDraft(raw, current);
  assert.deepEqual(recovered.canvas, canvas);
  assert.deepEqual(recovered.past, []);
  const step = { nodes: current.nodes, edges: [] };
  assert.deepEqual(recoverDraft({ ...raw, past: [legacy, step] }, current).past, []);
});

test('a legacy marker on the other stack protects an ordinary Redo', async t => {
  const { recoverDraft, replayHistory } = await replayModules(t);
  const base = { ...saved, nodes: [...saved.nodes, node('copy')] };
  const raw = { base, canvas: saved, past: [legacy], future: [{ nodes: base.nodes, edges: [] }] };
  const recovered = recoverDraft(raw, base);
  const current = { ...saved, nodes: [node('move', 80), node('added')] };
  const { edit, inverse } = replayHistory(current, recovered.future[0]);
  assert.deepEqual(edit.nodes, [...current.nodes, node('copy')]);
  assert.deepEqual(replayHistory(edit, inverse).edit.nodes, current.nodes);
});

for (const withBase of [true, false]) {
  test(`an unrecorded drag across a save cannot erase an incoming card (base: ${withBase})`, async t => {
    const { recoverDraft, replayHistory } = await replayModules(t);
    const start = { nodes: saved.nodes, edges: [] };
    const current = { ...saved, nodes: [...saved.nodes, node('added')] };
    const canvas = { ...current, nodes: [node('move', 40), ...current.nodes.slice(1)] };
    const raw = { base: withBase ? current : undefined, canvas, past: [legacy, start], future: [] };
    const draft = decodeDraft(key, JSON.stringify(raw));
    assert.ok(draft);
    const recovered = recoverDraft(draft, current);
    assert.deepEqual(recovered.canvas.nodes, canvas.nodes);
    assert.deepEqual(recovered.past, []);
    // A comparison captured by the original command can still be replayed.
    const step = { nodes: current.nodes, edges: [], recoveryBase: { nodes: canvas.nodes, edges: [] } };
    const recorded = recoverDraft({ ...draft, past: [legacy, step] }, current);
    const { edit, inverse } = replayHistory(canvas, recorded.past[0]);
    assert.deepEqual(edit.nodes, current.nodes);
    assert.deepEqual(replayHistory(edit, inverse).edit.nodes, canvas.nodes);
  });
}

const margin = { left: 80, top: 90, right: 900, bottom: 60 };
const frame = { id: 'frame', name: 'Frame', color: '#112233', nodeIds: ['a', 'b'], padding: margin };
const board = { ...saved, nodes: [node('a'), node('b'), node('other')], groups: [frame] };
const after = {
  ...board, nodes: [...board.nodes, node('copy')],
  groups: [{ ...frame, nodeIds: [...frame.nodeIds, 'copy'], padding: { ...margin, right: 400 } }],
};
const copy = (before: typeof board, written: typeof board) => ({
  nodes: before.nodes, edges: before.edges, groups: before.groups,
  groupEdit: { groups: written.groups, moved: [], copy: true },
});

test('Undo a pending member copy without reverting later saves or padding changes', async t => {
  const { recoverDraft, replayHistory } = await replayModules(t);
  const raw = { canvas: after, base: board, past: [legacy, copy(board, after)], future: [] };
  const recovered = recoverDraft(raw, board);
  const current = {
    ...after, nodes: [node('a', 98), node('b'), node('copy'), node('added')],
    groups: [{ ...after.groups[0], padding: { ...after.groups[0].padding, left: 101 } }],
  };
  const { edit, inverse } = replayHistory(current, recovered.past.at(-1));
  assert.deepEqual(edit.nodes, [node('a', 98), node('b'), node('added')]);
  assert.deepEqual(edit.groups, [{ ...frame, padding: { ...margin, left: 101 } }]);
  const redone = replayHistory(edit, inverse).edit;
  assert.deepEqual(redone.groups, current.groups);
  assert.deepEqual(redone.nodes, [...edit.nodes, node('copy')]);
});

test('a later draft cannot identify the contents of an earlier copy', async t => {
  const { recoverDraft } = await replayModules(t);
  const base = { ...after, nodes: [...board.nodes, node('copy', 123)] };
  const canvas = { ...base, name: 'Unrelated rename' };
  const raw = { canvas, base, past: [legacy, copy(board, after)], future: [] };
  const recovered = recoverDraft(raw, base);
  assert.deepEqual(recovered.past, []);
  assert.deepEqual(recovered.canvas.nodes, base.nodes);
});

test('Redo a recorded membership change but never infer a copy from a later deletion', async t => {
  const { recoverDraft, replayHistory } = await replayModules(t);
  const base = { ...board, nodes: [node('a'), node('b'), node('added')] };
  const canvas = { ...base, name: 'Unrelated rename' };
  for (const original of [base, undefined]) {
    // The real copy was already gone at Undo. A later save removed "other".
    const raw = { canvas, base: original, past: [legacy], future: [copy(board, board)] };
    assert.deepEqual(recoverDraft(raw, base).future, []);
  }
  // Even a pending Undo can drop a newly arrived, ungrouped card.
  const undo = { ...board, nodes: board.nodes.slice(0, 2) };
  const pending = { canvas: undo, base: board, past: [legacy], future: [copy(board, board)] };
  assert.deepEqual(recoverDraft(pending, board).future, []);
  // A stale Undo can drop a remote replacement from the same frame.
  const current = { ...board, nodes: [...board.nodes, node('added')] };
  const raw = { canvas: { ...current, name: canvas.name }, base: current, past: [legacy], future: [copy(after, board)] };
  assert.deepEqual(recoverDraft(raw, current).future, []);
  const direct = { canvas: board, base: after, past: [legacy], future: [copy(after, board)] };
  const recovered = recoverDraft(direct, after);
  const { edit } = replayHistory(board, recovered.future[0]);
  assert.deepEqual(edit.nodes, after.nodes);
  assert.deepEqual(edit.groups, after.groups);
});

test('only an explicit comparison distinguishes these two ungrouped cards', async t => {
  const { recoverDraft, replayHistory } = await replayModules(t);
  const ungrouped = { ...after, groups: board.groups };
  const redo = copy(ungrouped, board);
  const current = { ...board, nodes: board.nodes.slice(0, 2) };
  const canvas = { ...current, name: 'Unrelated rename' };
  const raw = { canvas, base: current, past: [legacy], future: [redo] };
  assert.deepEqual(recoverDraft(raw, current).future, []);
  const recorded = { ...redo, recoveryBase: { nodes: board.nodes, edges: [], groups: board.groups } };
  const recovered = recoverDraft({ ...raw, future: [recorded] }, current);
  const { edit } = replayHistory(canvas, recovered.future[0]);
  assert.deepEqual(edit.nodes, [...current.nodes, node('copy')]);
});

test('a pending Undo can lose its Redo entry before recovery', async t => {
  const { server } = await loadCanvasStore(t);
  const { recoverDraft, encodeDraft } = await server.ssrLoadModule('/src/store/canvasDrafts.ts');
  const start = { nodes: [node('move')], edges: [] };
  const large = { ...node('delete'), data: { label: 'x'.repeat(8 * 1024 * 1024) } };
  const future = [{ nodes: [large], edges: [] }];
  for (const moved of [false, true]) {
    // A subsequent edit clears Redo. Otherwise the draft budget trims it.
    const canvas = { ...saved, nodes: [node('move', moved ? 10 : 0)] };
    const raw = decodeDraft(key, encodeDraft(canvas, [legacy, start], moved ? [] : future, saved));
    assert.ok(raw);
    assert.equal(raw.future.length, 0);
    assert.deepEqual(recoverDraft(raw, saved).past, []);
  }
});

test('a grid split with extra fields does not mark either stack as legacy', async t => {
  const { recoverDraft } = await replayModules(t);
  const split = { ...legacy, gridSplit: { ids: ['tile'], action: 'remove' } };
  const step = { nodes: saved.nodes, edges: [] };
  const raw = { canvas: saved, past: [split, step], future: [step] };
  const result = recoverDraft(raw, saved);
  assert.deepEqual(result.past, raw.past);
  assert.deepEqual(result.future, raw.future);
});

test('matching absent revisions do not hide divergence from a legacy base', async t => {
  const { recoverDraft } = await replayModules(t);
  const base = { ...saved, revision: undefined };
  const current = { ...base, nodes: [...base.nodes, node('added')] };
  const canvas = { ...base, nodes: [node('move', 40), node('delete')] };
  const result = recoverDraft({ base, canvas, past: [legacy], future: [] }, current);
  assert.deepEqual(result.canvas.nodes, [...canvas.nodes, node('added')]);
  assert.equal(result.past.length, 1);
  assert.deepEqual(result.past[0].nodes, current.nodes);
  const noBase = recoverDraft({ canvas, past: [legacy], future: [] }, current);
  assert.deepEqual(noBase.past[0].nodes, current.nodes);
});

test('a trimmed Redo after a move and addition cannot become Undo', async t => {
  const { server } = await loadCanvasStore(t);
  const { recoverDraft, encodeDraft } = await server.ssrLoadModule('/src/store/canvasDrafts.ts');
  const a = { ...node('a'), data: { prompt: 'x'.repeat(1_500_000) } };
  const start = { nodes: [a], edges: [] };
  const base = { ...saved, nodes: [a, node('b', 10)] };
  const canvas = { ...base, nodes: [{ ...a, position: { x: 40, y: 0 } }, node('b', 10)] };
  const inverse = { nodes: base.nodes, edges: [], recoveryBase: { nodes: canvas.nodes, edges: [] } };
  const raw = decodeDraft(key, encodeDraft(canvas, [snapshot(base), start], [inverse], base));
  assert.ok(raw);
  assert.equal(raw.past.length, 2);
  assert.equal(raw.future.length, 0);
  assert.deepEqual(recoverDraft(raw, base).past, []);
});

test('a copy must not change other memberships', async t => {
  const { recoverDraft } = await replayModules(t);
  const canvas = { ...after, groups: [{ ...frame, nodeIds: ['a', 'copy'] }] };
  const raw = { canvas, base: board, past: [legacy, copy(board, canvas)], future: [] };
  assert.deepEqual(recoverDraft(raw, board).past, []);
});

test('damaged membership or comparison cannot supply the missing endpoint', async t => {
  const { recoverDraft } = await replayModules(t);
  const entry = copy(board, after);
  for (const groups of [undefined, [null]]) {
    const raw = { canvas: after, base: board, past: [legacy, { ...entry, groups }], future: [] };
    assert.deepEqual(recoverDraft(raw, board).past, []);
  }
  const stale = { nodes: saved.nodes, edges: [] };
  const damaged = { ...stale, recoveryBase: null };
  assert.deepEqual(recoverDraft({ canvas: board, base: board, past: [damaged], future: [stale] }, board).future, []);
  for (const bad of [
    { recoveryBase: null }, { recoveryBase: { nodes: [], edges: [] } },
    { gridSplit: {} }, { groupEdit: {} },
  ]) {
    const raw = { canvas: board, base: board, past: [{ ...legacy, ...bad }], future: [stale] };
    assert.deepEqual(recoverDraft(raw, board).future, []);
  }
});

test('a surviving command cannot hide the saved state when both revisions and the base are missing', async t => {
  const { recoverDraft, replayHistory } = await replayModules(t);
  const before = { ...board, revision: undefined };
  const current = { ...before, nodes: [...before.nodes, node('incoming')] };
  const canvas = { ...before, groups: before.groups.map(g => ({ ...g, name: 'Renamed' })) };
  const rename = { nodes: before.nodes, edges: [], groups: before.groups, groupEdit: { groups: canvas.groups, moved: [] } };
  for (const history of [{ past: [legacy, rename], future: [] }, { past: [legacy], future: [rename] }]) {
    const recovered = recoverDraft({ canvas, ...history }, current);
    assert.deepEqual(recovered.future, []);
    assert.deepEqual(replayHistory(recovered.canvas, recovered.past[0]).edit.nodes, current.nodes);
  }
  const local = { ...saved, revision: undefined, name: 'Local', nodes: [...saved.nodes, node('new')] };
  const remote = { ...saved, revision: undefined, name: 'Remote' };
  const entry = { nodes: saved.nodes, edges: [] };
  const recovered = recoverDraft({ canvas: local, past: [legacy, entry], future: [] }, remote);
  assert.equal(replayHistory(recovered.canvas, recovered.past[0]).edit.name, remote.name);
});

test('a pending copy needs the written frame, nodes and edges in both directions', async t => {
  const { recoverDraft } = await replayModules(t);
  const pending = { base: board, past: [legacy, copy(board, after)], future: [] };
  for (const canvas of [
    { ...after, groups: board.groups },
    { ...after, nodes: [node('a', 99), ...after.nodes.slice(1)] },
    { ...after, edges: [{ id: 'wire', source: 'a', target: 'copy' }] },
  ]) assert.deepEqual(recoverDraft({ ...pending, canvas }, board).past, []);
});

test('Undo cannot delete a copy another editor has reassigned or connected', async t => {
  const { recoverDraft, replayHistory } = await replayModules(t);
  const raw = { base: board, canvas: after, past: [legacy, copy(board, after)], future: [] };
  const { past } = recoverDraft(raw, board);
  const second = { ...frame, id: 'second', nodeIds: ['copy', 'other'] };
  for (const live of [
    { ...after, groups: [frame, second] },
    { ...after, edges: [{ id: 'wire', source: 'a', target: 'copy' }] },
  ]) {
    const { edit, inverse } = replayHistory(live, past.at(-1));
    assert.deepEqual(edit, live);
    assert.deepEqual(replayHistory(edit, inverse).edit, live);
  }
});

test('a known base proves divergence even after all recovery markers were evicted', async t => {
  const { recoverDraft, replayHistory } = await replayModules(t);
  const base = { ...saved, revision: undefined };
  const current = { ...base, nodes: [...base.nodes, node('remote')] };
  const canvas = { ...base, nodes: [node('move', 40), node('delete')] };
  const past = [{ nodes: base.nodes, edges: [] }];
  const result = recoverDraft({ base, canvas, past, future: [] }, current);
  assert.deepEqual(result.canvas.nodes, [...canvas.nodes, node('remote')]);
  assert.deepEqual(replayHistory(result.canvas, result.past[0]).edit.nodes, current.nodes);
});

test('a legacy entry can undo a rename without reverting the saved viewport', async t => {
  const { recoverDraft, replayHistory } = await replayModules(t);
  const current = { ...saved, viewport: { x: 22, y: 23, zoom: 2 } };
  const canvas = { ...current, name: 'Local' };
  const entry = { ...snapshot(saved), fields: { name: saved.name, viewport: { x: 0, y: 0, zoom: 1 } } };
  const raw = { canvas, base: current, past: [entry], future: [] };
  const result = recoverDraft(raw, current);
  const { edit } = replayHistory(result.canvas, result.past[0]);
  assert.equal(edit.name, current.name);
  assert.deepEqual(edit.viewport, current.viewport);
});

test('resetting the view after recovery must not cause Undo to pan the canvas', async t => {
  const { recoverDraft, replayHistory } = await replayModules(t);
  const base = { ...saved, viewport: { x: 0, y: 0, zoom: 1 } };
  const current = { ...base, viewport: { x: 22, y: 23, zoom: 2 } };
  const canvas = { ...base, name: 'Local' };
  const entry = { ...snapshot(saved), fields: { name: saved.name, viewport: base.viewport } };
  const raw = { canvas, base, past: [entry], future: [] };
  const recovered = recoverDraft(raw, current);
  assert.deepEqual(recovered.canvas.viewport, current.viewport);
  const { edit, inverse } = replayHistory({ ...recovered.canvas, viewport: base.viewport }, recovered.past[0]);
  assert.equal(edit.name, saved.name);
  assert.deepEqual(edit.viewport, base.viewport);
  const redone = replayHistory(edit, inverse).edit;
  assert.equal(redone.name, canvas.name);
  assert.deepEqual(redone.viewport, base.viewport);
});

test('a lone command without revisions or a base still permits restoring the whole saved canvas', async t => {
  const { recoverDraft, replayHistory } = await replayModules(t);
  const before = { ...board, revision: undefined };
  const current = { ...before, nodes: [...before.nodes, node('incoming')], name: 'Remote' };
  const canvas = { ...before, name: 'Local', groups: before.groups.map(g => ({ ...g, name: 'Renamed' })) };
  const rename = { nodes: before.nodes, edges: [], groups: before.groups, groupEdit: { groups: canvas.groups, moved: [] } };
  const recovered = recoverDraft({ canvas, past: [rename], future: [] }, current);
  const { edit } = replayHistory(recovered.canvas, recovered.past[0]);
  assert.deepEqual(edit.nodes, current.nodes);
  assert.equal(edit.name, current.name);
  assert.deepEqual(edit.groups, current.groups);
});

test('a recovered comparison describes the copy and its group at the same point in time', async t => {
  const { recoverDraft } = await replayModules(t);
  const raw = { canvas: after, base: board, past: [legacy, copy(board, after)], future: [] };
  const recovered = recoverDraft(raw, board);
  const comparison = recovered.past.at(-1)?.recoveryBase;
  assert.deepEqual(comparison?.nodes, after.nodes);
  assert.deepEqual(comparison?.groups, after.groups);
});

for (const withBase of [false, true]) {
  test(`a recovered rename cannot adopt another writer's pan (base: ${withBase})`, async t => {
    const { recoverDraft, replayHistory } = await replayModules(t);
    const base = { ...saved, viewport: { x: 0, y: 1, zoom: 1 } };
    const current = { ...base, viewport: { x: 22, y: 30, zoom: 2 } };
    const view = withBase ? { x: 12, y: 8, zoom: 1 } : base.viewport;
    const canvas = { ...base, name: 'My edits', viewport: view };
    const entry = { ...snapshot(saved), fields: { name: saved.name, viewport: base.viewport } };
    const r = recoverDraft({ canvas, base: withBase ? base : undefined, past: [entry], future: [] }, current);
    for (const viewport of [view, { x: 9, y: 43, zoom: 3 }]) {
      const { edit, inverse } = replayHistory({ ...r.canvas, viewport }, r.past[0]);
      assert.equal(edit.name, saved.name);
      assert.deepEqual(edit.viewport, viewport);
      assert.deepEqual(replayHistory(edit, inverse).edit.viewport, viewport);
    }
  });
}

test('unversioned additions starting at the saved graph keep ordinary Undo and Redo', async t => {
  const { recoverDraft, replayHistory } = await replayModules(t);
  const current = { ...board, revision: undefined };
  const add = (ids: string[]) => ({ nodes: [...current.nodes, ...ids.map(id => node(id))], edges: [], groups: current.groups });
  const canvas = { ...current, ...add(['1', '2']) };
  const r = recoverDraft({ canvas, past: [add([]), add(['1'])], future: [add(['1', '2', '3'])] }, current);
  assert.equal(r.past.length, 2);
  assert.equal(r.future.length, 1);
  assert.deepEqual(replayHistory(r.canvas, r.past[1]).edit.nodes, add(['1']).nodes);
  assert.deepEqual(replayHistory(r.canvas, r.future[0]).edit.nodes, add(['1', '2', '3']).nodes);
});

test('unversioned fallback protects a subsequent pan when a saved card is missing', async t => {
  const { recoverDraft, replayHistory } = await replayModules(t);
  const prior = { ...saved, revision: undefined };
  const current = { ...prior, nodes: [...saved.nodes, node('remote')], viewport: { x: 82, y: 22, zoom: 2 } };
  const canvas = { ...prior, nodes: [...saved.nodes, node('other')], viewport: { x: 7, y: 19, zoom: 1 } };
  const r = recoverDraft({ canvas, past: [{ nodes: saved.nodes, edges: [] }], future: [] }, current);
  const viewport = { x: 15, y: 8, zoom: 3 };
  const { edit, inverse } = replayHistory({ ...r.canvas, viewport }, r.past[0]);
  assert.deepEqual(edit.nodes, current.nodes);
  assert.deepEqual(edit.viewport, viewport);
  assert.deepEqual(replayHistory(edit, inverse).edit.viewport, viewport);
});

test('normalizing damaged groups before comparison preserves unchanged history', async t => {
  const { recoverDraft } = await replayModules(t);
  const current = { ...board, revision: undefined };
  const entry = { nodes: current.nodes, groups: current.groups, edges: [] };
  const r = recoverDraft({ canvas: { ...current, groups: [null] }, past: [entry, entry], future: [entry] }, current);
  assert.deepEqual(r.canvas.groups, current.groups);
  assert.equal(r.past.length, 2);
  assert.equal(r.future.length, 1);
});

test('document recovery cannot stand in for a group copy comparison', async t => {
  const { recoverDraft } = await replayModules(t);
  const entry = { ...copy(board, after), recoveryBase: after };
  const r = recoverDraft({ canvas: after, base: board, past: [entry], future: [entry] }, board);
  assert.deepEqual(r.past, []);
  assert.deepEqual(r.future, []);
});

test('a missing saved card, repeated ID or changed node rules out an ordinary addition chain', async t => {
  const { recoverDraft, replayHistory } = await replayModules(t);
  const current = { ...saved, revision: undefined };
  const first = { nodes: saved.nodes, edges: [] };
  const second = { nodes: [...first.nodes, node('next')], edges: [] };
  for (const nodes of [
    [node('move'), node('next'), node('append')],
    [...second.nodes, node('next')],
    [node('move', 999), ...second.nodes.slice(1), node('append')],
  ]) {
    const r = recoverDraft({ canvas: { ...current, nodes }, past: [first, second], future: [] }, current);
    assert.equal(r.past.length, 1);
    assert.deepEqual(replayHistory(r.canvas, r.past[0]).edit.nodes, current.nodes);
  }
});

test('repair a damaged group before checking the chain of added cards', async t => {
  const { recoverDraft, replayHistory } = await replayModules(t);
  const current = { ...board, revision: undefined };
  const first = { nodes: current.nodes, edges: [], groups: current.groups };
  const second = { ...first, nodes: [...first.nodes, node('first')] };
  const canvas = { ...current, nodes: [...second.nodes, node('second')], groups: [null] };
  const draft = recoverDraft({ canvas, past: [first, second], future: [] }, current);
  assert.deepEqual(draft.canvas.groups, current.groups);
  assert.equal(draft.past.length, 2);
  assert.deepEqual(replayHistory(draft.canvas, draft.past[1]).edit.nodes, second.nodes);
});

test('a later Redo that moves a card does not discard earlier additions', async t => {
  const { recoverDraft, replayHistory } = await replayModules(t);
  const current = { ...board, revision: undefined };
  const add = (...ids: string[]) => ({ nodes: [...current.nodes, ...ids.map(id => node(id))], edges: [], groups: current.groups });
  const canvas = { ...current, ...add('1', '2') };
  for (const prefix of [[], [add('1', '2', '3')]]) {
    const previous = prefix[0] ?? canvas;
    const moved = { ...previous, nodes: [...previous.nodes.slice(0, -1), node(previous.nodes.at(-1)!.id, 99)] };
    const draft = recoverDraft({ canvas, past: [add(), add('1')], future: [...prefix, moved, add('1', '2', '3', '4')] }, current);
    assert.equal(draft.past.length, 2);
    assert.deepEqual(replayHistory(draft.canvas, draft.past[1]).edit.nodes, add('1').nodes);
    assert.deepEqual(draft.future, prefix.map(entry => ({
      ...entry, recoveryBase: { ...add('1', '2'), fields: undefined },
    })));
  }
});

test('reusing a snapshot cannot bypass strict growth in an addition chain', async t => {
  const { recoverDraft, replayHistory } = await replayModules(t);
  const current = { ...saved, revision: undefined };
  const first = { nodes: current.nodes, edges: [] };
  const canvas = { ...current, nodes: [...current.nodes, node('new')] };
  const draft = recoverDraft({ canvas, past: [first, first], future: [] }, current);
  assert.equal(draft.past.length, 1);
  assert.deepEqual(replayHistory(draft.canvas, draft.past[0]).edit.nodes, current.nodes);
});

test('a later pan survives a revision conflict with no recorded base', async t => {
  const { recoverDraft, replayHistory } = await replayModules(t);
  const current = { ...saved, revision: 'two', viewport: { x: 1, y: 2, zoom: 1 } };
  const canvas = { ...edited, viewport: { x: 3, y: 4, zoom: 2 } };
  const draft = recoverDraft({ canvas, past: [], future: [] }, current);
  const viewport = { x: 9, y: 8, zoom: 3 };
  const { edit, inverse } = replayHistory({ ...draft.canvas, viewport }, draft.past[0]);
  assert.deepEqual(edit.viewport, viewport);
  assert.deepEqual(edit.nodes, current.nodes);
  assert.deepEqual(replayHistory(edit, inverse).edit.viewport, viewport);
});

test('only a retained Redo can affect a proven chain of unversioned additions', async t => {
  const { recoverDraft, replayHistory } = await replayModules(t);
  const current = { ...board, revision: undefined };
  const add = (...ids: string[]) => ({ nodes: [...current.nodes, ...ids.map(id => node(id))], edges: [], groups: current.groups });
  for (const ids of [['1'], ['1', '2']]) {
    const canvas = { ...current, ...add(...ids) };
    const past = ids.map((_, i) => add(...ids.slice(0, i)));
    const next = add(...ids, 'next');
    for (const last of [legacy, { ...next, recoveryBase: null }, { ...next, fields: {} }]) {
      const r = recoverDraft({ canvas, past, future: [next, last] }, current);
      assert.deepEqual(r.future, [{ ...next, recoveryBase: { ...add(...ids), fields: undefined } }]);
      assert.deepEqual(r.past, past);
      assert.deepEqual(replayHistory(r.canvas, r.past.at(-1)).edit.nodes, past.at(-1)!.nodes);
      assert.deepEqual(replayHistory(r.canvas, r.future[0]).edit.nodes, next.nodes);
    }
  }
});
