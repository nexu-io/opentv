import { connectedImageAssets, getOrderedIncomingEntries } from './node-validation.ts';
import type { AssetRef, CanvasDocument, CanvasNode, EditorTimelineState, ScriptShot } from './types.ts';

function visualPath(path: string) {
  return typeof path === 'string' && Boolean(path.trim()) &&
    !/\.(?:mp3|wav|aac|m4a|ogg|oga|flac|opus|wma|aiff)(?:[?#].*)?$/i.test(path.trim());
}

function visualAssets(refs: AssetRef[] | undefined, kind: 'image' | 'video') {
  return (refs ?? []).filter(a => a.kind === kind && visualPath(a.relativePath));
}

export function compareCanvasPosition(a: CanvasNode, b: CanvasNode) {
  const dy = a.position.y - b.position.y;
  return Math.abs(dy) > 20 ? dy : a.position.x - b.position.x;
}

export function matchStitchAssets(
  nodes: CanvasNode[], paths: string[], track: 'visual' | 'audio', omittedAudio?: ReadonlySet<string>,
) {
  const outputs = new Map<string, Map<string, { node: CanvasNode; asset: AssetRef }>>();
  const inputs: typeof outputs = new Map();
  const omitted: typeof outputs = new Map();
  for (const node of nodes) {
    const kind = node.type === 'editor' ? 'video' : node.type;
    if (track === 'audio' ? kind !== 'audio' : kind !== 'video' && kind !== 'image') continue;
    for (const [assets, candidates] of [[node.data.outputAssets, outputs], [node.data.inputAssets, inputs]] as const) {
      const byPath = omittedAudio?.has(node.id) ? omitted : candidates;
      for (const asset of assets ?? []) {
        if (asset.kind !== kind || !asset.relativePath) continue;
        const matches = byPath.get(asset.relativePath) ?? new Map();
        if (!matches.has(node.id)) matches.set(node.id, { node, asset });
        byPath.set(asset.relativePath, matches);
      }
    }
  }
  // An explicitly requested file can still be used when only an omitted branch owns it.
  return paths.map(path => {
    const matches = outputs.get(path) ?? inputs.get(path) ?? omitted.get(path);
    const match = matches?.values().next().value;
    if (match && matches && matches.size > 1) matches.delete(match.node.id);
    return { path, node: match?.node, asset: match?.asset };
  });
}

// Only a panel claimed by a remaining shot can identify a replacement.
// A character reference, a shared panel or two competing shots give no such evidence.
function matchPanels(
  edges: CanvasDocument['edges'], clips: (CanvasNode | undefined)[], slots: (ScriptShot | undefined)[],
  candidates: ScriptShot[], byId: Map<string, CanvasNode>,
) {
  const panels = new Map<string, Set<ScriptShot>>();
  for (const shot of candidates) {
    const id = shot.imageNodeId;
    if (!id || byId.get(id)?.type !== 'image') continue;
    const owners = panels.get(id) ?? new Set<ScriptShot>();
    owners.add(shot);
    panels.set(id, owners);
  }
  const links = new Map<string, Set<ScriptShot>>();
  for (const { source, target } of edges) {
    const owners = panels.get(source);
    if (!owners) continue;
    const matches = links.get(target) ?? new Set<ScriptShot>();
    for (const shot of owners) matches.add(shot);
    links.set(target, matches);
  }
  const targets = new Map<ScriptShot, Set<string>>();
  const available = clips.map((clip, index) => {
    if (slots[index] || clip?.type !== 'video') return;
    const matches = links.get(clip.id);
    for (const shot of matches ?? []) {
      const videos = targets.get(shot) ?? new Set<string>();
      videos.add(clip.id);
      targets.set(shot, videos);
    }
    return matches?.size === 1 ? matches.values().next().value : undefined;
  });
  available.forEach((shot, index) => {
    if (shot && targets.get(shot)?.size === 1) slots[index] = shot;
  });
}

interface Voice { durationSec: number; clipIndex?: number; scripted?: boolean }

export function isScriptedVoice(nodes: CanvasNode[], id?: string) {
  return !!id && nodes.some(node => node.data.scriptShots?.some(shot => shot.audioNodeId === id));
}

// Play voices one after another in connection order, each at its clip or else the next cut.
export function sequenceVoices<T extends Voice>(voices: T[], cuts: number[], minimum = 0.5): Map<T, number> {
  const starts = new Map<T, number>();
  let cursor = 0;
  let next = 0;
  for (const voice of voices) {
    const mapped = voice.clipIndex === undefined ? undefined : cuts[voice.clipIndex];
    const start = Math.max(cursor, mapped ?? cuts[next] ?? cursor);
    starts.set(voice, start);
    cursor = start + Math.max(minimum, voice.durationSec);
    next = voice.clipIndex === undefined ? next + 1 : Math.max(next, voice.clipIndex + 1);
  }
  return starts;
}

// Connection order sets the times. If it contradicts the cuts, tied voices go back to their clips.
// A standalone voice stays where it was, even if it runs over, because a duration can include silence.
// It moves only if dialogue now needs its place or if it would not play at all: to the next cut with
// room, or else the earliest gap. Scripted overflow goes after all dialogue instead.
// No voice is cut shorter, and no dialogue starts later, than in connection order.
export function scheduleVoices<T extends Voice>(voices: T[], cuts: number[], videoEnd: number): Map<T, number> {
  const isTied = (voice: T) => voice.clipIndex !== undefined && cuts[voice.clipIndex] !== undefined;
  const connected = sequenceVoices(voices, cuts);
  const inOrder = voices.filter(isTied);
  const tied = [...inOrder].sort((a, b) => a.clipIndex! - b.clipIndex!);
  if (!tied.length) return connected;
  const free = voices.filter(voice => !isTied(voice));
  const swap = tied.some((voice, i) => voice !== inOrder[i]);

  // Encoders pad recordings by a few hundredths of a second, which is no reason to move anything.
  const slack = 0.1;
  const starts = swap ? sequenceVoices(tied, cuts) : new Map(tied.map(voice => [voice, connected.get(voice)!]));
  const hasRoom = (voice: T, at: number, overlap: number) => [...starts].every(([other, start]) =>
    at + voice.durationSec <= start + overlap || at >= start + other.durationSec - overlap);
  const displaced: T[] = [];
  for (const voice of free) {
    const at = connected.get(voice)!;
    const follows = voice.scripted && displaced.length > 0;
    if (at >= videoEnd || follows || (swap && !hasRoom(voice, at, slack))) displaced.push(voice);
    else starts.set(voice, at);
  }
  let cursor = 0;
  for (const [voice, start] of [...starts].sort((a, b) => a[1] - b[1])) {
    starts.set(voice, Math.max(cursor, start));
    cursor = starts.get(voice)! + voice.durationSec;
  }

  cursor = 0;
  let next = 0;
  for (const voice of displaced) {
    const ends = [cursor, ...[...starts].map(([other, start]) => start + other.durationSec)].sort((a, b) => a - b);
    const options = voice.scripted ? ends.slice(-1) : [...cuts.slice(next), ...ends];
    const chosen = options.findIndex(at => at >= cursor && hasRoom(voice, at, 0.001));
    next = Math.min(cuts.length, next + chosen + 1);
    starts.set(voice, options[chosen]);
    cursor = options[chosen] + voice.durationSec;
  }

  // Compared with connection order, no voice may lose more of its end and no dialogue may start later.
  // Otherwise let dialogue wait for the narration before it, or else change nothing.
  const overrun = (voice: T, plan: Map<T, number>) => Math.max(0, plan.get(voice)! + voice.durationSec - videoEnd);
  let slot = 0;
  const waiting = sequenceVoices(voices.map(voice => isTied(voice) ? tied[slot++] : voice), cuts);
  return [starts, waiting].find(plan =>
    tied.every(voice => plan.get(voice)! <= connected.get(voice)! + slack) &&
    voices.every(voice => overrun(voice, plan) <= overrun(voice, connected) + slack)) ?? connected;
}

function planShotAudio(
  script: ScriptShot[], firstClip: Map<string, number>, slots: (ScriptShot | undefined)[], overflow: ScriptShot[],
) {
  const positions = new Map<ScriptShot, number>();
  slots.forEach((shot, index) => {
    if (shot && !positions.has(shot)) positions.set(shot, index);
  });

  const omittedAudio = new Set<string>();
  const audioNodeIdToClipIndex = new Map<string, number>();
  const effectPositions = new Map<string, number>();
  for (const [index, shot] of script.entries()) {
    const id = shot.audioNodeId;
    if (!id) continue;
    omittedAudio.add(id);
    // A shared voice node belongs to the last selected declaration in script order.
    const position = positions.get(shot);
    if (position !== undefined) audioNodeIdToClipIndex.set(id, position);
    // Sound effects retain their legacy timing even when a different script is selected.
    const original = firstClip.get(shot.videoNodeId ?? '') ?? index;
    if (original < slots.length) effectPositions.set(id, original);
  }
  for (const id of audioNodeIdToClipIndex.keys()) omittedAudio.delete(id);
  for (const shot of overflow) {
    if (shot.audioNodeId) omittedAudio.delete(shot.audioNodeId);
  }

  // A node can contain several assets. Only voiceovers follow shot selection and reordering.
  function audioTrack(node?: CanvasNode, asset?: AssetRef) {
    const data = node?.data;
    const role = data?.audioTrackKind ??
      (asset?.role === 'bgm' || data?.mode === 'text-to-music' ? 'bgm' :
        asset?.role === 'sfx' || data?.mode === 'text-to-sfx' ? 'sfx' : 'voiceover');
    const indices = role === 'voiceover' ? audioNodeIdToClipIndex : effectPositions;
    const omitted = role === 'voiceover' && !!node && omittedAudio.has(node.id);
    return { role, omitted, clipIndex: node && indices.get(node.id) };
  }
  return { audioNodeIdToClipIndex, omittedAudio, audioTrack };
}

export function resolveStitchShots(nodes: CanvasNode[], paths: string[], edges: CanvasDocument['edges'] = []) {
  const groups = nodes.map(node => node.data.scriptShots ?? []).filter(group => group.length);
  if (!groups.length) return { shots: [], ...planShotAudio([], new Map(), [], []) };

  const clips = matchStitchAssets(nodes, paths, 'visual').map(match => match.node);
  const byId = new Map(nodes.map(node => [node.id, node]));
  const firstClip = new Map<string, number>();
  clips.forEach((clip, index) => {
    if (clip && !firstClip.has(clip.id)) firstClip.set(clip.id, index);
  });

  // Last declaration wins a direct conflict. Multiple takes share captions but not a second voice.
  const all = groups.flat();
  const bound = new Map<string, ScriptShot>();
  for (const shot of all) {
    if (shot.videoNodeId && firstClip.has(shot.videoNodeId)) bound.set(shot.videoNodeId, shot);
    else if (shot.imageNodeId) bound.set(shot.imageNodeId, shot);
  }
  const slots = clips.map(clip => clip && bound.get(clip.id));
  const direct = new Set(slots);
  const selected = groups.filter(group => group.some(shot => direct.has(shot)));
  const candidates = (selected.length ? selected : groups).flat();
  const pending = candidates.filter(shot => {
    if (direct.has(shot) || shot.visualBindingDetached) return false;
    const video = shot.videoNodeId && byId.get(shot.videoNodeId);
    return !video || !(visualAssets(video.data.outputAssets, 'video').length ||
      visualAssets(video.data.inputAssets, 'video').length);
  });

  matchPanels(edges, clips, slots, pending, byId);
  const matched = new Set(slots);
  const active = selected.length ? selected : groups.filter(group => group.some(shot => matched.has(shot)));
  const script = active.length ? active.flat() : all;
  const remaining = new Set(pending.filter(shot => !matched.has(shot)));
  const free = slots.flatMap((shot, index) => shot ? [] : [index]);
  const fallback = script.flatMap((shot, position) => remaining.has(shot) ? [{ shot, position }] : []);

  // Skip spare slots up to the original position, reserving space for later shots.
  // With no spare slots, consume the free clips in script order.
  let cursor = 0;
  for (const [i, { shot, position }] of fallback.entries()) {
    if (cursor === free.length) break;
    const last = free.length - (fallback.length - i);
    while (cursor < last && free[cursor] < position) cursor++;
    slots[free[cursor++]] = shot;
  }

  // Unbound overflow still plays sequentially. A missing video cannot displace a selected clip.
  const overflow = fallback.slice(free.length).map(item => item.shot)
    .filter(shot => !shot.videoNodeId || free.length > 0);
  const shots = slots.map((shot): Partial<ScriptShot> =>
    shot?.videoNodeId && !direct.has(shot) ? { audioNodeId: shot.audioNodeId } : shot ?? {});
  return { shots, ...planShotAudio(all, firstClip, slots, overflow) };
}

export function canvasSources(nodes: CanvasNode[], storyboard = false, edges: CanvasDocument['edges'] = []) {
  const ordered = storyboard ? nodes : [...nodes].sort(compareCanvasPosition);
  const missingNodes: CanvasNode[] = [];
  const videos: AssetRef[] = [];
  const images: AssetRef[] = [];
  const emptyImages: CanvasNode[] = [];
  const audioNodes: CanvasNode[] = [];
  for (const node of ordered) {
    const refs = node.data.outputAssets;
    if (node.type === 'video') {
      const clips = visualAssets(refs, 'video');
      if (!clips.length) missingNodes.push(node);
      videos.push(...(storyboard ? clips.slice(0, 1) : clips));
    } else if (!storyboard && node.type === 'image') {
      const [image] = visualAssets(refs, 'image');
      if (image) images.push(image);
      else emptyImages.push(node);
    } else if (node.type === 'audio') {
      audioNodes.push(node);
    }
  }
  const sources = videos.length ? videos : images;
  if (!sources.length) missingNodes.push(...emptyImages);
  const { audioTrack } = resolveStitchShots(nodes, sources.map(a => a.relativePath), edges);
  const audioAssets = audioNodes.flatMap(node => (node.data.outputAssets ?? []).filter(asset =>
    asset.kind === 'audio' && asset.relativePath?.trim() && !audioTrack(node, asset).omitted));
  return { sources, missingNodes, audioAssets, blocked: !sources.length };
}

export function connectedSources(canvas: CanvasDocument | undefined, nodeId: string) {
  const editor = canvas?.nodes.find(n => n.id === nodeId && n.type === 'editor');
  const upstream = new Set(getOrderedIncomingEntries(canvas, nodeId).map(entry => entry.source));
  const sources: AssetRef[] = [];
  const audioAssets: AssetRef[] = [];
  const missingNodes: CanvasNode[] = [];
  const emptyImages: CanvasNode[] = [];
  for (const node of upstream) {
    const refs = node.data.outputAssets?.length ? node.data.outputAssets : node.data.inputAssets;
    if (node.type === 'video' || node.type === 'editor') {
      const videos = visualAssets(refs, 'video');
      if (!videos.length || node.data.status === 'error') missingNodes.push(node);
      else sources.push(...videos);
    } else if (node.type === 'image' || node.type === 'stage3d') {
      const images = visualAssets(connectedImageAssets(node, 'editor'), 'image');
      if (!images.length) emptyImages.push(node);
      sources.push(...images);
    } else if (node.type === 'audio') {
      audioAssets.push(...(refs ?? []).filter(a => a.kind === 'audio' && a.relativePath?.trim()));
    }
  }
  for (const ref of editor?.data.inputAssets ?? []) {
    if (ref.kind === 'audio') audioAssets.push(ref);
    else if ((ref.kind === 'video' || ref.kind === 'image') && visualPath(ref.relativePath)) sources.push(ref);
  }
  if (!sources.length) missingNodes.push(...emptyImages);
  return { sources, audioAssets, missingNodes, blocked: !editor || !sources.length || !!missingNodes.length };
}

export function timelineSources(timeline: EditorTimelineState) {
  const track = Array.isArray(timeline.clips) ? timeline.clips.filter(c => c?.track === 'video') : [];
  // Legacy timelines may identify visuals only by track and path.
  const clips = track.filter(c => (c.kind === undefined || c.kind === 'video' || c.kind === 'image') &&
    visualPath(c.assetPath) && (c.durationSec === undefined || (Number.isFinite(c.durationSec) && c.durationSec > 0)));
  return { clips, blocked: !clips.length || clips.length !== track.length };
}

interface StitchRequest {
  timeline?: EditorTimelineState;
  nodeId?: string;
  clipPaths?: string[];
}

export function stitchSources(canvas: CanvasDocument, request: StitchRequest) {
  if (request.timeline) return { scope: 'timeline', ...timelineSources(request.timeline) } as const;
  const paths = request.clipPaths;
  if (paths !== undefined && (!Array.isArray(paths) || !paths.length || !paths.every(visualPath))) {
    return { scope: 'explicit', paths: [], blocked: true } as const;
  }
  if (request.nodeId) return { scope: 'connected', ...connectedSources(canvas, request.nodeId) } as const;
  if (paths) return { scope: 'explicit', paths, blocked: false } as const;
  const plan = canvasSources(canvas.nodes, false, canvas.edges);
  return { scope: 'canvas', paths: plan.sources.map(a => a.relativePath), blocked: plan.blocked } as const;
}
