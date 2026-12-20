import type { MotionName } from "./Mimi3DSprite";

export const TRANSITION_FPS = 32;
export type Pose = { sheet: MotionName | "settle" | "drowse" | "openBook" | "perk"; frame: number };

// Key poses in the Blender timeline, zero-based. In the middle of a glance
// or a second sniff we can return to centre without replaying the whole clip.
const centres: Partial<Record<MotionName, number[]>> = {
  idle: [0, 33, 63], groom: [0, 32, 63], sniff: [0, 22, 47],
  tired: [0, 10, 31], puzzled: [0, 22, 47], working: [0, 24, 47],
};

function closest(frame: number, options: number[]) {
  return options.reduce((a, b) => Math.abs(b - frame) <= Math.abs(a - frame) ? b : a);
}

export function transitionFrom(previous: Pose | undefined, target: MotionName, length: (sheet: Pose["sheet"]) => number) {
  const poses: Pose[] = [];
  if (!previous) return { poses, offset: 0 };
  const { sheet, frame } = previous;

  // If she is still lying down when the pointer arrives, join the rise at
  // the same head height. An interruption before she moved needs no rise.
  if (target === "rise" && sheet !== "nap") {
    const start = sheet === "settle" && frame >= 5
      ? [19, 18, 17, 17, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 4, 0, 0, 0][frame - 5]
      : 31;
    if (start < 31) return { poses, offset: start / 16 };
  }
  if ((sheet === "nap" && target === "rise") || (sheet === "sleep" && target === "wake")) {
    return { poses, offset: 0 };
  }

  // Walk actual rendered cells. Shorten long exits, keeping full-body
  // movement and landings at one cell per step. Both ends are already held.
  function walk(name: Pose["sheet"], from: number, to: number, limit = Infinity, repeats = 1) {
    const count = Math.min(Math.abs(to - from), limit);
    for (let i = 1; i <= count; i++) {
      const pose = { sheet: name, frame: Math.round(from + (to - from) * i / count) };
      for (let j = 0; j < repeats; j++) poses.push(pose);
    }
  }

  if (sheet === "settle" || sheet === "drowse" || sheet === "openBook" || sheet === "perk") {
    walk(sheet, frame, 0);
  } else if (sheet === "nap" || sheet === "sleep") {
    const up = sheet === "nap" ? "rise" : "wake";
    walk(up, 3, length(up) - 1);
  } else if (sheet === "alert") {
    walk(sheet, frame, closest(frame, [8, 23]));
  } else if (sheet === "done" || sheet === "rise" || sheet === "wake") {
    // Finish the flight, or relax the knees if interrupted before takeoff.
    walk(sheet, frame, sheet === "done" && frame < 7 ? 0 : length(sheet) - 1);
  } else if (sheet === "happyHop") {
    // The first landing feeds straight into the second crouch. Join its
    // matching final landing to let the paws settle without a second jump.
    if (frame < 12) walk(sheet, frame, 0);
    else if (frame < 38) {
      if (frame < 29) walk(sheet, frame, 29);
      walk(sheet, frame === 37 ? 57 : 54, 63);
    } else walk(sheet, frame, 63);
  } else {
    const end = closest(frame, centres[sheet] ?? [0, length(sheet) - 1]);
    walk(sheet, frame, end, sheet === "thinking" ? 7 : 12);
    if (sheet === "working") walk("openBook", 15, 0);
  }

  if (target === "nap") walk("settle", 0, 23, Infinity, 2);
  if (target === "sleep") walk("drowse", 0, 15, Infinity, 2);
  if (target === "working") walk("openBook", 0, 15);
  if (target === "alert") walk("perk", 0, 7);
  const skipWake = target === "rise" || target === "wake";
  return { poses, offset: skipWake ? (length(target) - 1) / 16 : 0 };
}
