/** The Apps section: build from a sentence, open one, ask Mimi to change it. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

afterEach(cleanup);

const APP = {
  id: "app-0000aaaa", title: "Translator", icon: "🌐", description: "Translates.", model: null,
  builder_session: "sess-9", asks: 3, created_at: 1, updated_at: 1,
  intro: "Paste the text to start.", suggestions: ["Into French", "Into Chinese"], has_previous: false,
};
vi.mock("../api", () => ({
  getApps: async () => [APP],
  getApp: async () => ({ ok: true, app: APP, html: "<html><head></head><body>hi</body></html>" }),
  listAppStarters: async () => [],
  getSettings: async () => ({ models: ["a:b"], model: "a:b" }),
  importApp: vi.fn(),
  updateApp: vi.fn(),
  deleteApp: vi.fn(),
  exportApp: vi.fn(),
  revertApp: vi.fn(async () => ({ ok: true, app: { ...APP, has_previous: true }, html: "<p>old</p>" })),
  announceAppsChanged: vi.fn(),
  askApp: vi.fn(),
  getAppState: async () => ({}),
  setAppState: vi.fn(),
}));

import { AppsView } from "./AppsView";

describe("AppsView", () => {
  it("a sentence becomes a build request for Mimi", async () => {
    const onBuild = vi.fn();
    render(<AppsView onBuild={onBuild} />);
    fireEvent.change(await screen.findByTestId("apps-wish"), { target: { value: "a word counter" } });
    fireEvent.click(screen.getByTestId("apps-build-go"));
    expect(onBuild).toHaveBeenCalledWith("Build me an app: a word counter", {
      model: undefined, mode: "interactive", display: "Build me an app: a word counter",
    });
  });

  it("a chosen model is pinned on the app and drives the build conversation", async () => {
    const onBuild = vi.fn();
    render(<AppsView onBuild={onBuild} />);
    fireEvent.change(await screen.findByTestId("apps-wish"), { target: { value: "a word counter" } });
    fireEvent.change(screen.getByTestId("auto-model"), { target: { value: "a:b" } });
    fireEvent.change(screen.getByTestId("auto-mode"), { target: { value: "auto" } });
    fireEvent.click(screen.getByTestId("apps-build-go"));
    const [prompt, opts] = onBuild.mock.calls[0];
    expect(prompt).toContain('pass model="a:b"');
    expect(opts).toEqual({ model: "a:b", mode: "auto", display: "Build me an app: a word counter" });
  });

  it("an opened app explains itself, offers chips, keeps a log, and can undo only once there is a past", async () => {
    render(<AppsView onBuild={vi.fn()} />);
    fireEvent.click(await screen.findByTestId("app-card-app-0000aaaa"));
    await screen.findByTestId("app-frame");
    expect(screen.getByTestId("app-intro").textContent).toContain("Paste the text to start.");
    expect(screen.getAllByTestId("app-chip").map((c) => c.textContent)).toEqual(["Into French", "Into Chinese"]);
    expect(screen.getByTestId("ask-log").textContent).toContain("Model calls");
    expect(screen.queryByTestId("app-undo")).toBeNull(); // nothing to go back to yet
  });

  it("opening an app runs it, and a comment goes back to the session that built it", async () => {
    const onBuild = vi.fn();
    render(<AppsView onBuild={onBuild} />);
    fireEvent.click(await screen.findByTestId("app-card-app-0000aaaa"));
    await screen.findByTestId("app-frame");
    expect(screen.getByTestId("app-title").textContent).toBe("Translator");
    fireEvent.click(screen.getByTestId("app-improve"));
    fireEvent.change(screen.getByTestId("app-note-text"), { target: { value: "add a copy button" } });
    fireEvent.click(screen.getByTestId("app-note-submit"));
    await waitFor(() => expect(onBuild).toHaveBeenCalled());
    const [prompt, opts] = onBuild.mock.calls[0];
    expect(prompt).toContain("Change the app Translator (id app-0000aaaa): add a copy button");
    expect(prompt).toContain("<body>hi</body>"); // the current file rides along
    expect(opts).toEqual({ builderSession: "sess-9", display: "Change Translator: add a copy button" });
  });

  it("an app that breaks says so, and Mimi gets the error and the line it is on", async () => {
    const onBuild = vi.fn();
    render(<AppsView onBuild={onBuild} />);
    fireEvent.click(await screen.findByTestId("app-card-app-0000aaaa"));
    const frame = (await screen.findByTestId("app-frame")) as HTMLIFrameElement;
    const say = (data: object) => act(() => void window.dispatchEvent(
      new MessageEvent("message", { data: { mimi: 1, kind: "fault", ...data }, source: frame.contentWindow })));
    say({ text: "Mimi could not answer", line: 0, ok: true });
    expect(screen.getByTestId("app-fault").textContent).toContain("Mimi could not answer");
    expect(screen.queryByText("Ask Mimi to fix it")).toBeNull(); // the app itself is fine
    say({ text: "total is not defined", line: 1 });
    fireEvent.click(screen.getByText("Ask Mimi to fix it"));
    const [prompt, opts] = onBuild.mock.calls[0];
    expect(opts.display).toBe("Fix Translator: total is not defined");
    expect(prompt).toMatch(/error: total is not defined\nThe error is on this line: .*<body>hi<\/body>/);
  });

  it("imports the file another person exported, and refuses one that is no app", async () => {
    const { importApp } = await import("../api");
    vi.mocked(importApp).mockResolvedValueOnce({ ok: true, app: APP } as never);
    render(<AppsView onBuild={vi.fn()} />);
    const pick = (await screen.findByTestId("apps-import-file")) as HTMLInputElement;
    fireEvent.change(pick, { target: { files: [new File(["a,b"], "sales.csv", { type: "text/csv" })] } });
    expect((await screen.findByTestId("inline-notice")).textContent).toContain("sales.csv is not an app");
    fireEvent.change(pick, { target: { files: [new File(["<html></html>"], "Word count.mimiapp.html", { type: "text/html" })] } });
    await screen.findByTestId("app-frame");
    expect(importApp).toHaveBeenCalledWith({ title: "Word count", html: "<html></html>" });
  });
});

describe("AppsView notices", () => {
  it("reports an export in the page instead of a native alert", async () => {
    const { exportApp } = await import("../api");
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    vi.mocked(exportApp).mockResolvedValueOnce({ ok: true, path: "/Users/me/Translator.mimiapp.html" } as never);
    render(<AppsView onBuild={vi.fn()} />);
    fireEvent.click(await screen.findByTestId("app-card-app-0000aaaa"));
    fireEvent.click(await screen.findByText("Export"));
    expect((await screen.findByTestId("inline-notice")).textContent).toContain("Saved to /Users/me/Translator.mimiapp.html");
    vi.mocked(exportApp).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    fireEvent.click(screen.getByText("Export"));
    await waitFor(() =>
      expect(screen.getByTestId("inline-notice").textContent).toContain("could not be exported"),
    );
    expect(alert).not.toHaveBeenCalled();
    alert.mockRestore();
  });
});
