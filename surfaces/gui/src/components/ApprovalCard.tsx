import { useEffect, useState } from "react";
import { getAgentSystem, getAutomation, type AgentSystem } from "../api";
import type { ApprovalDecision, Item } from "../types";
import { AGENT_NAMES, humanizeApprovalTitle, type HumanLine } from "../humanize";
import { Icon } from "./Icon";
import { cronWords } from "./RunSettings";
import { tr } from "../i18n";

// The settled card is the consent record, so it says what the user decided.
const RESOLVED_LABEL: Record<ApprovalDecision, string> = {
  once: "Allowed once",
  deny: "Denied",
  always_tool: "Allowed for this conversation",
  always_command: "Allowed for this command",
  always_task: "Allowed for this automation",
};

export function shortArgs(args: any): string {
  if (!args || typeof args !== "object") return "";
  return Object.entries(args)
    .map(([k, v]) => {
      let s = typeof v === "string" ? v : JSON.stringify(v);
      if (s.length > 96) s = s.slice(0, 95) + "...";
      return `${k}=${s.replace(/\n/g, " ")}`;
    })
    .join("  ");
}

// Human verbs kept for the §25 grant lines (the card title now comes from humanize.ts).
const TOOL_VERBS: Record<string, string> = {
  write_file: "Write a file",
  replace_in_file: "Edit a file",
  apply_patch: "Apply a patch",
  apply_unified_diff: "Apply a patch",
  run_shell: "Run a command",
  generate_image: "Draw a picture",
  send_message: "Send a message",
  send_file: "Send a file",
};

// §35: routine workspace writes render as a compact ROW; everything else is a full card.
const FILE_WRITES = new Set(["write_file", "replace_in_file", "apply_patch", "apply_unified_diff"]);
// Actions that leave the Mac get the warm border + explicit destination note.
const EXTERNAL = new Set(["send_message", "send_file"]);

type ApprovalItem = Extract<Item, { kind: "approval" }>;

export function isGmailWrite(name?: string): boolean {
  return name === "gmail_send_email" || name === "gmail_create_draft";
}

export function approvalTitle(name: string, args: any): HumanLine {
  return isGmailWrite(name) ? { pre: approvalActionLabels(name).allow } : humanizeApprovalTitle(name, args);
}

// Per-tool button copy (§7): a skill proposal is an "add", not an "allow". Shared with the
// parked Inbox card so both dialects match.
export function approvalActionLabels(name?: string): { allow: string; deny: string } {
  if (name === "gmail_send_email") return { allow: tr("Send email"), deny: tr("Cancel") };
  if (name === "gmail_create_draft") return { allow: tr("Save draft"), deny: tr("Cancel") };
  if (name?.startsWith("computer_")) return { allow: tr("Allow once"), deny: tr("Deny") };
  return name === "save_skill"
    ? { allow: "Add to my skills", deny: "Not now" }
    : { allow: "Yes", deny: "No" };
}

// save_skill's review surface (SKILLS-SPEC §5.2): description, the full instructions
// (clamped, expandable, scrollable), every bundled file, and the guaranteed footer that
// answers "added WHERE, available WHEN". Shared verbatim with the parked Inbox card —
// one decision, one dialect.
export function SaveSkillPreview({ args }: { args: any }) {
  return (
    <>
      {args?.description && <div className="approval-with">{String(args.description)}</div>}
      {args?.instructions && <PreviewBlock text={String(args.instructions)} mono={false} />}
      {Array.isArray(args?.files) && args.files.length > 0 && (
        <div data-testid="skill-bundle-files">
          {args.files.map((f: unknown, i: number) => (
            <span className="approval-filechip" key={i}>
              <span className="ico">
                <Icon name="file" size={13} />
              </span>
              {String(f).split(/[\\/]/).pop() || String(f)}
            </span>
          ))}
        </div>
      )}
      <div className="approval-with">
        Approving adds it to your skills on this computer — usable in every conversation from
        then on.
      </div>
    </>
  );
}

// A `permissions` proposal on the create_scheduled_task consent card (§25): reads are
// disclosure lines, writes are the standing grants the approval mints.
interface PermissionLine {
  tool: string;
  target: string;
  access: string;
}

function permissionLines(args: any): PermissionLine[] {
  const raw = args?.permissions;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((p) => p && typeof p === "object" && p.tool && p.target)
    .map((p) => ({ tool: String(p.tool), target: String(p.target), access: String(p.access || "read") }));
}

export function TitleText({ line }: { line: HumanLine }) {
  return (
    <span className="approval-title">
      {line.pre}
      {line.obj && <b>{line.obj}</b>}
      {line.post}
    </span>
  );
}

const RUNS_HERE = new Set(["run_shell", "run_python", "run_r", "create_scheduled_task", "update_scheduled_task"]);

// Plain-words scope note (replaces the "local action" badge): where does this act?
// Shared with the parked-approval card (InboxItemCard) so both dialects match (§35).
export function scopeNote(
  name: string,
  args: any,
  category?: string,
): { text: string; external: boolean } {
  // save_skill's corner answers WHERE (SKILLS-SPEC §5.2): the exact place to find, edit,
  // or turn off the skill afterwards.
  if (name === "save_skill") return { text: tr("saves to Settings ▸ Skills"), external: false };
  if (name.startsWith("computer_")) return { text: tr("Shared window"), external: true };
  if (name.startsWith("browser_")) return { text: tr("Browser use"), external: true };
  if (isGmailWrite(name)) return { text: "Gmail", external: true };
  if (category === "connector" || category === "mcp") return { text: tr("acts on a connected service"), external: true };
  if (name.startsWith("qualitati_")) return { text: tr("the file goes to QualiTaTi"), external: true };
  if (EXTERNAL.has(name)) {
    const platform = String(args?.target ?? "").split(":")[0];
    const names: Record<string, string> = { slack: "Slack", telegram: "Telegram" };
    return { text: `leaves this computer → ${names[platform] || platform || "a connected chat"}`, external: true };
  }
  if (name === "web_fetch") return { text: tr("sends this address to the site"), external: true };
  if (name === "start_agent") return { text: "runs on its own · your own account", external: true };
  if (name === "run_agent_system") return { text: tr("uses your credits"), external: false };
  // Mimi's model reads it, so "stays on this computer" would be a promise the app cannot keep.
  if (name === "read_app") return { text: tr("goes into this conversation"), external: false };
  // The picture is saved here, but the words describing it are what QualiTaTi draws from.
  if (name === "generate_image") return { text: tr("the description goes to QualiTaTi"), external: true };
  // A command can reach the internet, so all that is certain is where it runs.
  if (RUNS_HERE.has(name)) return { text: tr("runs on this computer"), external: false };
  const overwrite = name === "write_file" && args?.overwrite;
  return { text: tr("stays on this computer") + (overwrite ? " · " + tr("overwrites the existing file") : ""), external: false };
}

// The proposed content/command, straight from the tool call's ARGS — the file/action
// doesn't exist yet, so no viewer could show it (§35; see UX-018 mock note).
// Clamps by CHARACTERS as well as lines: a one-paragraph Slack digest has no
// newlines at all and once ballooned the card to full-transcript height.
const PREVIEW_LINES = 5;
const PREVIEW_CHARS = 420;

export function PreviewBlock({ text, mono = true }: { text: string; mono?: boolean }) {
  const [all, setAll] = useState(false);
  if (!text.trim()) return null;
  const lines = text.split("\n");
  const clipped = lines.length > PREVIEW_LINES || text.length > PREVIEW_CHARS;
  let shown = text;
  if (!all && clipped) {
    shown = lines.slice(0, PREVIEW_LINES).join("\n");
    if (shown.length > PREVIEW_CHARS) shown = shown.slice(0, PREVIEW_CHARS).trimEnd() + "…";
  }
  return (
    <div className={"approval-prev" + (mono ? "" : " prose")}>
      {shown}
      {clipped && (
        <button className="approval-prev-more" onClick={() => setAll((v) => !v)}>
          {all
            ? "show less"
            : lines.length > PREVIEW_LINES
              ? tr("show all {n} lines").replace("{n}", String(lines.length))
              : "show the full message"}
        </button>
      )}
    </div>
  );
}

// Outbound message text: short one-liners keep the cozy inline quote; anything
// long (or multi-line) gets the clamped preview so the card stays card-sized.
function MessagePreview({ text, label }: { text: string; label?: string }) {
  if (text.length <= 220 && !text.includes("\n")) {
    return (
      <div className="approval-with">
        {label ? `${label}: ` : ""}“{text}”
      </div>
    );
  }
  return <PreviewBlock text={text} mono={false} />;
}

/** The change a file step makes, as text. */
function changeText(args: any): string {
  const lines = (text: unknown, mark: string) => String(text ?? "").split("\n").map((line) => mark + line);
  if (args?.old != null) return [...lines(args.old, "- "), ...lines(args.new, "+ ")].join("\n");
  return String(args?.content ?? args?.patch ?? args?.diff ?? "");
}

// In a document, a deck or a table: how it looks is left out, and its own words need no label.
const LAYOUT_KEYS = new Set(["type", "level", "layout", "header", "photo_focus"]);
const WORD_KEYS = new Set(["text", "title", "subtitle", "statement", "quote", "rows"]);

/** A value as a person would write it down: a document's words, a table's rows, not their JSON. */
function plain(value: any): string {
  if (Array.isArray(value)) return value.map(plain).join(value.some((v) => v && typeof v === "object") ? "\n" : ", ");
  if (value && typeof value === "object")
    return Object.entries(value).filter(([key, v]) => v != null && v !== "" && !LAYOUT_KEYS.has(key))
      .map(([key, v]) => (key === "bullets" && Array.isArray(v) ? v.map((line) => `• ${plain(line)}`).join("\n")
        : WORD_KEYS.has(key) ? plain(v) : described(key, v))).join("\n");
  return String(value ?? "");
}

function described(key: string, value: any): string {
  const text = plain(value);
  return `${key.charAt(0).toUpperCase()}${key.slice(1).replace(/_/g, " ")}:${text.includes("\n") ? "\n" : " "}${text}`;
}

/** What an automation does and when. A change names it only by its id, so its name is looked up. */
function AutomationPreview({ args }: { args: any }) {
  const id = String(args?.id ?? "");
  const [name, setName] = useState("");
  useEffect(() => {
    if (id) getAutomation(id).then((r) => setName(r.task?.title ?? ""), () => {});
  }, [id]);
  const once = args?.fire_at && new Date(args.fire_at);
  const when = [
    args?.cron ? cronWords(String(args.cron)) : once && !Number.isNaN(once.getTime()) ? once.toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "",
    args?.timezone,
    typeof args?.enabled === "boolean" ? tr(args.enabled ? "Turn it on" : "Pause it") : "",
  ].filter(Boolean).join(" · ");
  const grants = permissionLines(args);
  return (
    <div data-testid="automation-preview">
      {name && <div className="approval-with" data-no-translate><b>{name}</b></div>}
      {when && <div className="approval-with">{when}</div>}
      <PreviewBlock text={String(args?.instructions ?? "")} mono={false} />
      {grants.length > 0 && (
        <div className="approval-grants" data-testid="approval-grants">
          {grants.map((g, i) => (
            <div className="approval-grant" key={i} data-access={g.access}>
              <span className={"grant-mark" + (g.access === "write" ? " write" : "")}>
                {g.access === "write" ? "✓" : "·"}
              </span>
              <span className="grant-line">
                {TOOL_VERBS[g.tool] || g.tool} <code className="approval-tool">{g.target}</code>
                <span className="grant-note">
                  {g.access === "write" ? " — always allowed once you approve" : " — read-only"}
                </span>
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function OfficeEditPreview({ name, args }: { name: string; args: any }) {
  const { source, path, sheet, cells, edits } = args ?? {};
  const changes = name === "edit_presentation" ? edits : cells;
  const lines = Array.isArray(changes) ? changes.map((edit) => {
    if (name === "edit_workbook") {
      return String(sheet ? sheet + "!" : "") + String(edit?.cell ?? "") + " → " + JSON.stringify(edit?.value);
    }
    const labels = [tr("Slide") + " " + String(edit?.slide ?? "")];
    if (edit?.scope === "notes") labels.push(tr("Speaker notes"));
    if (edit?.scope === "table") labels.push(tr("Table cells"));
    if (edit?.all_matches) labels.push(tr("All matches"));
    if (edit?.occurrence) labels.push("#" + String(edit.occurrence));
    return labels.join(", ") + "   “" + String(edit?.old ?? "") + "” → “" + String(edit?.new ?? "") + "”";
  }) : [];
  return (
    <div className="break-words">
      {source ? (
        <>
          <div>{tr("Original file")} <code>{String(source)}</code></div>
          <div>{tr("New copy")} <code>{String(path)}</code></div>
        </>
      ) : <div>{tr("Changes the original file")} <code>{String(path)}</code></div>}
      <PreviewBlock text={lines.join("\n")} mono={false} />
    </div>
  );
}

export function DelegatePreview({ args }: { args: any }) {
  const agent = AGENT_NAMES[args?.agent] || "The agent";
  // Every hand-off runs unattended without stopping to ask, so the card says so
  // before the user approves.
  const pays =
    {
      opencode:
        "opencode does not stop to ask before it edits files or runs commands there. It uses the model providers you set up in opencode, or its free models, not QualiTaTi credits.",
      cursor:
        "Cursor does not stop to ask before it edits files or runs commands there. It uses your own Cursor account, not QualiTaTi credits.",
      gemini:
        "Gemini CLI does not stop to ask before it edits files or runs commands there, and it treats the folder as trusted. It uses your own Google account or Gemini API key, not QualiTaTi credits.",
      claude_code:
        "Claude Code does not stop to ask before it edits files or runs commands there, and your own Claude Code hooks are off unless you turned them on for hand-offs. It uses your own Claude account, not QualiTaTi credits.",
    }[String(args?.agent)] ?? `Codex does not stop to ask before it edits files or runs commands there. It uses your own OpenAI account, not QualiTaTi credits.`;
  const folder = String(args?.folder || "").trim();
  return (
    <>
      {args?.task && <PreviewBlock text={String(args.task)} mono={false} />}
      <div className="approval-with" data-testid="delegate-note">
        {agent} works on its own in {folder ? <b>{folder}</b> : "this conversation's main folder"}: it can
        read and change files there and run commands. In a git project it gets its own branch, and
        nothing reaches yours until you approve a merge.
        Mimi reviews its work and sends it feedback, without asking you each time.{" "}
        {pays}
      </div>
    </>
  );
}

/** Which team Mimi wants to run, on what. The call names the team by its id, so the names of
 *  its agents are looked up: the person approves people-shaped work, not "sys-3f2a91bc". */
export function AgentRunPreview({ args }: { args: any }) {
  const id = String(args?.system ?? "");
  const [team, setTeam] = useState<AgentSystem | null>(null);
  useEffect(() => {
    let gone = false;
    getAgentSystem(id).then((r) => { if (!gone && r.system) setTeam(r.system); }, () => {});
    return () => { gone = true; };
  }, [id]);
  return (
    <>
      <div className="approval-with" data-testid="agent-run-preview" data-no-translate>
        <b>{team?.title ?? (/^sys-/.test(id) ? "" : id)}</b>
        {team && ` (${team.nodes.map((n) => n.name).join(", ")})`}
      </div>
      {args?.input && <PreviewBlock text={String(args.input)} mono={false} />}
      <div className="approval-with">{tr("Each agent spends credits on its own model. A review step waits for you.")}</div>
    </>
  );
}

export function ControlPreview({ args }: { args: any }) {
  if (!args) return null;
  const details = [
    args.target, args.path, args.tab_id, args.key, args.value, args.url,
    args.x != null && args.y != null ? `(${args.x}, ${args.y})` : null,
    args.lines != null ? `${args.lines} ${tr("lines")}` : null,
    args.pixels != null ? `${args.pixels} px` : null,
  ].filter((value) => value != null).map(String);
  return (
    <div data-no-translate className="break-words">
      {details.length > 0 && <div className="approval-with">{details.join(", ")}</div>}
      {typeof args.text === "string" && <PreviewBlock text={args.text} mono={false} />}
    </div>
  );
}

// The stored Inbox summary can be truncated. Show the original arguments in both cards.
export function EmailPreview({ args, gmail = false }: { args: any; gmail?: boolean }) {
  return (
    <div className="mail-review" data-testid="email-approval" tabIndex={0}>
      <dl>
        <dt>{tr("From")}</dt><dd data-no-translate>{String(args?.account || (gmail ? tr("Default account") : "—"))}</dd>
        <dt>{tr("To")}</dt><dd data-no-translate>{String(args?.to || "")}</dd>
        {args?.cc && <><dt>{tr("Cc")}</dt><dd data-no-translate>{String(args.cc)}</dd></>}
        {args?.bcc && <><dt>{tr("Bcc")}</dt><dd data-no-translate>{String(args.bcc)}</dd></>}
        <dt>{tr("Subject")}</dt><dd data-no-translate>{String(args?.subject || tr("No subject"))}</dd>
        {args?.reply_to_uid && <><dt>{tr("In reply to")}</dt><dd data-no-translate>{String(args.reply_to_folder || "INBOX")} #{String(args.reply_to_uid)}</dd></>}
      </dl>
      <p data-no-translate>{Array.isArray(args?.attachments) && args.attachments.length
        ? args.attachments.join(", ") : tr("No attachments")}</p>
      <div className="mail-review-text" data-no-translate>{String(args?.body || "")}</div>
    </div>
  );
}

/** What the call would do, from its own arguments: the same in the chat and in the Inbox. */
export function ApprovalBody({ name, args }: { name: string; args: any }) {
  if (name.startsWith("computer_") || name.startsWith("browser_")) return <ControlPreview args={args} />;
  if (isGmailWrite(name) || name === "email_send" || name === "email_save_draft")
    return <EmailPreview args={args} gmail={isGmailWrite(name)} />;
  if (FILE_WRITES.has(name)) return <PreviewBlock text={changeText(args)} />;
  switch (name) {
    case "run_shell":
      return <PreviewBlock text={String(args?.command ?? "")} />;
    case "run_python":
      return <PreviewBlock text={String(args?.code ?? "")} />;
    case "web_fetch":
      return <PreviewBlock text={String(args?.url ?? "")} />;
    case "edit_workbook":
    case "edit_presentation":
      return <OfficeEditPreview name={name} args={args} />;
    case "write_document":
    case "write_presentation":
    case "write_workbook":
      return <PreviewBlock text={plain(args?.blocks ?? args?.slides ?? args?.sheets ?? args?.rows)} mono={false} />;
    case "edit_document":
    case "revise_document":
      return (
        <div className="approval-revisions" data-testid="approval-revisions">
          {(Array.isArray(args?.edits) ? args.edits : []).map((e: any, i: number) => (
            <div key={i} className="approval-revision">
              <span className="approval-revision-idx">¶{Number(e?.index) + 1}</span>
              <span className="approval-revision-text">{String(e?.text ?? "")}</span>
              {e?.reason ? <span className="approval-revision-why">— {String(e.reason)}</span> : null}
            </div>
          ))}
          {name === "revise_document" && (
            <div className="approval-revision-more">{tr("Tracked changes you accept or reject in Word.")}</div>
          )}
        </div>
      );
    case "send_file":
      return (
        <>
          <span className="approval-filechip">
            <span className="ico">
              <Icon name="file" size={13} />
            </span>
            {String(args?.path ?? "").split("/").pop() || "file"}
            {args?.as_screenshot ? " · as a PNG screenshot" : ""}
          </span>
          {args?.comment && <MessagePreview text={String(args.comment)} label="With the message" />}
        </>
      );
    case "send_message":
      return args?.text ? <MessagePreview text={String(args.text)} /> : null;
    case "generate_image":
      return args?.prompt ? <MessagePreview text={String(args.prompt)} label="From this description" /> : null;
    // MimiWork cannot fence in another program, so the card says what it may do and who pays.
    case "start_agent":
      return <DelegatePreview args={args} />;
    case "run_agent_system":
      return <AgentRunPreview args={args} />;
    // SKILLS-SPEC §5.2: the arguments ARE the review surface.
    case "save_skill":
      return <SaveSkillPreview args={args} />;
    case "create_scheduled_task":
    case "update_scheduled_task":
    case "delete_scheduled_task":
      return <AutomationPreview args={args} />;
    case "save_script_key":
      return null; // the title names the key; its value stays off the screen
    case "read_app":
      return null; // the reason names the app; its id says nothing to the person
    default: {
      const named = humanizeApprovalTitle(name, args).obj; // the title says this one already
      return (
        <PreviewBlock mono={false} text={Object.entries(args ?? {}).filter(([, v]) => v != null && v !== "" && v !== named)
          .map(([key, v]) => described(key, v)).join("\n")} />
      );
    }
  }
}

function Buttons({
  item,
  onApprove,
  runTask,
  primaryLabel,
  denyLabel = "No",
}: {
  item: ApprovalItem;
  onApprove: (decision: ApprovalDecision) => void;
  runTask?: { id: string; title: string } | null;
  primaryLabel: string;
  denyLabel?: string;
}) {
  const computer = item.name.startsWith("computer_");
  const gmail = isGmailWrite(item.name);
  const connector = item.category === "connector" || gmail || computer || item.name.startsWith("browser_");
  const offerStanding = !computer && !gmail && !!(runTask && item.standingTarget);
  return (
    <div className="approval-btns">
      <button className="btn approval-primary" title={computer ? undefined : "Allow this once (y)"} onClick={() => onApprove("once")}>
        {primaryLabel}
      </button>
      {offerStanding && (
        <button
          className="btn"
          title={`Always allow ${TOOL_VERBS[item.name]?.toLowerCase() || item.name} → ${item.standingTarget} for “${runTask?.title || "this automation"}” — revoke any time on its Automations page`}
          onClick={() => onApprove("always_task")}
        >
          Allow every time
        </button>
      )}
      {/* In a run context the task-persistent grant replaces the session-scoped one —
          a run session is ephemeral, and two adjacent "always" buttons would blur
          exactly the scope distinction §25 exists to draw. Same rule for run_shell:
          the command-scoped button below is the specific (safer) grant, so the
          tool-wide one stays out of the card. */}
      {/* save_skill: no session-wide "always" — every skill proposal gets its own review
          (SKILLS-SPEC §5: one gate, always). */}
      {!connector && !offerStanding && !/always asks/.test(item.reason || "") && item.name !== "run_shell" && item.name !== "save_skill" && (
        <button
          className="btn"
          title={`Always allow ${TOOL_VERBS[item.name]?.toLowerCase() || "steps like this"} for this session (a)`}
          onClick={() => onApprove("always_tool")}
        >
          Yes, always
        </button>
      )}
      {/* A destructive command (rm -r, git reset --hard…) asks every time by design, so
          the standing grant is not offered; the card's reason line says why. */}
      {item.name === "run_shell" && !/always asks/.test(item.reason || "") && (
        <button className="btn" title="Always allow this exact command for this session (a)" onClick={() => onApprove("always_command")}>
          Yes, always for this command
        </button>
      )}
      <span className="spacer" />
      <button className="btn quiet-deny" title={computer ? undefined : "Deny (n)"} onClick={() => onApprove("deny")}>
        {denyLabel}
      </button>
    </div>
  );
}

export function ApprovalCard({
  item,
  onApprove,
  runTask,
  compact = false,
}: {
  item: ApprovalItem;
  onApprove: (decision: ApprovalDecision) => void;
  // Present when this approval was raised inside an automation run — unlocks the
  // task-persistent "Allow every time" (in-app only, §25).
  runTask?: { id: string; title: string } | null;
  compact?: boolean;
}) {
  const [peek, setPeek] = useState(false);
  const title = approvalTitle(item.name, item.args);
  const scope = scopeNote(item.name, item.args, item.category);
  // "requires approval" is the engine's default boilerplate — only surface a real reason.
  const reason = item.reason && item.reason !== "requires approval" ? item.reason : "";
  const offerStanding = !!(runTask && item.standingTarget);
  const dock = compact ? " approval-dock" : "";

  // §35 compact row: routine workspace writes — one line, preview expands inline from the
  // tool args. Standing/grant flows keep the full card (they carry §25 consent weight).
  const content = changeText(item.args);
  if (FILE_WRITES.has(item.name) && !offerStanding && !item.resolved) {
    return (
      <div className={"approval approval-row" + dock} data-testid="approval-row">
        <div className="approval-row-line">
          <TitleText line={title} />
          {content && (
            <button className="approval-peek" onClick={() => setPeek((v) => !v)}>
              preview {peek ? "▴" : "▾"}
            </button>
          )}
          <span className="spacer" />
          <Buttons item={item} onApprove={onApprove} runTask={runTask} primaryLabel="Yes" />
        </div>
        {peek && content && <PreviewBlock text={content} />}
        {reason && <div className="approval-reason">{reason}</div>}
      </div>
    );
  }

  return (
    <div className={"approval" + (scope.external ? " approval-external" : "") + dock}>
      <div className="approval-top">
        <div className="approval-heading">
          <span className="approval-ico" title={`Tool: ${item.name}`}>
            <Icon name="shield" size={15} />
          </span>
          <TitleText line={title} />
        </div>
        <span className={"approval-scope" + (scope.external ? " out" : "")}>{scope.text}</span>
      </div>

      <ApprovalBody name={item.name} args={item.args} />
      {reason && <div className="approval-reason">{reason}</div>}

      {item.resolved ? (
        <div className="resolved">{RESOLVED_LABEL[item.resolved]}</div>
      ) : (
        <Buttons
          item={item}
          onApprove={onApprove}
          runTask={runTask}
          primaryLabel={approvalActionLabels(item.name).allow}
          denyLabel={approvalActionLabels(item.name).deny}
        />
      )}
    </div>
  );
}
