import path from 'node:path';
import { incomingTransition } from '../../shared/editor-transition.ts';
import type { MediaProbeResult, StitchClipInput } from './ffmpeg.ts';

export const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif', '.avif']);
const streamEnd = (d?: number, o?: number, fb = 0) => d && d > 0 ? d + (o ?? 0) : fb;
export const optFps = (o?: { fps?: number }) => o?.fps && o.fps > 0 ? o.fps : 24;

/** Seconds of the picture, seconds until the next clip, and its frames if sound outlasts the picture or a trim cuts it. */
export function clipSpan(
  c: StitchClipInput, p: MediaProbeResult | undefined, keep: boolean, hasTr: boolean, nonFinal = true, st?: { f: number; t: number },
): [number, number, number | undefined] | undefined {
  const s = c.speed !== undefined && Number.isFinite(c.speed) ? Math.max(0.5, Math.min(2, c.speed)) : 1;
  const ts = c.trimStartSec ?? 0, t0 = Math.max(0, ts);
  const tr = c.trimEndSec !== undefined && c.trimEndSec > 0 ? Math.max(0.2, c.trimEndSec - ts) : undefined;
  const req = tr !== undefined ? tr / s : c.durationSec && c.durationSec > 0 ? c.durationSec : undefined;
  const pic = p && (p.videoDurationSec && p.videoDurationSec > 0 ? p.videoDurationSec : p.durationSec);
  if (!pic || !(pic > 0)) return req !== undefined ? [req, req, undefined] : undefined;
  let v = Math.min(Math.max(0, pic + (p.videoStartSec ?? 0) - t0) / s, req ?? Infinity), a = v, n: number | undefined;
  const ad = streamEnd(p.audioDurationSec, p.audioStartSec, p.durationSec);
  const kt = keep && p.hasAudio && c.muted !== true && !hasTr && (tr !== undefined || nonFinal);
  if (kt && ad > 0) {
    const cd = Math.min(Math.max(0, ad - t0) / s, req ?? Infinity);
    if (tr !== undefined) v = Math.max(v, cd);
    a = Math.max(v, cd);
  }
  // Round cumulative cuts so fractional holds carry over instead of drifting.
  if (st && a > 0 && (tr !== undefined || (kt && a > v + 0.002))) {
    const f0 = Math.round(st.t * st.f);
    st.t += a;
    a = (n = Math.max(1, Math.round(st.t * st.f) - f0)) / st.f;
    if (tr !== undefined) v = a;
  }
  return [v, a, n];
}

/** Start of each clip and the end of the last picture. Undefined if `measuredOnly` is set and a clip cannot be measured. */
export async function clipBounds(
  clips: StitchClipInput[], probeMedia: (file: string) => Promise<MediaProbeResult>, signal?: AbortSignal,
  options?: { keepClipAudio?: boolean; fps?: number }, measuredOnly = false,
): Promise<number[] | undefined> {
  const keep = options?.keepClipAudio ?? true, st = { f: optFps(options), t: 0 };
  const hasTr = clips.some((c, i) => i > 0 && Boolean(incomingTransition(c.transitionIn)));
  const starts: number[] = [];
  let cursor = 0, endPic = 0;
  for (let i = 0; i < clips.length; i++) {
    const c = clips[i];
    signal?.throwIfAborted();
    const s = Number(cursor.toFixed(3));
    starts.push(s);
    let vDur: number, adv: number;
    if (IMAGE_EXTENSIONS.has(path.extname(c.path).toLowerCase())) {
      vDur = adv = Math.max(0.5, c.durationSec && c.durationSec > 0 ? c.durationSec : 3);
    } else {
      let p: MediaProbeResult | undefined;
      try { p = await probeMedia(c.path); }
      catch { signal?.throwIfAborted(); }
      if (measuredOnly && !p?.durationSec) return undefined;
      [vDur, adv] = clipSpan(c, p, keep, hasTr, i + 1 < clips.length, st) ?? [5, 5];
    }
    endPic = s + vDur;
    cursor += adv;
  }
  return [...starts, clips.length ? Number(endPic.toFixed(3)) : 0];
}
