import { useEffect, useRef, useState } from "react";
import atlas from "../assets/mimi-teal/spritesheet.webp";
import { useReducedMotion } from "../useReducedMotion";

type Phase = "idle" | "sleep" | "wake" | "alert" | "nap";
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
const quiet = [...blink, ...blink, ...blink, ...blink];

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
  idle: [...quiet, ...follow, ...quiet, ...listen, ...quiet, ...scamper],
  // "sleep" is the companion's historical name for a task in progress.
  sleep: strip(7, [120, 120, 120, 120, 120, 220]),
  nap: [pose(5, 3, 1650, 0, 166), pose(5, 4, 2050, 0, 163)],
  wake: strip(4, [140, 140, 140, 140, 280]),
  alert: strip(6, [150, 150, 150, 150, 150, 260]),
};

type Props = { phase: Phase; onDone: () => void };

export function TealMimiSprite({ phase, onDone }: Props) {
  const reduced = useReducedMotion();
  // Completion still has a deadline in still mode. A preference change during
  // the jump must neither restart that deadline nor report completion twice.
  const playing = !reduced || phase === "wake";
  return <Playback key={phase + playing} phase={phase} onDone={onDone} reduced={reduced} playing={playing} />;
}

function Playback({ phase, onDone, reduced, playing }: Props & { reduced: boolean; playing: boolean }) {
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

  const { row, column, x, y } = animation[reduced ? 0 : index];
  return (
    <div
      data-testid="companion-sprite"
      data-phase={phase}
      data-style="teal"
      data-row={row}
      data-frame={column}
      style={{ width: HEIGHT, height: HEIGHT, display: "flex", justifyContent: "center", overflowY: "clip" }}
    >
      <div style={{
        width: WIDTH,
        height: HEIGHT,
        transform: `translate(${x}px, ${y}px)`,
        backgroundImage: `url(${atlas})`,
        backgroundRepeat: "no-repeat",
        backgroundSize: `${WIDTH * 8}px ${HEIGHT * 11}px`,
        backgroundPosition: `${-column * WIDTH}px ${-row * HEIGHT}px`,
      }} />
    </div>
  );
}
