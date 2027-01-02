import { NodeValidationError } from '../../shared/node-validation.ts';
import type { StitchOrderableAudioTrack } from '../../shared/stitch-sources.ts';
import type { CanvasDocument, ScriptShot } from '../../shared/types.ts';
import { clipBounds } from '../media/clip-timing.ts';
import { probeMedia, type StitchClipInput } from '../media/ffmpeg.ts';

// Empty slots advance subtitle timing through clips without a corresponding shot.
export type EditorShot = Partial<ScriptShot>;

export function resolveEditorShots(
  canvas: CanvasDocument,
  connectedShots: ScriptShot[],
  clipNodeIds: Array<string | undefined>,
): EditorShot[] {
  const clipIndex = new Map<string, number>();
  clipNodeIds.forEach((id, index) => {
    if (id && !clipIndex.has(id)) clipIndex.set(id, index);
  });

  const hasVisual = (shot: ScriptShot) => shot.videoNodeId || shot.imageNodeId;
  const boundIndex = (shot: ScriptShot) =>
    clipIndex.get(shot.videoNodeId ?? '') ?? clipIndex.get(shot.imageNodeId ?? '');
  const matched = new Map<number, ScriptShot>();
  // Only a direct editor edge supplies a position for a detached shot.
  const bind = (shot: ScriptShot, position?: number) => {
    const index = hasVisual(shot) ? boundIndex(shot) : position;
    if (index !== undefined && index < clipNodeIds.length && !matched.has(index)) {
      matched.set(index, shot);
    }
  };
  if (connectedShots.length) {
    // An explicitly bound shot takes priority over a detached shot at that same clip.
    const claimed = new Set(connectedShots.map(boundIndex));
    connectedShots.forEach((shot, position) => {
      if (hasVisual(shot) || !shot.visualBindingDetached || !claimed.has(position)) bind(shot, position);
    });
  } else {
    const visualIds = new Set(canvas.nodes.filter(n => n.type === 'image' || n.type === 'video').map(n => n.id));
    const children = new Map<string, string[]>();
    for (const { source, target } of canvas.edges) {
      if (!visualIds.has(target)) continue;
      if (!children.has(source)) children.set(source, []);
      children.get(source)!.push(target);
    }

    const inferred = new Map<number, ScriptShot | null>();
    for (const node of canvas.nodes) {
      if (node.type !== 'director' && node.type !== 'script' && node.type !== 'text') continue;
      const shots = node.data.scriptShots;
      if (!shots?.length) continue;
      if (shots.some(shot => hasVisual(shot) || shot.visualBindingDetached)) {
        for (const shot of shots) bind(shot);
        continue;
      }
      const reachable = new Set([node.id]);
      for (const id of reachable) {
        for (const child of children.get(id) ?? []) reachable.add(child);
      }
      let position = 0;
      clipNodeIds.forEach((id, index) => {
        if (!id || !reachable.has(id)) return;
        const shot = shots[position++];
        // Never guess between two scripts that both feed this clip.
        if (shot) inferred.set(index, inferred.has(index) ? null : shot);
      });
    }
    for (const [index, shot] of inferred) {
      if (shot && !matched.has(index)) matched.set(index, shot);
    }
  }
  return matched.size ? clipNodeIds.map((_, i) => matched.get(i) ?? {}) : [];
}

/** Recordings of detached shots that no exported clip shows. Scripts outside this export have no say. */
export function omittedEditorVoiceovers(
  canvas: CanvasDocument,
  connectedShots: ScriptShot[],
  matchedShots: EditorShot[],
  audioNodeIdToClipIndex: ReadonlyMap<string, number>,
): Set<string | undefined> {
  const scripts = connectedShots.length ? [connectedShots]
    : canvas.nodes.map(n => n.data.scriptShots ?? []).filter(shots => shots.some(shot => matchedShots.includes(shot)));
  return new Set((matchedShots.length ? scripts.flat() : [])
    .filter(shot => shot.visualBindingDetached && !audioNodeIdToClipIndex.has(shot.audioNodeId ?? ''))
    .map(shot => shot.audioNodeId));
}

export interface VoiceoverLine {
  ms: number;
  /** Clip whose picture and caption the recording belongs to. Standalone narration has none. */
  clipIndex?: number;
  /** Start and end of each manually timed caption, by start, in milliseconds from the start of that clip. */
  cues?: Array<[number, number]>;
}

/** Recording, start, and how much of it plays if other recordings leave no time for all of it. */
type Placed<T> = [line: T, start: number, plays?: number];

interface VoiceoverPlan<T> {
  lines: Map<T, { start: number; late: number; lost: number; off: number }>;
  unheard: number;
  lost: number;
  late: number;
  packed: number;
  /** Every recording plays in full, and delayed dialogue within its caption. A loss of 50 ms in all is inaudible. */
  whole: boolean;
}

/** Automatic captions leave the screen 150 ms before the cut, but stay for at least 800 ms. */
const captionEnd = ({ clipIndex, cues }: VoiceoverLine, bounds: number[]) => {
  const [start, cut] = bounds.slice(clipIndex, clipIndex! + 2);
  return Math.min(cut, cues ? start + cues.at(-1)![1] : Math.max(start + 800, cut - 150));
};

/** When dialogue should start: with its picture, or with its first manually timed caption. */
const dueAt = ({ clipIndex, cues }: VoiceoverLine, bounds: number[]) => bounds[clipIndex!] + (cues?.[0][0] ?? 0);

/** How far dialogue misses its manually timed captions: the lead before the first, plus all speech outside them. */
function offCue({ ms, clipIndex, cues }: VoiceoverLine, start: number, lost: number, bounds: number[]): number {
  if (!cues) return 0;
  const from = start - bounds[clipIndex!];
  const shown = cues.reduce((sum, [cue, end]) => sum + Math.max(0, Math.min(end, from + ms - lost) - Math.max(cue, from)), 0);
  return Math.max(0, cues[0][0] - from) + ms - shown;
}

/** Joins captions that touch or overlap. */
function joinCues(cues: Array<[number, number]>): Array<[number, number]> {
  const joined: Array<[number, number]> = [];
  for (const [from, to] of cues) {
    const last = joined.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else joined.push([from, to]);
  }
  return joined;
}

/**
 * The captions of a clip that belong to dialogue which the canvas order plays at `start`. Other captions can be
 * another speaker's, so speech that is all captioned keeps to the captions that it starts and ends in. Otherwise
 * its captions begin with the first that shows a good part of it, or with the first of all.
 */
function ownCues({ ms, clipIndex, cues }: VoiceoverLine, start: number, lost: number, bounds: number[]): Array<[number, number]> {
  const from = start - bounds[clipIndex!];
  const to = from + ms - lost;
  if (to > from && joinCues(cues!).some(([cue, end]) => cue <= from && to <= end)) {
    return [[
      Math.max(...cues!.filter(([cue]) => cue <= from).map(([cue]) => cue)),
      Math.min(...cues!.filter(([, end]) => end >= to).map(([, end]) => end)),
    ]];
  }
  const shown = cues!.map(([cue, end]) => Math.max(0, Math.min(end, to) - Math.max(cue, from)));
  const most = Math.max(...shown);
  return joinCues(cues!.slice(shown.findIndex(part => part >= most / 2)));
}

/** Plays `order` one recording at a time, as `alignSequentialAudioTracks` does. All times are milliseconds. */
function playInOrder<T extends VoiceoverLine>(order: T[], bounds: number[], pack: boolean, fixed?: Map<T, number>): VoiceoverPlan<T> {
  const plan: VoiceoverPlan<T> = { lines: new Map(), unheard: 0, lost: 0, late: 0, packed: 0, whole: true };
  const end = bounds.at(-1)!;
  let next = -1;
  let before = 0;
  let slot = 0;
  let free = 0;
  let left = order.reduce((sum, line) => sum + line.ms, 0);
  for (const [index, line] of order.entries()) {
    const due = line.clipIndex === undefined ? undefined : bounds[line.clipIndex];
    const kept = fixed?.get(line);
    let start = Math.max(free, kept ?? due ?? (slot < bounds.length - 1 ? bounds[slot] : free));
    // Narration normally waits for the next picture. Packing starts it early when the rest would not fit,
    // or when the wait would hold up the dialogue that follows. Next to fixed recordings it uses any time left.
    if (pack && due === undefined && kept === undefined && start > free) {
      if (next <= index) {
        before = 0;
        for (next = index; next < order.length && order[next].clipIndex === undefined; next++) before += Math.max(500, order[next].ms);
      }
      if (fixed || start + left > end || (next < order.length && start + before > bounds[order[next].clipIndex!])) {
        start = free;
        plan.packed++;
      }
    }
    const late = due === undefined ? 0 : Math.max(0, start - dueAt(line, bounds));
    const lost = Math.min(line.ms, Math.max(0, start + line.ms - end));
    plan.lines.set(line, { start, late, lost, off: offCue(line, start, lost, bounds) });
    plan.late += late;
    plan.lost += lost;
    if (lost > line.ms * 0.6) plan.unheard++;
    if (plan.lost > 50 || (late && start + line.ms - lost > captionEnd(line, bounds))) plan.whole = false;
    if (due === undefined) before -= Math.max(500, line.ms);
    left -= line.ms;
    free = start + Math.max(500, line.ms);
    slot = line.clipIndex === undefined ? slot + 1 : Math.max(slot, line.clipIndex + 1);
  }
  return plan;
}

/**
 * Whether `next` may replace the canvas order. Silence and lost sync are both counted in milliseconds:
 * - It never loses more narration in total, and never leaves more recordings mostly (over 60%) unheard.
 * - Bound dialogue is delayed only if it still finishes within its clip and caption, and either everything is
 *   then heard with its caption or it saves more narration than the delay itself. The delay is at most
 *   500 ms, unless everything then fits or a recording is rescued. If the canvas order plays dialogue after
 *   that of a later clip, the time by which it comes closer to its own clip counts as saved, too.
 * - Only to rescue a recording that is otherwise mostly unheard may dialogue run past its automatic caption,
 *   up to the end of its clip, or any recording give up its tail: at most 35% of it and 500 ms.
 * - Dialogue with manually timed captions never matches them less than before, neither early nor late.
 * - Recordings in `fixed` start there.
 */
function mayReplace<T extends VoiceoverLine>(next: VoiceoverPlan<T>, base: VoiceoverPlan<T>, bounds: number[], fixed?: Map<T, number>): boolean {
  const rescues = next.unheard < base.unheard;
  const clips = [...base.lines.keys()].flatMap(({ clipIndex }) => clipIndex ?? []);
  const sorted = clips.every((clip, i) => !i || clip >= clips[i - 1]);
  let delay = 0;
  let saved = base.lost - next.lost;
  for (const [line, { start, late, lost, off }] of next.lines) {
    const was = base.lines.get(line)!;
    if (lost - was.lost > (rescues ? Math.min(500, line.ms * 0.35) : 0)) return false;
    if (off > was.off || start !== (fixed?.get(line) ?? start)) return false;
    if (late <= was.late) {
      if (!sorted) saved += was.late - late;
      continue;
    }
    delay += late - was.late;
    const latest = rescues && !line.cues ? bounds[line.clipIndex! + 1] : captionEnd(line, bounds);
    if (start + line.ms - lost > latest || (late - was.late > 500 && next.lost > 50 && !rescues)) return false;
  }
  return next.unheard <= base.unheard && next.lost <= base.lost &&
    (!delay || (next.whole && !base.whole) || delay < saved);
}

const SEARCH_WORK = 100_000;

function checkClipIndices(lines: VoiceoverLine[], bounds: number[]) {
  for (const { clipIndex } of lines) {
    if (clipIndex !== undefined && (!Number.isInteger(clipIndex) || clipIndex < 0 || clipIndex >= bounds.length - 1)) {
      throw new NodeValidationError('Invalid voiceover clip index.');
    }
  }
}

/**
 * Start of each recording, in playing order. `lines` is the canvas order. It stays unless `mayReplace` allows
 * a better way to interleave standalone narration with the dialogue, which is then sorted by clip.
 */
export function planVoiceovers<T extends VoiceoverLine>(lines: T[], bounds: number[]): Array<Placed<T>> {
  checkClipIndices(lines, bounds);
  const { lines: played } = playInOrder(lines, bounds, false);
  const source = new Map(lines.map((line): [VoiceoverLine, T] => {
    const { start, lost } = played.get(line)!;
    return [line.cues ? { ms: line.ms, clipIndex: line.clipIndex, cues: ownCues(line, start, lost, bounds) } : line, line];
  }));
  const plan = placeLines([...source.keys()], bounds);
  return plan.map(([line, ...rest]): Placed<T> => [source.get(line)!, ...rest]);
}

/**
 * The best order in which recordings follow each other, or all dialogue sorted by clip or caption. The latter helps
 * if a recording that overruns its clip, or plays far from it, leaves no time for others.
 */
function placeLines<T extends VoiceoverLine>(lines: T[], bounds: number[], fixed?: Map<T, number>): Array<Placed<T>> {
  const end = bounds.at(-1)!;
  const measure = (plan: Array<Placed<T>>) => {
    const played = new Map(plan.map(([line, start, plays = line.ms]) => {
      const lost = line.ms - Math.min(plays, Math.max(0, end - start));
      return [line, { lost, late: line.clipIndex === undefined ? 0 : Math.max(0, start - dueAt(line, bounds)), off: offCue(line, start, lost, bounds) }];
    }));
    const all = [...played];
    return {
      plan,
      played,
      unheard: all.filter(([line, { lost }]) => lost > line.ms * 0.6).length,
      silent: all.filter(([line, { lost }]) => line.clipIndex !== undefined && lost > line.ms * 0.6).length,
      lost: all.reduce((sum, [, { lost }]) => sum + lost, 0),
      narration: all.reduce((sum, [line, { lost }]) => sum + (line.clipIndex === undefined ? lost : 0), 0),
      late: all.reduce((sum, [, { late }]) => sum + late, 0),
      whole: plan.every(([line, start, plays = line.ms]) => !played.get(line)!.late || start + plays <= captionEnd(line, bounds)),
    };
  };
  const was = measure(fillGaps(searchPlan(lines, bounds, fixed), bounds, fixed));
  if (was.lost <= 50 && was.whole) return was.plan;
  let best = was;
  for (const wait of ['never', 'in clip', 'any', 'captioned in clip', 'captioned'] as const) {
    const now = measure(sortByClip(lines, bounds, wait, fixed));
    const rescues = now.unheard < was.unheard;
    const allowed = [...now.played].every(([line, { lost, late, off }]) => {
      const before = was.played.get(line)!;
      // To rescue a recording, dialogue that starts on time may lose all that runs past its clip.
      const overrun = line.clipIndex === undefined || late ? 0 : dueAt(line, bounds) + line.ms - bounds[line.clipIndex + 1];
      return lost - before.lost <= (rescues ? Math.max(50, overrun, Math.min(500, line.ms * 0.35)) : 50) && (off <= before.off || (wait.startsWith('captioned') && now.unheard < best.unheard));
    });
    // Only dialogue may lose more in total, and only for dialogue that would be silent.
    const more = now.silent < was.silent && now.narration <= was.narration ? 1000 : 0;
    if (!allowed || now.unheard > best.unheard || now.lost - was.lost > more) continue;
    const nearer = best.lost + best.late - now.lost - now.late;
    if (now.unheard < best.unheard || nearer > 50 || (nearer >= 0 && best.lost - now.lost > 50)) best = now;
  }
  // A full canvas order can still push a middle line into the next picture.
  const outsideClip = best.plan.some(([line, start]) =>
    line.clipIndex !== undefined && start + line.ms > bounds[line.clipIndex + 1]);
  if (lines.some(line => line.clipIndex === undefined) && (best.narration > 50 || outsideClip)) {
    const full = packComplete(lines, bounds, fixed);
    if (full) return full;
  }
  return best.plan;
}

// Try the earliest possible start for each interleaving before sacrificing narration.
// Dialogue stays in picture order. Automatic captions can give up their 150 ms
// margin at the cut, but manually timed speech must fit its own cue.
function packComplete<T extends VoiceoverLine>(lines: T[], bounds: number[], fixed?: Map<T, number>): Array<Placed<T>> | undefined {
  const end = bounds.at(-1)!;
  if (lines.reduce((sum, line) => sum + line.ms, 0) > end) return;
  const dialogue = lines.filter(line => line.clipIndex !== undefined || fixed?.has(line));
  const due = (line: T) => fixed?.get(line) ?? dueAt(line, bounds);
  dialogue.sort((a, b) => due(a) - due(b));
  const narration = lines.filter(line => line.clipIndex === undefined && !fixed?.has(line));
  const plan: Array<Placed<T>> = [];
  let work = SEARCH_WORK;
  const fit = (free: number, next: number, remaining: T[]): boolean => {
    if (plan.length === lines.length) return true;
    if ((work -= lines.length) < 0) return false;
    const line = dialogue[next];
    if (line) {
      const start = Math.max(free, due(line));
      const stop = start + line.ms;
      if (fixed?.has(line) && start !== due(line)) return false;
      if (line.clipIndex !== undefined && (stop > bounds[line.clipIndex + 1] || offCue(line, start, 0, bounds))) return false;
      if (stop > end) return false;
      plan.push([line, start]);
      if (fit(stop, next + 1, remaining)) return true;
      plan.pop();
    }
    for (const [i, voice] of remaining.entries()) {
      if (work < 0 || free + voice.ms > end) return false;
      plan.push([voice, free]);
      if (fit(free + voice.ms, next, remaining.toSpliced(i, 1))) return true;
      plan.pop();
    }
    return false;
  };
  return fit(0, 0, narration) ? plan : undefined;
}

type Wait = 'never' | 'in clip' | 'any' | 'captioned in clip' | 'captioned';

/**
 * Plays dialogue with its clip or caption, and cuts what overruns where the next begins. That one may `wait` as long
 * as it and all later dialogue still play in full, or also end in their clips, and with manually timed captions only
 * if they are `captioned`.
 */
function sortByClip<T extends VoiceoverLine>(lines: T[], bounds: number[], wait: Wait, fixed?: Map<T, number>): Array<Placed<T>> {
  const end = bounds.at(-1)!;
  const stays = (line: T) => line.clipIndex !== undefined || Boolean(fixed?.has(line));
  const due = (line: T) => fixed?.get(line) ?? dueAt(line, bounds);
  const dialogue = lines.filter(stays).sort((a, b) => due(a) - due(b));
  const latest = new Map<T, number>();
  let next = end;
  for (const line of dialogue.toReversed()) {
    const stop = wait.endsWith('in clip') && line.clipIndex !== undefined ? Math.min(next, bounds[line.clipIndex + 1]) : next;
    const stuck = wait === 'never' || fixed?.has(line) || (line.cues && !wait.startsWith('captioned'));
    next = stuck ? due(line) : Math.max(due(line), stop - line.ms);
    latest.set(line, next);
  }
  let free = 0;
  const placed = dialogue.map((line, i): Placed<T> => {
    const start = Math.max(free, due(line));
    const following = dialogue.slice(i + 1).find(other => latest.get(other)! > start);
    const plays = Math.min(line.ms, Math.max(0, (following ? latest.get(following)! : end) - start));
    free = start + plays;
    return [line, start, plays];
  });
  const narration = lines.filter(line => !stays(line)).map((line): Placed<T> => [line, end]);
  if (wait === 'never') return fillGaps([...placed, ...narration], bounds, fixed);
  // Dialogue that waited for a recording which then moved elsewhere returns to its clip before narration plays there.
  free = 0;
  const settled = fillGaps(placed, bounds, fixed).map(([line, at, plays = line.ms]): Placed<T> => {
    const start = at < end ? Math.min(at, Math.max(free, due(line))) : at;
    free = start + plays;
    return [line, start, plays];
  });
  return fillGaps([...settled, ...narration], bounds, fixed);
}

/**
 * Moves recordings that are still cut into unused time if more of them plays there: narration into the longest,
 * and dialogue first, as close to its clip or caption as it can be heard. With manually timed captions it must then
 * match them better, too.
 */
function fillGaps<T extends VoiceoverLine>(plan: Array<Placed<T>>, bounds: number[], fixed?: Map<T, number>): Array<Placed<T>> {
  const end = bounds.at(-1)!;
  const placed = plan.map(([line, start, plays = line.ms]): [T, number, number] => [line, start, Math.min(plays, Math.max(0, end - start))]);
  for (let changed = true; changed;) {
    changed = false;
    for (const entry of placed.toSorted(([a], [b]) => Number(a.clipIndex === undefined) - Number(b.clipIndex === undefined))) {
      const [line, now, plays] = entry;
      if (line.ms - plays <= 50) continue;
      const due = line.clipIndex === undefined ? undefined : dueAt(line, bounds);
      const worth = (start: number, ms: number) => due === undefined ? ms : Math.min(line.ms, ms) - Math.max(0, start - due);
      let free = due ?? 0;
      let best: [number, number] = [0, 0];
      const others = placed.filter(other => other !== entry && other[2] > 0).sort((a, b) => a[1] - b[1]);
      for (const [start, stop] of [...others.map(([, from, ms]) => [from, from + ms]), [end, end]]) {
        if (start > free && (!best[1] || worth(free, start - free) > worth(...best))) best = [free, start - free];
        free = Math.max(free, stop);
      }
      const fits = Math.min(line.ms, best[1]);
      if (fits - plays <= 50 || worth(best[0], fits) <= worth(now, plays)) continue;
      if (offCue(line, best[0], line.ms - fits, bounds) > offCue(line, now, line.ms - plays, bounds)) continue;
      entry.splice(1, 2, best[0], fits);
      changed = true;
    }
  }
  let after = end;
  return shareGaps(placed, end, fixed).sort(([, a], [, b]) => a - b).map(([line, start, plays]): Placed<T> => {
    // Recordings that the video leaves no time for follow its end one by one.
    const at = plays ? start : Math.max(start, after);
    const cut = plays < Math.min(line.ms, end - start);
    if (at + line.ms > end && !cut) after = at + Math.max(500, line.ms);
    return cut && plays ? [line, at, plays] : [line, at];
  });
}

/**
 * Shares the time between dialogue out anew if more narration plays that way, for example if a short recording has
 * the time that a longer one needs. Recordings that play in full still do.
 */
function shareGaps<T extends VoiceoverLine>(placed: Array<[T, number, number]>, end: number, fixed?: Map<T, number>): Array<[T, number, number]> {
  const stays = ([line, , plays]: [T, number, number]) => plays > 0 && (line.clipIndex !== undefined || Boolean(fixed?.has(line)));
  const gaps: Array<[number, number]> = [];
  let free = 0;
  for (const [, start, plays] of placed.filter(stays).sort(([, a], [, b]) => a - b)) {
    if (start > free) gaps.push([free, start]);
    free = Math.max(free, start + plays);
  }
  if (end > free) gaps.push([free, end]);
  // Recordings that play in full come first in each gap, so only the last one can be cut.
  const whole = ([line, , plays]: [T, number, number]) => line.ms - plays <= 50;
  const narration = placed.filter(entry => !stays(entry) && entry[0].clipIndex === undefined);
  if (narration.every(whole)) return placed;
  narration.sort((a, b) => Number(whole(b)) - Number(whole(a)) || a[1] - b[1]);
  let most = narration.reduce((sum, [, , plays]) => sum + plays, 0) + 50;
  let best = placed;
  let tries = 5000;
  const share = (next: number, used: number[], total: number, entries: Array<[T, number, number]>) => {
    if (tries-- < 0) return;
    if (next === narration.length) {
      if (total > most) [most, best] = [total, [...placed.filter(entry => !narration.includes(entry)), ...entries]];
      return;
    }
    const [line] = narration[next];
    for (const [i, [from, to]] of gaps.entries()) {
      const start = from + used[i];
      const plays = Math.min(line.ms, Math.max(0, to - start));
      if (whole(narration[next]) && line.ms - plays > 50) continue;
      share(next + 1, used.with(i, used[i] + Math.max(500, line.ms)), total + plays, [...entries, [line, plays ? start : end, plays]]);
    }
  };
  share(0, gaps.map(() => 0), 0, []);
  return best;
}

/**
 * Schedule for subtitles that replace the captions. They are timed for the order of `lines` and do not say which
 * recording they belong to. So everything stays where that order puts it, except for recordings that it cuts:
 * these fill unused time. Narration that is heard in full moves only if that saves more, and dialogue only if other
 * dialogue would stay unheard or a complete schedule saves clipped dialogue.
 */
export function planReplacedCaptions<T extends VoiceoverLine>(lines: T[], bounds: number[]): Array<Placed<T>> | undefined {
  checkClipIndices(lines, bounds);
  const current = playInOrder(lines, bounds, false);
  if (current.lost <= 50) return undefined;
  const heard = [...current.lines].filter(([, { lost }]) => !lost).map(([line, { start }]): [T, number] => [line, start]);
  const search = (fixed: Array<[T, number]>) => {
    const starts = new Map(fixed);
    const plan = placeLines(lines, bounds, starts);
    const lost = plan.map(([{ ms }, start, plays = bounds.at(-1)! - start]) => ms - Math.min(ms, Math.max(0, plays)));
    const unheard = plan.flatMap(([line], i) => lost[i] > line.ms * 0.6 ? line : []);
    return { plan, unheard, lost: lost.reduce((sum, ms) => sum + ms, 0) };
  };
  const kept = search(heard);
  const moved = kept.lost > 50 ? search(heard.filter(([line]) => line.clipIndex !== undefined)) : kept;
  const best = kept.lost - moved.lost > 50 ? moved : kept;
  if (best.lost <= 50) return best.plan;
  const clippedDialogue = best.plan.some(([line, start, plays = line.ms]) =>
    line.clipIndex !== undefined && (plays < line.ms || start + plays > bounds.at(-1)!));
  if (!clippedDialogue) return best.plan;
  const freed = search([]);
  if (freed.lost === 0) return freed.plan;
  if (!best.unheard.some(line => line.clipIndex !== undefined)) return best.plan;
  return freed.unheard.length < best.unheard.length && freed.lost < best.lost ? freed.plan : best.plan;
}

function searchPlan<T extends VoiceoverLine>(base: T[], bounds: number[], fixed?: Map<T, number>): Array<[T, number]> {
  const current = playInOrder(base, bounds, false);
  const better = (plan: VoiceoverPlan<T>, than: VoiceoverPlan<T>) =>
    (plan.unheard - than.unheard || Number(than.whole) - Number(plan.whole) ||
      plan.lost + plan.late - than.lost - than.late || plan.packed - than.packed) < 0;
  // Each search stops after so many placed recordings, so a long export does not hold up other requests.
  let work = SEARCH_WORK;
  const improve = (best: VoiceoverPlan<T>, order: T[]) => {
    for (const pack of work > 0 ? [false, true] : []) {
      work -= order.length;
      const plan = playInOrder(order, bounds, pack, fixed);
      if (better(plan, best) && mayReplace(plan, current, bounds, fixed)) best = plan;
    }
    return best;
  };

  const standalone = base.filter(line => line.clipIndex === undefined);
  const bound = base.filter(line => line.clipIndex !== undefined);
  const placeOf = (line: T) => fixed?.get(line) ?? bounds[line.clipIndex!];
  bound.sort((a, b) => placeOf(a) - placeOf(b));
  let best = improve(current, base);
  const byClip = bound.values();
  best = improve(best, base.map(line => line.clipIndex === undefined ? line : byClip.next().value!));
  // Start from narration that fills the time before each dialogue, in case the search below ends early.
  const waiting = [...standalone];
  let free = 0;
  best = improve(best, [...bound.flatMap(line => {
    const first = waiting.findIndex(({ ms }) => (free += Math.max(500, ms)) > dueAt(line, bounds));
    const ahead = waiting.splice(0, first < 0 ? waiting.length : first);
    free = bounds[line.clipIndex!] + Math.max(500, line.ms);
    return [...ahead, line];
  }), ...waiting]);
  let tries = 5000;
  const interleave = (order: T[], a: T[], b: T[]) => {
    if (tries-- < 0 || (work -= base.length) <= 0) return;
    if (!a.length || !b.length) {
      best = improve(best, [...order, ...a, ...b]);
      return;
    }
    interleave([...order, a[0]], a.slice(1), b);
    interleave([...order, b[0]], a, b.slice(1));
  };
  interleave([], standalone, bound);

  // Standalone recordings change places only if their own order costs audible narration, or needs much
  // delay to keep it. Tries every choice of gaps between the dialogue, then single moves and swaps.
  let placed = best;
  tries = 5000;
  work = SEARCH_WORK;
  const place = (gaps: T[][], next: number) => {
    if (tries-- < 0 || (work -= bound.length) <= 0) return;
    if (next === standalone.length) {
      placed = improve(placed, gaps.flatMap((gap, i) => [...gap, ...bound.slice(i, i + 1)]));
      return;
    }
    for (const i of gaps.keys()) place(gaps.with(i, [...gaps[i], standalone[next]]), next + 1);
  };
  const reorder = current.lost > 50 && best.lost + best.late > 50;
  if (reorder) place(Array.from({ length: bound.length + 1 }, () => []), 0);
  for (let moved of reorder ? [placed, current] : []) {
    work = SEARCH_WORK;
    for (let previous; previous !== moved && work > 0;) {
      previous = moved;
      for (const line of standalone) {
        const order = [...moved.lines.keys()];
        const from = order.indexOf(line);
        for (let at = 0; at < order.length && work > 0; at++) {
          moved = improve(moved, order.toSpliced(from, 1).toSpliced(at, 0, line));
          if (order[at].clipIndex === undefined) moved = improve(moved, order.with(from, order[at]).with(at, line));
        }
      }
    }
    if (better(moved, best) &&
      (moved.unheard < best.unheard || best.lost - moved.lost > 50 || best.late - moved.late > 500 ||
        (moved.whole && !best.whole))) best = moved;
  }
  return Array.from(best.lines, ([line, { start }]) => [line, start]);
}

/** Captions of a shot's manually timed lines as `buildSrtFromShots` shows them. */
function manualCues(shot: EditorShot | undefined, clipMs: number): Array<[number, number]> {
  return (shot?.lines ?? []).filter(line => line.text.trim())
    .map(({ startSec, endSec }): [number, number] => [Math.max(0, Math.round(startSec * 1000)), Math.min(clipMs, Math.round(endSec * 1000))])
    .filter(([from, to]) => to > from).sort(([a], [b]) => a - b);
}

/**
 * Fixes every voiceover start before alignment where the export does not play the canvas order as it is.
 * `shots` is `null` if other subtitles replace their captions. The storyboard route plays dialogue `byClip`.
 */
export async function orderIndexedVoiceovers<
  T extends { path: string; role?: string; clipIndex?: number; startSec?: number; durationSec?: number },
>(
  tracks: T[], clips: StitchClipInput[], signal?: AbortSignal,
  timing?: { keepClipAudio?: boolean; fps?: number }, shots: EditorShot[] | null = [], byClip = true,
): Promise<T[]> {
  const pending = tracks.filter(track => track.role === 'voiceover' && track.startSec === undefined);
  const bound = pending.filter(track => track.clipIndex !== undefined);
  if (!bound.length) return tracks;

  if (byClip) bound.sort((a, b) => a.clipIndex! - b.clipIndex!);
  let planned = pending.map(track => track.clipIndex === undefined ? track : bound.shift()!);
  // Without a measured timeline, keep the canvas order and let alignment place it.
  const bounds = await clipBounds(clips, file => probeMedia(file, signal), signal, timing, true);
  if (bounds) {
    checkClipIndices(planned.map(({ clipIndex }) => ({ ms: 0, clipIndex })), bounds);
    const cuts = bounds.map(sec => Math.round(sec * 1000));
    const lines: Array<VoiceoverLine & { track: T }> = [];
    for (const track of planned) {
      signal?.throwIfAborted();
      // fail-open: like alignment, assume 3 s for a recording that cannot be measured
      const probe = await probeMedia(track.path, signal).catch(() => undefined);
      const { clipIndex } = track;
      if (clipIndex !== undefined && probe && probe.durationSec > bounds.at(-1)! - bounds[clipIndex] + 0.05) {
        throw new NodeValidationError(
          clipIndex === clips.length - 1
            ? 'The voiceover is longer than the final clip. Extend the clip or shorten the recording before exporting.'
            : 'The voiceover is longer than the remaining video from its clip. Extend the clips or shorten the recording before exporting.',
        );
      }
      const cues = clipIndex === undefined ? [] : manualCues(shots?.[clipIndex], cuts[clipIndex + 1] - cuts[clipIndex]);
      lines.push({
        track, clipIndex, ms: Math.round((probe?.durationSec || 3) * 1000),
        ...(cues.length ? { cues } : {}),
      });
    }
    signal?.throwIfAborted();
    if (pending.length === 1) return tracks;
    const plan = shots ? planVoiceovers(lines, cuts) : planReplacedCaptions(lines, cuts);
    planned = plan?.map(([{ track, ms }, start, plays]) => ({
      ...track, startSec: start / 1000, scheduledEndSec: (start + (plays ?? Math.max(500, ms))) / 1000,
      ...(plays === undefined ? {} : { durationSec: plays / 1000 }),
    })) ?? planned;
  }
  return tracks.map(track => pending.includes(track) ? planned.shift()! : track);
}

/** Scripted dialogue without a clip follows the dialogue that has one. Without any, the editor's schedule applies. */
export async function orderStoryboardAudio<T extends StitchOrderableAudioTrack & { path: string; startSec?: number; durationSec?: number }>(
  tracks: T[], clips: StitchClipInput[], signal?: AbortSignal, timing?: { keepClipAudio?: boolean; fps?: number }, shots?: EditorShot[] | null,
): Promise<T[]> {
  if (!tracks.some(track => track.overflowOrder !== undefined)) return orderIndexedVoiceovers(tracks, clips, signal, timing, shots);
  // Overflow has its own ordering, but bound dialogue still has to fit in the remaining video.
  const bound = tracks.filter(track => track.clipIndex !== undefined);
  if (bound.length) await orderIndexedVoiceovers(bound, clips, signal, timing, shots);
  const { orderStitchAudioTracks } = await import('../../shared/stitch-sources.ts');
  return orderStitchAudioTracks(tracks);
}
