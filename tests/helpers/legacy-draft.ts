import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectStore } from '../../server/projects/store.ts';
import { decodeDraft, type CanvasDraft, type DraftKey } from '../../shared/canvas-drafts.ts';
import { loadCanvasStore } from './canvas-store.ts';
import type { CanvasDocument } from '../../shared/types.ts';
import type { TestContext } from 'node:test';

export const node = (id: string, x = 0, y = 0): any => ({ id, type: 'image', position: { x, y }, data: { nodeType: 'image', label: id, status: 'idle' } });

export async function unversionedStore(t: TestContext) {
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
  function activate(saved: CanvasDocument) {
    useAppStore.setState({
      activeProjectId: project.id, activeCanvasId: canvas.id, projects: [project],
      canvases: { [project.id + ':' + canvas.id]: saved }, accountStatus: { signedIn: false },
      loadSessions: async () => {}, refreshCanvasMediaHealth: async () => {},
    });
  }
  async function restore(raw: unknown, confirm?: (removesCards: boolean) => boolean) {
    const draft = decodeDraft(key, JSON.stringify(raw));
    assert.ok(draft);
    const saved = { ...await read(), revision: undefined };
    activate(saved);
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
  return { initial: { ...await read(), revision: undefined }, write, activate, key, encodeDraft, recoverDraft, restore, restoreEncoded, groupHistory, copies, reopen, state,
    flush, saves: () => saves, current: useAppStore.getState };
}

export const graph = ({ nodes, edges, groups }: Pick<CanvasDocument, 'nodes' | 'edges' | 'groups'>) => ({ nodes, edges, groups });
