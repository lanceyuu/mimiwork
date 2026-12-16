import { useEffect, useRef, useState } from "react";
import atlas from "../assets/mimi-teal/spritesheet.webp";
import { useReducedMotion } from "../useReducedMotion";
import type { CompanionPhase as Phase } from "../companionStyle";
import { MimiAtlas, useMimiClock } from "./MimiAtlas";
import { sampleScene, SCENES, SceneDetails, type SceneName } from "./MimiScenes";
import { TealPortrait } from "./TealPortrait";
import { GESTURES, hold, type Gesture } from "./tealMotion";

type Row = 0 | 1 | 2 | 4 | 5 | 6 | 7 | 8 | 9 | 10;
const HEIGHT = 110;
const WIDTH = HEIGHT * 192 / 208;

// The seated paws meet the ground at y=202 in a 208px cell. The atlas centers
// shorter poses vertically, so align planted paws without flattening the leaps.
function pose(row: Row, column: number, ms: number, x = 0, baseline = 202) {
  return { row, column, ms, x, y: (202 - baseline) * HEIGHT / 208 };
}
function strip(row: Row, durations: number[]) {
  return durations.map((ms, column) => pose(row, column, ms));
}

const blink = strip(0, [1480, 130, 100, 110, 150, 1420]);

// Follow an arc from lower left to overhead, then down to the right paw.
const follow = [
  pose(10, 0, 250), pose(10, 2, 130), pose(10, 4, 380),
  pose(10, 5, 120), pose(10, 6, 140), pose(10, 7, 120),
  pose(9, 0, 370), pose(9, 1, 150), pose(9, 2, 120), pose(9, 3, 150),
  pose(9, 4, 330), pose(9, 5, 120), pose(9, 6, 130), pose(9, 7, 320),
  pose(0, 2, 200), pose(0, 5, 350),
];
const listen = [
  pose(8, 0, 170), pose(8, 1, 260), pose(8, 0, 120),
  pose(8, 4, 680), pose(8, 5, 210), pose(0, 2, 300), pose(0, 5, 350),
];
// Stay within the pet's 194px hover zone and clear of the close button on the right.
const scamper = [
  pose(10, 5, 150), pose(10, 4, 260),
  pose(2, 1, 90, -3, 194), pose(2, 2, 80, -12, 194),
  pose(2, 3, 100, -23, 187), pose(2, 4, 90, -33, 188),
  pose(10, 4, 250, -38), pose(0, 0, 120, -38), pose(9, 3, 250, -38),
  pose(1, 1, 90, -35, 194), pose(1, 2, 80, -23, 194),
  pose(1, 3, 100, -9, 187), pose(1, 4, 90, 2, 188),
  pose(9, 3, 200, 6), pose(9, 2, 140, 5), pose(0, 2, 270), pose(0, 5, 350),
];

const ANIMATIONS = {
  idle: blink,
  // "sleep" is the companion's historical name for a task in progress.
  sleep: strip(7, [120, 120, 120, 120, 120, 220]),
  nap: [pose(5, 3, 1650, 0, 166), pose(5, 4, 2050, 0, 163)],
  wake: strip(4, [140, 140, 140, 140, 280]),
  alert: strip(6, [150, 150, 150, 150, 150, 260]),
};

// The quiet rise reverses the curl-up drawings, with pauses for a blink
// before Mimi straightens her legs. The task-completion jump lives on row 4.
const rise = [
  pose(5, 3, 250, 0, 166), pose(5, 4, 240, 0, 163), pose(5, 5, 380, 0, 182),
  pose(5, 6, 220), pose(8, 1, 260), pose(0, 2, 170), pose(0, 5, 360),
];

const cuts = {
  idle: blink, follow, listen, scamper, rise,
  nap: ANIMATIONS.nap, alert: ANIMATIONS.alert, working: ANIMATIONS.sleep, done: ANIMATIONS.wake,
};
type Cut = keyof typeof cuts;
export type TealAction = Cut | Gesture | SceneName;
const phaseAction: Record<Phase, Cut> = {
  idle: "idle", sleep: "working", wake: "done", alert: "alert", nap: "nap",
};

function duration(action: TealAction) {
  if (action in cuts) return cuts[action as Cut].reduce((sum, p) => sum + p.ms, 0) / 1000;
  if (action in SCENES) return SCENES[action as SceneName].duration;
  return GESTURES[action as Gesture];
}
export const TEAL_ACTIONS = Object.fromEntries(
  (Object.keys({ ...cuts, ...GESTURES, ...SCENES }) as TealAction[]).map(action => [action, { duration: duration(action) }]),
) as Record<TealAction, { duration: number }>;

type FrameProps = { action: TealAction; time: number; size?: number };
type Props = { phase?: Phase; action?: TealAction; onDone: () => void };
const noop = () => {};

/** A controlled view for the studio. The desktop supplies its own visible-time clock. */
export function TealMimiFrame({ action, time, size }: FrameProps) {
  return <Motion key={action} action={action} time={time} size={size} onDone={noop} />;
}

export function TealMimiSprite({ phase, action, onDone }: Props) {
  const reduced = useReducedMotion();
  if (action && (!phase || phase === "idle")) {
    return <Motion key={action} action={action} phase={phase} reduced={reduced} onDone={onDone} />;
  }
  const current = phase ?? "idle";
  // A preference change during the jump must neither restart the deadline
  // nor report completion twice. Preserve the atlas's variable frame times.
  const playing = !reduced || current === "wake";
  return <Playback key={current + playing} phase={current} onDone={onDone} reduced={reduced} playing={playing} />;
}

function AtlasPose({ cell, size }: { cell: ReturnType<typeof pose>; size: number }) {
  const { row, column, x, y } = cell;
  const scale = size / HEIGHT;
  const width = WIDTH * scale;
  return (
    <div style={{
      width, height: size, flexShrink: 0,
      transform: `translate(${x * scale}px, ${y * scale}px)`,
      backgroundImage: `url(${atlas})`,
      backgroundRepeat: "no-repeat",
      backgroundSize: `${width * 8}px ${size * 11}px`,
      backgroundPosition: `${-column * width}px ${-row * size}px`,
    }} />
  );
}

function sampleCut(action: Cut, time: number) {
  const cells = cuts[action];
  let remaining = 1000 * time;
  return cells.find(cell => (remaining -= cell.ms) < 0) || cells[cells.length - 1];
}

type MotionProps = Partial<FrameProps> & Props & { action: TealAction; reduced?: boolean };
function Motion({ action, time, phase, size = HEIGHT, reduced = false, onDone }: MotionProps) {
  const scene = action in SCENES ? action as SceneName : undefined;
  const visitor = !reduced && scene ? SCENES[scene].visitorSrc : undefined;
  const [status, setStatus] = useState<"loading" | "ready" | "missing">("loading");
  const { duration } = TEAL_ACTIONS[action];
  const elapsed = useMimiClock({
    duration, fps: 24, still: reduced, onDone,
    loop: !phase && (action === "sleep" || action === "nap"),
    loading: time !== undefined || (!!visitor && status === "loading"),
  });
  const raw = time ?? elapsed;
  const seconds = Number.isFinite(raw) ? Math.min(duration, Math.max(0, raw)) : 0;
  const cut = action in cuts ? sampleCut(action as Cut, seconds) : undefined;
  const sample = scene ? sampleScene(scene, seconds) : undefined;
  // The bird perches lower on Teal Mimi's ear than on Classic's cap.
  // Guide the butterfly between the wider-set eyes as it approaches the nose.
  const perch = action === "bluebird" ? hold(seconds, .7, 1.48, 3.79, 4.19) : 0;
  if (sample && scene === "butterfly") {
    const approach = hold(seconds, .89, 1.55, 2.25, 2.43);
    sample.visitor.x += (50 - sample.visitor.x) * approach;
    sample.visitor.y += 1.2 * hold(seconds, 1.36, 1.76, 4.46, 4.88);
    sample.visitor.wing *= 1 - .52 * hold(seconds, 1.36, 1.6, 2, 2.26);
  }
  return (
    <div
      data-testid="companion-sprite"
      data-style="teal"
      data-phase={phase}
      data-action={action}
      data-row={cut?.row}
      data-frame={cut?.column ?? Math.floor(seconds * 24)}
      data-sheet={sample?.sheet ?? action}
      style={{
        width: size, height: size, display: "flex", justifyContent: "center",
        position: "relative", overflowY: "clip", overflowX: cut ? "visible" : "clip",
      }}
    >
      {cut ? <AtlasPose cell={cut} size={size} /> : (
        <TealPortrait action={action as Gesture | SceneName} progress={seconds / duration} sample={sample} />
      )}
      {visitor && sample && status !== "missing" && (
        <div style={{
          position: "absolute", inset: 0, overflow: "hidden", pointerEvents: "none",
          transform: perch ? `translate(${4.4 * perch}%, ${2.8 * perch}%)` : undefined,
        }}>
          <MimiAtlas
            src={visitor} size={size} columns={12} rows={12}
            frame={sample.visitor.frame} opacity={status === "ready" ? sample.visitor.opacity : 0}
            onLoad={() => setStatus("ready")} onError={() => setStatus("missing")}
          />
        </div>
      )}
      {!reduced && scene && sample && !visitor && <SceneDetails name={scene} sample={sample} teal />}
    </div>
  );
}

function Playback({ phase, onDone, reduced, playing }: Props & { phase: Phase; reduced: boolean; playing: boolean }) {
  const [index, setIndex] = useState(0);
  const done = useRef(onDone);
  useEffect(() => { done.current = onDone; }, [onDone]);
  const animation = ANIMATIONS[phase];

  useEffect(() => {
    if (!playing) return;
    let current = 0;
    let remaining = animation[0].ms;
    let deadline = 0;
    let timer: number | undefined;
    let finished = false;

    function schedule() {
      if (finished || document.hidden || timer !== undefined) return;
      deadline = performance.now() + remaining;
      timer = window.setTimeout(advance, remaining);
    }
    function advance() {
      timer = undefined;
      if (phase === "wake" && current === animation.length - 1) {
        finished = true;
        done.current();
        return;
      }
      current = (current + 1) % animation.length;
      setIndex(current);
      remaining = animation[current].ms;
      schedule();
    }
    function visibility() {
      if (document.hidden && timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
        remaining = Math.max(0, deadline - performance.now());
      } else {
        schedule();
      }
    }
    schedule();
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [animation, phase, playing]);

  const cell = animation[reduced ? 0 : index];
  return (
    <div
      data-testid="companion-sprite"
      data-phase={phase}
      data-style="teal"
      data-action={phaseAction[phase]}
      data-row={cell.row}
      data-frame={cell.column}
      style={{ width: HEIGHT, height: HEIGHT, display: "flex", justifyContent: "center", overflowY: "clip" }}
    >
      <AtlasPose cell={cell} size={HEIGHT} />
    </div>
  );
}
