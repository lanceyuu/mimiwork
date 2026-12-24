/** The bridge: an app's `Mimi.ask` becomes one sidecar call, answered back into the
 *  frame; anything malformed or from elsewhere is ignored; the frame is never
 *  same-origin. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";

afterEach(cleanup);

const askApp = vi.fn(async () => ({ ok: true, text: "Bonjour" }));
const setAppState = vi.fn(async () => ({ ok: true }));
vi.mock("../api", () => ({
  askApp: (...a: unknown[]) => askApp(...(a as [])),
  getAppState: async () => ({ tone: "warm" }),
  setAppState: (...a: unknown[]) => setAppState(...(a as [])),
  saveAppFile: (...a: unknown[]) => saveAppFile(...(a as [])),
}));
const saveAppFile = vi.fn(async () => ({ ok: true, path: "/Users/me/Downloads/meeting.ics" }));

const openExternal = vi.fn();
vi.mock("../tauri", () => ({ openExternal: (...a: unknown[]) => openExternal(...(a as [])) }));

import { AppFrame, frameDocument } from "./AppFrame";

const APP = { id: "app-0000aaaa", title: "Translator" };

function post(win: Window, data: unknown, source: Window | null = win) {
  window.dispatchEvent(new MessageEvent("message", { data, source: source as any }));
}

describe("AppFrame", () => {
  it("sandboxes the app — never same-origin, and no plain-http fetch to reach the sidecar", () => {
    render(<AppFrame app={APP} onFix={vi.fn()} html="<html><head></head><body>hi</body></html>" />);
    const frame = screen.getByTestId("app-frame") as HTMLIFrameElement;
    expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
    const doc = frameDocument(APP, "<html><head></head><body>hi</body></html>");
    expect(doc).toContain("Content-Security-Policy");
    expect(doc).toContain("connect-src https: wss:;");
    expect(doc).toContain("media-src data: blob: https: http:;");
    expect(doc).toContain('"id":"app-0000aaaa"');
    // The bridge lands inside <head> when there is one, at the top otherwise.
    expect(doc.indexOf("<head>")).toBeLessThan(doc.indexOf("window.Mimi"));
    expect(frameDocument(APP, "<p>bare</p>").startsWith("<meta")).toBe(true);
  });

  it("runs an app's own scripts so that every engine can say what failed, and on which line", () => {
    const html = "<html><head></head>\n<body>\n<script>\nstart('50% \u{1F375}');\n</script>\n<script type=\"module\">x</script></body></html>";
    const doc = frameDocument(APP, html);
    const code = decodeURIComponent(/src="data:text\/javascript;charset=utf-8,([^"]*)"/.exec(doc)![1]);
    expect(code).toBe("\n\n\nstart('50% \u{1F375}');\n"); // line 4 there, as in the file
    expect(doc).toContain('<script type="module">x</script>'); // anything unusual stays as written
    const half = "<script>a = '\ud83c'</script>";
    expect(frameDocument(APP, half)).toContain(half);
  });

  it("answers an ask from the frame with the model's text", async () => {
    render(<AppFrame app={APP} onFix={vi.fn()} html="<html><head></head><body>hi</body></html>" />);
    const frame = screen.getByTestId("app-frame") as HTMLIFrameElement;
    const win = frame.contentWindow!;
    const reply = vi.spyOn(win, "postMessage");
    post(win, { mimi: 1, id: 7, kind: "ask", payload: { prompt: "hello", system: "" } });
    await waitFor(() => expect(reply).toHaveBeenCalled());
    expect(askApp).toHaveBeenCalledWith("app-0000aaaa", "hello", "");
    expect(reply.mock.calls[0][0]).toEqual({ mimi: 1, id: 7, result: "Bonjour" });
  });

  it("ignores messages that are not from its own frame, or not the bridge's shape", async () => {
    render(<AppFrame app={APP} onFix={vi.fn()} html="<html><head></head><body>hi</body></html>" />);
    const frame = screen.getByTestId("app-frame") as HTMLIFrameElement;
    const win = frame.contentWindow!;
    const reply = vi.spyOn(win, "postMessage");
    askApp.mockClear();
    post(win, { mimi: 1, id: 1, kind: "ask", payload: { prompt: "x" } }, window);
    post(win, { mimi: 1, id: 2, kind: "delete-everything", payload: {} });
    post(win, "nonsense");
    await new Promise((r) => setTimeout(r, 20));
    expect(askApp).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
  });

  it("state must be an object; a list is refused before it reaches the sidecar", async () => {
    render(<AppFrame app={APP} onFix={vi.fn()} html="<html><head></head><body>hi</body></html>" />);
    const win = (screen.getByTestId("app-frame") as HTMLIFrameElement).contentWindow!;
    const reply = vi.spyOn(win, "postMessage");
    post(win, { mimi: 1, id: 3, kind: "state.set", payload: { value: [1, 2] } });
    await waitFor(() => expect(reply).toHaveBeenCalled());
    expect(reply.mock.calls[0][0]).toMatchObject({ id: 3, error: "state must be an object" });
    expect(setAppState).not.toHaveBeenCalled();
    post(win, { mimi: 1, id: 4, kind: "state.get", payload: {} });
    await waitFor(() => expect(reply).toHaveBeenCalledTimes(2));
    expect(reply.mock.calls[1][0]).toEqual({ mimi: 1, id: 4, result: { tone: "warm" } });
  });
});


describe("AppFrame — the creator's log and suggestion chips", () => {
  it("reports every ask the app makes, with timing and the reply", async () => {
    const onAsk = vi.fn();
    render(<AppFrame app={APP} onFix={vi.fn()} html="<html><head></head><body>hi</body></html>" onAsk={onAsk} />);
    const win = (screen.getByTestId("app-frame") as HTMLIFrameElement).contentWindow!;
    post(win, { mimi: 1, id: 9, kind: "ask", payload: { prompt: "hello", system: "be brief" } });
    await waitFor(() => expect(onAsk).toHaveBeenCalled());
    const entry = onAsk.mock.calls[0][0];
    expect(entry).toMatchObject({ prompt: "hello", system: "be brief", reply: "Bonjour" });
    expect(typeof entry.ms).toBe("number");
  });

  it("delivers a clicked suggestion into the page", () => {
    const { rerender } = render(<AppFrame app={APP} onFix={vi.fn()} html="<html><head></head><body>hi</body></html>" suggestion={null} />);
    const win = (screen.getByTestId("app-frame") as HTMLIFrameElement).contentWindow!;
    const into = vi.spyOn(win, "postMessage");
    rerender(<AppFrame app={APP} onFix={vi.fn()} html="<html><head></head><body>hi</body></html>" suggestion={{ text: "Into French", nonce: 1 }} />);
    expect(into).toHaveBeenCalledWith({ mimi: 1, kind: "suggestion", text: "Into French" }, "*");
    // The bridge inside the page knows the shape and offers Mimi.onSuggestion.
    expect(frameDocument(APP, "<html><head></head></html>")).toContain("onSuggestion");
  });
});

describe("AppFrame — saving a file", () => {
  it("hands the file to the sidecar and answers with where it landed", async () => {
    render(<AppFrame app={APP} onFix={vi.fn()} html="<html><head></head><body>hi</body></html>" />);
    const win = (screen.getByTestId("app-frame") as HTMLIFrameElement).contentWindow!;
    const reply = vi.spyOn(win, "postMessage");
    post(win, { mimi: 1, id: 11, kind: "file.save", payload: { name: "meeting.ics", text: "BEGIN:VCALENDAR" } });
    await waitFor(() => expect(reply).toHaveBeenCalled());
    expect(saveAppFile).toHaveBeenCalledWith("app-0000aaaa", "meeting.ics", "BEGIN:VCALENDAR");
    expect(reply.mock.calls[0][0]).toEqual({ mimi: 1, id: 11, result: "/Users/me/Downloads/meeting.ics" });
    expect(frameDocument(APP, "<html><head></head></html>")).toContain("saveFile");
  });
});

describe("AppFrame — opening a link", () => {
  it("opens http(s) links in the browser and refuses every other scheme", async () => {
    render(<AppFrame app={APP} onFix={vi.fn()} html="<html><head></head><body>hi</body></html>" />);
    const win = (screen.getByTestId("app-frame") as HTMLIFrameElement).contentWindow!;
    const reply = vi.spyOn(win, "postMessage");
    post(win, { mimi: 1, id: 21, kind: "link.open", payload: { url: "https://calendar.google.com/render?action=TEMPLATE" } });
    await waitFor(() => expect(reply).toHaveBeenCalledTimes(1));
    expect(openExternal).toHaveBeenCalledWith("https://calendar.google.com/render?action=TEMPLATE");
    post(win, { mimi: 1, id: 22, kind: "link.open", payload: { url: "file:///etc/passwd" } });
    await waitFor(() => expect(reply).toHaveBeenCalledTimes(2));
    expect(reply.mock.calls[1][0]).toMatchObject({ id: 22, error: "only http(s) links can be opened" });
    expect(openExternal).toHaveBeenCalledTimes(1);
  });
});
