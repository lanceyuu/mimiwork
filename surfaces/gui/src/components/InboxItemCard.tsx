import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useT } from "../i18n";
import { ConfirmDialog } from "./ConfirmDialog";
import { Markdown } from "./Markdown";
import {
  givenAnswers,
  loadAnswers,
  QUICK_QUESTIONS,
  QuestionPage,
  RecommendedTag,
  saveAnswers,
  type Answer,
} from "./QuestionPage";
import type { InboxItem } from "../api";
import type { QuestionOption } from "../types";
import {
  approvalActionLabels,
  approvalTitle,
  ApprovalBody,
  isGmailWrite,
  scopeNote,
  TitleText,
} from "./ApprovalCard";

// One Inbox item, rendered identically in the Inbox list and inline in its own session view
// (answer-in-context). Resolving either place hits the same item id — first responder wins.
// Questions (ask_user) mirror Claude Code's AskUserQuestion: optional quick-reply options + an
// always-available free-text escape, with optional multi-select. OPE-51 adds rich options
// ({label, description, recommended, preview}) and grouped questions (a stepper) — plain-string
// options and single questions render exactly as before. More than four questions open as a page
// (QuestionPage).

// Shared styles (mock parity — same language as SourcesDrawer/PersonaView).
const SEC = "text-[11px] text-faint font-semibold";

// Closing a question still answers it: the agent is suspended on ask_user, and a card that
// just vanished would leave the turn hanging. This line is what the agent (and the
// transcript) sees instead of a choice.
export const QUESTION_SKIPPED = "Skipped — use your own judgement";
const BTN_PRIMARY =
  "px-3 py-1.5 rounded-lg bg-ink text-paper text-[12.5px] font-medium hover:brightness-105 disabled:opacity-40 disabled:hover:brightness-100";
const BTN_BORDERED =
  "px-3 py-1.5 rounded-lg border border-line bg-paper text-[12.5px] hover:border-lineStrong";
// §35 approval buttons: blue border for the primary, quiet Deny (matches ApprovalCard).
const BTN_ACCENT =
  "px-3 py-1.5 rounded-lg border border-accent text-accent text-[12.5px] font-semibold hover:bg-accentSoft";
const BTN_QUIET = "px-3 py-1.5 text-[12.5px] text-faint hover:text-danger";
const OPT_BASE =
  "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border text-[13px] transition-colors";
const OPT_OFF = "border-line bg-paper text-ink hover:border-accent hover:bg-accentSoft/50";
const OPT_ON = "border-accent bg-accentSoft text-accent font-medium";
const INPUT =
  "flex-1 min-w-0 rounded-lg bg-paper border border-line px-3 py-2 text-[13px] text-ink placeholder:text-faint outline-none focus:border-lineStrong";
// Rich options stack as full-width rows (pills can't hold a description line).
const ROW_BASE = "w-full text-left rounded-lg border px-3 py-2 transition-colors";
const ROW_OFF = "border-line bg-paper hover:border-accent hover:bg-accentSoft/50";
const ROW_ON = "border-accent bg-accentSoft";

/** `false` means the answer did not arrive; a page of answers then stays open. */
type OnResolve = (id: string, resolution: string) => void | Promise<boolean>;

// -- question normalization ---------------------------------------------------

interface NormOption {
  label: string;
  description: string;
  recommended: boolean;
  preview: string;
}

const normOption = (o: QuestionOption): NormOption =>
  typeof o === "string"
    ? { label: o, description: "", recommended: false, preview: "" }
    : {
        label: o.label || "",
        description: o.description || "",
        recommended: !!o.recommended,
        preview: o.preview || "",
      };

export interface QSpec {
  /** What the answer is filed under. */
  key: string;
  question: string;
  section: string;
  header: string;
  options: NormOption[];
  allowText: boolean;
  multi: boolean;
}

// The item's question steps: the grouped `questions` list, or the singular fields as one step.
function specsFor(item: InboxItem): QSpec[] {
  const grouped = item.questions || [];
  if (grouped.length)
    return grouped.map((q) => ({
      key: q.key || q.header || q.question,
      question: q.question,
      section: q.section || "",
      header: q.header || "",
      options: (q.options || []).map(normOption),
      allowText: q.allow_text !== false,
      multi: !!q.multi,
    }));
  return [
    {
      key: item.title,
      question: item.title,
      section: "",
      header: item.header || "",
      options: (item.options || []).map(normOption),
      allowText: item.allow_text !== false,
      multi: !!item.multi,
    },
  ];
}

// -- one question (options + free-text escape) --------------------------------

function QuestionBlock({ spec, onAnswer }: { spec: QSpec; onAnswer: (a: string) => void }) {
  const [selected, setSelected] = useState<string[]>([]);
  const [text, setText] = useState("");
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const { options, multi } = spec;
  // Any description/preview upgrades pills to stacked rows; any preview adds the side pane.
  const rich = options.some((o) => o.description || o.preview);
  const hasPreview = options.some((o) => o.preview);

  const pick = (o: NormOption) => {
    if (multi)
      setSelected((s) => (s.includes(o.label) ? s.filter((x) => x !== o.label) : [...s, o.label]));
    else onAnswer(o.label); // single-select answers immediately (pill behavior, unchanged)
  };

  // The pane follows hover/focus, falls back to the selected option, then the first preview.
  const selIdx = options.findIndex((o) => selected.includes(o.label));
  const previewIdx =
    hoverIdx ?? (selIdx >= 0 && options[selIdx].preview ? selIdx : options.findIndex((o) => o.preview));
  const preview = previewIdx >= 0 ? options[previewIdx].preview : "";

  const optionRows = (
    <div className={hasPreview ? "flex flex-col gap-2 min-w-0 sm:w-[46%] shrink-0" : "flex flex-col gap-2 mt-2.5"}>
      {options.map((o, i) => {
        const on = selected.includes(o.label);
        return (
          <button
            key={o.label + i}
            className={ROW_BASE + " " + (on ? ROW_ON : ROW_OFF)}
            onMouseEnter={() => setHoverIdx(i)}
            onMouseLeave={() => setHoverIdx(null)}
            onFocus={() => setHoverIdx(i)}
            onBlur={() => setHoverIdx(null)}
            onClick={() => pick(o)}
          >
            <span
              className={
                "flex items-center gap-2 text-[13px] " + (on ? "text-accent font-medium" : "text-ink font-medium")
              }
            >
              {multi && on && <span className="text-accent text-[11px] leading-none">✓</span>}
              <span className="min-w-0 truncate">{o.label}</span>
              {o.recommended && <RecommendedTag />}
            </span>
            {o.description && (
              <span className="block text-[12px] text-muted mt-0.5 leading-snug">{o.description}</span>
            )}
          </button>
        );
      })}
    </div>
  );

  return (
    <>
      {options.length > 0 &&
        (hasPreview ? (
          // Two-pane: options left, preview right; stacks vertically on narrow widths.
          <div className="flex flex-col sm:flex-row gap-3 mt-2.5">
            {optionRows}
            <pre
              data-testid="question-preview"
              className="flex-1 min-w-0 rounded-lg border border-line bg-paper p-3 text-[12px] leading-relaxed font-mono whitespace-pre overflow-auto max-h-72 text-ink"
            >
              {preview}
            </pre>
          </div>
        ) : rich ? (
          optionRows
        ) : (
          // Plain-string options: today's pills, untouched.
          <div className="flex flex-wrap gap-2 mt-2.5">
            {options.map((o) => {
              const on = selected.includes(o.label);
              return (
                <button
                  key={o.label}
                  className={OPT_BASE + " " + (on ? OPT_ON : OPT_OFF)}
                  onClick={() => pick(o)}
                >
                  {multi && on && <span className="text-accent text-[11px] leading-none">✓</span>}
                  {o.label}
                </button>
              );
            })}
          </div>
        ))}
      {multi && options.length > 0 && (
        <div className="mt-2.5">
          <button
            className={BTN_PRIMARY}
            disabled={!selected.length}
            onClick={() => onAnswer(selected.join(", "))}
          >
            Send{selected.length ? ` (${selected.length})` : ""}
          </button>
        </div>
      )}
      {(spec.allowText || options.length === 0) && (
        <div className="flex items-center gap-2 mt-2.5">
          <input
            className={INPUT}
            placeholder={options.length ? "Or type your own answer…" : "Your answer…"}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && text.trim()) onAnswer(text);
            }}
          />
          <button className={BTN_PRIMARY} disabled={!text.trim()} onClick={() => onAnswer(text)}>
            Send
          </button>
        </div>
      )}
    </>
  );
}

// A revision needs instructions. A normal one-click answer would submit
// "Send back with a comment" before the reviewer could enter the comment.
function DraftReview({ question, respond, chip }: {
  question: string;
  respond: (answer: string) => void;
  chip?: ReactNode;
}) {
  const t = useT();
  const [comment, setComment] = useState("");
  const [editing, setEditing] = useState(false);
  const [heading, ...paragraphs] = question.split("\n\n");
  // The designer's note for this step comes first when there is one (_person_asker writes it).
  const CHECK = "What to check: ";
  const check = paragraphs[0]?.startsWith(CHECK) ? paragraphs.shift()!.slice(CHECK.length) : "";
  return (
    <div data-testid="agent-review">
      <h3 className="font-semibold text-[14px]">{heading}</h3>
      {check && <p className="mt-1 text-[12.5px] text-muted" data-testid="agent-review-check">
        <span className="font-medium">{t("What to check")}</span> <span data-no-translate>{check}</span>
      </p>}
      <div className="agent-review-draft my-2 max-h-[36vh] overflow-y-auto [overflow-wrap:anywhere] text-[13px]"
        data-no-translate tabIndex={0}><Markdown text={paragraphs.join("\n\n")} /></div>
      {chip}
      {editing && (
        <label className="block my-2 text-[13px]">
          {t("What should change?")}
          <textarea className={INPUT + " block w-full mt-1"} rows={2} autoFocus
            value={comment} onChange={(e) => setComment(e.target.value)} />
        </label>
      )}
      <div className="flex items-center flex-wrap gap-2 mt-2">
        {editing ? (
          <>
            <button className={BTN_PRIMARY} disabled={!comment.trim()}
              onClick={() => respond("Send back: " + comment.trim())}>{t("Send back")}</button>
            <button className={BTN_BORDERED} onClick={() => setEditing(false)}>{t("Cancel")}</button>
          </>
        ) : (
          <>
            <button className={BTN_BORDERED} onClick={() => respond("Approve")}>{t("Approve draft")}</button>
            <button className={BTN_BORDERED} onClick={() => setEditing(true)}>{t("Request changes")}</button>
          </>
        )}
        <button className={BTN_QUIET} onClick={() => respond("Stop the run")}>{t("Stop the run")}</button>
      </div>
    </div>
  );
}

// -- the question card (single, or grouped as a stepper) ----------------------

function QuestionCard({
  item,
  onResolve,
  chip,
}: {
  item: InboxItem;
  onResolve: OnResolve;
  chip?: ReactNode;
}) {
  const specs = specsFor(item);
  const grouped = (item.questions?.length ?? 0) > 0;
  const [step, setStep] = useState(0);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const spec = specs[Math.min(step, specs.length - 1)];
  if (!grouped && spec.header === "Review draft" && spec.allowText && !spec.multi &&
      spec.options.map(o => o.label).join("\n") === "Approve\nSend back with a comment\nStop the run") {
    return <DraftReview key={item.id + spec.question} question={spec.question} chip={chip}
      respond={(answer) => onResolve(item.id, answer)} />;
  }
  const next = step + 1 < specs.length ? specs[step + 1] : null;
  const submit = (a: string) => {
    if (!grouped) {
      onResolve(item.id, a);
      return;
    }
    const all = { ...answers, [spec.key]: a };
    setAnswers(all);
    if (step + 1 < specs.length) setStep(step + 1);
    else onResolve(item.id, JSON.stringify(all));
  };

  return (
    <>
      {/* Stepper chips (grouped): "Chart style · 1 of 2 · Distribution ›" — ‹ steps back. */}
      <div className={SEC + " flex items-center gap-1.5"} data-testid={grouped ? "question-stepper" : undefined}>
        {grouped && step > 0 && (
          <button
            className="text-faint hover:text-ink leading-none text-[13px]"
            title="Previous question"
            aria-label="Previous question"
            onClick={() => setStep(step - 1)}
          >
            ‹
          </button>
        )}
        <span className={grouped ? "text-accent" : undefined}>
          {spec.header || (grouped ? `Question ${step + 1}` : "question")}
        </span>
        {grouped && (
          <>
            <span>·</span>
            <span>
              {step + 1} of {specs.length}
            </span>
            {next && (
              <>
                <span>·</span>
                <span>{(next.header || `Question ${step + 2}`) + " ›"}</span>
              </>
            )}
          </>
        )}
        <button
          className="ml-auto text-faint hover:text-ink leading-none text-[16px] px-1"
          title="Close"
          aria-label="Close"
          onClick={() => onResolve(item.id, QUESTION_SKIPPED)}
        >
          ×
        </button>
      </div>
      <div className="text-[15px] font-semibold mt-0.5 leading-snug">{spec.question}</div>
      {item.body ? (
        <div className="text-[13px] text-muted mt-1 whitespace-pre-wrap">{item.body}</div>
      ) : null}
      {chip}
      {/* key={step} resets selection/text/hover state when the stepper advances */}
      <QuestionBlock key={step} spec={spec} onAnswer={submit} />
    </>
  );
}

// -- more than a few questions: a card that opens the page --------------------

export const isQuestionPage = (item: InboxItem) =>
  item.kind === "question" && (item.questions?.length ?? 0) > QUICK_QUESTIONS;

/** What the person has filled in so far on a page that is still open, ready to send; "" when
 *  there is nothing to send. */
export function answersSoFar(item: InboxItem): string {
  const given = isQuestionPage(item) ? givenAnswers(specsFor(item), loadAnswers(item.id)) : {};
  return Object.keys(given).length ? JSON.stringify(given) : "";
}

function QuestionPageCard({ item, onResolve, chip, compact }: {
  item: InboxItem;
  onResolve: OnResolve;
  chip?: ReactNode;
  compact?: boolean;
}) {
  const t = useT();
  const specs = specsFor(item);
  const [answers, setAnswers] = useState(() => loadAnswers(item.id));
  const [open, setOpen] = useState(false);
  const [skipping, setSkipping] = useState(false);
  // Kept at every change: closing the page, another conversation or a restart costs nothing.
  useEffect(() => saveAnswers(item.id, answers), [item.id, answers]);
  const change = useCallback(
    (key: string, answer: Answer) => setAnswers((a) => ({ ...a, [key]: answer })),
    [setAnswers],
  );
  const close = useCallback(() => setOpen(false), [setOpen]);
  const given = givenAnswers(specs, answers);
  const answered = Object.keys(given).length;
  // Without a title of its own the item carries the first question, which stands on the page anyway.
  const title = item.title === specs[0].question ? t("Questions from Mimi") : item.title;

  const finish = async (resolution: string) => {
    try {
      if ((await onResolve(item.id, resolution)) === false) return false;
    } catch {
      return false;
    }
    saveAnswers(item.id, {}); // this card may be gone before its own effect runs
    setAnswers({});
    setOpen(false);
    return true;
  };

  return (
    <>
      <div className="text-[15px] font-semibold leading-snug" data-no-translate dir="auto">{title}</div>
      {item.body && (
        <div className="text-[13px] text-muted mt-1 whitespace-pre-wrap text-pretty" data-no-translate dir="auto">{item.body}</div>
      )}
      {chip}
      <div className="flex items-center flex-wrap gap-x-3 gap-y-2 mt-3">
        <button className={BTN_PRIMARY} onClick={() => setOpen(true)}>{answered ? t("Continue") : t("Answer")}</button>
        <span className="text-[13px] text-muted tabular-nums">
          {t("{n} of {total} answered").replace("{n}", String(answered)).replace("{total}", String(specs.length))}
        </span>
        <button
          className={BTN_QUIET + " ms-auto"}
          onClick={() => (answered ? setSkipping(true) : void finish(QUESTION_SKIPPED))}
        >
          {t("Skip all")}
        </button>
      </div>
      {answered > 0 && (
        <p className="text-[12.5px] text-muted mt-2">
          {t("Your answers are kept on this computer until you send them.")}
          {compact && " " + t("If you send a message instead, they go with it.")}
        </p>
      )}
      {open && (
        <QuestionPage
          title={title}
          intro={item.body}
          specs={specs}
          answers={answers}
          onChange={change}
          onSend={() => finish(JSON.stringify(given))}
          onClose={close}
        />
      )}
      {skipping && (
        <ConfirmDialog
          title={t("Skip all questions?")}
          body={t("What you have answered so far will not be sent.")}
          confirmLabel={t("Skip all")}
          onConfirm={() => {
            setSkipping(false);
            void finish(QUESTION_SKIPPED);
          }}
          onCancel={() => setSkipping(false)}
        />
      )}
    </>
  );
}

export function InboxItemCard({
  item,
  onResolve,
  chip,
  compact,
}: {
  item: InboxItem;
  onResolve: OnResolve;
  chip?: ReactNode; // optional "go to session" affordance (shown in the Inbox list, not inline)
  compact?: boolean;
}) {
  const isQuestion = item.kind === "question";
  const gmail = item.kind === "approval" && isGmailWrite(item.data?.tool);
  return (
    <div
      className={
        compact
          ? "max-w-3xl mx-auto mb-2.5 rounded-xl2 border border-lineStrong bg-panel px-4 py-3.5 shadow-[0_8px_24px_rgba(0,0,0,0.08)]"
          : "mb-2.5 rounded-xl2 border border-line bg-panel px-3.5 py-3"
      }
    >
      {/* §35: parked approvals wear the SAME humanized dress as the live card — one
          decision, one dialect. Items carry tool+arguments in data since 2026-07-14;
          older rows fall back to the raw kind/title/body treatment below. */}
      {item.kind === "approval" && item.data?.tool ? (
        <div className="flex items-center justify-between gap-3">
          <TitleText line={approvalTitle(item.data.tool, item.data.arguments)} />
          {(() => {
            const s = scopeNote(item.data.tool, item.data.arguments, item.data.category);
            return (
              <span className={"text-[11px] whitespace-nowrap pt-0.5 " + (s.external ? "text-warnInk" : "text-faint")}>
                {s.text}
              </span>
            );
          })()}
        </div>
      ) : isQuestion ? null : ( // QuestionCard owns its header + title (stepper needs them)
        <>
          <div className={SEC}>{item.kind}</div>
          <div className="text-[15px] font-semibold mt-0.5 leading-snug">{item.title}</div>
        </>
      )}
      {item.kind === "approval" && item.data?.tool && item.data.arguments ? (
        <ApprovalBody name={item.data.tool} args={item.data.arguments} />
      ) : !isQuestion && item.body ? (
        <div className="text-[13px] text-muted mt-1 whitespace-pre-wrap">{item.body}</div>
      ) : null}
      {item.kind === "approval" && item.data?.tool && item.data?.reason ? (
        <div className="approval-reason">{item.data.reason}</div>
      ) : null}
      {!isQuestion && chip}
      {item.kind === "approval" ? (
        <div className="flex items-center gap-2 mt-2.5 flex-wrap">
          <button
            className={item.data?.tool ? BTN_ACCENT : BTN_PRIMARY}
            onClick={() => onResolve(item.id, "allow")}
          >
            {item.data?.tool ? approvalActionLabels(item.data.tool).allow : "Approve"}
          </button>
          {/* Task-persistent standing grant (§25) — present only when the approval was
              raised inside an automation run AND the call can carry a tool+target rule.
              In-app only by construction: Slack mirrors render Approve/Deny buttons. */}
          {!gmail && !item.data?.tool?.startsWith("computer_") && item.data?.task_id && item.data?.standing_target && (
            <button
              className={BTN_BORDERED}
              title={`Always allow against ${item.data.standing_target} for “${item.data.task_title || "this automation"}” — revoke any time on its Automations page`}
              onClick={() => onResolve(item.id, "always_task")}
            >
              Allow every time
            </button>
          )}
          <button
            className={item.data?.tool ? BTN_QUIET : BTN_BORDERED}
            onClick={() => onResolve(item.id, "deny")}
          >
            {item.data?.tool ? approvalActionLabels(item.data.tool).deny : "Deny"}
          </button>
        </div>
      ) : isQuestionPage(item) ? (
        <QuestionPageCard key={item.id} item={item} onResolve={onResolve} chip={chip} compact={compact} />
      ) : isQuestion ? (
        <QuestionCard item={item} onResolve={onResolve} chip={chip} />
      ) : item.kind === "directory" ? (
        <div className="flex items-center gap-2 mt-2.5">
          <button
            className={BTN_PRIMARY}
            disabled={!item.data?.path}
            title={item.data?.path || "No folder was suggested"}
            onClick={() =>
              onResolve(
                item.id,
                JSON.stringify({ granted: true, path: item.data?.path || "", writable: !!item.data?.writable }),
              )
            }
          >
            {item.data?.path ? "Grant" : "Grant (no folder)"}
          </button>
          <button className={BTN_BORDERED} onClick={() => onResolve(item.id, JSON.stringify({ granted: false }))}>
            Deny
          </button>
        </div>
      ) : item.kind === "plan" ? (
        <div className="flex items-center gap-2 mt-2.5">
          <button
            className={BTN_PRIMARY}
            onClick={() => onResolve(item.id, JSON.stringify({ approved: true, mode: "interactive" }))}
          >
            Approve
          </button>
          <button
            className={BTN_BORDERED}
            onClick={() => onResolve(item.id, JSON.stringify({ approved: false, feedback: "" }))}
          >
            Reject
          </button>
        </div>
      ) : (
        <div className="flex items-center gap-2 mt-2.5">
          <button className={BTN_BORDERED} onClick={() => onResolve(item.id, "seen")}>
            Dismiss
          </button>
        </div>
      )}
    </div>
  );
}
