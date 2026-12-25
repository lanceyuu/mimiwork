// The `_display` sidecar on a persisted tool message (privacy-filter hidden
// counts) must surface on the replayed tool item — and only there; the
// agent-visible content string carries no trace.
import { describe, expect, it } from "vitest";
import { finishTool, itemsFromMessages } from "./itemsFromMessages";

describe("itemsFromMessages _display sidecar", () => {
  it("attaches hidden counts to the matching tool item", () => {
    const items = itemsFromMessages([
      { role: "user", content: "check my mail" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "t1", function: { name: "gmail_search_messages", arguments: "{}" } },
          { id: "t2", function: { name: "gmail_get_message", arguments: "{}" } },
        ],
      },
      {
        role: "tool",
        tool_call_id: "t1",
        content: '{"ok": true, "data": {"messages": []}}',
        _display: { hidden_by_filters: 2, connector: "gmail" },
      },
      { role: "tool", tool_call_id: "t2", content: '{"ok": true}' },
    ] as any);

    const tools = items.filter((i: any) => i.kind === "tool") as any[];
    expect(tools).toHaveLength(2);
    expect(tools[0].hidden).toBe(2);
    expect(tools[1].hidden).toBeUndefined();
    expect(tools[0].preview).not.toContain("hidden"); // content stays clean
  });
});

describe("itemsFromMessages unfinished calls", () => {
  const call = { role: "assistant", content: "", tool_calls: [{ id: "t1", function: { name: "run_agent_system", arguments: "{}" } }] };
  const status = (...rest: unknown[]) =>
    (itemsFromMessages([{ role: "user", content: "go" }, call, ...rest] as any).find((i) => i.kind === "tool") as any).status;

  it("a last call with no result is under way; one the chat has moved on from is not", () => {
    expect(status()).toBe("…");
    expect(status({ role: "tool", tool_call_id: "t1", content: "{}" })).toBe("ok");
    expect(status({ role: "notice", kind: "interrupted", text: "This was not finished." })).toBe("ok");
  });
});

describe("itemsFromMessages timestamps", () => {
  it("carries the server ts through to user/assistant items; pre-stamp history gets none", () => {
    const items = itemsFromMessages([
      { role: "user", content: "hi", ts: 1752969720 },
      { role: "assistant", content: "hello", ts: 1752969724 },
      { role: "user", content: "old message" }, // saved before the server stamped ts
    ] as any);

    expect(items).toEqual([
      { kind: "user", text: "hi", ts: 1752969720 },
      { kind: "assistant", text: "hello", ts: 1752969724 },
      { kind: "user", text: "old message" },
    ]);
  });
});

describe("itemsFromMessages notices", () => {
  it("replays persisted error/interrupted markers; only errors are retriable", () => {
    const items = itemsFromMessages([
      { role: "user", content: "hi" },
      { role: "assistant", content: "partial ans" },
      { role: "notice", kind: "interrupted", ts: 1752969720 },
      { role: "user", content: "again" },
      { role: "notice", kind: "error", text: "model down", ts: 1752969724 },
    ] as any);

    expect(items).toEqual([
      { kind: "user", text: "hi" },
      { kind: "assistant", text: "partial ans" },
      { kind: "notice", tone: "warn", text: "Interrupted.", goOn: true },
      { kind: "user", text: "again" },
      { kind: "notice", tone: "warn", text: "Error: model down", retriable: true },
    ]);
  });
});

it("keeps an unresolved source warning with the answer after reopening the chat", () => {
  const text = "Mimi could not match the acceptance rate to a source.";
  expect(itemsFromMessages([{ role: "notice", kind: "source_warning", text }] as any)).toEqual([
    { kind: "notice", tone: "warn", text },
  ]);
});

describe("itemsFromMessages model switch", () => {
  it("replays the persisted model_switch marker as an info notice", () => {
    const items = itemsFromMessages([
      { role: "user", content: "hi" },
      { role: "notice", kind: "model_switch", text: "Model switched to Kimi K2.6 · Moonshot" },
    ] as any);
    expect(items[1]).toEqual({
      kind: "notice",
      tone: "info",
      text: "Model switched to Kimi K2.6 · Moonshot",
    });
  });
});

describe("itemsFromMessages compaction", () => {
  it("replays the persisted compacted marker as an info notice (the divider)", () => {
    const items = itemsFromMessages([
      { role: "user", content: "hi" },
      { role: "notice", kind: "compacted", text: "Context compacted — earlier turns were summarized" },
    ] as any);
    expect(items[1]).toEqual({
      kind: "notice",
      tone: "info",
      text: "Context compacted — earlier turns were summarized",
    });
  });
});

describe("itemsFromMessages reasoning", () => {
  it("attaches the reasoning sidecar to assistant items; thinking-only messages still render", () => {
    const items = itemsFromMessages([
      { role: "user", content: "hi" },
      { role: "assistant", content: "answer", reasoning: "let me think" },
      { role: "assistant", content: "", reasoning: "stopped mid-thought" },
    ] as any);
    expect(items[1]).toEqual({ kind: "assistant", text: "answer", reasoning: "let me think" });
    expect(items[2]).toEqual({ kind: "assistant", text: "", reasoning: "stopped mid-thought" });
  });
});

describe("itemsFromMessages chart review", () => {
  it("never shows the engine's chart hand-off as a message the user sent", () => {
    const items = itemsFromMessages([
      { role: "user", content: "plot revenue" },
      {
        role: "user",
        steering: "figures",
        content: [
          { type: "text", text: "The images from that step are attached." },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
        ],
      },
    ] as any);

    const users = items.filter((i: any) => i.kind === "user") as any[];
    expect(users).toHaveLength(1);
    expect(users[0].text).toBe("plot revenue");
  });
});

describe("itemsFromMessages engine prompts", () => {
  it("shows the missing-link prompt as a quiet notice, never as the user's own message", () => {
    const items = itemsFromMessages([
      { role: "user", content: "write the report" },
      { role: "assistant", content: "Done: [Report](artifact:report.md)" },
      { role: "user", content: "Your answer links to `report.md`, but no such file exists", steering: "missing_link" },
    ] as any);
    expect(items.filter((i) => i.kind === "user")).toHaveLength(1);
    expect(items[items.length - 1]).toEqual({
      kind: "notice", tone: "info", text: "Mimi is checking a link to a missing file.",
    });
  });

  it("does not show that Mimi was asked to do the step it had announced", () => {
    const items = itemsFromMessages([
      { role: "user", content: "write the summary" },
      { role: "assistant", content: "Creating the summary…" },
      { role: "user", content: "You announced a step but made no tool call", steering: "announced" },
      { role: "assistant", content: "Saved." },
    ] as any);
    expect(items.map((i: any) => i.text)).toEqual(["write the summary", "Creating the summary…", "Saved."]);
  });

  it("never shows the loop guard or fact check as something the user typed", () => {
    const items = itemsFromMessages([
      { role: "user", content: "which journals take registered reports?" },
      { role: "assistant", content: "JMR has since 2023." },
      { role: "user", content: "Your answer states specifics…", steering: "unsourced_facts" },
      { role: "user", content: "Your last few responses are near-duplicates…", steering: "repetition" },
    ] as any);
    expect(items.filter((i) => i.kind === "user")).toHaveLength(1);
    expect(items.slice(-2).map((i: any) => i.text)).toEqual([
      "Mimi is checking claims against the sources it read.",
      "Mimi seems to be looping — nudging it to change course.",
    ]);
  });
});

it("replays the Auto choice as information without a retry button", () => {
  const text = "Auto chose Mimi Hound for everyday work.";
  expect(itemsFromMessages([{ role: "notice", kind: "auto_model", text }])).toEqual([
    { kind: "notice", tone: "info", text },
  ]);
});

it("opens the right account from a saved usage line without offering a retry", () => {
  const text = "Auto used Wolf. 4 of 5 free tasks left today. 0 credits spent.";
  expect(itemsFromMessages([{ role: "notice", kind: "task_usage", site: "cn", text }])).toEqual([
    { kind: "notice", text, tone: "info", activitySite: "cn" },
  ]);
});

describe("finishTool", () => {
  // Mimi opens several pages in one step, and they finish in the order they were asked for.
  const step = (callId: string) => ({ kind: "tool" as const, id: callId, callId, name: "web_fetch", args: {}, status: "…" });

  it("puts each result on its own line", () => {
    const items = finishTool([step("a"), step("b"), step("c")], "web_fetch", { status: "ok", preview: "page a" }, "a") as any[];
    expect(items.map((i) => i.preview)).toEqual(["page a", undefined, undefined]);
    expect(items.map((i) => i.status)).toEqual(["ok", "…", "…"]);
  });

  it("still finds the line of a call without an id", () => {
    const items = finishTool([{ ...step("x"), callId: undefined }], "web_fetch", { status: "ok" }) as any[];
    expect(items[0].status).toBe("ok");
  });
});
