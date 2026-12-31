import type { ShotCutToNext, ShotContinuityFields } from '../../shared/shot-continuity.ts';
import type { ScriptShot } from '../../shared/types.ts';

export type ShotHandoff = 'continue' | 'reverse' | 'reset';

/** A cut between two adjacent director shots that share one scene and moment. */
export interface ShotSeam {
  /** Index of the shot that ends the cut. */
  left: number;
  /** Index of the shot that opens on the other side. */
  right: number;
  handoff: 'continue' | 'reverse';
  cut?: ShotCutToNext;
}

export const SHOT_CONTINUITY_GUIDE = [
  'CONTINUITY RULES (required for every shot, in addition to the fields above):',
  '1. Give every shot a sceneId (short lowercase English id of the location; every shot in the same location must reuse the exact same id) and characters (names of the characters on screen; reuse the exact same names across shots).',
  '2. Consecutive shots in one scene must connect: the next shot opens exactly where the previous one ends (same characters, positions, action progress, screen direction and lighting). Never change wardrobe, teleport a character, reset an action or introduce a character out of nowhere.',
  '3. On the incoming shot set handoff: "continue" when the same action or same camera keeps going from the previous shot; "reverse" for a reverse angle, reaction or camera change in the same scene and moment; "reset" for a new scene, time jump or standalone shot. Omit handoff on the first shot.',
  '4. On a shot followed by a connected shot in the same scene, set cutToNext to {"kind":"action"|"reaction","leadOut":"visible exit action/state before the cut (English, max 24 words)","nextFrame":"composition, pose and positions actually visible at the start of the next shot (English, max 24 words)","match":"shared visible detail at the cut: wardrobe, props, screen direction, lighting (English, max 24 words)"}. Omit cutToNext on scene breaks, time jumps and the last shot.',
  '5. Describe each character with the same fixed words for appearance and wardrobe in every visualPrompt and motionPrompt. Describe continuous action as continuing from the current pose; never restart, turn around again or reset the camera.',
].join('\n');

function clip(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : undefined;
}

export function parseShotHandoff(value: unknown): ShotHandoff | undefined {
  return value === 'continue' || value === 'reverse' || value === 'reset' ? value : undefined;
}

export function parseShotCutToNext(value: unknown): ShotCutToNext | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const kind = raw.kind === 'action' ? 'action' : raw.kind === 'reaction' ? 'reaction' : undefined;
  const leadOut = clip(raw.leadOut ?? raw.lead_out, 160);
  const nextFrame = clip(raw.nextFrame ?? raw.next_frame, 160);
  const match = clip(raw.match, 160);
  return kind && leadOut && nextFrame && match ? { kind, leadOut, nextFrame, match } : undefined;
}

/** Read the continuity fields a director LLM may add to each shot. Invalid values are dropped. */
export function parseShotContinuityFields(item: Record<string, unknown>): ShotContinuityFields {
  const sceneId = clip(item.sceneId ?? item.scene_id, 80);
  const handoff = parseShotHandoff(item.handoff);
  const cutToNext = parseShotCutToNext(item.cutToNext ?? item.cut_to_next);
  return {
    ...(sceneId ? { sceneId } : {}),
    ...(handoff ? { handoff } : {}),
    ...(cutToNext ? { cutToNext } : {}),
  };
}

/**
 * Adjacent shots belong to one seam when they keep the same scene and cast (or the next
 * shot explicitly continues/reverses). Breaks, resets and unrelated casts stay hard cuts.
 */
export function directorSeams(shots: ScriptShot[]): ShotSeam[] {
  const seams: ShotSeam[] = [];
  for (let i = 1; i < shots.length; i++) {
    const left = shots[i - 1];
    const right = shots[i];
    if (right.handoff === 'reset') continue;
    const leftId = clip(left.sceneId, 80)?.toLowerCase();
    const rightId = clip(right.sceneId, 80)?.toLowerCase();
    if (leftId || rightId) {
      if (!leftId || leftId !== rightId) continue;
    } else {
      const leftScene = clip(left.scene, 160)?.toLowerCase();
      if (!leftScene || leftScene !== clip(right.scene, 160)?.toLowerCase()) continue;
    }
    const leftCast = (left.characters ?? []).map(name => name.trim()).filter(Boolean);
    const rightCast = (right.characters ?? []).map(name => name.trim()).filter(Boolean);
    const shared = leftCast.some(name => rightCast.includes(name));
    if (leftCast.length && rightCast.length && !shared) continue;
    const handoff = right.handoff === 'continue' && (shared || !leftCast.length || !rightCast.length)
      ? 'continue'
      : 'reverse';
    seams.push({ left: i - 1, right: i, handoff, ...(left.cutToNext ? { cut: left.cutToNext } : {}) });
  }
  return seams;
}

/**
 * Compile seam direction into the shots' keyframe and motion prompts, mirroring the remake
 * adapter: the outgoing shot ends on leadOut/match, the incoming shot opens on nextFrame/match.
 * Mutates `shots` in place and returns the seams. An unpaired first shot stays untouched.
 */
export function applyShotContinuity(shots: ScriptShot[]): ShotSeam[] {
  const seams = directorSeams(shots);
  const byLeft = new Map(seams.map(seam => [seam.left, seam]));
  for (const [index, shot] of shots.entries()) {
    const seam = byLeft.get(index);
    if (!seam) {
      // A cue for a scene break, reset or last shot is not part of any pair.
      if (shot.cutToNext) delete shot.cutToNext;
      continue;
    }
    const next = shots[seam.right];
    const cut = seam.cut;
    const opening = cut
      ? `Opening composition: ${cut.nextFrame}\nShared details at the cut: ${cut.match}`
      : seam.handoff === 'continue'
        ? "Opening: continues directly from the previous shot's final frame in the same location."
        : 'Opening: same location and moment as the previous shot, seen from a new camera angle.';
    const resume = seam.handoff === 'continue'
      ? "Continue the movement and camera from the previous shot's ending pose without restarting it."
      : "Same moment, new angle: keep every character's appearance, wardrobe, props, lighting and screen direction consistent with the previous shot.";
    const still = seam.handoff === 'continue'
      ? "Opening frame is the previous shot's final frame: identical framing, character position, lighting and props."
      : 'Continuity: same location, cast, wardrobe, props and lighting as the previous shot; new camera angle.';
    if (cut) {
      shot.motionPrompt = [shot.motionPrompt?.trim(), `Before the cut: ${cut.leadOut}\nEnd pose, where visible: ${cut.match}`]
        .filter(Boolean).join('\n');
    }
    next.visualPrompt = [next.visualPrompt.trim(), opening, still].filter(Boolean).join('\n');
    next.motionPrompt = [opening, resume, next.motionPrompt?.trim()].filter(Boolean).join('\n');
  }
  return seams;
}

/**
 * Visual default for a cut: a continuous handoff inherits the previous final frame and needs
 * no transition; a reverse angle dissolves; a new scene fades.
 */
export function seamTransition(seam: ShotSeam | undefined): {
  transitionIn?: 'dissolve' | 'fade';
  transitionDurationSec?: number;
} {
  if (seam?.handoff === 'continue') return {};
  return seam
    ? { transitionIn: 'dissolve', transitionDurationSec: 0.4 }
    : { transitionIn: 'fade', transitionDurationSec: 0.5 };
}
