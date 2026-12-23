import { useSyncExternalStore } from "react";

export type CompanionStyle = "classic" | "teal" | "3d";
// "sleep" is the original name for busy. "nap" means a period of inactivity.
export type CompanionPhase = "sleep" | "wake" | "idle" | "alert" | "nap";
// Start everyone on 3D once, then keep any style chosen after the switch.
export const COMPANION_STYLE_KEY = "mimiwork-companion-style-v2";
const CHANGED = "mimiwork:companion-style";
const DEFAULT_STYLE: CompanionStyle = "3d";
let unsavedStyle: CompanionStyle | undefined;

export function getCompanionStyle(): CompanionStyle {
  if (unsavedStyle) return unsavedStyle;
  try {
    const saved = localStorage.getItem(COMPANION_STYLE_KEY);
    return saved === "classic" || saved === "teal" || saved === "3d" ? saved : DEFAULT_STYLE;
  } catch {
    return DEFAULT_STYLE;
  }
}

export function setCompanionStyle(style: CompanionStyle) {
  try {
    localStorage.setItem(COMPANION_STYLE_KEY, style);
    unsavedStyle = undefined;
  } catch {
    // The device may allow reads but block writes.
    unsavedStyle = style;
  }
  window.dispatchEvent(new Event(CHANGED));
}

function subscribe(notify: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key === COMPANION_STYLE_KEY || event.key === null) {
      unsavedStyle = undefined;
      notify();
    }
  };
  // Settings and the floating pet share an origin but live in separate webviews.
  window.addEventListener("storage", storage);
  window.addEventListener(CHANGED, notify);
  return () => {
    window.removeEventListener("storage", storage);
    window.removeEventListener(CHANGED, notify);
  };
}

export function useCompanionStyle(): [CompanionStyle, typeof setCompanionStyle] {
  return [useSyncExternalStore(subscribe, getCompanionStyle), setCompanionStyle];
}
