---
name: vertical-horror-pacing
description: Plan a vertical rules-thriller from the user's premise, runtime, existing footage, and platform. Time the rule, the near-miss, the sound dropout, and a hard-cut reveal, then hand off to existing OpenTV skills without generating media.
---

# Vertical Horror & Rules-Thriller Pacing (竖屏规则惊悚节奏)

Use this playbook when the user wants a **vertical rules-thriller clock**: the audience learns one explicit rule, watches a character almost break it, and only then gets a single delayed reveal. The usual shape is a 20–60 second `9:16` short.

This skill **plans**. It does not rewrite a cold open into three hook variants (`/drama-hook` does that) and it does not produce a short drama (`/short-drama` does that).

## 1. Execution & Cost Boundary

- **Boundary**: `plan-only` (**zero generation spend**).
- Read existing project media only when a `projectId` is available: `opentv_list_assets`, `opentv_inspect_media`, `opentv_get_canvas`, `opentv_get_node`. Call `opentv_list_models` only to check which handoff models are `available: true`.
- **Never** call `opentv_run_node`, `opentv_run_workflow`, `opentv_stitch_video`, `opentv_import_asset`, `opentv_add_node`, `opentv_batch_build_workflow`, `opentv_extract_entities`, or `opentv_analyze_reference`.
- If there is no project, plan from the brief. Mark every named file `unverified` and do not invent its duration, resolution, or codec.
- Do not promise views, completion rate, or ranking. A platform name is a delivery label. OpenTV has no per-app chrome API.

## 2. Intake — stop if any line is missing

1. **Premise**: one rule, written in the user's words; who can break it; the single fact the audience should learn at the end.
2. **Runtime**: target seconds.
3. **Existing footage / assets**: file names, or an explicit `none`.
4. **Platform**: the name the user gave (Douyin, Reels, TikTok, YouTube Shorts, ReelShort, DramaBox, PineDrama, Hongguo, or another). Record it. Do not look up a platform SDK.

Do not add a creature, a curse origin, a victim type, or a second rule the user did not supply.

**Runtime floor.** A full clock needs at least four shots (rule, near-miss, delay, reveal). Under 20 seconds, do not fake those four phases. Either ask to extend the runtime, or stop and send a 3-second opening to `/drama-hook`. Over 60 seconds, split into parts of at most 60 seconds. End part 1 on the reveal frame, not on an explanation.

## 3. Suspense clock

Information order, not a scare on every cut:

| Phase | What the audience gets | What the picture must not do |
| --- | --- | --- |
| Rule | The rule is readable or audible before anyone tests it | No prologue about where the rule came from |
| Obedience | The character follows the rule while the sound motif plays | No hidden threat in the background |
| Near-miss | One physical action starts and stops | The action does not complete |
| Delay | The motif drops out. No new visual fact | Do not pay off the scare in this shot |
| Reveal | Exactly one new fact, on the first frame of its own clip | Do not explain the fact |

**Jump-cut timing.** A jump cut here is a hard cut between two `video` nodes whose framing matches and whose picture differs by one fact (a written clause, a count, or a latch). The new fact is already true on frame 1 of the incoming clip. The outgoing clip does not anticipate it.

- Plan each generated slot at **3–6 seconds**. Prefer **5 seconds**, the curated I2V `defaultParams.duration`.
- Counted total must land within **2 seconds** of the target. Exclude A/B alternates from the sum.
- A kept clip uses the duration `opentv_inspect_media` measured. Do not rescale it to 5 seconds on paper.
- Do not bridge the delay or the reveal with `alibaba/happywan/video-extend`. Extend continues motion and smears the cut.
- `mode: 'first-last-frame'` is allowed **inside** the near-miss (or one other non-reveal state change), and only when both poses are specified. The reveal itself stays a hard cut with the new fact already true on frame 1. Budget path: `alibaba/happywan/image-to-video` (`$0.045/s`) with the second image on `targetHandle: 'end_frame'`. Flagship path, only if the user asks: `black-forest-labs/flux-3/first-last-frame-to-video` (`$0.170/req`).
- Ordinary slots: `minimax/h3-developer/image-to-video` (`$0.015/s`).
- Spoken lines, if any, must fit the slot: about **3.5–4.5 Chinese characters per second**, or **2.2–2.8 English words per second**. Otherwise keep the rule written on a prop, not spoken.
- In-shot timings ("the buzz lands one second in") are prompt intent. The only frame-locked events are the hard cuts between nodes.

## 4. Sound motif

One practical sound states the rule (ballast hum, drip, latch, paper). It stays while the rule holds, disappears on the delay shot, and returns changed on the reveal.

- SFX: `elevenlabs/sfx-v3/text-to-sound-effects` (`$0.010/req`), `audioTrackKind: 'sfx'`.
- Optional continuous background bed (not a timed dropout): `minimax/music-3.0` (`$0.018/req`), `audioTrackKind: 'bgm'`. The editor path sorts clips by `(y, x)`, ducks `bgm` to **0.25**, loops that bed from the start of the stitch, and overlays `sfx` at the shot offset for its clip.
- Spoken rule, only if it fits the slot: `google/gemini-2.5-flash-tts` (`$0.004/req`) or `alibaba/qwen-audio-3.1-tts-flash/text-to-speech` (`$0.003/req`). Take `voiceId` from that model's `inputContract.capabilities.voices`, or omit it for the model default. Do not reuse a Gemini voice on a non-Gemini model.
- Do not plan `veed/lipsync` on the reveal insert. A later `/short-drama` pass may lip-sync a spoken rule on a close-up; that is a separate confirmation.
- Silence is a filled row with a duration, not a missing shot.

## 5. Picture, platform, and continuity

- Default delivery is `aspectRatio: '9:16'`. Put `comp-vertical-rule-thirds` on every vertical shot: subject in the upper two-thirds, bottom **20–25%** clear for SRT. If the user names a larger caption margin, keep the larger clearance.
- The in-picture rule (a note, a sign) sits in the **upper third**, so the subtitle band cannot cover it.
- One camera preset per shot, or an explicit `no move`. `cam-dolly-in-closeup` may be that one move on either the rule reading or the near-miss, not on both, and never on the reveal. `comp-dutch-suspense` is allowed on an on-screen violation only. Do not use `cam-orbit-hero` or `cam-crane-reveal` on the reveal.
- `style-cinematic-neon` only when the premise is a wet night exterior. `palette-teal-amber` only when the user wants that cold/warm grade. Otherwise name the practical source in the prompt (cool fluorescent, sodium spill, phone screen).
- For a `16:9` master the user wants to keep, do not crop it here. Mark the slot `reframe` and hand the still to `/reframe-prompt`.
- Continuity columns, filled for every shot: exact rule wording, prop state, practical light, which side of frame the threat occupies, eyeline, wardrobe. Two people keep a 180-degree axis.
- Existing asset decisions after `opentv_inspect_media`:
  - `keep` — duration is known and the user says this clip already is that beat. No generation model on that row.
  - `reframe` — playable, but not the delivery aspect.
  - `blocking` — inspect failed or duration is zero. Do not count it.
  - `unverified` — no project, or the file was not inspected.

## 6. Deliverable

Always return these sections, in order:

1. **Intake lock** — premise, runtime, platform label, asset decisions.
2. **Rule card** — verbatim rule, who knows it, the shot where the audience learns it, the verbatim reveal fact.
3. **Suspense clock** — one row per phase that this runtime actually includes.
4. **Shot table** — `Shot`, `In-timecode`, `Phase`, `durationSec`, `Source` (`generate` / `keep` / `reframe`), `Camera or no move`, `Preset ids`, `Picture fact`, `Suggested model`, `Prompt intent`.
5. **Sound table** — `Shot`, `Motif state` (`on` / `out` / `altered`), `SFX or VO text`, `audioTrackKind`, `Model`.
6. **Continuity audit** — the columns from section 5, plus pass/fail on wording, axis, and subtitle clearance.
7. **Handoff** — section 8.
8. **Readiness checklist** — section 9, with pass, fail, or waived plus a reason.

Adapt every row to the user's premise. Do not paste the example on top of their story.

## 7. Worked example (column sample only)

**Intake lock.** Premise: a night-shift pharmacist must not open the delivery hatch after it buzzes twice. The audience should learn that the taped rule now claims the hatch was already opened. Runtime: 30s. Assets: `none`. Platform label: Douyin. Delivery: `9:16`. The note is English because this sample is English; a user-written rule is copied verbatim in their language.

**Rule card.** Verbatim rule: `After two buzzes, leave the hatch shut.` The pharmacist already works under that rule. The audience reads it at 0:00. Reveal fact, shot 6 only: `After two buzzes, leave the hatch shut. You already opened it.`

**Clock.** Six 5s slots. Sum = 30s. Delta = 0. No spoken line, so the dialogue-rate check is waived.

| Shot | Time | Phase | Picture fact | Camera | Sound |
| --- | --- | --- | --- | --- | --- |
| 1 | 0–5 | Rule | Tape on the closed hatch frame, full rule. Room fluorescent and hatch lamp are both cool white | `no move`, ECU, note in the upper third | Ballast hum + paper tick. Motif `on` |
| 2 | 5–10 | Obedience | Both hands on the counter. One buzz. The pharmacist does not turn | `no move`, MS, `comp-vertical-rule-thirds` | Hum stays. One buzzer. Motif `on` |
| 3 | 10–15 | Near-miss | Start pose matches shot 2. End pose: right hand stopped in midair, hatch untouched | `cam-dolly-in-closeup`. `first-last-frame` inside this shot only | Hum stays. Second buzz. Motif `on` |
| 4 | 15–20 | Delay | Holds shot 3's end pose. Eyes stay on the counter. The tape is not shown | `no move`. Not a Dutch angle | Hum gone. No buzzer. Motif `out` |
| 5 | 20–25 | Delay hold | Insert, no person. Hatch lamp still the shot 1 white. Room fluorescent still on. No new fact | `no move` | No buzzer. One relay click the picture does not answer. Motif `out` |
| 6 | 25–30 | Reveal | Same ECU as shot 1. The second sentence is already on the tape at frame 1 | `no move`. Hard cut, not an extend | Paper tick. Motif `altered`. Prompt intent only: the hum returns once the new clause is readable |

**Models for this sample, if a later skill generates every slot.** Shots 1, 2, 4, 5, and 6: one keyframe from `google/nano-banana-3/text-to-image` (`$0.017/img`) and `minimax/h3-developer/image-to-video`. Shot 3: two keyframes from the same image model, then `alibaba/happywan/image-to-video` in `first-last-frame`. SFX: `elevenlabs/sfx-v3/text-to-sound-effects` for ballast, buzzer (reused), relay click, and paper. No TTS. No music bed. A 20-second cut drops shots 2 and 5 and keeps rule, near-miss, one delay, and reveal.

**Catalog list-price sketch, not a quote and not spent here.** 7 images × $0.017 = $0.119. Five H3 shots × 5s × $0.015 = $0.375. One HappyWan shot × 5s × $0.045 = $0.225. Four SFX requests × $0.010 = $0.040. Sketch total **$0.759** if nothing is reused from disk. Live `available` and price come from `opentv_list_models`.

**Continuity for this sample.** Every shot uses `comp-vertical-rule-thirds`. Shots 2–5 also use `rhythm-slow-tension`; its pacing instruction is separate from the one camera move in shot 3. Shots 1 and 6 use no rhythm preset, so the model is not asked to morph the tape. Hands never touch the hatch. Shot 3's first frame matches shot 2; the hand moves toward screen-right and stops. Shots 2–4 keep the eyeline on the counter, not on the hatch. Shot 4 adds no picture fact. Shot 5 has no person. The hatch lamp stays the cool white from shot 1, and the room fluorescent stays on, so the shot adds no fact. Shot 6 matches shot 1's frame except for the added clause. No Dutch angle, because the hatch is never opened on screen, so `comp-dutch-suspense` stays unused. Practicals: room fluorescent and hatch lamp stay on through all six shots; only the hum drops out. The hatch lamp does not change color. Threat side: the hatch is screen-right. Wardrobe: one pharmacist, no change. The bottom quarter stays clear; the tape is in the upper third.

**Sample handoff.** The user has not asked to spend. Stop. If they next ask to park this clock as idle nodes, the one skill is `/storyboard-script`.

## 8. Production handoff

Stop after the plan. Map a follow-up onto **one** existing skill. Do not perform that skill's tools inside this one.

| User asks next | Existing skill | Tools that skill may use | Still needs a later confirmation |
| --- | --- | --- | --- |
| Put the plan on the canvas as idle nodes | `/storyboard-script` | `opentv_get_canvas`, `opentv_extract_entities`, `opentv_batch_build_workflow` | `opentv_run_node`, `opentv_run_workflow` |
| Generate clips and stitch | `/short-drama` | `opentv_list_models`, `opentv_run_workflow`, `opentv_stitch_video`, `opentv_inspect_media` | The user's explicit spend confirmation. Realistic faces follow that skill's portrait check before any image spend |
| Rewrite only the first 3 seconds | `/drama-hook` | Read-only canvas inspection | Do not also rebuild the clock here |
| Sharpen a vague camera prompt | `/shot-designer` | `opentv_get_canvas`, `opentv_get_node`, `opentv_list_models` | No generation |
| Reframe a kept `16:9` still | `/reframe-prompt` | `opentv_get_node`, `opentv_update_node` only if that skill's own confirmation is given | No generation |
| Audit wiring before any spend | `/canvas-audit` | `opentv_doctor`, `opentv_list_assets`, `opentv_inspect_media`, and wiring tools only after it lists findings | `opentv_run_workflow` |
| Import a local file, or ingest a Douyin / Bilibili / YouTube / Xiaohongshu / MP4 link | Not this skill | `opentv_import_asset` on a later canvas skill; URL breakdown is `opentv_analyze_reference` via `opentv://skills/drama-adaptation` | Do not call either tool from this playbook |

Node layout for `/storyboard-script` to copy, top to bottom so the editor's `(y, x)` sort matches the clock:

- `script` — rule card and shot table.
- `image` — one keyframe per generated shot (`google/nano-banana-3/text-to-image`), or `google/nano-banana-3/edit` (`$0.017/img`) when a kept frame is the reference. A `first-last-frame` row uses two images; the second edge uses `targetHandle: 'end_frame'`.
- `video` — `durationSec` from the shot table. `aspectRatio: '9:16'`. Presets from the row (`compositionIds`, `rhythmIds`, `cameraIds`). Omit `model` when `opentv_list_models` does not show the curated id as `available: true`, so the signed-in channel can bind.
- `audio` — SFX and optional BGM rows.
- `editor` — receives the video and audio edges. A later stitch may pass `subtitlesSrt` and `720x1280` or `1080x1920`. This skill does not call `opentv_stitch_video`.

`/director` remains the general canvas playbook. Use it only if the user asks for a full DAG beyond the rows above.

## 9. Readiness checklist

Mark each line `pass`, `fail`, or `waived` with a reason before handing off.

- Premise rule is copied verbatim into the rule card. No second rule was added.
- The audience learns the rule before the near-miss.
- Near-miss, delay, and reveal are different shots, or a missing phase is waived because runtime is under 20 seconds.
- The reveal is a hard cut onto its own `video` node. `video-extend` is not planned across the delay or the reveal.
- Each shot has one camera preset or `no move`. The delay adds no picture fact. The reveal adds exactly one.
- The motif is `on`, then `out` on the delay, then `altered` on the reveal.
- Counted durations match the target within 2 seconds. A/B rows and `blocking` or `unverified` media are excluded.
- Any spoken line fits the slot rate in section 3, or the line is written on a prop.
- Every `9:16` shot names `comp-vertical-rule-thirds`. The rule prop is in the upper third.
- Platform is recorded as a label. No platform API, ranking, or view count is claimed.
- Continuity columns are filled: wording, prop state, practical, threat side, eyeline, wardrobe.
- Kept assets were inspected, or marked `unverified`.
- No run, stitch, import, extract, or node-write tool was called.
- The handoff names exactly one existing slash command, or `opentv://skills/drama-adaptation` for a URL ingest, and stops.
