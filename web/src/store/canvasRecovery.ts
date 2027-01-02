import { historyDepth, validGraph, type CanvasDraft } from '../../../shared/canvas-drafts.ts';
import { normalizeGroups } from '../../../shared/canvas-groups.ts';
import { historyState, reconcileWithConflicts } from './reconcileCanvas';
import { recoveryFields, restorePadding } from './canvasHistory';
import { sameJson } from './sameJson';
import type { CanvasDocument } from '@shared/types';
import type { CanvasHistorySnapshot } from './useAppStore';

export function recoveryHistory(current: CanvasDocument, recoveryBase: CanvasDocument) {
  return [{
    recoveryBase, nodes: current.nodes, edges: current.edges,
    ...(current.groups && { groups: current.groups }), fields: recoveryFields(current),
  }];
}

export function recoverDraft(raw: CanvasDraft, current: CanvasDocument) {
  const base = raw.base && repairGroups(raw.base);
  const unknown = !raw.canvas.revision && !current.revision;
  // Compare repaired groups. A malformed group alone cannot prove divergence.
  const reference = base ?? (unknown ? repairGroups(raw.canvas, current.groups) : raw.canvas);
  const diverged = unknown && (!sameGraph(current, reference) || !sameMetadata(current, reference));
  // A pending Redo is not evidence about the copy commands on the Undo stack.
  const copies = diverged && !base ? savedMemberCopies(raw.past, current, reference) : undefined;
  // Redo may have been recorded before or after another editor resized a frame.
  const pending: CanvasHistorySnapshot | undefined = raw.future[0];
  const redoStart = copies && sameJson(pending?.groups, copies.canvas.groups) ? copies.canvas : copies?.written;
  const redoCount = redoStart ? additionPrefix(redoStart, raw.future) :
    diverged && !base ? ordinaryAdditions(raw, current, reference) : undefined;
  // A discarded Redo cannot invalidate an independently verified addition chain.
  const future = redoCount === undefined ? raw.future : raw.future.slice(0, redoCount);
  // A corrupt comparison is no more informative than a missing one.
  // A legacy recovery marker on either stack can affect the other.
  const past = copies?.past ?? raw.past;
  const legacy = [...past, ...future].some((item: CanvasHistorySnapshot) =>
    ((item.fields !== undefined && !recordedSplit(item)) || item.recoveryBase !== undefined) && !validComparison(item));
  const sameRevision = raw.canvas.revision === current.revision && (!diverged || redoCount !== undefined);
  // On conflict, replay no deletion for a damaged group. Its latest members
  // may exist only in the remote document, outside the draft's node set.
  const fallback = base && !sameRevision ? base.groups : current.groups;
  let canvas = copies?.canvas ?? repairGroups(raw.canvas, fallback);
  // Capture the same viewport in the recovered document and its Undo comparison.
  // A pan does not change the revision.
  const before = base?.viewport;
  const local = canvas.viewport;
  if (sameRevision && base && before?.x === local?.x && before?.y === local?.y && before?.zoom === local?.zoom) {
    canvas = { ...canvas, viewport: current.viewport };
  }
  function repairHistory(items: CanvasHistorySnapshot[], undo: boolean) {
    if (!items.every(validGroupEdit)) return [];
    const repaired: CanvasHistorySnapshot[] = [];
    for (const entry of undo ? [...items].reverse() : items) {
      if (entry.gridSplit !== undefined && !recordedSplit(entry)) break;
      const item = repairGroups(entry, current.groups);
      if (item.fields !== undefined && (typeof item.fields?.name !== 'string' || item.groupEdit)) break;
      const recorded = item.recoveryBase;
      if (recorded !== undefined) {
        if (!validComparison(item)) break;
        // Inheriting later groups here would make Undo treat them as deletions.
        repaired.push({ ...item, recoveryBase: repairGroups(recorded) });
      } else if (legacy && (!item.groupEdit || item.groupEdit.copy) && !item.gridSplit) {
        // Two neighbouring snapshots can include an intervening remote save.
        // Only the pending write has a saved endpoint to compare against.
        if (repaired.length || !sameRevision || !sameGraph(current, entry)) break;
        if (item.fields && !sameMetadata(current, item.fields)) break;
        if (!item.fields && !item.groupEdit && sameGraph(current, canvas)) break;
        if (item.groupEdit && !sameGraph(canvas, raw.canvas)) break;
        const comparison = item.groupEdit ? memberComparison(item, canvas, undo) :
          { ...historyState(canvas), fields: item.fields && recoveryFields(canvas) };
        if (!comparison) break;
        // The revision does not include viewport changes from another editor.
        const target = item.fields
          ? { ...item, fields: { ...recoveryFields(current), viewport: canvas.viewport } }
          : item;
        repaired.push({ ...target, recoveryBase: comparison });
      } else repaired.push(item);
    }
    return undo ? repaired.reverse() : repaired;
  }
  const draft = {
    ...raw,
    canvas,
    base,
    past: repairHistory(past, true),
    future: repairHistory(future, false),
  };
  if (redoCount !== undefined) {
    // Each proven addition starts at its own predecessor, even after a later
    // ambiguous entry was dropped. Replaying a full snapshot loses newer edits.
    draft.future = draft.future.map((entry, i, stack) => ({
      ...entry, recoveryBase: historyState(i ? stack[i - 1] : redoStart ?? canvas),
    }));
  }
  if (sameRevision) return draft;
  // A background job may have added outputs since the crash. Avoid replaying
  // old undo entries across revisions. Undo only the changes made by recovery.
  const result = draft.base ? reconcileWithConflicts(draft.canvas, current, draft.base) :
    { canvas: { ...draft.canvas, revision: current.revision } };
  // Without a base, a viewport difference cannot be attributed to this editor.
  const target = base ? current : { ...current, viewport: result.canvas.viewport };
  return { ...result, past: recoveryHistory(target, result.canvas), future: [] };
}

// Any boundary between commands can be the last save. Walk back only as far
// as the recorded edits prove, keeping the verified suffix at an unrelated edit.
function savedMemberCopies(
  past: CanvasHistorySnapshot[],
  saved: CanvasDocument, canvas: CanvasDocument,
) {
  if (!sameMetadata(saved, canvas) || !past.some(step => step.groupEdit?.copy)) return;
  // Draft encoding drops nested undefined properties from newly copied nodes.
  const persisted: CanvasDocument = { ...saved, nodes: JSON.parse(JSON.stringify(saved.nodes)) };
  const candidates: CanvasDocument[] = [];
  const verified: CanvasHistorySnapshot[] = [];
  let endpoint = canvas;
  for (const step of [...past].reverse()) {
    const edit = step.groupEdit;
    if (step.fields !== undefined || step.gridSplit !== undefined || !validGroupEdit(step)) break;
    if (!Array.isArray(step.groups) || step.groups.some(g => !g || !Array.isArray(g.nodeIds))) break;
    // An incoming resize may fall between any two commands. Only padding
    // may differ from the recorded result, never membership or presentation.
    const groups = edit?.groups ?? normalizeGroups(step.groups, endpoint.nodes);
    if (!sameJson(withoutPadding(groups), withoutPadding(endpoint.groups))) break;
    const result = { ...endpoint, groups };
    // A recovered draft can itself be interrupted. Reuse a comparison only
    // when it describes the same command result we can independently verify.
    if (!matchesComparison(step, result)) break;
    if (edit?.copy) {
      if (edit.moved.length) break;
      const recoveryBase = memberComparison(step, result, true);
      if (!recoveryBase) break;
      verified.unshift({ ...step, recoveryBase });
    } else if (!edit) {
      if (!singleGraphEdit(step, result)) break;
      verified.unshift({ ...step, recoveryBase: historyState(result) });
    } else {
      // Browser drags record the final positions alongside the group edit.
      if (!matchesGroupMove(step, result, edit.moved)) break;
      const membership = (groups: typeof edit.groups) => groups.map(({ id, nodeIds }) => ({ id, nodeIds }));
      if (!sameJson(membership(step.groups), membership(edit.groups))) break;
      verified.unshift(step);
    }
    // A save can match the result of a copy before an incoming resize
    // changes the starting layout recorded by the next command.
    endpoint = { ...endpoint, nodes: step.nodes, edges: step.edges, groups: step.groups };
    candidates.push(result, endpoint);
  }
  if (!verified.some(step => step.groupEdit?.copy)) return;
  const written = candidates[0];
  // Two boundaries around a local resize look identical without padding.
  // An exact save anywhere in the chain takes precedence over a partial match.
  if (candidates.some(candidate => sameGraph(persisted, candidate))) return { canvas, written, past: verified };
  // A change to another margin can rule out every exact match. Start before
  // any verified resize at this boundary so the local edit still takes effect.
  const full = verified.length === historyDepth;
  const base = candidates.findLast(candidate => sameJson(withoutPadding(saved.groups), withoutPadding(candidate.groups)) &&
    sameJson(persisted.nodes, candidate.nodes) && sameJson(saved.edges, candidate.edges)) ??
    (full && earlierMemberCopies(persisted, endpoint) ? endpoint : undefined);
  if (!base) return;
  const frames = (doc: CanvasDocument) => new Map(doc.groups?.map(g => [g.id, g]));
  const originals = frames(base), savedFrames = frames(saved);
  const boundaries = full ? candidates.map(frames) : undefined;
  // The graph matches, so only import margins unchanged by the local commands.
  const groups = canvas.groups?.map(group => {
    const original = originals.get(group.id);
    const disk = savedFrames.get(group.id);
    if (!original || !disk) return group;
    // A full stack may have evicted this frame's resize. If none of the
    // surviving commands changed its layout, even a rename cannot establish
    // which editor changed the margins before the retained history began.
    if (boundaries?.every(frames => {
      const item = frames.get(group.id);
      return item && sameJson(item.nodeIds, group.nodeIds) && sameJson(item.padding, group.padding);
    })) return group;
    const padding = restorePadding(disk.padding, original.padding, group.padding);
    return padding === group.padding ? group : { ...group, padding };
  });
  return { canvas: { ...canvas, groups }, written, past: verified };
}

function withoutPadding(groups: CanvasDocument['groups']) {
  return groups?.map(({ padding: _padding, ...group }) => group);
}

function matchesComparison(step: CanvasHistorySnapshot, result: CanvasHistorySnapshot) {
  const recorded = step.recoveryBase;
  return recorded === undefined || (validComparison(step) && !('name' in recorded) &&
    recorded.fields === undefined && sameGraph(recorded, result));
}

function matchesGroupMove(
  before: CanvasHistorySnapshot, after: CanvasHistorySnapshot,
  positions: NonNullable<CanvasHistorySnapshot['groupEdit']>['moved'],
) {
  if (!sameJson(before.edges, after.edges)) return false;
  if (!positions.length) return sameJson(before.nodes, after.nodes);
  const moved = new Map(positions.map(n => [n.id, n.position]));
  if (moved.size !== positions.length) return false;
  const nodes = before.nodes.map(n => {
    const position = moved.get(n.id);
    moved.delete(n.id);
    return position ? { ...n, position } : n;
  });
  return !moved.size && sameJson(nodes, after.nodes);
}

// The last save can predate the oldest retained copy. Require every saved
// card and link to survive unchanged and all extra cards to belong to existing
// frames. This verifies the boundary without inventing missing Undo steps.
function earlierMemberCopies(saved: CanvasDocument, oldest: CanvasDocument) {
  const extra = oldest.nodes.slice(saved.nodes.length);
  if (!oldest.groups || !extra.length || !sameJson(saved.nodes, oldest.nodes.slice(0, saved.nodes.length)) ||
      !sameJson(saved.edges, oldest.edges)) return false;
  const frames = normalizeGroups(oldest.groups, saved.nodes);
  if (frames.length !== oldest.groups.length || !sameJson(withoutPadding(frames), withoutPadding(saved.groups))) return false;
  const members = new Set(oldest.groups.flatMap(g => g.nodeIds));
  return extra.every(n => members.has(n.id));
}

// Unmarked history has no command payload. Accept a move, one new card or
// connection, or the removal of one card and only its incident edges.
function singleGraphEdit(before: CanvasHistorySnapshot, after: CanvasHistorySnapshot) {
  const appended = <T extends { id: string }>(a: T[], b: T[]) =>
    b.length === a.length + 1 && sameJson(a, b.slice(0, -1)) && !a.some(item => item.id === b.at(-1)!.id);
  if (sameJson(before.nodes, after.nodes)) return appended(before.edges, after.edges);
  if (before.nodes.length === after.nodes.length + 1) {
    const kept = new Set(after.nodes.map(n => n.id));
    const removed = before.nodes.find(n => !kept.has(n.id));
    return !!removed && sameJson(before.nodes.filter(n => n.id !== removed.id), after.nodes) &&
      sameJson(before.edges.filter(e => e.source !== removed.id && e.target !== removed.id), after.edges);
  }
  if (!sameJson(before.edges, after.edges)) return false;
  if (before.nodes.length !== after.nodes.length) return appended(before.nodes, after.nodes);
  return before.nodes.every((n, i) => sameJson({ ...n, position: after.nodes[i].position }, after.nodes[i]));
}

function additionPrefix(start: CanvasHistorySnapshot, steps: CanvasHistorySnapshot[]) {
  let previous: CanvasHistorySnapshot = start;
  const seen = new Set(start.nodes.map(n => n.id));
  let count = 0;
  for (const step of steps) {
    if (!ordinarySnapshot(step, previous) || step.nodes.length <= previous.nodes.length ||
        !sameGraph(previous, { ...step, nodes: step.nodes.slice(0, previous.nodes.length) })) break;
    for (const n of step.nodes.slice(previous.nodes.length)) {
      if (seen.has(n.id)) return count;
      seen.add(n.id);
    }
    previous = step;
    count++;
  }
  return count;
}

function ordinarySnapshot(step: CanvasHistorySnapshot, previous?: CanvasHistorySnapshot) {
  return step.fields === undefined && step.groupEdit === undefined && step.gridSplit === undefined &&
    (previous ? matchesComparison(step, previous) : step.recoveryBase === undefined);
}

// No proven Undo chain returns undefined. Otherwise keep only the initial
// Redo entries that extend it. A later ambiguous edit cannot invalidate Undo.
function ordinaryAdditions(raw: CanvasDraft, saved: CanvasDocument, canvas: CanvasDocument) {
  if (!raw.past.length || !sameMetadata(saved, canvas) || !sameGraph(saved, raw.past[0])) return undefined;
  if (!ordinarySnapshot(raw.past[0]) || new Set(saved.nodes.map(n => n.id)).size !== saved.nodes.length) return;
  const undo = [...raw.past.slice(1), canvas];
  const count = additionPrefix(saved, [...undo, ...raw.future]);
  return count < undo.length ? undefined : count - undo.length;
}

function sameGraph(saved: CanvasHistorySnapshot, entry: CanvasHistorySnapshot) {
  return sameJson(saved.nodes, entry.nodes) && sameJson(saved.edges, entry.edges) &&
    sameJson(saved.groups ?? [], entry.groups ?? []);
}

function sameMetadata(saved: CanvasDocument, fields: Pick<CanvasDocument, 'name' | 'consistencyLock'>) {
  return saved.name === fields.name && sameJson(saved.consistencyLock, fields.consistencyLock);
}

function validComparison({ recoveryBase: base, fields, groupEdit }: CanvasHistorySnapshot) {
  if (!base || !validGraph(base) || (groupEdit?.copy && 'name' in base)) return false;
  if (fields === undefined) return true;
  return !groupEdit && typeof fields?.name === 'string' &&
    typeof ('name' in base ? base.name : base.fields?.name) === 'string';
}

function recordedSplit({ gridSplit }: CanvasHistorySnapshot) {
  return gridSplit && (gridSplit.action === 'restore' || gridSplit.action === 'remove') &&
    Array.isArray(gridSplit.ids) && gridSplit.ids.length > 0 && gridSplit.ids.every(id => typeof id === 'string');
}

// Accept one recorded membership change at the saved endpoint. A later
// deletion can mimic the same change, so never infer it from a newer graph.
function memberComparison(entry: CanvasHistorySnapshot, canvas: CanvasDocument, undo: boolean) {
  const before = undo ? entry : canvas;
  const after = undo ? canvas : entry;
  if (after.nodes.length !== before.nodes.length + 1) return;
  const ids = new Set(before.nodes.map(n => n.id));
  const added = after.nodes.filter(n => !ids.has(n.id));
  if (added.length !== 1 || ids.size !== before.nodes.length ||
      new Set(after.nodes.map(n => n.id)).size !== after.nodes.length) return;
  const written = entry.groupEdit!.groups;
  const prior = undo ? entry.groups : written;
  const next = undo ? written : entry.groups;
  if (!prior || !next || prior.length !== next.length) return;
  let changes = 0;
  for (const [i, group] of next.entries()) {
    const rest = group.nodeIds.filter(id => id !== added[0].id);
    if (prior[i].id !== group.id || !sameJson(rest, prior[i].nodeIds)) return;
    changes += group.nodeIds.length - rest.length;
  }
  if (changes !== 1) return;
  if (!sameJson(after.nodes.filter(n => ids.has(n.id)), before.nodes) ||
      !sameJson(entry.edges, canvas.edges) || !sameJson(written, canvas.groups ?? [])) return;
  return historyState(canvas);
}

// Only an explicit empty array means "ungroup all". Wait for the disk snapshot
// before repairing damage so valid local groups and unrelated saved groups survive.
function repairGroups<T extends CanvasHistorySnapshot>(graph: T, saved?: CanvasDocument['groups']): T {
  if (graph.groups === undefined && !saved?.length) return graph;
  const groups = normalizeGroups(graph.groups, graph.nodes);
  const intact = Array.isArray(graph.groups) && graph.groups.length === groups.length;
  return { ...graph, groups: intact || !saved?.length ? groups : normalizeGroups([...groups, ...saved], graph.nodes) };
}

function validGroupEdit({ groupEdit, nodes }: CanvasHistorySnapshot) {
  if (groupEdit === undefined) return true;
  return Array.isArray(groupEdit?.groups) && normalizeGroups(groupEdit.groups, nodes).length === groupEdit.groups.length &&
    Array.isArray(groupEdit.moved) && groupEdit.moved.every(n => typeof n?.id === 'string' &&
      Number.isFinite(n.position?.x) && Number.isFinite(n.position?.y));
}
