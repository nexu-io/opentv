import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectStore } from '../server/projects/store.ts';
import { decodeDraft, historyDepth, type CanvasDraft, type DraftKey } from '../shared/canvas-drafts.ts';
import { loadCanvasStore } from './helpers/canvas-store.ts';
import type { CanvasDocument } from '../shared/types.ts';
import type { TestContext } from 'node:test';

const node = (id: string, x = 0, y = 0): any => ({ id, type: 'image', position: { x, y }, data: { nodeType: 'image', label: id, status: 'idle' } });

async function unversionedStore(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'legacy-replay-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({
    name: 'Scene', initialNodes: [node('a'), node('b', 600), node('deleted', 1600)],
    initialGroups: [{ id: 'g', name: 'Frame', color: '#112233', nodeIds: ['a', 'b'],
      padding: { left: 80, top: 90, right: 1200, bottom: 50 } }],
  });
  const { useAppStore, api, canvasSaves, server } = await loadCanvasStore(t);
  const { encodeDraft, recoverDraft } = await server.ssrLoadModule('/src/store/canvasDrafts.ts');
  const { groupHistory } = await server.ssrLoadModule('/src/store/canvasHistory.ts');
  const key: DraftKey = ['local', project.rootDir, project.id, canvas.id, 'writer'];
  const read = () => new ProjectStore(root).getCanvas(project.id, canvas.id);
  const write = ({ name, nodes, edges, groups }: CanvasDocument) =>
    store.updateCanvas(project.id, canvas.id, { name, nodes, edges, groups });
  let saves = 0;
  api.getCanvas = read;
  api.saveCanvas = async (_: string, doc: CanvasDocument) => { saves++; return write(doc); };
  api.updateProject = async () => {};
  const state = useAppStore.getState();
  const flush = async () => assert.ok(await canvasSaves.flushAll());
  async function reopen() {
    await flush();
    assert.ok((await state.openCanvas(project.id, canvas.id)).ok);
    const disk = await read();
    assert.deepEqual(state.getActiveCanvas().nodes, disk.nodes);
    return disk;
  }
  async function restore(raw: unknown, confirm?: (removesCards: boolean) => boolean) {
    const draft = decodeDraft(key, JSON.stringify(raw));
    assert.ok(draft);
    const saved = { ...await read(), revision: undefined };
    useAppStore.setState({
      activeProjectId: project.id, activeCanvasId: canvas.id, projects: [project],
      canvases: { [project.id + ':' + canvas.id]: saved }, accountStatus: { signedIn: false },
      loadSessions: async () => {}, refreshCanvasMediaHealth: async () => {},
    });
    assert.ok(state.restoreCanvasDraft(key, draft, saved, confirm));
    return reopen();
  }
  async function restoreEncoded(doc: CanvasDocument, past: CanvasDraft['past'], future: CanvasDraft['future'] = [], repeat = false) {
    let draft = decodeDraft(key, encodeDraft(doc, past, future));
    assert.ok(draft);
    if (repeat) {
      const first = recoverDraft(draft, { ...await read(), revision: undefined });
      draft = decodeDraft(key, encodeDraft(first.canvas, first.past, first.future));
      assert.ok(draft);
    }
    let confirmed = false;
    const disk = await restore(draft, removesCards => (confirmed = removesCards));
    return { disk, confirmed };
  }
  function copies(start: CanvasDocument, count: number) {
    let canvas = start;
    const past = [];
    for (let i = 0; i < count; i++) {
      const id = 'copy-' + i;
      const groups = canvas.groups!.map((g, j) => j ? g : { ...g, nodeIds: [...g.nodeIds, id] });
      const next = { ...canvas, nodes: [...canvas.nodes, node(id, 2200 + i * 600)], groups };
      past.push(groupHistory(canvas, next, true));
      canvas = next;
    }
    return { canvas, past };
  }
  return { initial: { ...await read(), revision: undefined }, write, restore, restoreEncoded, groupHistory, copies, reopen, state,
    flush, saves: () => saves, current: useAppStore.getState };
}

const graph = ({ nodes, edges, groups }: Pick<CanvasDocument, 'nodes' | 'edges' | 'groups'>) => ({ nodes, edges, groups });

test('retained Redos preserve later moves, additions, deletions and links on disk', async t => {
  const { initial, write, restore, reopen, state } = await unversionedStore(t);
  const canvas = { ...initial, nodes: [...initial.nodes, node('local', 2200)] };
  const first = { ...canvas, nodes: [...canvas.nodes, node('one', 2800)] };
  const second = { ...first, nodes: [...first.nodes, node('two', 3400)] };
  const saved = await restore({ canvas, past: [graph(initial)], future: [
    graph(first), graph(second), { ...graph(initial), fields: { name: 'Old' } },
  ] });
  saved.nodes = [...saved.nodes.filter(n => n.id !== 'deleted'), node('remote', 4000)];
  saved.nodes[0].position.x = 130;
  saved.edges = [{ id: 'link', source: 'a', target: 'remote' }];
  await write(saved);
  await reopen();
  for (const id of ['one', 'two']) {
    state.redo();
    const disk = await reopen();
    assert.equal(disk.nodes[0].position.x, 130);
    assert.ok(disk.nodes.some(n => n.id === 'remote'));
    assert.ok(!disk.nodes.some(n => n.id === 'deleted'));
    assert.ok(disk.nodes.some(n => n.id === id));
    assert.deepEqual(disk.edges, saved.edges);
    if (id === 'one') {
      disk.nodes.find(n => n.id === 'one')!.position.x = 2950;
      await write(disk);
      await reopen();
    } else {
      assert.equal(disk.nodes.find(n => n.id === 'one')?.position.x, 2950);
    }
  }
});

test('Undo retires a linked duplicate without changing the timestamp, saving or offering Redo', async t => {
  const { initial, write, restore, reopen, state, flush, saves, current } = await unversionedStore(t);
  const groups = initial.groups!.map(g => ({ ...g, nodeIds: [...g.nodeIds, 'copy'] }));
  const canvas = { ...initial, nodes: [...initial.nodes, node('copy', 2200)], groups };
  const step = { ...graph(initial), groupEdit: { groups, moved: [], copy: true }, recoveryBase: graph(canvas) };
  const saved = await restore({ base: initial, canvas, past: [step], future: [] });
  saved.edges = [{ id: 'new-link', source: 'a', target: 'copy' }];
  await write(saved);
  const disk = await reopen();
  const before = saves();
  const stamp = state.getActiveCanvas().updatedAt;
  assert.ok(current().canUndo);
  state.undo();
  assert.equal(current().canUndo, false);
  assert.equal(current().canRedo, false);
  state.redo();
  await flush();
  assert.equal(saves(), before);
  assert.equal(state.getActiveCanvas().updatedAt, stamp);
  assert.deepEqual(graph(await reopen()), graph(disk));
});

for (const remoteResize of [false, true]) test(`Restore and both copy Undos keep a local resize in another frame (remote resize: ${remoteResize})`, async t => {
  const { initial, write, restore, reopen, state } = await unversionedStore(t);
  const frame = initial.groups![0];
  const other = { ...frame, id: 'other', nodeIds: ['deleted'], padding: { ...frame.padding! } };
  const saved = { ...initial, groups: [frame, other] };
  const expected = (doc: ReturnType<typeof graph>) => {
    const copy = structuredClone(doc);
    if (remoteResize) copy.groups![0].padding!.left = 200;
    return copy;
  };
  await write({ ...saved, ...expected(graph(saved)) });
  const resized = { ...other, padding: { ...other.padding!, bottom: 350 } };
  let canvas = { ...saved, groups: [frame, resized] };
  const past = [{ ...graph(saved), groupEdit: { groups: canvas.groups, moved: [] } }];
  for (const id of ['copy-a', 'copy-b']) {
    const first = canvas.groups[0];
    const groups = [{ ...first, nodeIds: [...first.nodeIds, id] }, resized];
    const groupEdit = { groups, moved: [], copy: true };
    past.push({ ...graph(canvas), groupEdit });
    canvas = { ...canvas, nodes: [...canvas.nodes, node(id, canvas.nodes.length * 600)], groups };
  }
  assert.deepEqual(graph(await restore({ canvas, past, future: [] })), expected(graph(canvas)));
  for (const step of past.reverse()) {
    state.undo();
    assert.deepEqual(graph(await reopen()), expected(graph(step)));
  }
});

for (const action of ['five copies', 'rename', 'rename other', 'addition', 'recover twice']) {
  test(`encoded history keeps the other frame resized after ${action}`, async t => {
    const { initial, write, groupHistory, copies, restoreEncoded, reopen, state, current } = await unversionedStore(t);
    const frame = initial.groups![0];
    const other = { ...frame, id: 'other', nodeIds: ['deleted'] };
    const saved = { ...initial, groups: [frame, other] };
    await write(saved);
    const resized = { ...saved, groups: [frame, { ...other, padding: { ...other.padding!, bottom: 350 } }] };
    const count = action === 'five copies' ? 5 : action === 'recover twice' ? 2 : 4;
    const history = copies(resized, count);
    let canvas = history.canvas;
    const past = [groupHistory(saved, resized), ...history.past];
    if (action.startsWith('rename')) {
      const target = action === 'rename' ? 'g' : 'other';
      const groups = canvas.groups!.map(g => g.id === target ? { ...g, name: 'Renamed' } : g);
      past.push(groupHistory(canvas, { ...canvas, groups }));
      canvas = { ...canvas, groups };
    } else if (action === 'addition') {
      past.push(graph(canvas));
      canvas = { ...canvas, nodes: [...canvas.nodes, node('extra', 5500)] };
    }
    const { disk } = await restoreEncoded(canvas, past, [], action === 'recover twice');
    assert.deepEqual(graph(disk), graph(canvas));
    for (const step of past.slice(-historyDepth).reverse()) {
      state.undo();
      assert.deepEqual(graph(await reopen()), graph(step));
    }
    assert.equal(current().canUndo, false);
  });
}

for (const count of [1, 2, 4]) for (const action of ['drag', 'add', 'connect', 'delete']) {
  test(`encoded ${action} keeps each Undo and the updated padding (copies: ${count})`, async t => {
    const { initial, write, groupHistory, copies, restoreEncoded, reopen, state } = await unversionedStore(t);
    const { canvas: saved, past } = copies(initial, count);
    await write(saved);
    const before = structuredClone(saved);
    before.groups![0].padding!.bottom = 350;
    let canvas = before;
    const { nodes } = before;
    if (action === 'drag') {
      canvas = { ...before, nodes: nodes.map(n => n.id === 'deleted' ? node(n.id, 1900) : n) };
      past.push(groupHistory(before, canvas));
    } else {
      past.push(graph(before));
      if (action === 'add') canvas = { ...before, nodes: [...nodes, node('extra', 5500)] };
      if (action === 'connect') canvas = { ...before, edges: [{ id: 'wire', source: 'a', target: 'deleted' }] };
      if (action === 'delete') canvas = { ...before, nodes: nodes.filter(n => n.id !== 'deleted') };
    }
    const { disk, confirmed } = await restoreEncoded(canvas, past);
    assert.equal(confirmed, action === 'delete');
    assert.deepEqual(graph(disk), graph(canvas));
    for (const step of past.reverse()) {
      state.undo();
      const expected = structuredClone(graph(step));
      expected.groups![0].padding!.bottom = 350;
      assert.deepEqual(graph(await reopen()), expected);
    }
  });
}

for (const [count, repeat] of [[6, false], [10, false], [6, true]] as const) {
  test(`encoded history after ${count} copies keeps Redo and five Undos (repeat: ${repeat})`, async t => {
    const { initial, copies, restoreEncoded, reopen, state, current } = await unversionedStore(t);
    const { canvas, past } = copies(initial, count);
    const future = { ...graph(canvas), nodes: [...canvas.nodes, node('pending', 9000)] };
    const { disk } = await restoreEncoded(canvas, past, [future], repeat);
    assert.deepEqual(graph(disk), graph(canvas));
    state.redo();
    assert.deepEqual(graph(await reopen()), future);
    state.undo();
    assert.deepEqual(graph(await reopen()), graph(canvas));
    for (const step of past.slice(-historyDepth).reverse()) {
      state.undo();
      assert.deepEqual(graph(await reopen()), graph(step));
    }
    assert.equal(current().canUndo, false);
  });
}

for (const damage of ['stale comparison', 'incorrect drag', 'unrelated older card']) {
  test(`unverified copy history falls back to the saved graph (${damage})`, async t => {
    const { initial, copies, restoreEncoded, reopen, state, current } = await unversionedStore(t);
    const start = damage === 'unrelated older card' ? { ...initial, nodes: [...initial.nodes, node('loose', 1800)] } : initial;
    const { canvas, past } = copies(start, damage === 'unrelated older card' ? 5 : 2);
    if (damage === 'stale comparison') past.at(-1)!.recoveryBase = graph(initial);
    if (damage === 'incorrect drag') {
      past.push({ ...graph(canvas), groupEdit: { groups: canvas.groups!, moved: [{ id: 'a', position: { x: 20, y: 30 } }] } });
    }
    await restoreEncoded(canvas, past);
    state.undo();
    assert.deepEqual(graph(await reopen()), graph(initial));
    assert.equal(current().canUndo, false);
  });
}

const copyCases = {
  'copies': [1, 2, 5],
  'unsaved rename': [1, 2, 4],
  'saved rename': [1, 2, 4],
  'resize in draft': [1, 2, 4],
  'color then rename': [2],
  'resize then rename': [2],
  'pending Redo': [1, 2, 4],
  'pending Redo with new padding': [1, 2, 4],
  'later rename': [2],
  'later color': [2],
  'later move': [2],
  'save after first copy': [4],
  'save after first copy with changing right margin': [4],
  'null group': [1, 2, 4],
};
for (const [scenario, counts] of Object.entries(copyCases)) {
  for (const count of counts) {
    test(`Undo preserves a resize after reopening (${scenario}, copies: ${count})`, async t => {
      const { initial, write, restore, reopen, state } = await unversionedStore(t);
      let canvas = initial;
      const past = [];
      function changeGroups(groups: NonNullable<CanvasDocument['groups']>) {
        past.push({ ...graph(canvas), groupEdit: { groups, moved: [] } });
        canvas = { ...canvas, groups };
      }
      if (scenario === 'color then rename') changeGroups(canvas.groups!.map(g => ({ ...g, color: '#445566' })));
      if (scenario === 'resize then rename') {
        changeGroups(canvas.groups!.map(g => ({ ...g, padding: { ...g.padding!, right: 1800 } })));
      }
      const later = scenario.startsWith('later ');
      const pending = scenario.startsWith('pending Redo');
      if ((!later && scenario.includes('rename')) || scenario === 'resize in draft') {
        changeGroups(canvas.groups!.map(g => ({ ...g, name: 'Renamed' })));
      }
      const beforeCopies = canvas;
      let saved = scenario === 'saved rename' ? beforeCopies : initial;
      for (let i = 0; i < count; i++) {
        const id = 'copy-' + i;
        const groups = canvas.groups!.map(g => ({
          ...g, nodeIds: [...g.nodeIds, id],
          ...(scenario.endsWith('changing right margin') && { padding: { ...g.padding!, right: g.padding!.right - 100 } }),
        }));
        past.push({ ...graph(canvas), groupEdit: { groups, moved: [], copy: true } });
        canvas = { ...canvas, nodes: [...canvas.nodes, node(id, 2000 + 600 * i)], groups };
        if (scenario.startsWith('save after first copy') && i === 0) saved = canvas;
      }
      const resizeInDraft = later || pending || ['resize in draft', 'color then rename', 'resize then rename', 'null group'].includes(scenario);
      const resized = structuredClone(resizeInDraft ? canvas : saved);
      resized.groups![0].padding!.bottom = 350;
      await write(resizeInDraft ? canvas : resized);
      const future = pending
        ? [{ ...graph(scenario.endsWith('new padding') ? resized : canvas), nodes: [...canvas.nodes, node('pending', 6000)] }] : [];
      if (later) {
        canvas = resized;
        if (scenario === 'later move') {
          past.push(graph(canvas));
          canvas = { ...canvas, nodes: canvas.nodes.map(n => n.id === 'deleted' ? node(n.id, 1900) : n) };
        } else {
          const edit = scenario === 'later rename' ? { name: 'Renamed' } : { color: '#445566' };
          changeGroups(canvas.groups!.map(g => ({ ...g, ...edit })));
        }
      }
      if (scenario === 'null group') {
        const damaged = past.map(step => ({ ...step, groups: [null] }));
        const disk = await restore({ canvas: resized, past: damaged, future });
        assert.deepEqual(graph(disk), graph(resized));
        return;
      }
      const restored = await restore({ canvas: resizeInDraft && !later ? resized : canvas, past, future });
      if (later) assert.deepEqual(graph(restored), graph(canvas));
      assert.equal(restored.groups![0].padding!.bottom, 350);
      assert.equal(restored.groups![0].padding!.right, canvas.groups![0].padding!.right);
      assert.equal(restored.nodes.length, initial.nodes.length + count);
      if (pending) {
        state.undo();
        const undone = await reopen();
        assert.equal(undone.nodes.length, restored.nodes.length - 1);
        assert.equal(undone.groups![0].padding!.bottom, 350);
        state.redo();
        assert.deepEqual(graph(await reopen()), graph(restored));
        state.redo();
        const redone = await reopen();
        assert.ok(redone.nodes.some(n => n.id === 'pending'));
        assert.equal(redone.groups![0].padding!.bottom, 350);
        state.undo();
        assert.deepEqual(graph(await reopen()), graph(restored));
      }
      for (const step of past.reverse()) {
        state.undo();
        const disk = await reopen();
        assert.deepEqual(disk.nodes.map(n => n.id), step.nodes.map(n => n.id));
        assert.deepEqual(disk.nodes.map(n => n.position), step.nodes.map(n => n.position));
        assert.equal(disk.groups![0].name, step.groups![0].name);
        assert.equal(disk.groups![0].color, step.groups![0].color);
        assert.equal(disk.groups![0].padding!.right, step.groups![0].padding!.right);
        assert.deepEqual(disk.groups![0].nodeIds, step.groups![0].nodeIds);
        assert.equal(disk.groups![0].padding!.bottom, 350);
      }
    });
  }
}

for (const withBase of [true, false]) for (const action of ['lock', 'copy member', 'undo copy']) {
  test(`legacy recovery preserves disk edits after ${action} (base: ${withBase})`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'canvas-replay-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = new ProjectStore(root);
    const nodes = [node('m1'), node('m2', 600), node('local', 0, 2000), node('moved', 1000, 2000), node('deleted', 2000, 2000), node('o1', 0, 4000), node('o2', 600, 4000)];
    const { project, canvas } = await store.createProject({ name: 'S', initialNodes: nodes, initialEdges: [{ id: 'e', source: 'm1', target: 'm2' }],
      initialGroups: [{ id: 'g', name: 'G', color: '#112233', nodeIds: ['m1', 'm2'], padding: { left: 80, top: 90, right: 1200, bottom: 60 } }, {id:'other',name:'Other',color:'#663322',nodeIds:['o1','o2']}] });
    const P = project.id, C = canvas.id, K = P + ':' + C;
    const { useAppStore, api, canvasSaves, ApiError } = await loadCanvasStore(t);
    let payload = '';
    Object.assign(window, { __OPENTV_DESKTOP__: { canvasDrafts: async (r: any) => { if (r.payload) payload = r.payload; return {}; } } });
    const read = () => new ProjectStore(root).getCanvas(P, C);
    const write = (d: any, rev?: string) => store.updateCanvas(P, C, { name: d.name, nodes: d.nodes, edges: d.edges, groups: d.groups ?? [], viewport: d.viewport, consistencyLock: d.consistencyLock }, { expectedRevision: rev });
    api.getCanvas = read; api.updateProject = async () => {};
    api.saveCanvas = async (_: string, d: any) => { try { return await write(d, d.revision); } catch { throw new ApiError('conflict', 409); } };
    const s = () => useAppStore.getState();
    const open = (d: any) => useAppStore.setState({ activeProjectId: P, activeCanvasId: C, canvases: { [K]: d }, historyPast: {}, historyFuture: {}, accountStatus: { signedIn: false }, projects: [project], loadSessions: async () => {}, refreshCanvasMediaHealth: async () => {} });
    const flush = async () => assert.ok(await canvasSaves.flushAll());
    const remote = async () => {
      const d = await read();
      d.nodes = [...d.nodes.filter(n => n.id !== 'deleted').map(n => n.id === 'moved' ? { ...n, position: { x: 1500, y: 2000 } } : n), node('added', 4000, 2000)];
      s().handleAppEvent({ type: 'canvas:updated', projectId: P, canvasId: C, payload: { canvas: await write(d) } });
    };
    open(await read());
    const other = await read(); other.nodes.push(node('witness', 3000, 2000)); await write(other);
    s().setNodes(s().getActiveCanvas().nodes.map((n: any) => n.id === 'local' ? { ...n, position: { x: 100, y: 2000 } } : n), true, true);
    await flush();
    let copyId: string | undefined;
    if (action === 'lock') {
      await remote();
      payload = '';
      await s().updateCanvasConsistencyLock({ locked: true, characterIds: ['t'] });
    } else {
      payload = '';
      copyId = s().duplicateNode(action === 'copy member' ? 'm1' : 'local').id;
      if (action === 'undo copy') {
        await flush();
        payload = '';
        s().undo();
      }
    }
    await flush();

    // Recreate the interrupted save and remove metadata unavailable to older clients.
    assert.ok(payload);
    const raw = JSON.parse(payload);
    for (const entry of [...raw.past, ...raw.future]) delete entry.recoveryBase;
    const back = await write(raw.base);
    assert.equal(back.revision, raw.canvas.revision);
    if (!withBase) delete raw.base;
    open(await read());
    const key: DraftKey = ['local', project.rootDir, P, C, 'writer'];
    const draft = decodeDraft(key, JSON.stringify(raw));
    assert.ok(draft);
    assert.ok(s().restoreCanvasDraft(key, draft, s().getActiveCanvas(), () => true));
    await flush();
    if (action !== 'lock') await remote();

    const redoFirst = action === 'undo copy';
    for (const redo of [redoFirst, !redoFirst, redoFirst]) {
      if (redo) s().redo();
      else s().undo();
      await flush();
      const disk = await read();
      assert.ok((await s().openCanvas(P, C)).ok);
      const seen = (id: string) => disk.nodes.find(n => n.id === id);
      assert.deepEqual(s().getActiveCanvas().nodes.map((n: any) => n.id), disk.nodes.map(n => n.id));
      assert.ok(seen('added'));
      assert.equal(seen('deleted'), undefined);
      assert.equal(seen('moved')?.position.x, 1500);
      if (copyId) assert.equal(Boolean(seen(copyId)), redo);
    }
  });
}
