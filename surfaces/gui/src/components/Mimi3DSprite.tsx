import { useState } from "react";
import type { CompanionPhase } from "../companionStyle";
import { SIZE } from "../mimiSheets";
import { useReducedMotion } from "../useReducedMotion";
import alert from "../assets/mimi-3d/alert.webp";
import idle from "../assets/mimi-3d/idle.webp";
import nap from "../assets/mimi-3d/nap.webp";
import preview from "../assets/mimi-3d/preview.png";
import wake from "../assets/mimi-3d/wake.webp";
import working from "../assets/mimi-3d/working.webp";
import { MimiAtlas, useMimiClock } from "./MimiAtlas";

const COLUMNS = 8;
const FPS = 16;
const MOTIONS: Record<CompanionPhase, { src: string; frames: number }> = {
  idle: { src: idle, frames: 64 },
  sleep: { src: working, frames: 48 },
  alert: { src: alert, frames: 32 },
  nap: { src: nap, frames: 48 },
  wake: { src: wake, frames: 32 },
};

type Props = { phase: CompanionPhase; onDone: () => void };

export function Mimi3DSprite({ phase, onDone }: Props) {
  return <Motion key={phase} phase={phase} onDone={onDone} />;
}

function Motion({ phase, onDone }: Props) {
  const { src, frames } = MOTIONS[phase];
  const [status, setStatus] = useState<"loading" | "ready" | "missing">("loading");
  const reduced = useReducedMotion();
  const time = useMimiClock({
    duration: frames / FPS,
    fps: FPS,
    loop: phase !== "wake",
    loading: !reduced && status === "loading",
    still: reduced || status === "missing",
    onDone,
  });
  const frame = Math.min(frames - 1, Math.floor(time * FPS));

  return (
    <div
      data-testid="companion-sprite"
      data-phase={phase}
      data-style="3d"
      data-frame={frame}
      style={{
        position: "relative", width: SIZE, height: SIZE, overflow: "hidden",
        backgroundImage: status === "ready" ? undefined : `url("${preview}")`,
        backgroundPosition: "center", backgroundSize: "contain", backgroundRepeat: "no-repeat",
        filter: "drop-shadow(0 3px 6px rgba(0,0,0,0.18))",
      }}
    >
      {status !== "missing" && (
        <MimiAtlas
          src={src} columns={COLUMNS} rows={frames / COLUMNS} frame={frame}
          opacity={status === "ready" ? 1 : 0}
          onLoad={() => setStatus("ready")}
          onError={() => setStatus("missing")}
        />
      )}
    </div>
  );
}
