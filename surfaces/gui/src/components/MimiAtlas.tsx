import { useEffect, useRef, useState } from "react";
import { SIZE } from "../mimiSheets";

type Clock = {
  duration: number;
  loading: boolean;
  still: boolean;
  onDone: () => void;
  loop?: boolean;
  loopStart?: number;
  fps?: number;
};

/** The pet and any visitor share visible playback time. Mount per scene or
 * phase so an interrupted animation cannot finish its successor. */
export function useMimiClock({ duration, loading, still, onDone, loop = false, loopStart = 0, fps }: Clock) {
  const [time, setTime] = useState(0);
  const done = useRef(onDone);
  const playhead = useRef({ elapsed: 0, finished: false });
  useEffect(() => { done.current = onDone; }, [onDone]);

  useEffect(() => {
    const clock = playhead.current;
    if (loading || (still && loop) || clock.finished) return;
    let raf = 0;
    let timer: number | undefined;
    let cancelled = false;
    let previous: number | null = null;
    const finish = () => {
      if (cancelled || clock.finished) return;
      clock.finished = true;
      done.current();
    };
    const tick = (stamp: number) => {
      if (cancelled || clock.finished || document.hidden) return;
      if (previous !== null) clock.elapsed += (stamp - previous) / 1000;
      previous = stamp;
      // Only the sustained posture repeats, never its entrance.
      if (loop && clock.elapsed >= duration) {
        clock.elapsed = loopStart + (clock.elapsed - duration) % (duration - loopStart);
      }
      const t = Math.min(clock.elapsed, duration);
      // Keep the main 16/24 fps cues aligned even for a fractional lead-in.
      setTime(fps && t >= loopStart ? loopStart + Math.floor((t - loopStart) * fps) / fps : t);
      if (clock.elapsed >= duration) {
        finish();
      } else {
        raf = requestAnimationFrame(tick);
      }
    };
    const pause = () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
      if (still && previous !== null) clock.elapsed += (performance.now() - previous) / 1000;
      previous = null;
    };
    const visibility = () => {
      pause();
      if (document.hidden || clock.finished) return;
      if (still) {
        // A still celebration keeps its remaining deadline, even when the
        // motion preference changes halfway through the jump.
        previous = performance.now();
        timer = window.setTimeout(finish, Math.max(0, duration - clock.elapsed) * 1000);
      } else {
        raf = requestAnimationFrame(tick);
      }
    };
    visibility();
    document.addEventListener("visibilitychange", visibility);
    return () => {
      cancelled = true;
      pause();
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [loading, still, duration, fps, loop, loopStart]);

  return still ? 0 : time;
}

type Atlas = {
  src: string;
  size?: number;
  columns: number;
  rows: number;
  frame: number;
  opacity: number;
  onLoad: () => void;
  onError: () => void;
};

export function MimiAtlas({ src, size = SIZE, columns, rows, frame, opacity, onLoad, onError }: Atlas) {
  return (
    <img
      src={src} alt="" aria-hidden="true" draggable={false}
      onLoad={({ currentTarget: image }) => {
        // WebKit can report load before a WebP sheet is ready to paint.
        if (!image.decode) return onLoad();
        image.decode().then(onLoad, () => {
          // Chromium can reject a loaded sheet when the whole gallery
          // decodes at once. Retry it once while the same tile is mounted.
          if (!image.isConnected || image.getAttribute("src") !== src) return;
          if (!image.complete || !image.naturalWidth) return onError();
          image.decode().then(onLoad, onError);
        });
      }}
      onError={onError}
      style={{
        position: "absolute", top: 0, left: 0, pointerEvents: "none", maxWidth: "none",
        width: `${columns * 100}%`, height: `${rows * 100}%`, opacity,
        transform: `translate(${-(frame % columns) * size}px, ${-Math.floor(frame / columns) * size}px)`,
      }}
    />
  );
}
