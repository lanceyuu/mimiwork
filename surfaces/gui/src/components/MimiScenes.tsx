/** Mimi's playful scenes and moods.
 *
 * Ported from QualiTaTi (mimiPlayfulScenes.js + MimiPlayfulScene.js, 2026-09-17). One
 * clock drives both the sprite's frame (an expression played once across its window,
 * neutral cell 0 before and after) and the vector or pre-rendered visitor above it. */
import { useState } from "react";
import bluebird from "../assets/mimi-pet/bluebird.webp";
import duckling from "../assets/mimi-pet/duckling.webp";
import mapleLeaf from "../assets/mimi-pet/mapleLeaf.webp";
import { SHEETS, SIZE, type Sheet } from "../mimiSheets";
import { useReducedMotion } from "../useReducedMotion";
import { Mimi3DSprite } from "./Mimi3DSprite";
import { MimiAtlas, useMimiClock } from "./MimiAtlas";
import { MimiSheet, MimiSheetFrame } from "./MimiSheet";

const GRID = 12;
const FPS = 24;
type Expression = [sheet: Sheet, start: number, end: number];
type Scene = {
  duration: number;
  sheets: Sheet[];
  visitorSrc?: string;
  expressions?: Expression[];
};
function timedScene(expressions: Expression[], visitorSrc?: string): Scene {
  return {
    duration: visitorSrc ? GRID * GRID / FPS : 6,
    sheets: expressions.map(([sheet]) => sheet),
    expressions,
    visitorSrc,
  };
}

const MOODS = {
  bored: timedScene([["thinking", 0.15, 2.2], ["tired", 2.2, 3.45], ["yawn", 3.45, 5.95]]),
  angry: timedScene([["sniff", 0.15, 3.65], ["tired", 3.65, 5.85]]),
  sad: timedScene([["tired", 0.35, 5.85]]),
  dream: timedScene([["yawn", 0.1, 2.2], ["sleep", 2.2, 4.2], ["wake", 4.2, 5.8]]),
  delight: timedScene([["happyHop", 0.05, 3.95], ["happy", 3.95, 5.95]]),
  puzzled: timedScene([["thinking", 0.1, 4.05], ["wink", 4.05, 5.85]]),
};
type Mood = keyof typeof MOODS;
export type SceneName = Mood | "butterfly" | "bubble" | "ball" | "paperPlane" | "bluebird" | "mapleLeaf" | "duckling";
function isMood(name: SceneName): name is Mood {
  return name in MOODS;
}

export const SCENES: Record<SceneName, Scene> = {
  butterfly: { duration: 6.4, sheets: ["thinking", "sniff", "happy"] },
  bubble: { duration: 4.8, sheets: ["wink"] },
  ball: { duration: 6.6, sheets: ["thinking", "happy"] },
  paperPlane: { duration: 7.2, sheets: ["thinking", "wink", "happy"] },
  bluebird: timedScene([["thinking", 0.15, 1.8], ["wink", 1.8, 3.5], ["happy", 3.5, 5.9]], bluebird),
  mapleLeaf: timedScene([["thinking", 0.15, 1.7], ["sniff", 1.7, 4.25], ["wink", 4.25, 5.9]], mapleLeaf),
  duckling: timedScene([["happy", 0.1, 1.65], ["happyHop", 1.65, 5.65]], duckling),
  ...MOODS,
};

const clamp = (v: number) => Math.max(0, Math.min(1, v));
const ease = (v: number) => {
  const t = clamp(v);
  return t * t * (3 - 2 * t);
};
const phase = (time: number, start: number, end: number) => clamp((time - start) / (end - start));
const envelope = (time: number, start: number, peak: number, end: number) =>
  time <= peak ? ease(phase(time, start, peak)) : 1 - ease(phase(time, peak, end));
function bezier(points: [number, number][], progress: number): [number, number] {
  const t = clamp(progress);
  const u = 1 - t;
  return [0, 1].map(
    (axis) =>
      u ** 3 * points[0][axis] + 3 * u * u * t * points[1][axis] + 3 * u * t * t * points[2][axis] + t ** 3 * points[3][axis],
  ) as [number, number];
}

export type SceneSample = {
  time: number;
  sheet: Sheet;
  frame: number;
  lean: number;
  lift: number;
  visitor: Record<string, number>;
};

export function sampleScene(name: SceneName, elapsed: number): SceneSample {
  const scene = SCENES[name];
  const time = Math.max(0, Math.min(scene.duration, Number.isFinite(elapsed) ? elapsed : 0));
  let expressionStart = 2.25;
  let expressionEnd = 4.25;
  let sheet: Sheet = scene.sheets[0];
  let lean = 0;
  let lift = 0;
  let visitor: Record<string, number>;

  if (scene.expressions) {
    const { expressions } = scene;
    // The wake sheet starts asleep, so settle back onto the first neutral
    // expression after the final cue.
    [sheet, expressionStart, expressionEnd] =
      expressions.find(([, , end]) => time < end) ?? expressions[0];
    visitor = { opacity: time > 0 && time < scene.duration ? 1 : 0 };
    if (scene.visitorSrc) {
      visitor.frame = Math.min(GRID * GRID - 1, Math.floor(time * FPS));
    } else if (name === "bored") {
      lean = -2.3 * envelope(time, 0.15, 1.35, 2.65);
    } else if (name === "puzzled") {
      lean = -3 * envelope(time, 0.2, 1.4, 2.65) + 3.5 * envelope(time, 2.65, 3.9, 5.6);
    }
  } else if (name === "ball") {
    // Three smaller bounces, a pause by her paw, then a delighted nudge away.
    const arrival = phase(time, 0.35, 2.75);
    const departing = ease(phase(time, 3.8, 5.95));
    const bounce = Math.abs(Math.sin(arrival * Math.PI * 3)) * (1 - arrival) * 36;
    const nudge = envelope(time, 3.45, 3.8, 4.15);
    lean = 3 * envelope(time, 0.5, 1.8, 2.9) - 5 * nudge;
    lift = 3 * envelope(time, 4.1, 4.4, 4.75);
    if (time < 2.9) {
      expressionStart = 0.4;
      expressionEnd = 2.85;
    } else if (time < 4.8) {
      sheet = "happy";
      expressionStart = 2.9;
      expressionEnd = 4.75;
    } else {
      sheet = "happy";
      expressionStart = 4.8;
      expressionEnd = 6.5;
    }
    visitor = {
      x: 10 + 15 * ease(arrival) + 65 * departing,
      y: 89 - bounce - 17 * Math.sin(departing * Math.PI),
      rotation: arrival * 300 + departing * 620,
      squash: 0.2 * envelope(time, 3.65, 3.8, 4.02),
      opacity: ease(phase(time, 0.1, 0.4)) * (1 - ease(phase(time, 5.7, 6.1))),
      shadow: 1 - bounce / 50,
    };
  } else if (name === "paperPlane") {
    const pointAt = (t: number): [number, number] => {
      if (t < 2.3) return bezier([[8, 62], [8, 12], [72, 3], [82, 24]], ease(phase(t, 0.3, 2.3)));
      if (t < 4.7) {
        const angle = phase(t, 2.3, 4.7) * Math.PI * 2;
        return [64 + 18 * Math.cos(angle), 24 + 15 * Math.sin(angle)];
      }
      return bezier([[82, 24], [87, 49], [36, 67], [10, 30]], ease(phase(t, 4.7, 6.65)));
    };
    const [x, y] = pointAt(time);
    const before = pointAt(Math.max(0.31, time - 0.025));
    const after = pointAt(Math.min(6.64, time + 0.025));
    lean = -3.5 * envelope(time, 0.4, 1.5, 2.4) + 3.5 * envelope(time, 2.4, 3.5, 4.7);
    lift = 2.5 * envelope(time, 5, 5.3, 5.7);
    if (time < 2.4) {
      expressionStart = 0.35;
      expressionEnd = 2.35;
    } else if (time < 4.7) {
      sheet = "wink";
      expressionStart = 2.4;
      expressionEnd = 4.65;
    } else {
      sheet = "happy";
      expressionStart = 4.7;
      expressionEnd = 7.1;
    }
    visitor = {
      x, y,
      rotation: Math.atan2(after[1] - before[1], after[0] - before[0]) * 180 / Math.PI,
      opacity: ease(phase(time, 0.1, 0.45)) * (1 - ease(phase(time, 6.2, 6.7))),
      trailX: pointAt(Math.max(0, time - 0.18))[0],
      trailY: pointAt(Math.max(0, time - 0.18))[1],
    };
  } else if (name === "bubble") {
    expressionStart = 1.55;
    expressionEnd = 3.55;
    const arrival = ease(phase(time, 0.35, 2.35));
    const [x, y] = bezier([[13, 72], [8, 39], [35, 29], [46, 43]], arrival);
    const pop = phase(time, 2.35, 2.9);
    visitor = {
      x,
      y,
      pop,
      radius: 6.5 - 1.6 * ease(phase(time, 2.08, 2.35)),
      opacity: ease(phase(time, 0.15, 0.5)) * (1 - ease(phase(time, 2.35, 2.43))),
      burstOpacity: envelope(time, 2.35, 2.43, 2.9),
    };
  } else {
    // Notice → investigate → delight. Each complete expression returns to its
    // neutral endpoints before the next sheet takes over.
    if (time < 2.25) {
      sheet = "thinking";
      expressionStart = 0.25;
      expressionEnd = 2.2;
    } else if (time < 4.3) {
      sheet = "sniff";
    } else {
      sheet = "happy";
      expressionStart = 4.3;
      expressionEnd = 6.3;
    }
    lean = -2.5 * envelope(time, 0.3, 1.25, 2.3) + 1.8 * envelope(time, 4.4, 5.2, 6.3);
    const leaving = time > 4.4;
    const progress = ease(phase(time, leaving ? 4.4 : 0.3, leaving ? 6.15 : 2.4));
    const [x, y] = leaving
      ? bezier([[49, 40], [80, 53], [90, 18], [72, 5]], progress)
      : bezier([[12, 35], [12, 8], [65, 16], [49, 40]], progress);
    visitor = {
      x,
      y,
      opacity: ease(phase(time, 0.1, 0.5)) * (1 - ease(phase(time, 5.65, 6.2))),
      // Slower, smaller wing beats while perched on the nose.
      wing: 0.25 + 0.75 * Math.abs(Math.cos(time * (time > 2.4 && !leaving ? 8 : 17))),
      rotation: leaving ? -18 + progress * 40 : -22 * (1 - progress),
    };
  }
  const { frames, fps } = SHEETS[sheet];
  // The yawn reopens her eyes after frame 37. Let her settle straight into sleep.
  const lastFrame = name === "dream" && sheet === "yawn" ? 37 : frames - 1;
  const expressionFrame = sheet === "sleep"
    ? Math.floor((time - expressionStart) * fps) % frames
    : Math.round(phase(time, expressionStart, expressionEnd) * lastFrame);
  return {
    time,
    sheet,
    lean,
    lift,
    visitor,
    frame: time <= expressionStart || time >= expressionEnd ? 0 : expressionFrame,
  };
}

const TEAL = "#0d9488";

function Star({ x, y, scale, rotation }: { x: number; y: number; scale: number; rotation: number }) {
  return (
    <g transform={`translate(${x} ${y}) rotate(${rotation}) scale(${scale})`}>
      <path d="M0 -5 Q1 -1 5 0 Q1 1 0 5 Q-1 1 -5 0 Q-1 -1 0 -5Z" fill="#E8B75A" />
      <path d="M0 -2.6 Q.5 -.5 2.6 0 Q.5 .5 0 2.6 Q-.5 .5 -2.6 0 Q-.5 -.5 0 -2.6Z" fill="#FFF7DB" />
    </g>
  );
}

// Details use Mimi's normalized viewport (100 units, eyes at 43/56, 35).
// Sample everything on the same clock as the face so a pause holds the pose.
function Breath({ progress }: { progress: number }) {
  const fade = Math.sin(progress * Math.PI);
  return (
    <g transform={`translate(${42 - 19 * progress} ${49 + 9 * progress}) rotate(-16)`}
      stroke="#74929B" strokeWidth="1.25" fill="none" strokeLinecap="round" opacity={0.85 * fade}>
      <path d="M0 0 Q-5 -2 -10 0 T-17 -1" />
      <path d="M-1 3 Q-5 2 -12 4" />
    </g>
  );
}

function MoodDetails({ name, time }: { name: Mood; time: number }) {
  const ramp = (start: number, end: number) => ease(phase(time, start, end));
  const hold = (start: number, peak: number, release: number, end: number) => ramp(start, peak) * (1 - ramp(release, end));
  if (name === "bored") return <Breath progress={ramp(2.15, 3.85)} />;

  if (name === "angry" || name === "sad") {
    const angry = name === "angry";
    const brow = angry ? hold(0.28, 1, 3.5, 4.65) : hold(0.5, 1.7, 4.15, 5.55);
    const drop = ramp(1.7, 4.65);
    const tear = hold(1.2, 2.1, 4.1, 4.95);
    return (
      <>
        {[-1, 1].map((side) => (
          <g key={side} opacity={brow * (angry ? 0.88 : 0.56)}
            transform={`translate(${49.45 + side * 6.35} ${31.3 + .8 * brow}) scale(${-side} 1) rotate(${(angry ? 22 : -17) * brow})`}>
            <path d="M-4.1 .65 Q-2.55 -1.65 2.9 -.69 Q4 -.42 3.24 .8 Q2.97 1.05 2.26 .8 Q-1.6 -.4 -4.1 .65Z" fill="#48352B" />
          </g>
        ))}
        {angry ? (
          <>
            {[-1, 1].map((side, index) => {
              const puff = phase(time, 1.15 + index * .72, 2.92 + index * .72);
              return (
                <g key={side} opacity={Math.sin(Math.PI * puff) * .93}
                  transform={`translate(${50 + side * (26 + 12 * ease(puff))} ${44 - 17 * puff}) scale(${side * (.28 + puff)} ${.28 + puff})`}>
                  <path d="M-6 7 Q-5 4 -7 2 C-12 -3 -6 -9 -2 -7 C0 -13 9 -9 8 -4 C15 -1 8 7 3 4 Q-2 2 -6 7Z"
                    fill="#F2ECE5" stroke="#998779" strokeWidth="1.05" />
                  <path d="M-5 -2 Q-6 -5 -3 -5 M1 -6 Q3 -9 5 -6" fill="none" stroke="white" strokeWidth="1.4" strokeLinecap="round" />
                </g>
              );
            })}
            <Breath progress={ramp(3.82, 5.24)} />
          </>
        ) : (
          <g opacity={tear} transform={`translate(${42.2 - 2.25 * drop} ${37.25 + 13.8 * drop}) scale(${tear * .94})`}>
            <path d="M0 -1.2 C-.55 .25 -2.35 2 -2.35 3.65 A2.35 2.35 0 0 0 2.35 3.65 C2.35 2 .55 .25 0 -1.2Z"
              fill="#69BEE9" fillOpacity=".87" stroke="#2E82B0" strokeWidth=".52" />
            <path d="M-1.12 3.84 Q-1.25 3.18 -.65 2.38" stroke="white" strokeWidth=".76" strokeLinecap="round" fill="none" />
          </g>
        )}
      </>
    );
  }

  if (name === "dream") {
    const glow = hold(1.05, 2.32, 4.17, 5.3);
    return (
      <g opacity={glow}>
        <g transform={`translate(15 ${31 - 7 * glow + Math.sin(time * 2)}) rotate(${-16 + 6 * Math.sin(time * 2)}) scale(${glow})`}>
          <path d="M2 -8.7 A9 9 0 1 0 7.7 5.3 A9.7 9.7 0 0 1 2 -8.7Z" fill="#F5C45A" stroke="#CE9136" strokeWidth=".65" />
          <path d="M-6.7 0 Q-6.8 -4 -3.2 -6" fill="none" stroke="#FFF1BF" strokeWidth="1.15" strokeLinecap="round" />
        </g>
        {[[26, 10], [12, 39], [83, 12], [87, 30]].map(([x, y], i) => (
          <Star key={x} x={x} y={y} scale={glow * (.62 + .25 * Math.sin(4.5 * time + i * 1.8))} rotation={12 * i} />
        ))}
      </g>
    );
  }

  if (name === "delight") {
    return [0.64, 1.98, 3.59].map((start, i) => {
      const progress = phase(time, start, start + 2.22);
      const side = i === 1 ? 1 : -1;
      const scale = hold(start, start + .43, start + 1.55, start + 2.22);
      const x = 50 + side * (28 + 9 * progress + 2 * Math.sin(6 * progress));
      return (
        <g key={start} opacity={scale} transform={`translate(${x} ${57 - 47 * progress}) rotate(${side * (12 + 10 * Math.sin(6 * progress))}) scale(${scale})`}>
          <path d="M0 7 C-3.1 3.6 -8 .5 -8 -3.4 C-8 -8.35 -2.15 -9.25 0 -5.2 C2.15 -9.25 8 -8.35 8 -3.4 C8 .5 3.1 3.6 0 7Z"
            fill="#EE7082" stroke="#BE5063" strokeWidth=".68" />
          <path d="M-5.8 -3.4 Q-5.55 -5.5 -3.65 -5.42" stroke="#FFE1E2" strokeWidth="1.28" strokeLinecap="round" fill="none" />
        </g>
      );
    });
  }

  if (name === "puzzled") {
    return [0.56, 2.62].map((start, i) => {
      const pop = hold(start, start + .33, start + 1.74, start + 2.55);
      const scale = pop + .13 * envelope(time, start + .18, start + .41, start + .7);
      return (
        <g key={start} transform={`translate(${i ? 87 : 12} ${39 - 9 * pop - 2 * Math.sin(3 * time)}) rotate(${i ? 15 : -13}) scale(${scale})`}
          opacity={pop} fill={TEAL} stroke={TEAL}>
          <path d="M-4.8 -4.4 C-4.4 -11 5.2 -10 4.6 -4.4 C4.3 -.5 .1 -1.1 0 2" strokeWidth="2.85" strokeLinecap="round" fill="none" />
          <circle cy="7.1" r="1.32" />
        </g>
      );
    });
  }
  return null;
}

function SceneDetails({ name, sample }: { name: SceneName; sample: SceneSample }) {
  const v = sample.visitor;
  return (
    <svg aria-hidden="true" viewBox="0 0 100 100" style={{ position: "absolute", inset: 0, width: "100%", height: "100%", pointerEvents: "none" }}>
      {isMood(name) && v.opacity > 0 && <MoodDetails name={name} time={sample.time} />}
      {name === "ball" && (
        <g opacity={v.opacity}>
          <ellipse cx={v.x} cy="95" rx={5 * v.shadow} ry="1.2" fill="#184B45" opacity={0.18 * v.shadow} />
          <g transform={`translate(${v.x} ${v.y}) scale(${1 + v.squash} ${1 - v.squash})`}>
            <g transform={`rotate(${v.rotation})`}>
              <circle r="5.5" fill="#F5BA65" stroke="#B87932" strokeWidth=".6" />
              <path d="M-4 -3.7 Q2 0 -4 3.7 M4 -3.7 Q-2 0 4 3.7" fill="none" stroke="#FFF8E9" strokeWidth="1.1" />
            </g>
            <circle cx="-1.8" cy="-2.2" r="1.2" fill="white" opacity=".55" />
          </g>
        </g>
      )}
      {name === "paperPlane" && (
        <g opacity={v.opacity}>
          <path d={`M${v.trailX} ${v.trailY} L${v.x} ${v.y}`} fill="none" stroke={TEAL} strokeWidth=".7" strokeDasharray="1.5 2.5" opacity=".35" />
          <g transform={`translate(${v.x} ${v.y}) rotate(${v.rotation})`} stroke="#26786F" strokeWidth=".65" strokeLinejoin="round">
            <path d="M8 0 L-6 -5 L-3 0 L-6 5 Z" fill="#E4F4EF" />
            <path d="M8 0 H-3 L-6 5 Z" fill="#8BC9BC" />
          </g>
        </g>
      )}
      {name === "butterfly" && (
        <g transform={`translate(${v.x} ${v.y}) rotate(${v.rotation})`} opacity={v.opacity}>
          <g transform={`scale(${v.wing} 1)`}>
            <path d="M0 0 C-9 -12 -12 -3 -6 1 C-12 7 -3 9 0 1" fill={TEAL} />
            <path d="M0 0 C9 -12 12 -3 6 1 C12 7 3 9 0 1" fill={TEAL} />
            <path d="M-2 -1 Q-7 -7 -7 -3 M2 -1 Q7 -7 7 -3" fill="none" stroke="white" strokeWidth=".65" opacity=".75" />
          </g>
          <path d="M0 -2V3 M0 -1Q-1 -5 -2 -5 M0 -1Q1 -5 2 -5" fill="none" stroke="#184B45" strokeWidth=".8" strokeLinecap="round" />
        </g>
      )}
      {name === "bubble" && (
        <>
          <g transform={`translate(${v.x} ${v.y})`} opacity={v.opacity}>
            <circle r={v.radius} fill={TEAL} fillOpacity=".08" stroke={TEAL} strokeOpacity=".65" strokeWidth=".65" />
            <path d={`M${-v.radius * 0.65} -1 Q${-v.radius * 0.6} ${-v.radius * 0.7} 0 ${-v.radius * 0.72}`} fill="none" stroke="white" strokeWidth="1.3" strokeLinecap="round" />
            <path d={`M1 ${v.radius * 0.76} Q${v.radius * 0.6} ${v.radius * 0.7} ${v.radius * 0.76} 1`} fill="none" stroke="#C6BAE8" strokeWidth=".8" strokeLinecap="round" />
          </g>
          <g transform={`translate(${v.x} ${v.y})`} opacity={v.burstOpacity} fill="none" stroke={TEAL} strokeWidth=".85" strokeLinecap="round">
            {[0, 60, 120, 180, 240, 300].map((angle) => (
              <path key={angle} transform={`rotate(${angle})`} d={`M${5 + v.pop * 8} 0h${2 * (1 - v.pop)}`} />
            ))}
          </g>
        </>
      )}
    </svg>
  );
}

/** One scene, played once; `onDone` when its clock runs out. The clock pauses while the
 *  window is hidden (a floating pet behind another app should not burn frames). */
export function MimiScene({ name, onDone }: { name: SceneName; onDone: () => void }) {
  const reduced = useReducedMotion();
  return <ScenePlayer key={`${name}:${reduced}`} name={name} onDone={onDone} reduced={reduced} />;
}

function ScenePlayer({ name, onDone, reduced }: { name: SceneName; onDone: () => void; reduced: boolean }) {
  const scene = SCENES[name];
  const [atlas, setAtlas] = useState<"loading" | "ready" | "missing">(scene.visitorSrc ? "loading" : "ready");
  // A missing visitor still leaves Mimi's expressions and completion intact.
  const time = useMimiClock({
    duration: scene.duration, loading: !reduced && atlas === "loading", still: reduced,
    fps: scene.visitorSrc ? FPS : undefined, onDone,
  });
  const sample = sampleScene(name, time);
  return (
    <div
      data-testid="companion-sprite"
      data-phase="idle"
      data-sheet={sample.sheet}
      data-scene={name}
      data-style="classic"
      style={{ position: "relative", width: SIZE, height: SIZE, overflow: "hidden", filter: "drop-shadow(0 4px 10px rgba(0,0,0,0.25))" }}
    >
      <div style={{ position: "absolute", inset: 0, transformOrigin: "50% 94%", transform: `translateY(${-sample.lift}px) rotate(${sample.lean}deg)` }}>
        {/* The visitors and mood details are anchored to her cap and face. */}
        <MimiSheetFrame name={sample.sheet} frame={sample.frame} still={reduced || !!scene.expressions} />
      </div>
      {scene.visitorSrc ? !reduced && atlas !== "missing" && (
        <MimiAtlas
          src={scene.visitorSrc} columns={GRID} rows={GRID}
          frame={sample.visitor.frame} opacity={sample.visitor.opacity}
          onLoad={() => setAtlas("ready")}
          onError={() => setAtlas("missing")}
        />
      ) : <SceneDetails name={name} sample={sample} />}
    </div>
  );
}

/** Every animation at once, looping — the browser dev build's `#companion-gallery`, so
 *  the owner can watch them without waiting for the idle rotation. */
export function MimiGallery() {
  const names = Object.keys(SHEETS) as Sheet[];
  return (
    <div style={{ padding: 24, fontFamily: "-apple-system, sans-serif", color: "#111", background: "#fafafa", minHeight: "100vh" }}>
      <h1 style={{ fontSize: 16, fontWeight: 600, margin: "0 0 16px" }}>Mimi's animations</h1>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 18 }}>
        {(Object.keys(SCENES) as SceneName[]).map((name) => (
          <GalleryTile key={name} label={{
            butterfly: "Butterfly visit", bubble: "Bubble pop", ball: "Play ball", paperPlane: "Paper airplane",
            bluebird: "Bluebird", mapleLeaf: "Maple leaf", duckling: "Duckling",
            bored: "Bored", angry: "Angry", sad: "Sad", dream: "Dreaming", delight: "Delighted", puzzled: "Puzzled",
          }[name]}>
            {(replay) => <MimiScene name={name} onDone={replay} />}
          </GalleryTile>
        ))}
        {(["idle", "sleep", "alert", "nap", "wake"] as const).map((phase) => (
          <GalleryTile key={`3d-${phase}`} label={`3D Mimi, ${{
            idle: "idle", sleep: "working", alert: "needs attention", nap: "asleep", wake: "finished",
          }[phase]}`}>
            {(replay) => <Mimi3DSprite phase={phase} onDone={replay} />}
          </GalleryTile>
        ))}
        {names.map((name) => (
          <GalleryTile key={name} label={`${name}, ${SHEETS[name].frames} frames`}>
            {(replay) => <MimiSheet name={name} onDone={replay} />}
          </GalleryTile>
        ))}
      </div>
    </div>
  );
}

function GalleryTile({ label, children }: { label: string; children: (replay: () => void) => JSX.Element }) {
  const [round, setRound] = useState(0);
  return (
    <div style={{ width: 150, textAlign: "center" }}>
      <div style={{ display: "flex", justifyContent: "center", height: SIZE + 8, alignItems: "flex-end" }} key={round}>
        {children(() => setTimeout(() => setRound((r) => r + 1), 400))}
      </div>
      <div style={{ fontSize: 11.5, color: "#555", marginTop: 6 }}>{label}</div>
    </div>
  );
}
