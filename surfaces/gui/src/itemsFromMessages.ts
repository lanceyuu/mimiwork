// Maps the raw transcript from GET /v1/sessions/{id}/messages into the GUI's `Item[]` model.
// Extracted from App.tsx so it can be unit-tested without standing up the whole app.
//
// A connector-delivered user message carries a structured `source` sidecar (§3.1); when present it
// becomes a `connector` item (rendered as ConnectorMessageCard) instead of a plain user bubble. This
// generalizes to any connector via the registry — no Slack special-casing here.

import type { ConversationMessage } from "./api";
import type { Attachment, Item } from "./types";

const STEERING_NOTICES: Record<string, string> = {
  wrap_up: "Almost out of steps — asked Mimi to wrap up.",
  missing_link: "Mimi is checking a link to a missing file.",
  failed_check: "Mimi called a file ready that still has gaps — asked it to fix or say so.",
  unsourced_facts: "Mimi is checking claims against the sources it read.",
  repetition: "Mimi seems to be looping — nudging it to change course.",
  checkpoint: "Asked Mimi whether the work is already done.",
  degenerate: "Mimi's reply broke down — asked it to redo the step.",
  tool_failures: "Mimi's last three tool calls failed — pointing it at the tools it has.",
};

export function itemsFromMessages(messages: ConversationMessage[]): Item[] {
  const items: Item[] = [];
  // Index tool results by tool_call_id so replayed tool rows can show their output
  // (the live view gets this from `tool_finished` events; on replay it's the `role:"tool"` msgs).
  const results: Record<string, string> = {};
  // `_display` sidecar on a tool message = user-facing metadata the agent never saw
  // (e.g. how many hits the privacy filters hid) — surfaces on the tool card.
  const hiddenCounts: Record<string, number> = {};
  for (const m of messages || []) {
    if (m.role === "tool" && m.tool_call_id) {
      results[m.tool_call_id] =
        typeof m.content === "string" ? m.content : JSON.stringify(m.content);
      const hidden = Number(m._display?.hidden_by_filters || 0);
      if (hidden > 0) hiddenCounts[m.tool_call_id] = hidden;
    }
  }
  // A call at the very end with no result is still under way, or waiting for an answer. The
  // live events that follow find its row by this status.
  const tail = [...(messages || [])].reverse().find((m) => m.role !== "tool");
  for (const m of messages || []) {
    if (m.role === "user") {
      // Connector message → structured card; the framed `content` stays for the model, but display
      // renders from the source sidecar.
      // Engine-injected steering (not the user's words): shown as the quiet line the
      // live view rendered, never as a user bubble — a reloaded chat once showed the
      // loop guard's nudge as if the owner had typed it.
      const notice = m.steering ? STEERING_NOTICES[m.steering] : undefined;
      if (notice) {
        items.push({ kind: "notice", tone: "info", text: notice });
        continue;
      }
      // Charts handed back to Mimi to check; the user already has them in the artifacts panel.
      // And the request to do a step it had only announced: the step itself follows.
      if (m.steering === "figures" || m.steering === "announced") continue;
      if (m.source?.connector) {
        items.push({ kind: "connector", source: m.source });
        continue;
      }
      const user = userItemFromContent(m.content);
      // Force-run (`/skill …`): `_display` holds the user's literal line; `content` carries
      // the model-facing framing. Render what the user typed — one truthful bubble.
      if (typeof m._display === "string" && m._display) user.text = m._display;
      // `ts` (unix seconds) is the server's canonical-message stamp; older sessions have none.
      if (typeof m.ts === "number") user.ts = m.ts;
      if (user.text || user.attachments?.length) items.push(user);
    } else if (m.role === "assistant") {
      if (m.content || m.reasoning)
        items.push({
          kind: "assistant",
          text: m.content || "",
          ...(typeof m.ts === "number" ? { ts: m.ts } : {}),
          ...(m.reasoning ? { reasoning: m.reasoning } : {}),
        });
      for (const tc of m.tool_calls || []) {
        let args: any = {};
        try {
          args = JSON.parse(tc.function?.arguments || "{}");
        } catch {
          args = {};
        }
        const preview = results[tc.id];
        const hidden = hiddenCounts[tc.id];
        items.push({
          kind: "tool",
          id: tc.id,
          name: tc.function?.name,
          args,
          status: m === tail && preview === undefined ? "…" : "ok",
          preview,
          ...(hidden ? { hidden } : {}),
        });
      }
    } else if (m.role === "notice") {
      if (m.kind === "task_usage") {
        items.push({ kind: "notice", tone: "info", text: m.text, activitySite: m.site === "cn" ? "cn" : "global" });
        continue;
      }
      // Persisted markers (engine `_append_notice`): error/interrupted/model-switch survive
      // reload exactly like the live view rendered them. An error notice is retriable —
      // the Transcript only offers the button when it's the transcript tail.
      items.push(
        m.kind === "interrupted"
          ? { kind: "notice", tone: "warn", text: m.text || "Interrupted.", goOn: true }
          : m.kind === "source_warning"
          ? { kind: "notice", tone: "warn", text: m.text }
          : m.kind === "model_switch" || m.kind === "auto_model"
            ? { kind: "notice", tone: "info", text: m.text || "Model switched" }
            : m.kind === "compacted"
              ? // The subtle "compacted here" divider (OPE-27) — the transcript itself is intact.
                { kind: "notice", tone: "info", text: m.text || "Context compacted" }
              : { kind: "notice", tone: "warn", text: "Error: " + (m.text || "unknown"), retriable: true },
      );
    }
    // system messages are omitted; tool-result messages are folded into the tool row above
  }
  return items;
}

type ToolItem = Extract<Item, { kind: "tool" }>;

// A step's result goes to the line of its own call: Mimi opens several pages at once, and
// those lines share a name. Without an id (an older server), the last one still running.
export function finishTool(items: Item[], name: string, result: Partial<ToolItem>, callId?: string): Item[] {
  const running = (it: Item): it is ToolItem => it.kind === "tool" && it.name === name && it.status === "…";
  let at = callId ? items.findIndex((it) => running(it) && (it.callId ?? it.id) === callId) : -1;
  for (let i = items.length - 1; at < 0 && i >= 0; i--) if (running(items[i])) at = i;
  return items.map((it, i) => (i === at ? { ...(it as ToolItem), ...result } : it));
}

export function userItemFromContent(content: any): Extract<Item, { kind: "user" }> {
  if (typeof content === "string") return { kind: "user", text: content };
  if (!Array.isArray(content)) return { kind: "user", text: "" };

  const text: string[] = [];
  const attachments: Attachment[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" && part.text) {
      text.push(String(part.text));
    } else if (part.type === "image_url") {
      const url = part.image_url?.url;
      if (typeof url === "string" && url.startsWith("data:image/")) {
        attachments.push({ kind: "image", name: "image", data_url: url });
      }
    }
  }
  return { kind: "user", text: text.join("\n\n"), attachments };
}
