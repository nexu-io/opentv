import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeDraft, historyDepth, maxDraftBytes } from '../shared/canvas-drafts.ts';
import { graph, node, unversionedStore } from './helpers/legacy-draft.ts';
import type { CanvasDocument } from '../shared/types.ts';

for (const [local, remote] of [[50, 200], [350, 50]]) {
  test(`full copy history keeps a saved resize from ${local} to ${remote} in an untouched frame`, async t => {
    const { initial, write, copies, restoreEncoded, reopen, state } = await unversionedStore(t);
    const frame = initial.groups![0];
    const other = { ...frame, id: 'other', nodeIds: ['deleted'], padding: { ...frame.padding!, bottom: local } };
    const start = { ...initial, groups: [frame, other] };
    const { canvas, past } = copies(start, historyDepth);
    const saved = structuredClone(start);
    saved.groups[1].padding!.bottom = remote;
    await write(saved);
    const { disk } = await restoreEncoded(canvas, past);
    assert.equal(disk.groups![1].padding!.bottom, remote);
    for (const step of past.reverse()) {
      state.undo();
      const reopened = await reopen();
      assert.deepEqual(reopened.nodes, step.nodes);
      assert.deepEqual(reopened.groups![1], saved.groups[1]);
    }
    for (let i = 0; i < historyDepth; i++) {
      state.redo();
      const reopened = await reopen();
      assert.equal(reopened.nodes.length, initial.nodes.length + i + 1);
      assert.deepEqual(reopened.groups![1], saved.groups[1]);
    }
  });
}

for (const count of [1, historyDepth]) {
  test(`an old draft without resize evidence waits for a choice on each margin (copies: ${count})`, async t => {
    const { initial, write, copies, state, activate, key, reopen, flush, saves } = await unversionedStore(t);
    const local = structuredClone(initial);
    local.groups![0].padding!.bottom = 350;
    const { canvas, past } = copies(local, count);
    const saved = structuredClone(initial);
    saved.groups![0].padding!.left = 200;
    const disk = { ...await write(saved), revision: undefined };
    activate(disk);
    // A genuinely old payload has no record of commands outside the retained window.
    const draft = decodeDraft(key, JSON.stringify({ canvas, past, future: [] }));
    assert.ok(draft);
    const pending = state.restoreCanvasDraft(key, draft, disk, undefined, (changes: unknown) => {
      assert.deepEqual(changes, [
        { id: 'g', name: 'Frame', side: 'left', saved: 200, draft: 80 },
        { id: 'g', name: 'Frame', side: 'bottom', saved: 50, draft: 350 },
      ]);
      return undefined;
    });
    assert.equal(pending, false);
    assert.equal(state.restoreCanvasDraft(key, draft, disk, undefined, () => ['draft']), false);
    await flush();
    assert.equal(saves(), 0);
    assert.equal(state.getActiveCanvas(), disk);
    assert.ok(state.restoreCanvasDraft(key, draft, disk, undefined, () => ['saved', 'draft']));
    const check = async (size: number) => {
      const doc = await reopen();
      assert.equal(doc.nodes.length, initial.nodes.length + size);
      assert.deepEqual(doc.groups![0].padding, { ...local.groups![0].padding, left: 200 });
    };
    await check(count);
    for (let i = count; i > 0; i--) { state.undo(); await check(i - 1); }
    for (let i = 1; i <= count; i++) { state.redo(); await check(i); }
  });
}

test('evicted resizes prove only their own margin and leave cached copy snapshots unchanged', async t => {
  const { initial, copies, groupHistory, encodeDraft, key, write, activate, state, reopen } = await unversionedStore(t);
  const first = structuredClone(initial);
  first.groups![0].padding!.bottom = 125;
  const second = structuredClone(first);
  second.groups![0].padding!.bottom = 350;
  const { canvas, past } = copies(second, historyDepth);
  const steps = [groupHistory(initial, first), groupHistory(first, second), ...past];
  const encoded = encodeDraft(canvas, steps, []);
  assert.equal(encodeDraft(canvas, past, []).includes('earlierResizes'), false);
  assert.equal(encodeDraft(canvas, steps, [], initial).includes('earlierResizes'), false);
  const draft = decodeDraft(key, encoded);
  assert.equal(draft?.past.length, historyDepth);
  const saved = structuredClone(initial);
  saved.groups![0].padding!.left = 210;
  const disk = { ...await write(saved), revision: undefined };
  activate(disk);
  let changes;
  assert.ok(state.restoreCanvasDraft(key, draft, disk, undefined, (pending: unknown) => {
    changes = pending;
    return ['saved'];
  }));
  assert.deepEqual(changes, [{ id: 'g', name: 'Frame', side: 'left', saved: 210, draft: 80 }]);
  const expected = { ...second.groups![0].padding, left: 210 };
  assert.deepEqual((await reopen()).groups![0].padding, expected);
  for (let i = 0; i < historyDepth; i++) {
    state.undo();
    assert.deepEqual((await reopen()).groups![0].padding, expected);
  }
  state.redo();
  assert.deepEqual((await reopen()).groups![0].padding, expected);
});

test('an invalid source in a deleted connection does not prevent recovery', async t => {
  const { initial, copies, restoreEncoded, reopen, state, current } = await unversionedStore(t);
  const start = structuredClone(initial);
  start.nodes[0].data.status = 'completed';
  Object.assign(start.nodes[2].data, { nodeType: 'text', outputText: 42 });
  start.edges = [{ id: 'wire', source: 'deleted', target: 'a' }];
  const { canvas: before, past } = copies(start, 2);
  const canvas = structuredClone(before);
  canvas.nodes = canvas.nodes.filter(n => n.id !== 'deleted');
  canvas.edges = [];
  Object.assign(canvas.nodes[0].data, { stale: true, staleReason: 'changed', staleSince: '2026-01-01T00:00:00Z' });
  await restoreEncoded(canvas, [...past, graph(before)]);
  state.undo();
  assert.deepEqual(graph(await reopen()), graph(initial));
  assert.equal(current().canUndo, false);
});

test('a deletion cannot disguise a separate change to a surviving card', async t => {
  const { initial, copies, restoreEncoded, reopen, state, current } = await unversionedStore(t);
  const { canvas: before, past } = copies(initial, 2);
  const canvas = structuredClone(before);
  canvas.nodes = canvas.nodes.filter(n => n.id !== 'deleted');
  canvas.nodes[0].data.label = 'Unrelated change';
  await restoreEncoded(canvas, [...past, graph(before)]);
  state.undo();
  assert.deepEqual(graph(await reopen()), graph(initial));
  assert.equal(current().canUndo, false);
});

for (const count of [1, 2, 4]) {
  test(`deleting a connected card preserves stale flags and individual copy Undos (copies: ${count})`, async t => {
    const { initial, activate, copies, write, restoreEncoded, reopen, state, current, flush } = await unversionedStore(t);
    const start = structuredClone(initial);
    start.nodes[2] = { ...start.nodes[2], type: 'text', data: {
      nodeType: 'text', label: 'Source', outputText: 'reference', status: 'completed',
    } };
    for (const n of start.nodes) n.data.status = 'completed';
    start.edges = [{ id: 'direct', source: 'deleted', target: 'a' }, { id: 'next', source: 'a', target: 'b' }];
    const { canvas: saved, past } = copies(start, count);
    const before = structuredClone(saved);
    before.groups![0].padding!.bottom = 350;
    activate(before);
    state.deleteElements(['deleted'], []);
    const canvas = state.getActiveCanvas();
    const deletion = current().historyPast[start.projectId + ':' + start.id].at(-1);
    assert.ok(canvas.nodes[0].data.stale && canvas.nodes[1].data.stale);
    assert.equal(canvas.nodes[2].data.stale, undefined);
    await flush();
    await write(saved);
    const { disk, confirmed } = await restoreEncoded(canvas, [...past, deletion]);
    assert.ok(confirmed);
    assert.deepEqual(graph(disk), graph(canvas));
    state.undo();
    assert.deepEqual(graph(await reopen()), graph(before));
    for (const step of past.reverse()) {
      state.undo();
      const expected = structuredClone(graph(step));
      expected.groups![0].padding!.bottom = 350;
      assert.deepEqual(graph(await reopen()), expected);
    }
    assert.equal(current().canUndo, false);
    for (let i = 0; i <= count; i++) {
      state.redo();
      const reopened = await reopen();
      assert.equal(reopened.groups![0].padding!.bottom, 350);
      if (i === count) assert.deepEqual(graph(reopened), graph(canvas));
    }
  });
}

for (const [count, action] of [[5, 'copies'], [6, 'copies'], [10, 'copies'], [4, 'addition'], [4, 'move'], [4, 'rename']] as const) {
  test(`trimmed resize in the copied frame survives (copies: ${count}, last edit: ${action})`, async t => {
    const { initial, copies, groupHistory, restoreEncoded, state, reopen, current } = await unversionedStore(t);
    const resized = structuredClone(initial);
    resized.groups![0].padding!.bottom = 350;
    const history = copies(resized, count);
    const past = [groupHistory(initial, resized), ...history.past];
    let canvas = history.canvas;
    if (action === 'rename') {
      const groups = canvas.groups!.map(g => ({ ...g, name: 'After' }));
      past.push(groupHistory(canvas, { ...canvas, groups }));
      canvas = { ...canvas, groups };
    } else if (action !== 'copies') {
      past.push(graph(canvas));
      const nodes = action === 'addition' ? [...canvas.nodes, node('extra', 9000)] :
        canvas.nodes.map(n => n.id === 'deleted' ? node(n.id, 1900) : n);
      canvas = { ...canvas, nodes };
    }
    const { disk } = await restoreEncoded(canvas, past);
    assert.deepEqual(graph(disk), graph(canvas));
    const retained = past.slice(-historyDepth);
    for (const step of [...retained].reverse()) {
      state.undo();
      assert.deepEqual(graph(await reopen()), graph(step));
    }
    assert.equal(current().canUndo, false);
    for (const step of [...retained.slice(1), canvas]) {
      state.redo();
      assert.deepEqual(graph(await reopen()), graph(step));
    }
  });
}

for (const [bytes, count] of [[2_900_000, 1], [4_000_000, 1], [2_900_000, 2]]) {
  test(`byte-limited copy history keeps the evicted resize (prompt bytes: ${bytes}, copies: ${count})`, async t => {
    const { initial, write, copies, groupHistory, encodeDraft, key, restore, state, reopen } = await unversionedStore(t);
    const frame = initial.groups![0];
    const other = { ...frame, id: 'other', nodeIds: ['deleted'], padding: { ...frame.padding! } };
    const saved = { ...initial, groups: [frame, other] };
    saved.nodes[2].data.prompt = 'x'.repeat(bytes);
    await write(saved);
    const resized = structuredClone(saved);
    resized.groups[1].padding!.bottom = 350;
    const { canvas, past } = copies(resized, count);
    const payload = encodeDraft(canvas, [groupHistory(saved, resized), ...past], []);
    assert.ok(Buffer.byteLength(payload) <= maxDraftBytes);
    const draft = decodeDraft(key, payload);
    assert.equal(draft?.past.length, 1);
    assert.equal(draft?.base, undefined);
    const disk = await restore(draft);
    assert.equal(disk.groups![1].padding!.bottom, 350);
    state.undo();
    const undone = await reopen();
    assert.equal(undone.groups![1].padding!.bottom, 350);
    assert.equal(undone.nodes.length, canvas.nodes.length - 1);
    state.redo();
    const redone = await reopen();
    assert.equal(redone.groups![1].padding!.bottom, 350);
    assert.equal(redone.nodes.length, canvas.nodes.length);
    assert.equal(redone.nodes[2].data.prompt?.length, bytes);
  });
}

for (const count of [1, 4]) for (const action of ['drag in', 'drag out', 'ungroup', 'remove link', 'delete several', 'connected card', 'label']) {
  test(`individual Undo after ${action} (preceding copies: ${count})`, async t => {
    const { initial, copies, activate, write, state, current, flush, restoreEncoded, reopen } = await unversionedStore(t);
    const start = { ...initial, nodes: [...initial.nodes, node('other', 5600)] };
    if (action === 'remove link') start.edges = [{ id: 'wire', source: 'a', target: 'deleted' }];
    const { canvas: saved, past } = copies(start, count);
    const before = structuredClone(saved);
    const group = before.groups![0];
    group.padding!.bottom = 350;
    activate(before);
    if (action === 'drag in' || action === 'drag out') {
      const entering = action === 'drag in';
      const moved = entering ? 'deleted' : 'b';
      const nodeIds = entering ? [...group.nodeIds, moved] : group.nodeIds.filter(id => id !== moved);
      const nodes = before.nodes.map(n => n.id === moved ? node(n.id, entering ? 850 : 8800) : n);
      state.editGroups([{ ...group, nodeIds }], nodes);
    } else if (action === 'ungroup') state.editGroups([]);
    else if (action === 'remove link') state.deleteEdges(['wire']);
    else if (action === 'delete several') state.deleteNodes(['deleted', 'other']);
    else if (action === 'connected card') state.addNode('image', { connectFromId: 'a', position: { x: 9200, y: 0 } });
    else state.updateNode('a', { label: 'New label' }, true, true);
    const canvas: CanvasDocument = state.getActiveCanvas();
    const command = current().historyPast[initial.projectId + ':' + initial.id].at(-1);
    assert.ok(command);
    await flush();
    await write(saved);
    const { disk } = await restoreEncoded(canvas, [...past, command]);
    assert.deepEqual(graph(disk), graph(JSON.parse(JSON.stringify(canvas))));
    state.undo();
    assert.deepEqual(graph(await reopen()), graph(before));
    for (const step of [...past].reverse()) {
      state.undo();
      const expected = structuredClone(graph(step));
      expected.groups![0].padding!.bottom = 350;
      assert.deepEqual(graph(await reopen()), expected);
    }
    for (let i = 0; i <= count; i++) {
      state.redo();
      const redone = await reopen();
      if (i === count) assert.deepEqual(graph(redone), graph(disk));
      else assert.equal(redone.groups![0].padding!.bottom, 350);
    }
  });
}
