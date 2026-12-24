import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./App";
import { MimiCompanion } from "./components/MimiCompanion";
import { MimiGallery } from "./components/MimiGallery";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { applyLook, initTextSizeKeys, initTheme } from "./theme";
import { platformOS } from "./tauri";
import { installDomTranslations } from "./i18n";
import "./tailwind.css";
import "./styles.css";

initTheme();
// Platform hook for CSS (html[data-platform="windows"] scrollbar styling etc.).
document.documentElement.dataset.platform = platformOS();

// A file dropped OUTSIDE a drop target (the composer) must never navigate the webview to the
// file itself — the browser/WKWebView default. Drop targets stopPropagation-free preventDefault
// in their own handlers; these guards only catch the misses. (The desktop shell disables Tauri's
// native drag-drop interception so HTML5 drag events reach the DOM at all — see lib.rs.)
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => e.preventDefault());

// The desktop shell's floating companion window loads the same bundle with a
// flag injected before the SPA — it renders only the Mimi pet, never the app.
// (#companion lets the browser dev build preview the pet without the shell.)
const companionMode =
  Boolean((globalThis as any).__MIMI_COMPANION__) || window.location.hash === "#companion";
// #companion-gallery: every pet animation looping side by side (browser dev build only).
const galleryMode = window.location.hash === "#companion-gallery";
// The companion is a fixed-size pet window: a larger text size would crop it.
if (!companionMode && !galleryMode) {
  applyLook();
  initTextSizeKeys();
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>{galleryMode ? <MimiGallery /> : companionMode ? <MimiCompanion /> : <App />}</ErrorBoundary>
  </React.StrictMode>,
);

// The whole page: search, confirmations and other dialogs are drawn beside the app's own root.
installDomTranslations(document.body);
