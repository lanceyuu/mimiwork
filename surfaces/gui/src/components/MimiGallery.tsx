import { useState } from "react";
import type { CompanionPhase } from "../companionStyle";
import { SHEETS, SIZE, type Sheet } from "../mimiSheets";
import { Mimi3DSprite, PHASE_ACTION, THREE_D_ACTIONS, type ThreeDAction } from "./Mimi3DSprite";
import { MimiScene, SCENES, type SceneName } from "./MimiScenes";
import { MimiSheet } from "./MimiSheet";
import { TEAL_ACTIONS, TealMimiSprite, type TealAction } from "./TealMimiSprite";

const SCENE_LABELS: Record<SceneName, string> = {
  butterfly: "Butterfly visit", bubble: "Bubble pop", starlight: "Starlight", ball: "Play ball", paperPlane: "Paper airplane",
  bluebird: "Bluebird", mapleLeaf: "Maple leaf", duckling: "Duckling",
  bored: "Bored", angry: "Angry", sad: "Sad", dream: "Dreaming", delight: "Delighted", puzzled: "Puzzled",
};
const LABELS: Record<TealAction | ThreeDAction, string> = {
  ...SCENE_LABELS,
  idle: "idle", working: "working", alert: "needs attention", nap: "asleep", done: "finished",
  rise: "rising from a nap", sleep: "dozing", wake: "waking up", thinking: "thinking", tired: "tired",
  wink: "wink", happy: "happy", love: "love", tongue: "tongue", groom: "grooming", yawn: "yawn",
  sniff: "sniff", happyHop: "happy hop", scratch: "scratch",
  typing: "typing", notes: "taking notes", inspect: "looking closer", stretch: "stretching",
  wave: "waving", shakeOff: "ear shake", firefly: "firefly", breathe: "quiet pause",
  follow: "following", listen: "listening", scamper: "scampering",
};
const phases = Object.keys(PHASE_ACTION) as CompanionPhase[];

/** Every animation at once, looping — the browser dev build's `#companion-gallery`, so
 *  the owner can watch them without waiting for the idle rotation. */
export function MimiGallery() {
  const names = Object.keys(SHEETS) as Sheet[];
  return (
    <div style={{ padding: 24, fontFamily: "-apple-system, sans-serif", color: "#111", background: "#fafafa", minHeight: "100vh" }}>
      <h1 style={{ fontSize: 16, fontWeight: 600, margin: "0 0 16px" }}>Mimi's animations</h1>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 18 }}>
        {(Object.keys(SCENES) as SceneName[]).map((name) => (
          <GalleryTile key={name} label={SCENE_LABELS[name]}>
            {(replay) => <MimiScene name={name} onDone={replay} />}
          </GalleryTile>
        ))}
        {names.map((name) => (
          <GalleryTile key={name} label={`${name}, ${SHEETS[name].frames} frames`}>
            {(replay) => <MimiSheet name={name} onDone={replay} />}
          </GalleryTile>
        ))}
        {(Object.keys(THREE_D_ACTIONS) as ThreeDAction[]).map((action) => (
          <GalleryTile key={`3d-${action}`} label={`3D Mimi, ${LABELS[action]}`}>
            {(replay) => (
              <Mimi3DSprite action={action} phase={phases.find((p) => PHASE_ACTION[p] === action)} onDone={replay} />
            )}
          </GalleryTile>
        ))}
        {(Object.keys(TEAL_ACTIONS) as TealAction[]).map((action) => (
          <GalleryTile key={`teal-${action}`} label={`Teal Mimi, ${LABELS[action]}`}>
            {(replay) => <TealMimiSprite action={action} onDone={replay} />}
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
