import type { EditorTransitionType } from './types.ts';

/** Pair-level cues for the cut from one director shot into the next. */
export interface ShotCutToNext {
  kind: 'action' | 'reaction';
  leadOut: string;
  nextFrame: string;
  match: string;
}

/** Continuity fields a director or storyboard LLM may attach to a ScriptShot. */
export interface ShotContinuityFields {
  handoff?: 'continue' | 'reverse' | 'reset';
  sceneId?: string;
  cutToNext?: ShotCutToNext;
}

/** Per-node continuity and transition defaults written by director auto-wiring. */
export interface NodeContinuityData {
  /** Default transition into this clip when an editor stitches connected clips. */
  transitionIn?: EditorTransitionType;
  transitionDurationSec?: number;
  /** Keyframe is the final frame of this upstream video node (continuous shot handoff). */
  continuityFromNodeId?: string;
}
