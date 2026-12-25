// UX-015 (§33): tool calls render as English one-liners. The model does NOT emit a purpose
// per call — the stream is name+args+result — so the sentence is synthesized here from
// per-tool templates. `run_shell` is the exception: its optional `description` argument is
// model-written intent and is preferred when present. Fallback: "Used <tool> — <short args>".

import { shortArgs } from "./components/ApprovalCard";
import { getLang, tr } from "./i18n";

// Keep page content, text being typed and screen capture identifiers out of
// the transcript summary. Approval cards show the proposed input separately.
const CONTROL_ACTIONS: Record<string, string> = {
  computer_screenshot: "Send a window screenshot to the model",
  computer_click: "Click in the window",
  computer_type: "Type in the window",
  computer_press: "Press a key in the window",
  computer_scroll: "Scroll in the window",
  browser_open_url: "Open a website",
  browser_read_url: "Read a web page",
  browser_snapshot: "Read a web page",
  browser_get_text: "Read a web page",
  browser_click: "Click on the page",
  browser_type: "Type on the page",
  browser_wait: "Wait for the page",
  browser_press: "Press a key on the page",
  browser_select: "Select a value on the page",
  browser_upload_file: "Upload a file",
  browser_screenshot: "Capture the browser tab",
  browser_scroll: "Scroll the page",
  browser_tabs: "List browser tabs",
  browser_switch_tab: "Switch tabs",
  browser_close: "Close browser",
};

function controlAction(name: string, args: any): HumanLine | undefined {
  if (!Object.prototype.hasOwnProperty.call(CONTROL_ACTIONS, name)) return;
  const action = name === "computer_click" && args?.clicks === 2 ? "Double-click in the window" : CONTROL_ACTIONS[name];
  return { pre: tr(action) };
}

// A one-line sentence in three segments so the UI can emphasize the object:
// "Read " + <b>runbook.md</b> + " from the shared folder".
export interface HumanLine {
  pre: string;
  obj?: string;
  post?: string;
}

const trunc = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const baseName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;

function officeAction(name: string, a: any): HumanLine | undefined {
  const obj = baseName(String(a.path ?? ""));
  if (name === "recalculate_workbook") return { pre: tr("Check formulas") + " ", obj };
  if (name === "edit_presentation" || name === "edit_workbook") {
    return { pre: tr(a.source ? "Save a revised copy" : "Edit workbook") + " ", obj };
  }
}

// send_message targets are "platform:chat" or "platform:chat:thread" — show the platform
// by name and the last human-ish segment of the chat id.
export function messageTarget(target: string): { platform: string; tail: string } {
  const [platform, ...rest] = String(target).split(":");
  const chat = rest[0] || "";
  const tail = chat.includes("/") ? chat.split("/").pop() || chat : chat;
  const names: Record<string, string> = { slack: "Slack", telegram: "Telegram" };
  return { platform: names[platform] || platform, tail };
}

export const AGENT_NAMES: Record<string, string> = {
  claude_code: "Claude Code",
  codex: "Codex",
  opencode: "opencode",
  cursor: "Cursor",
  gemini: "Gemini CLI",
};
const agentName = (a: any) => AGENT_NAMES[String(a?.agent ?? "")] || String(a?.agent ?? "a coding agent");

// Steps that need no more than a verb and the file or name they worked on: [text, argument].
// Without an entry here a step reads "Used write_document", which is the app talking to itself.
const DONE: Record<string, [string, string?]> = {
  read_document: ["Read", "path"], read_pdf: ["Read", "path"], read_presentation: ["Read", "path"],
  read_workbook: ["Read", "path"], read_file_lines: ["Read", "path"], read_image_info: ["Looked at", "path"],
  write_document: ["Wrote", "path"], write_presentation: ["Wrote", "path"], write_workbook: ["Wrote", "path"],
  edit_document: ["Edited", "path"], revise_document: ["Revised", "path"],
  annotate_image: ["Edited a picture", "output"], edit_image: ["Edited a picture", "output"],
  combine_images: ["Combined pictures", "output"], save_slide_photo: ["Saved a photo", "output"],
  save_pdf_pages: ["Saved pages as pictures", "output"], search_slide_photos: ["Looked for a photo", "query"],
  inspect_data: ["Looked through the data in", "path"], run_python: ["Ran Python code"], run_r: ["Ran an R script", "script"],
  reset_python: ["Restarted Python"], list_files: ["Looked in the folder", "path"],
  list_directory: ["Looked in the folder", "path"], kb_search: ["Searched the research library", "query"],
  remember: ["Saved a memory"], memory_read: ["Read a memory"], memory_update: ["Updated a memory"],
  memory_forget: ["Removed a memory"], mimiwork_help: ["Checked the MimiWork help"],
  save_skill: ["Added a skill", "name"], run_command: ["Ran a saved command", "name"],
  list_commands: ["Looked at your saved commands"],
  create_scheduled_task: ["Created an automation", "title"], update_scheduled_task: ["Changed an automation", "title"],
  delete_scheduled_task: ["Deleted an automation"], list_scheduled_tasks: ["Looked at your automations"],
  sleep_for: ["Set a time to continue"], sleep_until: ["Set a time to continue"],
  wake_on: ["Set a time to continue"], wake_on_event: ["Set a time to continue"],
  run_agent_system: ["Ran your agents", "system"], create_agent_system: ["Designed a team of agents", "title"],
  update_agent_system: ["Changed a team of agents", "title"], list_agent_systems: ["Looked at your agents"],
  create_app: ["Built an app", "title"], update_app: ["Changed an app", "title"], list_apps: ["Looked at your apps"],
  read_app: ["Looked at what you saved in an app"],
  qualitati_projects: ["Looked at your QualiTaTi projects"], qualitati_mimi: ["Asked Mimi on QualiTaTi"],
  qualitati_proofread: ["Proofread on QualiTaTi", "path"], qualitati_annotate: ["Annotated on QualiTaTi", "path"],
  save_script_key: ["Kept a key for your scripts", "name"],
};

// The same for what a step asks to do: "Use write document" names the tool, not the action.
const ASKS: Record<string, [string, string?]> = {
  write_document: ["Write", "path"], write_presentation: ["Write", "path"], write_workbook: ["Write", "path"],
  edit_document: ["Edit", "path"], revise_document: ["Suggest changes in", "path"],
  annotate_image: ["Edit a picture", "output"], edit_image: ["Edit a picture", "output"],
  combine_images: ["Combine pictures", "output"], save_slide_photo: ["Save a photo", "output"],
  save_pdf_pages: ["Save pages as pictures", "output"], export_references: ["Save a reference list", "output"], run_python: ["Run Python code"], run_r: ["Run an R script", "script"],
  save_script_key: ["Keep a key for your scripts", "name"], read_app: ["Read what you saved in an app"],
  update_scheduled_task: ["Change an automation", "title"], delete_scheduled_task: ["Delete an automation"],
  qualitati_proofread: ["Proofread on QualiTaTi", "path"], qualitati_annotate: ["Annotate on QualiTaTi", "path"],
};

/** `text`, then what it was done to. An id ("sys-3f2a91bc") says nothing to the person. */
function withName(text: string, raw: unknown): HumanLine {
  const full = typeof raw === "string" ? raw.trim() : "";
  if (!full || /^(sys|app)-[0-9a-f]+$/.test(full)) return { pre: tr(text) };
  // "Read notes.md", but "Built an app: Expense tracker".
  const verb = !text.includes(" ") || /( at| in)$/.test(text);
  return { pre: tr(text) + (verb ? " " : ": "), obj: trunc(baseName(full), 60) };
}

/** A tool's own name as words: "mcp__canva__list-folder-items" is "canva: list folder items". */
const plainName = (name: string) =>
  name.replace(/^mcp__/, "").replace(/__/g, ": ").replace(/[_-]+/g, " ").trim();

export function humanizeTool(name: string, args: any): HumanLine {
  const a = args && typeof args === "object" ? args : {};
  const control = controlAction(name, a) ?? officeAction(name, a);
  if (control) return control;
  if (Object.prototype.hasOwnProperty.call(DONE, name)) {
    const [text, arg] = DONE[name];
    return withName(text, arg && (a[arg] ?? a.system?.[arg]));
  }
  switch (name) {
    case "run_shell": {
      const cmd = trunc(String(a.command ?? ""), 60);
      const desc = typeof a.description === "string" && a.description.trim() ? a.description.trim() : "";
      const pre = a.run_in_background ? "Started in the background: " : "Ran ";
      return {
        pre,
        obj: cmd,
        ...(desc ? { post: ` — ${desc.charAt(0).toLowerCase()}${desc.slice(1)}` } : {}),
      };
    }
    case "shell_task_output":
      return { pre: "Checked on a background command" };
    case "shell_task_kill":
      return { pre: "Stopped a background command" };
    case "read_file":
      return { pre: "Read ", obj: baseName(String(a.path ?? "a file")) };
    case "write_file":
      return { pre: "Wrote ", obj: baseName(String(a.path ?? "a file")) };
    case "delete_file":
      return { pre: "Moved to the Trash: ", obj: baseName(String(a.path ?? "a file")) };
    case "replace_in_file":
    case "apply_patch":
    case "apply_unified_diff":
      return { pre: "Edited ", obj: a.path ? baseName(String(a.path)) : "files" };
    case "generate_image":
      return { pre: "Drew ", obj: a.output ? baseName(String(a.output)) : "a picture" };
    case "grep":
      return { pre: "Searched the code for ", obj: `“${trunc(String(a.pattern ?? ""), 40)}”` };
    case "git_log":
      return { pre: "Looked through recent git history" };
    case "todo_write": {
      // `todos` is current; `items` renders histories from before the rename (the old
      // key breaks Together's GLM-5.2 chat template — see coworker/tools/todo.py).
      const items = Array.isArray(a.todos) ? a.todos : Array.isArray(a.items) ? a.items : [];
      if (items.length === 1) {
        const it = items[0] || {};
        const status = String(it.status || "").replace(/_/g, " ");
        return {
          pre: "Updated the plan — ",
          obj: `“${trunc(String(it.content ?? ""), 70)}”`,
          ...(status ? { post: ` → ${status}` } : {}),
        };
      }
      return { pre: `Updated the plan — ${items.length} items` };
    }
    case "send_message": {
      const { platform, tail } = messageTarget(String(a.target ?? ""));
      if (!tail) return { pre: "Sent a message" };
      return { pre: `Sent a ${platform} message to `, obj: tail };
    }
    case "web_search":
      return { pre: "Searched the web — ", obj: `“${trunc(String(a.query ?? ""), 60)}”` };
    case "find_papers":
      return { pre: "Searched for papers — ", obj: `“${trunc(String(a.query ?? ""), 60)}”` };
    case "cite_paper":
      return { pre: "Looked up a reference — ", obj: String(a.doi ?? "") };
    case "check_references":
      return { pre: "Checked the references in ", obj: String(a.path ?? "").split("/").pop() || "" };
    case "export_references":
      return { pre: "Saved a reference list — ", obj: String(a.output ?? "").split("/").pop() || "" };
    case "web_fetch": {
      let host = String(a.url ?? "");
      try {
        host = new URL(host).host || host;
      } catch {
        /* keep raw */
      }
      return { pre: "Read a web page — ", obj: trunc(host, 50) };
    }
    case "start_agent":
      return { pre: `Started ${agentName(a)} on `, obj: String(a.name || "") || `“${trunc(String(a.task ?? ""), 50)}”` };
    case "wait_for_agents":
      return { pre: "Watched the agents work" };
    case "message_agent":
      return { pre: "Sent feedback — ", obj: `“${trunc(String(a.message ?? ""), 70)}”` };
    case "stop_agent":
      return { pre: "Stopped an agent" };
    case "explore":
      return { pre: "Sent a sub-agent to explore — ", obj: `“${trunc(String(a.task ?? a.prompt ?? ""), 60)}”` };
    case "load_skill":
      // SKILLS-SPEC §4.1 #4 — the trust line: the transcript always shows the moment a
      // skill's instructions were picked up, model-invoked or forced via /skill.
      return { pre: "Used skill: ", obj: String(a.name ?? "") };
    case "ask_user":
      return { pre: "Asked you a question" };
    case "propose_plan":
      return { pre: "Proposed a plan" };
    case "request_directory":
      return { pre: "Asked for folder access — ", obj: String(a.path ?? "") };
    default: {
      const rest = trunc(shortArgs(a), 80);
      return { pre: `Used ${plainName(name)}`, ...(rest ? { post: ` — ${rest}` } : {}) };
    }
  }
}

// The approval card's headline (§35): the ask, phrased as the action being decided.
// run_shell leads with the model's own description ("Run a command — fetch stock data").
export function humanizeApprovalTitle(name: string, args: any): HumanLine {
  const a = args && typeof args === "object" ? args : {};
  const control = controlAction(name, a) ?? officeAction(name, a);
  if (control) return control;
  if (Object.prototype.hasOwnProperty.call(ASKS, name)) {
    const [text, arg] = ASKS[name];
    return withName(text, arg && a[arg]);
  }
  switch (name) {
    case "write_file":
      return { pre: "Write ", obj: baseName(String(a.path ?? "a file")) };
    case "delete_file":
      return { pre: "Move to the Trash: ", obj: baseName(String(a.path ?? "a file")) };
    case "replace_in_file":
    case "apply_patch":
    case "apply_unified_diff":
      return { pre: "Edit ", obj: a.path ? baseName(String(a.path)) : "files" };
    case "run_shell": {
      const desc = typeof a.description === "string" && a.description.trim() ? a.description.trim() : "";
      return {
        pre: "Run a command",
        ...(desc ? { post: ` — ${desc.charAt(0).toLowerCase()}${desc.slice(1)}` } : {}),
      };
    }
    case "send_message": {
      const { tail } = messageTarget(String(a.target ?? ""));
      return tail ? { pre: "Send a message to ", obj: tail } : { pre: "Send a message" };
    }
    case "send_file": {
      const { tail } = messageTarget(String(a.target ?? ""));
      return tail ? { pre: "Send a file to ", obj: tail } : { pre: "Send a file" };
    }
    case "web_fetch":
      return { pre: "Open a web page" };
    case "generate_image":
      return a.output ? { pre: "Draw a picture — ", obj: baseName(String(a.output)) } : { pre: "Draw a picture" };
    case "create_scheduled_task":
      return a.title
        ? { pre: "Create the automation ", obj: `“${trunc(String(a.title), 60)}”` }
        : { pre: "Create an automation" };
    case "start_agent":
      return { pre: "Start ", obj: agentName(a), post: a.name ? ` on “${trunc(String(a.name), 40)}”` : " on a task" };
    case "save_skill":
      // SKILLS-SPEC §5.2/§7: "Add", never "install"; destination is "your skills".
      return a.name
        ? { pre: "Add skill ", obj: String(a.name), post: " to your skills" }
        : { pre: "Add a skill to your skills" };
    case "run_agent_system":
      return withName("Run your agents", a.system);
    default:
      return { pre: `Use ${plainName(name)}` };
  }
}

// Approvals with no executed tool call (typically declined): the ask, phrased as intent.
export function humanizeAsk(name: string, args: any): HumanLine {
  const a = args && typeof args === "object" ? args : {};
  const translated = getLang() === "en" ? undefined : controlAction(name, a) ?? officeAction(name, a);
  if (translated) return translated;
  if (name === "run_shell") return { pre: "Wanted to run ", obj: trunc(String(a.command ?? ""), 60) };
  const { platform, tail } = messageTarget(String(a.target ?? ""));
  if (name === "send_message" && tail) return { pre: "Wanted to message ", obj: tail, post: ` on ${platform}` };
  const title = humanizeApprovalTitle(name, a);
  return { ...title, pre: "Wanted to " + title.pre.charAt(0).toLowerCase() + title.pre.slice(1) };
}

const DOING: Record<string, string> = {
  Ran: "Running", Kept: "Keeping", Read: "Reading", Wrote: "Writing", Set: "Setting", Built: "Building", Drew: "Drawing", Sent: "Sending",
  Wanted: "Wants",
};
/** A step that has not ended yet. "Ran ls" over a command that still waits for a yes reads as
 *  if it ran without one. */
export function humanizeRunning(name: string, args: any, asking: boolean): HumanLine {
  const line = (asking ? humanizeAsk : humanizeTool)(name, args);
  return { ...line, pre: line.pre.replace(/^\w+/, (word) => DOING[word] ?? word.replace(/ed$/, "ing")) };
}

// "Working for 1m 24s" / "Worked for 12s" — the elapsed clock on a turn (and the
// pre-first-token waiting row in App).
export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

// One line for a run of tool calls between two pieces of narration — "Read 3 files, ran a
// command, searched the web" — the collapsed shape of activity in the turn view. Categories
// keep first-seen order; counts appear only where they mean something.
const READ: [string, string] = ["read a file", "read {n} files"];
const EDITED: [string, string] = ["edited a file", "edited {n} files"];
const STEP_KINDS: Record<string, [string, string] | [string]> = {
  read_file: READ, read_file_lines: READ, read_document: READ, read_pdf: READ, read_presentation: READ, read_workbook: READ,
  write_document: EDITED, write_presentation: EDITED, write_workbook: EDITED,
  edit_document: EDITED, edit_presentation: EDITED, edit_workbook: EDITED, revise_document: EDITED,
  run_python: ["ran some code"], run_r: ["ran some code"],
  list_files: ["looked in a folder"], list_directory: ["looked in a folder"],
  kb_search: ["searched the research library"],
  run_agent_system: ["ran your agents"], create_agent_system: ["designed a team"], update_agent_system: ["changed a team"],
  create_app: ["built an app"], update_app: ["changed an app"], read_app: ["looked at what you saved in an app"],
  write_file: EDITED,
  replace_in_file: EDITED,
  apply_patch: EDITED,
  apply_unified_diff: EDITED,
  run_shell: ["ran a command", "ran {n} commands"],
  shell_task_output: ["ran a command", "ran {n} commands"],
  shell_task_kill: ["ran a command", "ran {n} commands"],
  grep: ["searched the code"],
  git_log: ["searched the code"],
  web_search: ["searched the web"],
  find_papers: ["searched for papers"],
  cite_paper: ["looked up a reference", "looked up {n} references"],
  check_references: ["checked a reference list", "checked {n} reference lists"],
  export_references: ["saved a reference list", "saved {n} reference lists"],
  web_fetch: ["read a web page", "read {n} web pages"],
  load_skill: ["used a skill", "used {n} skills"],
  explore: ["sent a sub-agent", "sent {n} sub-agents"],
  start_agent: ["started an agent", "started {n} agents"],
  wait_for_agents: ["watched the agents"],
  message_agent: ["sent feedback", "sent feedback {n} times"],
  stop_agent: ["stopped an agent", "stopped {n} agents"],
  todo_write: ["updated the plan"],
  send_message: ["sent a message", "sent {n} messages"],
  // An approval that never became a call (declined, or still pending) — "ask:<tool>".
  ask: ["asked for permission", "asked for permission {n} times"],
};

export function summarizeSteps(names: string[]): string {
  const counts = new Map<string, number>();
  for (const name of names) {
    const kind = STEP_KINDS[name.startsWith("ask:") ? "ask" : name];
    const key = kind ? kind[0] : "used {n} tools";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const parts = [...counts].map(([key, n]) => {
    const plural = Object.values(STEP_KINDS).find((k) => k[0] === key)?.[1];
    if (key === "used {n} tools") return n === 1 ? "used a tool" : `used ${n} tools`;
    return n > 1 && plural ? plural.replace("{n}", String(n)) : key;
  });
  const line = parts.join(", ");
  return line.charAt(0).toUpperCase() + line.slice(1);
}
