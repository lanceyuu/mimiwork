import { existsSync } from "node:fs";
import { defineConfig, devices, webkit } from "@playwright/test";

// E2E harness for the GUI. Tests are hermetic: every /v1 request and the event WebSocket are mocked
// at the network layer (see e2e/fixtures.ts), so they run without the Python backend and never
// mutate real state — safe for CI and for asserting regressions in the interaction flows.
const PORT = 5199;

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? "line" : [["list"]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: "on-first-retry",
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    // The macOS app runs in WebKit, and the email reader rests on how the webview treats a
    // sandboxed frame: what it refuses to run or load, and whether a selection made inside
    // it can be read from outside and survives a press on a button. Chromium passing says
    // nothing about that, so the tests of Mail run in WebKit as well. Also exercise the
    // actual starter apps, agent editor, schedules, companion sprite decoding and delayed
    // chat responses against the macOS web engine. Layout and graph tests also catch
    // WebKit differences in native controls and scrolling at desktop zoom levels.
    ...(process.env.CI || existsSync(webkit.executablePath())
      ? [{
          name: "webkit",
          use: { ...devices["Desktop Safari"] },
          testMatch: /\/(page-layout|memory-graph|mail|mail-safety|mail-comments|agents|apps|app-templates|ask-upgrades|automations-(manage|quickstart|run-settings)|session-history-race|companion-style|question-page)\.spec\.ts$/,
        }]
      : []),
  ],
  webServer: {
    // Dev server on a dedicated port so it never collides with a running `npm run dev` (5173).
    command: `npm run dev -- --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
