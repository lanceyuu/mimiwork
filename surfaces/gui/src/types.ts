export type EventType =
  | "ready"
  | "session_status"
  | "interrupt_requested"
  | "inbound"
  | "turn_start"
  | "assistant_delta"
  | "reasoning_delta"
  | "assistant_message"
  | "tool_proposed"
  | "permission_required"
  | "directory_requested"
  | "question_requested"
  | "plan_proposed"
  | "tool_started"
  | "tool_finished"
  | "tool_progress"
  | "iteration_end"
  | "turn_end"
  | "error"
  | "input_rejected"
  | "steer_queued"
  | "interrupted"
  | "model_changed"
  | "memory_saved"
  | "compacting"
  | "compacted"
  | "notice"
  | "turn_done";

export interface WsEvent {
  type: EventType;
  data: any;
}

// Re-exported for transcript items below. Lives in api.ts (the REST/WS contract source of truth);
// type-only import, so there's no runtime cycle with api.ts's `import type { ... } from "./types"`.
import type { MessageSource } from "./api";

// "always_task" persists to the owning automation's task record (standing scoped
// approval, UX-DECISIONS §25) — offered only on automation-run approval cards, in-app.
export type ApprovalDecision = "once" | "deny" | "always_tool" | "always_command" | "always_task";

export interface TodoItem {
  content: string;
  status: "pending" | "in_progress" | "done";
}

// Per-round-trip token counts, as attached by the server to assistant messages and
// the assistant_message event (`{model, input, output, cache_read, cache_write}`).
// Absent on older servers and on backends that don't report usage.
export interface TurnUsage {
  model?: string | null;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
}

// Per-session accumulation, keyed by model id (multiple models when the user
// switched mid-session). `context` = the latest round-trip's prompt-side total —
// what currently occupies the active model's context window.
export interface SessionUsage {
  byModel: Record<string, TurnUsage>;
  context: number;
}

export interface SessionInfo {
  session_id: string;
  title?: string;
  workspace: string;
  agent: string;
  model: string;
  mode: string;
  updated_at: string | null;
  messages: number;
  pinned?: boolean;
  archived?: boolean;
  // Inbox items awaiting this session (the amber attention count that bubbles up the sidebar).
  attention?: number;
  // working = in-flight turn; sleeping = a self-wake is pending; idle = neither. A count-less dot.
  liveness?: "working" | "sleeping" | "waiting" | "idle";
  // Its turn ended while no window was showing it — the sidebar's "finished" dot.
  unseen?: boolean;
  // Channels this session listens to (inbound subscriptions).
  subscriptions?: string[];
  // §31: set when the session was spawned by a platform mention rather than the user —
  // machine key ("slack") + display label ("#general · T0ABCD"). Drives the sidebar's
  // "From Slack" group and the row's platform icon.
  origin?: string;
  origin_label?: string;
  // Which project GROUP this conversation is filed under (null/absent = the flat list).
  // Independent of `workspace`: grouping says how you file things, not where files land.
  project_id?: string | null;
}

// Attachments (images, PDFs, text files, Office/binary files) sent with a user message.
// kind "file" rides as a data URL; the server saves it into the workspace and points
// the agent at the path (models can't ingest raw .docx/.xlsx parts).
export interface Attachment {
  kind: "image" | "text" | "pdf" | "file";
  name: string;
  mime?: string;
  data_url?: string; // images + PDFs + files
  text?: string; // text files
}

// Transcript items
// `ts` = unix seconds (the server's canonical-message stamp; live items stamp locally).
// Optional: sessions saved before the server stamped timestamps have none.
export type Item =
  | { kind: "user"; text: string; attachments?: Attachment[]; ts?: number }
  // A connector-delivered inbound message (Slack/Salesforce/…), rendered as a structured card
  // (ConnectorMessageCard) instead of a plain user bubble. Generalizes to any connector via the
  // registry — no per-connector special-casing.
  | { kind: "connector"; source: MessageSource }
  | { kind: "assistant"; text: string; ts?: number; reasoning?: string }
  // `hidden` = results the user's privacy filters removed before the agent saw them
  // (from the tool message's `_display` sidecar; the agent-visible content has no trace).
  // `standingRule` = the task-scoped rule that auto-allowed this call ("tool → target").
  // `progress`: the latest line a long-running step reported (a hand-off to a coding agent).
  | { kind: "tool"; id: string; callId?: string; name: string; args: any; status: string; preview?: string; hidden?: number; standingRule?: string; progress?: string }
  | {
      kind: "approval";
      approvalId?: string;
      name: string;
      args: any;
      reason: string;
      category?: string;
      // The exact target a standing rule could pin (server-computed) — with a run
      // context, the card offers "Allow every time" (§25).
      standingTarget?: string;
      resolved?: ApprovalDecision;
    }
  | {
      kind: "dirreq";
      reason: string;
      path?: string;
      writable?: boolean;
      resolved?: "granted" | "denied";
    }
  | {
      kind: "planreq";
      plan: string;
      resolved?: "approved" | "rejected";
    }
  | {
      // A live ask_user prompt (attended sessions answer inline; unattended ones route to the Inbox).
      kind: "question";
      // The Inbox item behind it: a page of questions keeps half-finished answers under this id
      // and sends them to it.
      id?: string;
      question: string;
      body?: string;
      options?: QuestionOption[];
      allow_text?: boolean;
      multi?: boolean;
      header?: string;
      questions?: GroupedQuestion[];
      resolved?: string;
    }
  | { kind: "notice"; tone: "info" | "warn"; text: string; retriable?: boolean; activitySite?: "global" | "cn";
      /** "Trying again (2 of 6)": gone as soon as anything else happens. */
      retry?: boolean;
      /** The turn stopped before its end: "Continue" takes it up again. */
      goOn?: boolean }
  // MEMORY-SPEC §5.1: the save notice, inline in the conversation where the user is
  // already looking (a corner toast vanished before it could be read or undone —
  // owner-hit 2026-07-28). Stays put. `previous` is set when an existing memory was
  // EDITED rather than a new one added (the update-don't-duplicate rule sends many
  // saves that way) — Undo restores that text instead of deleting the memory.
  | { kind: "memory"; id: number; text: string; previous?: string; undone?: boolean };

// -- ask_user question metadata (OPE-51) --------------------------------------
// An option is a plain string (renders as today's pill) or a rich object: `label` is the answer
// value, `description` renders under it, `recommended` adds the green tag, `preview` is monospace
// text shown in the side pane (≥1 preview switches the card to the two-pane layout).
export type QuestionOption =
  | string
  | { label: string; description?: string; recommended?: boolean; preview?: string };

// One question of a grouped ask_user call: a step on the small card up to four, a line on the
// question page above that. The answer map is keyed by `key`, which the server makes unique; items
// stored before it existed fall back to `header`, then `question`.
export interface GroupedQuestion {
  question: string;
  key?: string;
  /** The heading it stands under on the page; the same one on neighbours keeps them together. */
  section?: string;
  header?: string;
  options?: QuestionOption[];
  allow_text?: boolean;
  multi?: boolean;
}
