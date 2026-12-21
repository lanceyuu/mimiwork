import { useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { transitionFrom, TRANSITION_FPS, type Pose } from "./mimi3DTransitions";
import typing from "../assets/mimi-3d/typing.webp";
import notes from "../assets/mimi-3d/notes.webp";
import inspect from "../assets/mimi-3d/inspect.webp";
import stretch from "../assets/mimi-3d/stretch.webp";
import wave from "../assets/mimi-3d/wave.webp";
import shakeOff from "../assets/mimi-3d/shakeOff.webp";
import firefly from "../assets/mimi-3d/firefly.webp";
import breathe from "../assets/mimi-3d/breathe.webp";
import settle from "../assets/mimi-3d/settle.webp";
import drowse from "../assets/mimi-3d/drowse.webp";
import openBook from "../assets/mimi-3d/openBook.webp";
import perk from "../assets/mimi-3d/perk.webp";
import type { CompanionPhase } from "../companionStyle";
import { SIZE, type Sheet } from "../mimiSheets";
import { useReducedMotion } from "../useReducedMotion";
import alert from "../assets/mimi-3d/alert.webp";
import angry from "../assets/mimi-3d/angry.webp";
import awaken from "../assets/mimi-3d/awaken.webp";
import groom from "../assets/mimi-3d/groom.webp";
import happy from "../assets/mimi-3d/happy.webp";
import happyHop from "../assets/mimi-3d/happyHop.webp";
import idle from "../assets/mimi-3d/idle.webp";
import love from "../assets/mimi-3d/love.webp";
import nap from "../assets/mimi-3d/nap.webp";
import preview from "../assets/mimi-3d/preview.png";
import puzzled from "../assets/mimi-3d/puzzled.webp";
import rise from "../assets/mimi-3d/rise.webp";
import sad from "../assets/mimi-3d/sad.webp";
import scratch from "../assets/mimi-3d/scratch.webp";
import sleep from "../assets/mimi-3d/slumber.webp";
import sniff from "../assets/mimi-3d/sniff.webp";
import thinking from "../assets/mimi-3d/thinking.webp";
import tired from "../assets/mimi-3d/tired.webp";
import tongue from "../assets/mimi-3d/tongue.webp";
import wake from "../assets/mimi-3d/wake.webp";
import wink from "../assets/mimi-3d/wink.webp";
import working from "../assets/mimi-3d/working.webp";
import yawn from "../assets/mimi-3d/yawn.webp";
import { MimiAtlas, useMimiClock } from "./MimiAtlas";
import { sampleScene, SCENES, SceneDetails, type SceneName } from "./MimiScenes";

const COLUMNS = 8;
const FPS = 16;
// Action names follow Classic. The original task phases "sleep" and "wake"
// mean working and celebrating a completed task, distinct from a real nap.
const MOTIONS = {
  idle: { src: idle, frames: 64 },
  working: { src: working, frames: 48 },
  alert: { src: alert, frames: 32 },
  nap: { src: nap, frames: 48 },
  done: { src: wake, frames: 32 },
  rise: { src: rise, frames: 32 },
  thinking: { src: thinking, frames: 64 },
  wink: { src: wink, frames: 32 },
  tired: { src: tired, frames: 32 },
  happy: { src: happy, frames: 32 },
  love: { src: love, frames: 32 },
  tongue: { src: tongue, frames: 32 },
  groom: { src: groom, frames: 64 },
  yawn: { src: yawn, frames: 64 },
  sniff: { src: sniff, frames: 48 },
  happyHop: { src: happyHop, frames: 64 },
  scratch: { src: scratch, frames: 32 },
  typing: { src: typing, frames: 80 },
  notes: { src: notes, frames: 80 },
  inspect: { src: inspect, frames: 80 },
  stretch: { src: stretch, frames: 64 },
  wave: { src: wave, frames: 56 },
  shakeOff: { src: shakeOff, frames: 48 },
  firefly: { src: firefly, frames: 80 },
  breathe: { src: breathe, frames: 80 },
  sleep: { src: sleep, frames: 64 },
  wake: { src: awaken, frames: 24 },
  angry: { src: angry, frames: 48 },
  sad: { src: sad, frames: 48 },
  puzzled: { src: puzzled, frames: 48 },
};
export type MotionName = keyof typeof MOTIONS;
const ATLAS = {
  ...MOTIONS,
  settle: { src: settle, frames: 24 },
  drowse: { src: drowse, frames: 16 },
  openBook: { src: openBook, frames: 16 },
  perk: { src: perk, frames: 8 },
};
export type ThreeDAction = MotionName | SceneName;
export const PHASE_ACTION: Record<CompanionPhase, MotionName> = {
  idle: "idle", sleep: "working", alert: "alert", nap: "nap", wake: "done",
};

function expression(name: SceneName, sheet: Sheet): MotionName {
  if (name === "angry" && sheet === "sniff") return "angry";
  if (name === "sad") return "sad";
  if (name === "puzzled" && sheet === "thinking") return "puzzled";
  return sheet;
}

type Action = { duration: number; sheets: MotionName[]; scene?: SceneName };
function actionDefinition(action: ThreeDAction): Action {
  if (action in SCENES) {
    const scene = action as SceneName;
    const { duration, sheets } = SCENES[scene];
    return { duration, sheets: sheets.map((sheet) => expression(scene, sheet)), scene };
  }
  const motion = action as MotionName;
  return { duration: MOTIONS[motion].frames / FPS, sheets: [motion] };
}

const names = Object.keys({ ...MOTIONS, ...SCENES }) as ThreeDAction[];
export const THREE_D_ACTIONS = Object.fromEntries(
  names.map((action) => [action, actionDefinition(action)]),
) as Record<ThreeDAction, Action>;

/** Reuse the cue times and visitor artwork. The 3D render already includes
 * every tilt and jump, so its body and floor always share a fixed viewport. */
export function sample3DAction(action: ThreeDAction, elapsed: number) {
  const { duration, scene, sheets } = THREE_D_ACTIONS[action];
  const time = Math.max(0, Math.min(duration, Number.isFinite(elapsed) ? elapsed : 0));
  const sample = scene ? sampleScene(scene, time) : undefined;
  const sheet = scene && sample ? expression(scene, sample.sheet) : sheets[0];
  const { frames } = MOTIONS[sheet];
  let frame = Math.min(frames - 1, Math.floor(time * FPS));
  if (sample) {
    const { expressionStart: start, expressionEnd: end } = sample;
    const last = action === "dream" && sheet === "yawn" ? 50 : frames - 1;
    if (time <= start || time >= end) frame = 0;
    else if (sheet === "sleep") frame = Math.floor((time - start) * frames / (end - start)) % frames;
    else frame = Math.round(((time - start) / (end - start)) * last);
  }
  return { sheet, frame, sample };
}

type FrameProps = { action: ThreeDAction; time: number; size?: number };
const noop = () => {};

/** A controlled, seekable frame for the motion studio. Its caller owns time. */
export function Mimi3DFrame({ action, time, size }: FrameProps) {
  return <Motion key={action} action={action} time={time} size={size} onDone={noop} />;
}

type Props = { phase?: CompanionPhase; action?: ThreeDAction; onDone: () => void };
export function Mimi3DSprite({ phase, action, onDone }: Props) {
  const name = phase && phase !== "idle" ? PHASE_ACTION[phase] : action ?? "idle";
  const lastPoseRef = useRef<Pose>();
  const remaining = useRef<MotionName[]>([]);
  // Only live, sustained phases rotate. Gallery tiles and one-shot visits
  // retain their own duration and completion callback.
  if (!action && (phase === "idle" || phase === "sleep")) {
    return <Rotation key={phase} phase={phase} lastPoseRef={lastPoseRef} remaining={remaining} />;
  }
  return <Motion key={name} lastPoseRef={lastPoseRef} phase={phase} action={name} onDone={onDone} />;
}

const workCycle: MotionName[] = ["working", "typing", "inspect", "notes"];
const idleGestures: MotionName[] = ["wave", "stretch", "firefly", "shakeOff"];

function Rotation({ phase, lastPoseRef, remaining }: {
  phase: "idle" | "sleep";
  lastPoseRef: MutableRefObject<Pose | undefined>;
  remaining: MutableRefObject<MotionName[]>;
}) {
  const [action, setAction] = useState<MotionName>(PHASE_ACTION[phase]);
  const advance = () => {
    if (phase === "sleep") {
      setAction(workCycle[(workCycle.indexOf(action) + 1) % workCycle.length]);
    } else if (action === "breathe") {
      // Draw without replacement across visits. A quiet breath separates
      // each gesture from the next look around.
      if (!remaining.current.length) remaining.current = [...idleGestures];
      const index = Math.floor(Math.random() * remaining.current.length);
      setAction(remaining.current.splice(index, 1)[0]);
    } else {
      setAction(action === "idle" ? "breathe" : "idle");
    }
  };
  return <Motion key={action} cycle phase={phase} action={action} lastPoseRef={lastPoseRef} onDone={advance} />;
}

type MotionProps = Props & { cycle?: boolean; lastPoseRef?: MutableRefObject<Pose | undefined>; action: ThreeDAction; time?: number; size?: number };
function Motion({ action, phase, time, size = SIZE, onDone, lastPoseRef, cycle }: MotionProps) {
  const { duration, scene, sheets } = THREE_D_ACTIONS[action];
  const reduced = useReducedMotion() && time === undefined;
  const visitor = !reduced && scene ? SCENES[scene].visitorSrc : undefined;
  // Keep the decoded sheets mounted across a cue change. Only one body is
  // visible, and late image events are isolated by the action key above.
  const [images, setImages] = useState<Record<string, "ready" | "missing">>({});
  const mark = (id: string, value: "ready" | "missing") =>
    setImages((previous) => ({ ...previous, [id]: value }));
  // The keyed player owns its requests and clock. Only the last painted pose
  // survives an interruption, including one partway through an entrance.
  const [from, setFrom] = useState<Pose>();
  useLayoutEffect(() => {
    if (lastPoseRef?.current) setFrom(lastPoseRef.current);
  }, [lastPoseRef]);
  const path = useMemo(() => {
    const plan = transitionFrom(from, sheets[0], (name) => ATLAS[name].frames);
    const bridges = [...new Set(plan.poses.map((p) => p.sheet))];
    return { ...plan, bridges, required: [...new Set([...sheets, ...bridges])] };
  }, [from, sheets]);
  const missing = sheets.every((name) => images[name] === "missing");
  const failedBridge = path.bridges.some((name) => images[name] === "missing");
  const intro = failedBridge || missing ? 0 : path.poses.length / TRANSITION_FPS;
  const loading = sheets.some((name) => !images[name]) || (!!visitor && !images.visitor)
    || (intro > 0 && path.bridges.some((name) => !images[name]));
  const elapsed = useMimiClock({
    duration: duration + intro - path.offset,
    loopStart: intro,
    fps: scene ? 48 : FPS,
    loop: cycle ? reduced : phase === undefined ? action === "sleep" : action === PHASE_ACTION[phase] && phase !== "wake",
    loading: time !== undefined || (!reduced && loading),
    still: reduced || missing,
    onDone,
  });
  const transitioning = !reduced && elapsed < intro;
  const required = reduced ? sheets.slice(0, 1)
    : transitioning ? path.required : sheets;
  const body = sample3DAction(action, time ?? (reduced ? 0 : elapsed - intro + path.offset));
  const sample = transitioning ? undefined : body.sample;
  const held = !reduced && loading ? from : undefined;
  const { sheet, frame } = held ?? (transitioning ? path.poses[Math.floor(elapsed * TRANSITION_FPS)] : body);
  const ready = images[sheet] === "ready" && !held;
  useLayoutEffect(() => {
    if (!lastPoseRef) return;
    if (reduced || missing) lastPoseRef.current = undefined;
    else if (ready) lastPoseRef.current = { sheet, frame };
  }, [lastPoseRef, reduced, missing, ready, sheet, frame]);

  const resting = sheet === "rise" ? MOTIONS.nap : sheet === "wake" ? MOTIONS.sleep : undefined;
  const previous = held ? ATLAS[held.sheet] : !images[sheet] ? resting : undefined;
  const position = held ? `${-(held.frame % COLUMNS) * size}px ${-Math.floor(held.frame / COLUMNS) * size}px` : "0 0";
  return (
    <div
      data-testid="companion-sprite"
      data-phase={phase}
      data-style="3d"
      data-action={action}
      data-sheet={sheet}
      data-frame={frame}
      style={{
        position: "relative", width: size, height: size, overflow: "hidden",
        backgroundImage: ready ? undefined : `url("${previous?.src ?? preview}")`,
        backgroundPosition: previous ? position : "center",
        backgroundSize: previous ? `${COLUMNS * 100}% ${previous.frames / COLUMNS * 100}%` : "contain",
        backgroundRepeat: "no-repeat",
      }}
    >
      {required.map((name) => images[name] !== "missing" && (
        <MimiAtlas
          key={name} src={ATLAS[name].src} size={size}
          columns={COLUMNS} rows={ATLAS[name].frames / COLUMNS}
          frame={name === sheet ? frame : 0} opacity={name === sheet && ready ? 1 : 0}
          onLoad={() => mark(name, "ready")} onError={() => mark(name, "missing")}
        />
      ))}
      {visitor && body.sample && images.visitor !== "missing" && (
        <MimiAtlas
          src={visitor} size={size} columns={12} rows={12} frame={body.sample.visitor.frame}
          opacity={ready && sample && images.visitor === "ready" ? sample.visitor.opacity : 0}
          onLoad={() => mark("visitor", "ready")} onError={() => mark("visitor", "missing")}
        />
      )}
      {!reduced && scene && sample && !visitor && ready && <SceneDetails name={scene} sample={sample} threeD />}
    </div>
  );
}
