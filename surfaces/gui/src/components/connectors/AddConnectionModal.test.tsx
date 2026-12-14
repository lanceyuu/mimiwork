import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Connector } from "../../api";
import { AddConnectionModal } from "./AddConnectionModal";
import { setLang } from "../../i18n";

afterEach(() => {
  cleanup();
  setLang("en");
  vi.unstubAllGlobals();
});

const notion = {
  name: "notion", title: "Notion", mcp: true, fields: [], instructions: [],
  logo: "notion", brand_color: "#1f2328", tools: [],
} as unknown as Connector;

const slack: Connector = {
  ...notion, name: "slack", title: "Slack", logo: "slack", mcp: false,
  browser_auth: true, browser_configured: true,
  fields: [{ key: "bot_token", label: "Bot token", secret: true, required: true, help: "", placeholder: "" }],
};

it("explains missing app setup and still allows manual Socket Mode", () => {
  render(<AddConnectionModal c={{ ...slack, browser_configured: false }} onChanged={vi.fn()} onClose={vi.fn()} />);
  expect(screen.getByRole("status").textContent).toContain("settings for Slack sign-in");
  expect(screen.queryByTestId("browser-sign-in")).toBeNull();
  fireEvent.click(screen.getByTestId("modal-pane-manual"));
  expect(screen.getByPlaceholderText(/Bot token/)).toBeTruthy();
  expect(screen.getByPlaceholderText(/App token/)).toBeTruthy();
});

it.each([["gmail", "Gmail"], ["google_drive", "Google Drive"]])(
  "explains missing Google sign-in settings for %s and keeps manual setup available",
  (name, title) => {
    const c = { ...slack, name, title, logo: name, browser_configured: false,
      fields: [{ ...slack.fields[0], key: "access_token", label: "OAuth access token" }] };
    render(<AddConnectionModal c={c} onChanged={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByRole("status").textContent).toContain("settings for Google sign-in");
    expect(screen.getByRole("status").textContent).toContain("Choose Manual");
    expect(screen.queryByTestId("browser-sign-in")).toBeNull();
    fireEvent.click(screen.getByTestId("modal-pane-manual"));
    expect(screen.getByText(/local Ollama/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Privacy policy" })).toBeTruthy();
    expect(screen.getByLabelText("OAuth access token").getAttribute("type")).toBe("password");
  },
);

it("describes Gmail access in the selected language without showing Drive or Slack permissions", () => {
  setLang("fr");
  const c = { ...slack, name: "gmail", title: "Gmail", logo: "gmail" };
  render(<AddConnectionModal c={c} onChanged={vi.fn()} onClose={vi.fn()} />);
  const modal = screen.getByRole("dialog", { name: "Connecter Gmail" });
  expect(modal.textContent).toContain("chaque enregistrement de brouillon");
  expect(modal.textContent).not.toMatch(/Drive|Slack/);
  expect(screen.getByTestId("browser-sign-in").textContent).toBe("Se connecter avec Google");
});

it.each([
  ["en", "local Ollama", "sign-in tokens", "Privacy policy"],
  ["zh", "本地 Ollama", "登录令牌", "隐私政策"],
  ["no", "lokal Ollama", "tilgangstokenene", "Personvernerklæring"],
  ["fr", "modèle Ollama local", "jetons d’accès", "Politique de confidentialité"],
] as const)("explains Google data sharing and retention before sign-in in %s", (lang, provider, tokens, policy) => {
  setLang(lang);
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const open = vi.fn();
  vi.stubGlobal("open", open);
  for (const [name, title] of [["google_drive", "Google Drive"], ["gmail", "Gmail"]]) {
    const c = { ...slack, name, title, logo: name };
    const { unmount } = render(<AddConnectionModal c={c} onChanged={vi.fn()} onClose={vi.fn()} />);
    const button = screen.getByTestId("browser-sign-in");
    const disclosure = document.getElementById(button.getAttribute("aria-describedby")!)!;
    expect(disclosure.textContent).toContain(provider);
    expect(disclosure.textContent).toContain("Ollama");
    expect(disclosure.textContent).toContain(tokens);
    expect(disclosure.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: policy }));
    expect(open).toHaveBeenCalledWith("https://qualitati.com/privacy-policy#mimiwork-google", "_blank", "noopener,noreferrer");
    expect(fetch).not.toHaveBeenCalled();
    unmount();
  }
});

it("cancels the correct Slack attempt even if the user switches panes before launch finishes", async () => {
  let finish!: (value: Response) => void;
  const pending = new Promise<Response>((resolve) => { finish = resolve; });
  const fetch = vi.fn().mockReturnValueOnce(pending).mockResolvedValue({ ok: true });
  vi.stubGlobal("fetch", fetch);
  const onChanged = vi.fn();
  render(<AddConnectionModal c={slack} onChanged={onChanged} onClose={vi.fn()} />);
  expect(screen.queryByText("Privacy policy")).toBeNull();
  fireEvent.click(screen.getByText("Sign in with Slack"));
  fireEvent.click(screen.getByTestId("modal-pane-manual"));
  finish({ ok: true, json: async () => ({ ok: true, flow_id: "abc" }) } as Response);
  await waitFor(() => expect(fetch).toHaveBeenLastCalledWith(
    expect.stringMatching(/\/slack\/browser-connect\/abc$/), expect.objectContaining({ method: "DELETE" }),
  ));
  expect(onChanged).not.toHaveBeenCalled();
});

it("keeps an existing browser connection when a Slack reconnect is denied", async () => {
  const onChanged = vi.fn();
  const onClose = vi.fn();
  const fetch = vi.fn(async (url: string) => ({
    ok: true,
    json: async () => url.endsWith("/browser-connect")
      ? { ok: true, flow_id: "retry" }
      : { ok: false, status: "failed", error: "Slack sign-in denied." },
  }));
  vi.stubGlobal("fetch", fetch);
  render(<AddConnectionModal c={{ ...slack, mode: "browser", connected: true }} onChanged={onChanged} onClose={onClose} />);
  expect(screen.queryByTestId("modal-pane-manual")).toBeNull();
  fireEvent.click(screen.getByText("Sign in with Slack"));
  expect((screen.getByTestId("browser-sign-in") as HTMLButtonElement).disabled).toBe(true);
  expect((await screen.findByRole("alert", {}, { timeout: 3000 })).textContent).toBe("Slack sign-in denied.");
  expect((screen.getByTestId("browser-sign-in") as HTMLButtonElement).disabled).toBe(false);
  expect(onChanged).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
});

it("shows a failed browser sign-in and enables another attempt", async () => {
  const onClose = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => ({
    ok: true,
    json: async () => String(url).endsWith("/mcp-connect") ? { ok: true, started: true } : {
      connectors: [{ ...notion, connected: true, mcp_status: "needs_auth", mcp_error: "Sign-in was cancelled." }],
    },
  } as Response)));
  render(<AddConnectionModal c={notion} onChanged={vi.fn()} onClose={onClose} />);
  fireEvent.click(screen.getByTestId("modal-mcp-one-click"));
  await waitFor(() => expect(screen.getByTestId("modal-mcp-one-click").textContent).toBe("Check your browser…"));
  await waitFor(() => expect(screen.getByText("Sign-in was cancelled.")).toBeTruthy(), { timeout: 3500 });
  expect((screen.getByTestId("modal-mcp-one-click") as HTMLButtonElement).disabled).toBe(false);
  expect(onClose).not.toHaveBeenCalled();
});
