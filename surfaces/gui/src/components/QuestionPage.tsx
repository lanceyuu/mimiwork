import { memo, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "../i18n";
import type { QSpec } from "./InboxItemCard";

// More than a few questions at once: all of them on one scrolling page over the conversation, to
// be answered in any order and over any time. The card in the conversation (InboxItemCard) owns
// the answers and opens this page; closing it is not an answer.

/** Up to this many questions stay on the small card, one after the other. The server shapes the
 *  result by the same count (QUICK_QUESTIONS in coworker/tools/ask.py). */
export const QUICK_QUESTIONS = 4;

/** What a person has filled in for one question: labels they chose, text they typed. */
export interface Answer {
  picked: string[];
  text: string;
}
export type Answers = Record<string, Answer>;
const OPEN: Answer = { picked: [], text: "" };

// -- answers kept on this computer until they are sent ------------------------

// ponytail: questions that end any other way (Force stop) leave their few KB here for good;
// sweep by age if that ever adds up.
const storageKey = (id: string) => `mimiwork:answers:${id}`;

export function loadAnswers(id: string): Answers {
  try {
    return JSON.parse(localStorage.getItem(storageKey(id)) || "{}");
  } catch {
    return {};
  }
}

export function saveAnswers(id: string, answers: Answers): void {
  try {
    if (Object.keys(answers).length) localStorage.setItem(storageKey(id), JSON.stringify(answers));
    else localStorage.removeItem(storageKey(id));
  } catch {
    // best effort: the page still holds them while it is open
  }
}

/** The answers as Mimi gets them: text, or a list where several choices are allowed. A question
 *  nobody answered is left out. */
export function givenAnswers(specs: QSpec[], answers: Answers): Record<string, string | string[]> {
  const given: Record<string, string | string[]> = {};
  for (const { key, options, multi } of specs) {
    const { picked, text } = answers[key] ?? OPEN;
    const typed = text.trim() ? [text.trim()] : [];
    const all = [...options.map((o) => o.label).filter((label) => picked.includes(label)), ...typed];
    if (all.length) given[key] = multi && options.length ? all : all[0];
  }
  return given;
}

// -- one question -------------------------------------------------------------

export function RecommendedTag() {
  const t = useT();
  return (
    <span className="text-[10px] font-semibold text-ok bg-okSoft border border-okLine rounded-full px-1.5 py-px shrink-0">
      {t("Recommended")}
    </span>
  );
}

// As tall as what is in it, so a long answer can be read whole.
function GrowingText({ label, rows, value, onChange }: {
  label: string;
  rows: number;
  value: string;
  onChange: (text: string) => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
  }, [value]);
  return (
    <textarea
      ref={ref}
      rows={rows}
      dir={value ? "auto" : undefined /* empty, "auto" would put an Arabic placeholder on the left */}
      className="block w-full mt-2 resize-none rounded-lg border border-line bg-paper px-3 py-2 text-[14px] leading-[22px] text-ink placeholder:text-muted/85 outline-none focus:border-accent"
      placeholder={label}
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

// memo: typing in one of eighty questions must not redraw the other seventy-nine.
const Question = memo(function Question({ spec, number, answer, onChange }: {
  spec: QSpec;
  number: number;
  answer: Answer;
  onChange: (key: string, answer: Answer) => void;
}) {
  const t = useT();
  const name = useId();
  const { key, options, multi } = spec;
  const { picked } = answer;
  // One choice means one answer: a typed one replaces the choice, and the other way round.
  const pick = (label: string) =>
    onChange(key, multi
      ? { ...answer, picked: picked.includes(label) ? picked.filter((l) => l !== label) : [...picked, label] }
      : { picked: [label], text: "" });
  const write = (text: string) => onChange(key, { picked: multi ? picked : [], text });

  return (
    <fieldset className="relative min-w-0 ps-8 mb-9">
      <legend className="text-[15px] font-medium leading-[22px] text-ink">
        <span className="absolute start-0 text-muted font-normal tabular-nums">{number}.</span>
        <span data-no-translate dir="auto">{spec.question}</span>
      </legend>
      {multi && options.length > 0 && (
        <p className="text-[13px] leading-5 text-muted mt-1">{t("Choose as many as you like.")}</p>
      )}
      {options.length > 0 && (
        <div className="mt-2">
          {options.map((o, i) => (
            <label key={i} className="flex items-start gap-3 py-1.5 cursor-pointer">
              <input
                type={multi ? "checkbox" : "radio"}
                name={name}
                // 17px: at 16 the Mac's web engine cuts the right edge off a radio button.
                className={"accent-accent w-[17px] h-[17px] mt-[3px] shrink-0 cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent "
                  + (multi ? "rounded" : "rounded-full")}
                checked={picked.includes(o.label)}
                onChange={() => pick(o.label)}
              />
              <span className="min-w-0 text-[14px] leading-[22px] text-ink">
                <span data-no-translate dir="auto">{o.label}</span>
                {o.recommended && <> <span className="leading-none align-[1px]"><RecommendedTag /></span></>}
                {o.description && (
                  <span className="block text-[13px] leading-5 text-muted" data-no-translate dir="auto">{o.description}</span>
                )}
                {o.preview && (
                  <pre className="mt-1.5 rounded-lg border border-line bg-paper p-3 text-[12px] font-mono overflow-auto max-h-72">{o.preview}</pre>
                )}
              </span>
            </label>
          ))}
        </div>
      )}
      {(spec.allowText || !options.length) && (
        <GrowingText
          label={options.length ? t("Or type your own answer") : t("Your answer")}
          rows={options.length ? 1 : 3}
          value={answer.text}
          onChange={write}
        />
      )}
    </fieldset>
  );
});

// -- the page -----------------------------------------------------------------

export function QuestionPage({ title, intro, specs, answers, onChange, onSend, onClose }: {
  title: string;
  intro: string;
  specs: QSpec[];
  answers: Answers;
  onChange: (key: string, answer: Answer) => void;
  /** False when Mimi did not get the answers; on success the page is closed. */
  onSend: () => Promise<boolean>;
  onClose: () => void;
}) {
  const t = useT();
  const titleId = useId();
  const scroller = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"editing" | "sending" | "failed">("editing");
  const given = givenAnswers(specs, answers);
  const isOpen = (spec: QSpec) => !(spec.key in given);
  const answered = Object.keys(given).length;
  // The question the person was at last. "Continue" opens at the last one they answered.
  const [start] = useState(() => specs.reduce((last, spec, i) => (isOpen(spec) ? last : i), -1));
  const at = useRef(start);
  const question = (i: number) => scroller.current?.querySelectorAll("fieldset")[i];

  // While the page is open, the conversation behind it is out of reach for the keyboard and for
  // screen readers; afterwards the focus goes back to where it came from.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const app = document.getElementById("root");
    app?.setAttribute("inert", "");
    const el = scroller.current;
    el?.focus();
    if (start > 0) el?.querySelectorAll("fieldset")[start]?.scrollIntoView?.({ block: "start", behavior: "instant" });
    return () => {
      app?.removeAttribute("inert");
      before?.focus();
    };
  }, [start]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A half-typed Chinese or Japanese word uses Escape itself.
      if (e.key !== "Escape" || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const next = () => {
    const order = specs.map((_, i) => (at.current + 1 + i) % specs.length);
    const to = order.find((i) => isOpen(specs[i]));
    if (to === undefined) return;
    at.current = to;
    question(to)?.querySelector<HTMLElement>("input, textarea")?.focus({ preventScroll: true });
    question(to)?.scrollIntoView?.({ block: "start" });
  };

  const send = async () => {
    setState("sending");
    if (!(await onSend())) setState("failed");
  };

  return createPortal(
    <div className="fixed inset-0 z-[60]" role="dialog" aria-modal="true" aria-labelledby={titleId} data-testid="question-page">
      <div className="absolute inset-0 bg-black/30 backdrop-blur-[1px]" onClick={onClose} />
      <div className="absolute inset-x-0 inset-y-[4vh] mx-auto w-[618px] max-w-[94vw] flex flex-col rounded-xl2 border border-line bg-panel shadow-2xl overflow-hidden">
        <div className="flex items-start gap-3 px-6 sm:px-12 py-4 border-b border-line">
          <h2 id={titleId} className="flex-1 min-w-0 pt-0.5 text-[17px] leading-7 font-semibold text-ink" data-no-translate dir="auto">{title}</h2>
          <button className="btn sm shrink-0" onClick={onClose}>{t("Close")}</button>
        </div>
        <div
          ref={scroller}
          tabIndex={-1}
          className="flex-1 min-h-0 overflow-y-auto scroll-py-6 hairline-scroll motion-safe:scroll-smooth outline-none [overflow-wrap:anywhere]"
        >
          <div className="ms-6 sm:ms-12 w-[520px] max-w-[calc(100%-3rem)] py-8">
            {intro && (
              <p className="text-[15px] leading-6 text-muted whitespace-pre-wrap text-pretty mb-9" data-no-translate dir="auto">{intro}</p>
            )}
            {specs.map((spec, i) => (
              <div key={spec.key} onFocus={() => { at.current = i; }} onClick={() => { at.current = i; }}>
                {spec.section && spec.section !== specs[i - 1]?.section && (
                  <h3 className={"text-[18px] font-semibold text-ink mb-6" + (i ? " mt-14" : "")} data-no-translate dir="auto">
                    {spec.section}
                  </h3>
                )}
                <Question spec={spec} number={i + 1} answer={answers[spec.key] ?? OPEN} onChange={onChange} />
              </div>
            ))}
          </div>
        </div>
        <div className="flex items-center flex-wrap gap-x-4 gap-y-2 px-6 sm:px-12 py-3 border-t border-line">
          {state === "failed" && (
            <p role="alert" className="w-full text-[13px] text-danger">
              {t("Mimi did not get them. Your answers are still here, so you can try again.")}
            </p>
          )}
          <span className="text-[13px] text-muted tabular-nums" aria-live="polite">
            {t("{n} of {total} answered").replace("{n}", String(answered)).replace("{total}", String(specs.length))}
          </span>
          {answered < specs.length && (
            <button className="btn sm" onClick={next}>{t("Next unanswered question")}</button>
          )}
          <button
            className="btn primary ms-auto disabled:opacity-40"
            disabled={!answered || state === "sending"}
            onClick={() => void send()}
          >
            {t("Send to Mimi")}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
