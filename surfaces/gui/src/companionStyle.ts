import { useSyncExternalStore } from "react";

export type CompanionStyle = "classic" | "teal" | "3d";
// "sleep" is the original name for busy. "nap" means a period of inactivity.
export type CompanionPhase = "sleep" | "wake" | "idle" | "alert" | "nap";
export const COMPANION_STYLE_KEY = "mimiwork-companion-style";
const CHANGED = "mimiwork:companion-style";
let sessionStyle: CompanionStyle = "classic";

export function getCompanionStyle(): CompanionStyle {
  try {
    const saved = localStorage.getItem(COMPANION_STYLE_KEY);
    return saved === "teal" || saved === "3d" ? saved : "classic";
  } catch {
    return sessionStyle;
  }
}

export function setCompanionStyle(style: CompanionStyle) {
  sessionStyle = style;
  try {
    localStorage.setItem(COMPANION_STYLE_KEY, style);
  } catch {
    // Keep the choice usable for this window if device storage is unavailable.
  }
  window.dispatchEvent(new Event(CHANGED));
}

function subscribe(notify: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key === COMPANION_STYLE_KEY || event.key === null) notify();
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
