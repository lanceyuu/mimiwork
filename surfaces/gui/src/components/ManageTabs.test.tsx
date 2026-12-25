// Models tab: a failed settings request is named and retriable — never an endless
// "Loading…" (Windows field report 2026-09-07: /v1/settings answered 500 and the page
// sat on the spinner text for good).
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ConnectorTools, ConnectSetup, McpTab, ModelsTab } from "./ManageTabs";
import type { Connector } from "../api";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("MCP browser connections", () => {
  it("offers Connect for a configured OAuth server with saved credentials", async () => {
    const requests: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      requests.push(String(url));
      return { ok: true, json: async () => String(url).endsWith("/connect") ? { ok: true, started: true } : {
        servers: [{ name: "notion", auth: "oauth", status: "configured", enabled: true,
          transport: "http", requires_approval: true, tool_count: null, config: {} }],
      } } as Response;
    }));
    render(<McpTab />);
    const connect = await screen.findByTestId("mcp-signin-notion");
    expect(connect.textContent).toBe("Connect");
    fireEvent.click(connect);
    await waitFor(() => expect(requests.some((url) => url.endsWith("/v1/mcp/notion/connect"))).toBe(true));
    expect(screen.getByText(/tools load with your next message/)).toBeTruthy();
  });

  it("says when a server asks: before changes for a known service, else before every tool", async () => {
    const row = { status: "configured", enabled: true, transport: "http", requires_approval: true, tool_count: null, config: {} };
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({
      servers: [{ ...row, name: "notion", asks_before_changes: true }, { ...row, name: "own", asks_before_changes: false }],
    }) }) as Response));
    render(<McpTab />);
    const line = async (name: string) => (await screen.findByText(name)).nextElementSibling?.textContent;
    expect(await line("notion")).toBe("http, configured, asks before changes");
    expect(await line("own")).toBe("http, configured, asks");
  });

  it("marks only the tools that change something as asking first", () => {
    const tools = [{ name: "search", kind: "read" }, { name: "update", kind: "write" }];
    render(<ConnectorTools c={{ name: "notion", tools } as unknown as Connector} onChanged={() => {}} />);
    expect(screen.getByText("search · read")).toBeTruthy();
    expect(screen.getByText("update · write · asks first")).toBeTruthy();
  });
});

describe("connecting with a form", () => {
  const email = {
    name: "email", title: "Email (IMAP)",
    instructions: ["Gmail: create an app password at myaccount.google.com/apppasswords.", "Sign in as you@gmail.com. Node.js is not needed."],
    fields: [
      { key: "address", label: "Email address", required: true, secret: false, placeholder: "you@gmail.com" },
      { key: "imap_host", label: "IMAP host (advanced)", required: false, secret: false, placeholder: "imap.example.com" },
    ],
  } as unknown as Connector;

  it("connects on Enter, and opens the folded settings when the answer is about them", async () => {
    const sent: unknown[] = [];
    const answers = [
      { ok: false, error: "mail.uni.example did not accept this address and password." },
      { ok: false, error: "Mimi does not know the mail servers for uni.example. Fill in the IMAP and SMTP hosts under Advanced settings." },
      { ok: true },
    ];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)).fields);
      return { ok: true, json: async () => answers.shift() } as Response;
    }));
    const connected = vi.fn();
    const { container } = render(<ConnectSetup c={email} onConnected={connected} />);
    const folded = container.querySelector("details")!;
    expect(folded.open).toBe(false);
    fireEvent.change(screen.getByLabelText("Email address"), { target: { value: "nora@uni.example" } });
    fireEvent.submit(container.querySelector("form")!);
    expect((await screen.findByRole("alert")).textContent).toContain("did not accept");
    expect(folded.open).toBe(false);
    fireEvent.submit(container.querySelector("form")!);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("does not know the mail servers"));
    expect(folded.open).toBe(true);
    // The fold says "advanced" already, so its fields do not.
    fireEvent.change(screen.getByLabelText("IMAP host"), { target: { value: "mail.uni.example" } });
    fireEvent.submit(container.querySelector("form")!);
    await waitFor(() => expect(connected).toHaveBeenCalled());
    expect(sent[sent.length - 1]).toEqual({ address: "nora@uni.example", imap_host: "mail.uni.example" });
  });

  it("opens the address a step names, and takes nothing else for one", () => {
    const open = vi.fn();
    vi.stubGlobal("open", open);
    render(<ConnectSetup c={email} onConnected={vi.fn()} />);
    const links = screen.getAllByRole("link");
    expect(links.map((link) => link.textContent)).toEqual(["myaccount.google.com/apppasswords"]);
    fireEvent.click(links[0]);
    expect(open.mock.calls[0][0]).toBe("https://myaccount.google.com/apppasswords");
  });
});

describe("ModelsTab load failure", () => {
  it("shows the server's answer and a Retry that asks again", async () => {
    let settingsCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("/v1/settings")) {
          settingsCalls += 1;
          return { ok: false, status: 500, text: async () => "Internal Server Error", json: async () => ({}) } as Response;
        }
        return { ok: true, status: 200, json: async () => [] } as Response;
      }),
    );
    render(<ModelsTab />);
    const err = await screen.findByTestId("models-load-error");
    expect(err.textContent).toContain("HTTP 500 Internal Server Error");
    fireEvent.click(screen.getByText("Retry"));
    await waitFor(() => expect(settingsCalls).toBe(2));
  });
});

describe("ModelsTab provider refresh", () => {
  const provider = {
    name: "ollama", title: "Ollama", fields: [], values: {}, needs_key: false,
    configured: true, model_refresh: true, suggested_models: ["first:8b"],
  };
  const settings = { model: "ollama:default", models: ["ollama:default", "ollama:personal"] };
  async function visit(refresh: () => Promise<unknown>) {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const path = new URL(url).pathname;
      const value = path === "/v1/providers" ? [provider]
        : path === "/v1/settings" ? settings
        : path === "/v1/providers/ollama/models/refresh" ? await refresh()
        : {};
      return { ok: true, json: async () => value } as Response;
    }));
    render(<ModelsTab />);
    fireEvent.click(await screen.findByTestId("set-provider-ollama"));
    fireEvent.click(screen.getByTestId("refresh-provider-models"));
  }

  it("keeps checked and custom models even when a provider returns an empty catalogue", async () => {
    await visit(async () => ({ ok: true, models: [] }));
    expect(await screen.findByText("This provider returned no models.")).toBeTruthy();
    expect(screen.queryByTitle("ollama:first:8b")).toBeNull();
    expect((screen.getByLabelText("default") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText("personal") as HTMLInputElement).checked).toBe(true);
  });

  it("keeps the previous choices on network failure, including unsaved input", async () => {
    await visit(async () => { throw new Error("untrusted network details"); });
    const draft = screen.getByPlaceholderText("Add another model…") as HTMLInputElement;
    fireEvent.change(draft, { target: { value: "my-custom-model" } });
    expect((await screen.findByRole("alert")).textContent).toBe("Could not refresh models. Keeping the previous list.");
    expect(screen.getByTitle("ollama:first:8b")).toBeTruthy();
    expect(draft.value).toBe("my-custom-model");
  });

  it("keeps one refresh in progress while moving between the gallery and the provider", async () => {
    let finish!: (models: unknown) => void;
    const refresh = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    await visit(refresh);
    fireEvent.click(screen.getByTestId("set-back"));
    fireEvent.click(screen.getByTestId("set-provider-ollama"));
    const button = screen.getByTestId("refresh-provider-models") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(refresh).toHaveBeenCalledTimes(1);
    finish({ ok: true, models: ["new:8b", "new:8b"] });
    expect(await screen.findByText("Found one model.")).toBeTruthy();
    expect(screen.getByTitle("ollama:new:8b")).toBeTruthy();
    expect(button.disabled).toBe(false);
  });
});

// The QualiTaTi card is the app's only sign-in form, so it must survive a dead sidecar:
// hiding it behind the settings fetch left a signed-out user with no way to sign in at
// all (user report 2026-10-16 - "I don't see anywhere to log in").
describe("ModelsTab with the sidecar unreachable", () => {
  it("still shows the QualiTaTi sign-in form", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }));
    render(<ModelsTab />);
    expect(await screen.findByTestId("qualitati-card")).toBeTruthy();
    expect(await screen.findByTestId("qualitati-username")).toBeTruthy();
    expect(screen.getByTestId("qualitati-password")).toBeTruthy();
  });
});
