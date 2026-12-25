import { tr, useT } from "../i18n";
import { useEffect, useState } from "react";
import type { ApprovalDecision, Item } from "../types";
import { ApprovalCard, shortArgs } from "./ApprovalCard";
import { formatElapsed, humanizeAsk, humanizeRunning, humanizeTool, summarizeSteps, type HumanLine } from "../humanize";
import { Markdown } from "./Markdown";
import { ConnectorMessageCard } from "./ConnectorMessageCard";
import { Icon } from "./Icon";
import { QUESTION_SKIPPED } from "./InboxItemCard";
import { QUICK_QUESTIONS } from "./QuestionPage";
import { ReportProblem } from "./ReportProblem";

// Long user pastes swallow the transcript (owner ask 2026-07-30): clamp past a generous
// threshold with a more…/less… toggle. Normal typed messages never see the control; the
// full text still drives copy (BubbleMeta) and is what the model received.
const USER_CLAMP_CHARS = 1200;

function ClampedUserText({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  if (text.length <= USER_CLAMP_CHARS) return <>{text}</>;
  return (
    <>
      {open ? text : text.slice(0, USER_CLAMP_CHARS).trimEnd() + "…"}
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="block ml-auto mt-1.5 text-[12.5px] font-medium opacity-75 hover:opacity-100"
      >
        {open ? "less…" : "more…"}
      </button>
    </>
  );
}

// Hover affordances for a message bubble (FB-005): copy the raw text + the message's time.
// Lives in a ZERO-HEIGHT strip under the bubble (absolute, inside the transcript's 20px gap)
// so revealing it on group-hover never shifts the layout. `ts` is unix seconds — canonical
// messages carry it, pre-stamp history doesn't, so the time simply omits itself when absent.
function BubbleMeta({ text, ts, align }: { text: string; ts?: number; align: "left" | "right" }) {
  const [copied, setCopied] = useState(false);
  const when = typeof ts === "number" ? new Date(ts * 1000) : null;
  const copy = () => {
    // "Copied" only after the write actually lands — WebKit can reject outside a
    // trusted gesture, and claiming success on a silent no-op would gaslight the user.
    navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1200);
      })
      .catch(() => {});
  };
  return (
    <div className="relative h-0 select-none">
      <div
        className={
          "absolute top-1 flex items-center gap-1.5 text-[10.5px] leading-none text-faint whitespace-nowrap opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity " +
          (align === "right" ? "right-0" : "left-0")
        }
      >
        <button
          className="flex items-center cursor-pointer hover:text-muted"
          data-testid="bubble-copy"
          title="Copy message"
          onClick={copy}
        >
          {copied ? "Copied" : <Icon name="copy" size={11} />}
        </button>
        {when && (
          <span data-testid="bubble-ts" title={when.toLocaleString()}>
            {when.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
          </span>
        )}
      </div>
    </div>
  );
}

// Reasoning-model thinking text (model-layer roadmap item 4): a quiet disclosure —
// collapsed by default, the trace one click away. `live` = still streaming (pulsing label);
// App renders that variant above the transcript, this one rides a finalized assistant item.
export function ThinkingBlock({ text, live }: { text: string; live?: boolean }) {
  const [open, setOpen] = useState(!!live);
  return (
    <div className="thinking">
      <button
        className="thinking-head"
        onClick={() => setOpen((v) => !v)}
        data-testid="thinking-toggle"
      >
        <Icon name="chevronDown" size={12} className={"thinking-caret" + (open ? " open" : "")} />
        <span className={live ? "thinking-live" : undefined}>
          {live ? "Thinking…" : "Thought process"}
        </span>
      </button>
      {open && (
        <div className="thinking-body" data-testid="thinking-body">
          {text}
        </div>
      )}
    </div>
  );
}

type ToolItem = Extract<Item, { kind: "tool" }>;
type ApprovalItem = Extract<Item, { kind: "approval" }>;
type AssistantItem = Extract<Item, { kind: "assistant" }>;
type TurnItem = ToolItem | ApprovalItem | AssistantItem;

// TurnGroup (§33, absorbs §7's StepGroup): the whole user-message → final-answer span collapses
// as ONE disclosure — "N steps" — with the agent's narration (assistant text followed by more
// activity in the same turn) and humanized one-line steps interleaved inside. The final assistant
// text renders as a normal bubble OUTSIDE the group (see the flush logic in Transcript below).
// Approvals fold into their tool's row as a chip; an approval with no executed call (typically
// declined) keeps its own "Wanted to …" row. Raw args+result stay one click away per row.

type TurnRow =
  | { type: "narr"; text: string }
  | { type: "step"; tool: ToolItem; approval?: ApprovalItem }
  | { type: "ask"; approval: ApprovalItem };
type StepOrAsk = Exclude<TurnRow, { type: "narr" }>;

function buildRows(items: TurnItem[]): TurnRow[] {
  // First pass: tool rows in order; then pair each approval with the nearest same-name
  // tool that doesn't have one yet (approvals may stream before or after their call).
  const rows: TurnRow[] = items
    .filter((it): it is ToolItem | AssistantItem => it.kind !== "approval")
    // Thinking-only assistant items (no text) carry nothing narratable — skip the row.
    .filter((it) => it.kind !== "assistant" || it.text)
    .map((it) =>
      it.kind === "assistant" ? { type: "narr" as const, text: it.text } : { type: "step" as const, tool: it },
    );
  const approvals = items.filter((it): it is ApprovalItem => it.kind === "approval");
  for (const ap of approvals) {
    const at = items.indexOf(ap);
    let bestRow: Extract<TurnRow, { type: "step" }> | null = null;
    let bestDist = Infinity;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.kind !== "tool" || it.name !== ap.name) continue;
      const row = rows.find((r) => r.type === "step" && r.tool === it) as
        | Extract<TurnRow, { type: "step" }>
        | undefined;
      if (!row || row.approval) continue;
      const dist = Math.abs(i - at);
      if (dist < bestDist) {
        bestRow = row;
        bestDist = dist;
      }
    }
    if (bestRow && ap.resolved !== "deny") bestRow.approval = ap;
    else if (ap.resolved) {
      // No executed call to attach to (or it was declined) — the ask keeps its own row,
      // placed where the approval sat in the stream.
      const after = items.slice(0, at).filter((it) => it.kind !== "approval").length;
      rows.splice(after, 0, { type: "ask", approval: ap });
    }
  }
  return rows;
}

function approvalChip(resolved: ApprovalDecision | undefined) {
  if (resolved === "deny")
    return <span className="text-[10.5px] px-1.5 rounded-full bg-dangerSoft text-danger shrink-0">✕ declined</span>;
  return (
    <span
      className="text-[10.5px] px-1.5 rounded-full bg-okSoft text-ok shrink-0"
      title={resolved ? `approved · ${resolved.replace(/_/g, " ")}` : "approved"}
    >
      ✓ approved
    </span>
  );
}

function LineText({ line }: { line: HumanLine }) {
  return (
    <span className="min-w-0 text-[13px] leading-relaxed">
      <span className="text-muted">{line.pre}</span>
      {line.obj && <span className="text-ink">{line.obj}</span>}
      {line.post && <span className="text-muted">{line.post}</span>}
    </span>
  );
}

function StepRow({ tool, approval }: { tool: ToolItem; approval?: ApprovalItem }) {
  const [raw, setRaw] = useState(false);
  const running = tool.status === "…";
  // An address Mimi made up is sent back to it ("not_opened"): a detour, not a failure.
  const failed = tool.status !== "ok" && tool.status !== "not_opened" && !running;
  const unopened =
    (tool.name === "web_fetch" || tool.name === "browser_read_url") &&
    (tool.status === "not_opened" || !!tool.preview?.startsWith('{"error"'));
  return (
    <div>
      <div className="group flex items-baseline gap-2 px-2 py-0.5 rounded-lg hover:bg-paper" data-testid="turn-step">
        <span className={"w-3.5 text-center text-[10px] shrink-0 " + (failed ? "text-danger" : running ? "text-accent" : "text-ok")}>
          {running ? <span className="spinner" data-testid="step-running" /> : "●"}
        </span>
        <LineText
          line={
            // A refused load must not read as a success — "Used skill:" is the trust line
            // (SKILLS-SPEC §4.1 #4), so a blocked attempt gets honest wording instead.
            tool.name === "load_skill" && tool.preview?.includes('"error"')
              ? { pre: "Tried skill: ", obj: String(tool.args?.name ?? ""), post: " — not available" }
              : running
                ? humanizeRunning(tool.name, tool.args, !!approval && !approval.resolved)
                : unopened
                  ? { ...humanizeTool("web_fetch", tool.args), pre: "Could not open a web page — " }
                  : humanizeTool(tool.name, tool.args)
          }
        />
        {approval?.resolved && approvalChip(approval.resolved)}
        {!!tool.standingRule && (
          <span
            className="text-[10.5px] px-1.5 rounded-full bg-tealSoft text-tealInk shrink-0"
            data-testid="tool-standing-rule"
            title={`Auto-allowed by this automation's standing approval: ${tool.standingRule}. Revoke on its Automations page.`}
          >
            auto-allowed
          </span>
        )}
        {/* Written first by the tool itself; what a script prints comes after it. */}
        {!!tool.preview?.startsWith('{"closed_box": true') && (
          <span
            className="text-[10.5px] px-1.5 rounded-full bg-tealSoft text-tealInk shrink-0"
            data-testid="tool-closed-box"
            title="Ran without asking, with no internet, no saved keys and only this chat's folders."
          >
            closed box
          </span>
        )}
        {!!tool.hidden && (
          <span
            className="text-[11px] text-warnInk shrink-0"
            data-testid="tool-hidden-count"
            title="Removed by your privacy filters before the agent saw the results — agents get no trace of these."
          >
            {tool.hidden} hidden
          </span>
        )}
        {failed && <span className="text-[11px] text-danger shrink-0">{tool.status}</span>}
        {!running && (
          <button
            className="ml-auto shrink-0 text-[11px] text-faint opacity-0 group-hover:opacity-100 cursor-pointer"
            onClick={() => setRaw((v) => !v)}
          >
            raw
          </button>
        )}
      </div>
      {running && tool.progress && (
        // One line per agent while Mimi watches a team; one line for a single long step.
        <div className="ml-8 mr-2 text-[12px] text-faint" data-testid="step-progress" title={tool.progress}>
          {tool.progress.split("\n").map((line, i) => (
            <div className="truncate" key={i}>{line}</div>
          ))}
        </div>
      )}
      {raw && (
        <pre className="ml-8 mr-2 my-1 px-2.5 py-1.5 rounded-lg border border-line bg-paper font-mono text-[11.5px] leading-relaxed text-muted whitespace-pre-wrap break-words max-h-56 overflow-auto">
          {`${tool.name}  ${shortArgs(tool.args)}`}
          {tool.preview ? `\n→ ${tool.preview.length > 1500 ? tool.preview.slice(0, 1500) + "\n…" : tool.preview}` : ""}
        </pre>
      )}
    </div>
  );
}

// A run of steps between two pieces of narration folds into ONE line — "Read 3 files, ran a
// command" — expandable to the individual humanized rows. The step still running is never
// hidden: it renders below the summary with its spinner, so the reader always sees which
// stage the model is at.
function ActivityGroup({ steps, live }: { steps: StepOrAsk[]; live?: boolean }) {
  const [open, setOpen] = useState(false);
  const running = live ? steps.find((r) => r.type === "step" && r.tool.status === "…") : undefined;
  const done = steps.filter((r) => r !== running);
  const row = (r: StepOrAsk, i: number) =>
    r.type === "ask" ? (
      <div className="flex items-baseline gap-2 px-2 py-0.5" key={i} data-testid="turn-ask">
        <span className={"w-3.5 text-center text-[10px] shrink-0 " + (r.approval.resolved === "deny" ? "text-danger" : "text-ok")}>●</span>
        <LineText line={humanizeAsk(r.approval.name, r.approval.args)} />
        {approvalChip(r.approval.resolved)}
      </div>
    ) : (
      <StepRow tool={r.tool} approval={r.approval} key={i} />
    );
  return (
    <div data-testid="turn-activity">
      {done.length === 1 ? (
        row(done[0], 0)
      ) : done.length > 1 ? (
        <>
          <button
            type="button"
            className="activity-head flex items-center gap-2 px-2 py-0.5 rounded-lg text-[12.5px] text-faint hover:text-muted hover:bg-paper cursor-pointer w-full text-left"
            onClick={() => setOpen((v) => !v)}
            data-testid="turn-activity-summary"
          >
            <span className={"chev inline-block transition-transform" + (open ? " rotate-90" : "")}>›</span>
            <span>{summarizeSteps(done.map((r) => (r.type === "step" ? r.tool.name : `ask:${r.approval.name}`)))}</span>
          </button>
          {open && <div className="ml-1.5 pl-2 border-l-2 border-line flex flex-col gap-0.5">{done.map(row)}</div>}
        </>
      ) : null}
      {running && row(running, -1)}
    </div>
  );
}

function useElapsed(since: number | null | undefined, ticking: boolean): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!since || !ticking) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [since, ticking]);
  return since ? formatElapsed(now - since) : "";
}

function TurnGroup({
  items,
  onApprove,
  runTask,
  unattended,
  live,
  since,
  duration,
  streamingText,
}: {
  items: TurnItem[];
  onApprove?: (decision: ApprovalDecision, approvalId?: string) => void;
  runTask?: { id: string; title: string } | null;
  unattended?: boolean;
  live?: boolean;
  // ms epoch when the live turn began — drives the "Working for 1m 24s" clock.
  since?: number | null;
  // seconds a finished turn took (from the surrounding message timestamps), when known.
  duration?: number;
  // Sub-threshold streamed text belongs to THIS group (§33 ref #3): the quiet line under
  // the steps while live; on the header only if the reader folded the turn.
  streamingText?: string;
}) {
  // A live turn is OPEN — narration and the current step in view, the way a coding agent
  // shows its work (owner ask 2026-09-05; supersedes the collapsed default of 2026-07-14).
  // A finished turn folds to one line; the answer bubble below it is what matters then.
  const rows = buildRows(items);
  const tools = items.filter((it): it is ToolItem => it.kind === "tool");
  const running = live || tools.some((t) => t.status === "…");
  const [userToggle, setUserToggle] = useState<boolean | null>(null);
  const open = userToggle ?? running;
  const lastNarr = [...items].reverse().find((it): it is AssistantItem => it.kind === "assistant");
  const liveLine = streamingText || lastNarr?.text || "";
  const elapsed = useElapsed(since, running);

  const nSteps = rows.filter((r) => r.type !== "narr").length;
  const declined = items.filter((it) => it.kind === "approval" && it.resolved === "deny").length;
  const hiddenTotal = tools.reduce((n, t) => n + (t.hidden || 0), 0);
  const stepsLabel = nSteps === 1 ? tr("1 step") : tr("{n} steps").replace("{n}", String(nSteps));
  const head = running
    ? elapsed
      ? tr("Working for {time}").replace("{time}", elapsed)
      : "Working…"
    : duration
      ? tr("Worked for {time}").replace("{time}", formatElapsed(duration * 1000))
      : stepsLabel;

  // Consecutive steps fold into one activity line; narration stays a paragraph between them.
  const blocks: Array<{ narr: string } | { steps: StepOrAsk[] }> = [];
  for (const row of rows) {
    if (row.type === "narr") blocks.push({ narr: row.text });
    else {
      const last = blocks[blocks.length - 1];
      if (last && "steps" in last) last.steps.push(row);
      else blocks.push({ steps: [row] });
    }
  }

  return (
    <details className={"stepgroup" + (running ? " stepgroup-live" : "")} open={open}>
      <summary
        className="stepgroup-head flex items-center gap-2 py-0.5 cursor-pointer select-none text-[12.5px] text-faint hover:text-muted"
        onClick={(e) => {
          e.preventDefault(); // drive open/closed from state, not the native toggle
          setUserToggle(!open);
        }}
      >
        <span className={"chev inline-block transition-transform" + (open ? " rotate-90" : "")}>›</span>
        {running && <span className="spinner" data-testid="turn-running" />}
        <span>
          <span data-testid="turn-head">{head}</span>
          {(running || duration) && <span> · {stepsLabel}</span>}
          {declined > 0 && (
            <>
              {" · "}
              <span className="text-danger" data-testid="stepgroup-declined">
                {declined} declined
              </span>
            </>
          )}
          {hiddenTotal > 0 && (
            <>
              {" · "}
              <span className="text-warnInk" data-testid="stepgroup-hidden">
                {hiddenTotal} hidden by your filters
              </span>
            </>
          )}
        </span>
        {running && !open && liveLine && (
          <span className="min-w-0 flex-1 truncate" data-testid="turn-live-line">
            · {liveLine}
          </span>
        )}
      </summary>
      {open && (
        <div className="ml-1.5 mt-1 pl-2 border-l-2 border-line flex flex-col gap-1">
          {blocks.map((b, i) =>
            "narr" in b ? (
              <div className="turn-narr px-2 py-1 text-[13px] text-muted max-w-[72ch]" key={i} data-testid="turn-narration">
                <Markdown text={b.narr} />
              </div>
            ) : (
              <ActivityGroup steps={b.steps} live={running && i === blocks.length - 1} key={i} />
            ),
          )}
          {!unattended &&
            onApprove &&
            items
              .filter((it): it is ApprovalItem => it.kind === "approval" && !it.resolved)
              .map((ap, i) => (
                <div className="px-2 py-1" key={ap.approvalId ?? "ask-" + i} data-testid="inline-approval">
                  <ApprovalCard item={ap} runTask={runTask} compact
                    onApprove={ap.approvalId ? (decision) => onApprove(decision, ap.approvalId) : onApprove} />
                </div>
              ))}
          {streamingText && (
            <div
              className="turn-narr px-2 py-1 text-[13px] text-muted max-w-[72ch]"
              data-testid="turn-live-stream"
            >
              <Markdown text={streamingText} />
              <span className="stream-cursor">▍</span>
            </div>
          )}
        </div>
      )}
    </details>
  );
}

// -- questions Mimi asked, with the answers -----------------------------------

interface Answered {
  sections: { title: string; rows: { question: string; answer: string[] }[] }[];
  answered: number;
  open: string[];
}

/** What the person answered in a finished ask_user step; null when there is nothing to read back
 *  (skipped, or ended by a message). The same words live and in a conversation opened again. */
function answersIn(item: Item): Answered | null {
  if (item.kind !== "tool" || item.name !== "ask_user" || !item.preview) return null;
  let result: any;
  try {
    result = JSON.parse(item.preview);
  } catch {
    return null;
  }
  const asked: any[] = Array.isArray(item.args?.questions) ? item.args.questions : [];
  const answers: Record<string, string | string[]> = result?.answers
    ?? (result?.answer && !result.error && result.answer !== QUESTION_SKIPPED ? { [item.args?.question ?? ""]: result.answer } : {});
  const sections: Answered["sections"] = [];
  for (const [key, answer] of Object.entries(answers)) {
    // The names an answer comes back under: see _set_keys in coworker/tools/ask.py.
    const q = asked.find((q) => q && [q.question, q.header, `${q.section}: ${q.question}`].includes(key));
    const title = String(q?.section ?? "");
    if (!sections.length || sections[sections.length - 1].title !== title) sections.push({ title, rows: [] });
    sections[sections.length - 1].rows.push({ question: String(q?.question ?? key), answer: [answer].flat().map(String) });
  }
  return sections.length ? { sections, answered: Object.keys(answers).length, open: result.unanswered ?? [] } : null;
}

function AnsweredQuestions({ sections, answered, open }: Answered) {
  const t = useT();
  const total = answered + open.length;
  const heading = "text-[14px] font-semibold text-ink mt-5 mb-2 first:mt-0";
  const list = (
    <div className="max-w-[68ch] border-s-2 border-line ps-4 text-[14px] leading-relaxed [overflow-wrap:anywhere]">
      {sections.map((section, i) => (
        <div className="mt-5 first:mt-0" key={i}>
          {section.title && <h4 className={heading} data-no-translate dir="auto">{section.title}</h4>}
          <dl className="space-y-3" data-no-translate>
            {section.rows.map((row, j) => (
              <div key={j}>
                <dt className="text-[13px] text-muted" dir="auto">{row.question}</dt>
                {row.answer.map((a, k) => <dd className="text-ink whitespace-pre-wrap" dir="auto" key={k}>{a}</dd>)}
              </div>
            ))}
          </dl>
        </div>
      ))}
      {open.length > 0 && (
        <>
          <h4 className={heading}>{t("Not answered")}</h4>
          <ul className="text-[13px] text-muted space-y-1" data-no-translate>
            {open.map((question) => <li key={question} dir="auto">{question}</li>)}
          </ul>
        </>
      )}
    </div>
  );
  if (total <= QUICK_QUESTIONS) return list;
  return (
    <details className="group">
      <summary className="stepgroup-head flex items-center gap-2 py-0.5 cursor-pointer select-none text-[13px] text-muted hover:text-ink">
        <span className="chev inline-block transition-transform group-open:rotate-90">›</span>
        <span>{t("You answered {n} of {total} questions").replace("{n}", String(answered)).replace("{total}", String(total))}</span>
      </summary>
      <div className="ms-1.5 mt-3">{list}</div>
    </details>
  );
}

interface Props {
  items: Item[];
  onApprove: (decision: ApprovalDecision, approvalId?: string) => void;
  // For the inline approval card: the automation this session runs for (standing grants).
  runTask?: { id: string; title: string } | null;
  // Unattended sessions park approvals in the Inbox; the card is not shown inline.
  unattended?: boolean;
  // The session's live flag. While true, the FINAL run's trailing assistant text is still
  // narration (status), not the answer — promoting it early made each line flash as a full
  // ASSISTANT bubble and then vanish into the group when the next tool call arrived
  // (owner report 2026-07-13). The answer bubble appears once, when the turn ends.
  running?: boolean;
  // ms epoch when the live turn began (the sidecar's running_since) — the turn's clock.
  since?: number | null;
  // Sub-threshold streamed text (streamGate mode "quiet") — handed to the live turn group.
  streamingText?: string;
  // Re-run the failed turn (no new user message). Offered only on a retriable notice that
  // is the transcript tail of an idle session — anywhere else the error is history.
  onRetry?: () => void;
  /** Take up a turn that stopped before its end. */
  onContinue?: () => void;
  retryNeedsCredits?: boolean;
  onOpenActivity?: (site: "global" | "cn") => void;
  // MEMORY-SPEC §5.1: undo a just-announced write. `previous` (set when the write was
  // an edit) is the text to restore; without it the memory is deleted.
  onUndoMemory?: (id: number, previous?: string) => void;
  // "Visualize this task": ask for a diagram of the task that just finished. Offered once, under
  // the tail of an idle session whose last turn did real work (tool calls) — a plain chat
  // reply has no process to draw.
  onShowMe?: () => void;
}

// Is the transcript tail a finished turn with activity, followed only by its answer?
export function showMeAnchor(items: Item[]): boolean {
  let sawTool = false;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === "tool") sawTool = true;
    else if (it.kind === "user") return sawTool;
    else if (it.kind !== "assistant" && !(it.kind === "notice" && it.tone === "info") && !(it.kind === "approval" && it.resolved)) return false;
  }
  return false;
}

// The transcript index whose notice gets the Retry or Continue button: the tail notice that has one, looking
// through info notices after it (model switches must not consume the retry — switching
// models and THEN retrying is the intended recovery path). -1 when the tail is anything else.
export function retryAnchor(items: Item[]): number {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind !== "notice") return -1;
    if (it.retriable || it.goOn) return i;
    if (it.tone !== "info") return -1;
  }
  return -1;
}

export function Transcript({ items, onApprove, runTask, unattended, running, since, streamingText, onRetry, onContinue, retryNeedsCredits, onOpenActivity, onUndoMemory, onShowMe }: Props) {
  const t = useT();
  // §33 grouping: a turn = the maximal run of assistant/tool/resolved-approval items between
  // breakers (user, connector, notices, plan/dir requests…). Trailing assistant texts are the
  // ANSWER and render as bubbles after the group; interior assistant texts are narration and
  // stay inside. A run with no activity at all is just bubbles (unchanged chat behavior).
  const blocks: Array<{ turn: TurnItem[]; live?: boolean } | { item: Item; i: number }> = [];
  let run: TurnItem[] = [];
  const flush = (live = false) => {
    if (!run.length) return;
    const turn = [...run];
    run = [];
    const answers: AssistantItem[] = [];
    // A live run with tool activity keeps its trailing text inside as the status line;
    // a live run with NO activity is a plain streaming reply — bubbles, as ever.
    const keepTrailing = live && turn.some((it) => it.kind !== "assistant");
    if (!keepTrailing)
      while (turn.length && turn[turn.length - 1].kind === "assistant")
        answers.unshift(turn.pop() as AssistantItem);
    if (turn.some((it) => it.kind !== "assistant")) blocks.push({ turn, live });
    else turn.forEach((t) => blocks.push({ item: t, i: -1 }));
    answers.forEach((a) => blocks.push({ item: a, i: -1 }));
  };
  items.forEach((item, i) => {
    // A pending approval stays in the run too: its card renders at the point it happened,
    // like Claude Code (owner ask 2026-09-17), and the run's narration keeps its place.
    // What a person answered is their part of the conversation, not one more step of the work.
    if ((item.kind === "tool" && !answersIn(item)) || item.kind === "assistant" || item.kind === "approval")
      run.push(item);
    else if (
      // Other PENDING interactive items render in the composer head and nothing here — if
      // they broke the run, the trailing narration would flash into an answer bubble
      // exactly while the user is being asked to decide.
      (item.kind === "dirreq" || item.kind === "planreq" || item.kind === "question") &&
      !item.resolved
    ) {
      return;
    } else {
      flush();
      blocks.push({ item, i });
    }
  });
  flush(!!running);

  const lastTurnIndex = blocks.reduce((acc, b, i) => ("turn" in b ? i : acc), -1);
  const lastUserIndex = blocks.reduce((acc, b, i) => ("item" in b && (b.item.kind === "user" || b.item.kind === "connector") ? i : acc), -1);
  // A retry or progress notice is not a turn ending. Keep that task's activity
  // open while the model works on the next step after the notice.
  const latest = blocks[lastTurnIndex];
  if (running && latest && "turn" in latest && lastTurnIndex > lastUserIndex) latest.live = true;
  // A finished turn's duration: the user message before it to the answer after it (tool
  // items carry no timestamps; the messages around them do).
  const tsAt = (bi: number) => {
    const b = blocks[bi];
    const it = b && "item" in b ? b.item : undefined;
    return it && (it.kind === "user" || it.kind === "assistant") && typeof it.ts === "number" ? it.ts : undefined;
  };
  const durationOf = (bi: number) => {
    let start: number | undefined;
    for (let i = bi - 1; i >= 0 && start === undefined; i--) {
      const b = blocks[i];
      if ("item" in b && b.item.kind === "user") start = tsAt(i);
      else if ("turn" in b || ("item" in b && b.item.kind !== "assistant")) break;
    }
    const end = tsAt(bi + 1);
    return start && end && end > start ? Math.round(end - start) || undefined : undefined;
  };
  return (
    <div className="transcript">
      {blocks.map((block, bi) => {
        if ("turn" in block)
          return (
            <TurnGroup
              items={block.turn}
              onApprove={onApprove}
              runTask={runTask}
              unattended={unattended}
              live={block.live}
              since={block.live ? since : undefined}
              duration={block.live ? undefined : durationOf(bi)}
              streamingText={block.live && bi === lastTurnIndex ? streamingText : undefined}
              key={bi}
            />
          );
        const { item } = block;
        switch (item.kind) {
          case "connector":
            return <ConnectorMessageCard source={item.source} key={bi} />;
          case "user":
            return (
              <div className="group self-end max-w-[78%] flex flex-col items-end" key={bi}>
                <div
                  className="bubble-user px-3.5 py-2.5 rounded-[14px_14px_4px_14px] bg-solid text-onSolid text-[14.5px] leading-relaxed whitespace-pre-wrap"
                  data-no-translate
                >
                  {item.attachments && item.attachments.length > 0 && (
                    <div className="bubble-attachments">
                      {item.attachments.map((a, i) =>
                        a.kind === "image" ? (
                          <img key={i} className="msg-img" src={a.data_url} alt={a.name} />
                        ) : (
                          <span key={i} className="msg-file"><Icon name="file" size={12} className="inline-block align-[-2px]" /> {a.name}</span>
                        ),
                      )}
                    </div>
                  )}
                  <ClampedUserText text={item.text} />
                </div>
                <BubbleMeta text={item.text} ts={item.ts} align="right" />
              </div>
            );
          case "tool":
            return <AnsweredQuestions {...answersIn(item)!} key={bi} />;
          case "assistant":
            // Thinking-only item (stopped mid-reasoning): just the disclosure, no bubble.
            if (!item.text && item.reasoning)
              return (
                <div key={bi}>
                  <ThinkingBlock text={item.reasoning} />
                </div>
              );
            return (
              <div className="group bubble-assistant" key={bi}>
                {item.reasoning && <ThinkingBlock text={item.reasoning} />}
                <Markdown text={item.text} />
                <BubbleMeta text={item.text} ts={item.ts} align="left" />
              </div>
            );
          case "dirreq":
            if (!item.resolved) return null;
            return (
              <div className="approval-inline" key={bi}>
                <span className={"status " + (item.resolved === "granted" ? "ok" : "denied")}>
                  {item.resolved === "granted" ? "✓" : "✕"}
                </span>
                <span>{item.resolved === "granted" ? "Granted folder access" : "Declined folder access"}</span>
                {item.path && <span className="dim">{item.path}</span>}
              </div>
            );
          case "planreq":
            if (!item.resolved) return null; // pending plan renders in the composer head
            return (
              <div className="bubble-assistant" key={bi}>
                <div className="who">proposed plan</div>
                <Markdown text={item.plan} />
                <div className="approval-inline">
                  <span className={"status " + (item.resolved === "approved" ? "ok" : "denied")}>
                    {item.resolved === "approved" ? "✓" : "✕"}
                  </span>
                  <span>{item.resolved === "approved" ? "Plan approved" : "Sent back with feedback"}</span>
                </div>
              </div>
            );
          case "notice":
            return (
              <div className={"notice " + (item.tone === "warn" ? "warn" : "")} key={bi}>
                {item.text}
                {item.activitySite && onOpenActivity && (
                  <button className="link ml-2" onClick={() => onOpenActivity(item.activitySite!)}>{t("Activity")}</button>
                )}
                {item.retriable && !running && onRetry && block.i === retryAnchor(items) && (
                  <button className="btn ml-2" data-testid="notice-retry" onClick={onRetry}>
                    {retryNeedsCredits ? t("Retry with credits if needed") : t("Retry")}
                  </button>
                )}
                {item.goOn && !running && onContinue && block.i === retryAnchor(items) && (
                  <button className="btn ml-2" data-testid="notice-continue" onClick={onContinue}>{t("Continue")}</button>
                )}
                {item.retriable && block.i === retryAnchor(items) && (
                  <ReportProblem error={item.text} context="conversation" />
                )}
              </div>
            );
          // §5.1 save notice: quiet, inline, and it STAYS — the user reads it in place
          // and can undo whenever they get to it.
          case "memory":
            return (
              <div
                className="notice flex items-center gap-2 text-left"
                data-testid="memory-notice"
                key={bi}
              >
                {item.undone ? (
                  <span data-testid="memory-notice-undone">
                    {item.previous ? "Okay — put back the way it was." : "Okay — forgotten."}
                  </span>
                ) : (
                  <>
                    <span className="min-w-0">
                      <span className="font-medium">
                        {item.previous ? "I've updated what I remember" : "I'll remember that"}
                      </span>
                      {item.text ? <span className="text-muted"> — {item.text}</span> : null}
                    </span>
                    {onUndoMemory && (
                      <button
                        className="btn ml-auto shrink-0"
                        data-testid="memory-notice-undo"
                        onClick={() => onUndoMemory(item.id, item.previous)}
                      >
                        Undo
                      </button>
                    )}
                  </>
                )}
              </div>
            );
          default:
            return null;
        }
      })}
      {!running && onShowMe && showMeAnchor(items) && (
        <div className="show-me-row">
          <button className="btn" data-testid="show-me" onClick={onShowMe}>
            {t("Visualize this task")}
          </button>
        </div>
      )}
    </div>
  );
}
