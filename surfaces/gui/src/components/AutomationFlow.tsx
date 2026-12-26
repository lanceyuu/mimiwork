/** What one automation does, as a storyboard (Automations → task detail).
 *
 *   when it runs  ›  step 1  ›  step 2  ›  …  ›  where the result goes
 *   Works with:  Mimi · model · folder · what it may do without asking
 *
 * It was a wiring diagram: one row of boxes, scaled down to the width of the panel. With
 * six steps the words were a few pixels high and each step was cut to three of them
 * ("very confusing and ugly", owner 2026-12-25). Cards wrap instead of shrinking, so there
 * is nothing left to pan, zoom or drag, and each kind of work has a picture of its own.
 *
 * Everything shown comes from the task's own data. A picture that says the same about
 * every automation is decoration.
 */
import type { ReactNode } from "react";
import { Automation } from "../api";
import mimiMark from "../assets/mimi/mimi-line.png";
import { humanizeApprovalTitle, messageTarget } from "../humanize";
import { getLang, tr, useT } from "../i18n";
import { Icon, type IconName } from "./Icon";
import { cronWords, fromCron, modeLabel, useModelName } from "./RunSettings";
import { ClockPicture, StepPicture, type PictureKind } from "./StepPictures";

type FlowNode = {
  id: string;
  icon: IconName;
  title: string;
  /** A second, quieter line, or nothing. */
  sub: string;
};

function basename(path: string): string {
  const parts = (path || "").split("/").filter(Boolean);
  let name = parts[parts.length - 1] || path || "";
  // A task's own workspace folder is internal plumbing ("__task__task-…"):
  // the human-meaningful location is its parent.
  if (name.startsWith("__task__")) name = parts[parts.length - 2] || "workspace";
  return name;
}

// ── Steps: what THIS automation does, read off its own instructions ─────────────
// Three automations with the same agent, model, folder and grants drew one picture
// (owner report 2026-09-02): the only field that made them different was never read.
// ponytail: keyword heuristic over the instruction text. Upgrade path: have the model
// emit the step list once at creation and store it on the task, if the guesses miss.
const KINDS: [PictureKind, IconName, RegExp][] = [
  ["translate", "globe", /\b(?:translat|tradui|tradu[cz]|übersetz|oversett)|翻译|翻訳/i],
  ["publish", "upload", /\b(?:publish|deploy|upload|publi[eéc]|veröffentlich|publiser)|发布|上传|公開/i],
  ["send", "mail", /\b(?:send|post|notif|messag|deliver|envo(?:ie|y)|env[ií]|schick|slack|telegram)|发送|发到|发给|通知|送信/i],
  ["compare", "check", /\b(?:compar|match|vergleich|sammenlign)|对比|比较|比較/i],
  ["check", "check", /\b(?:check|judg|review|self-review|verif|validat|test|audit|vérif|prüf|sjekk|kontroll)|检查|核对|审核|確認/i],
  ["run", "terminal", /\b(?:run|execut|python|script|shell|exécut|ejecut)|运行|执行|実行/i],
  ["chart", "chart", /\b(?:analy|chart|plot|graph|calculat|comput)|分析|统计|计算/i],
  ["draw", "image", /\b(?:draw|illustrat|image|picture|dessin|zeichn|tegn)|画|绘制/i],
  ["search", "search", /\b(?:search|scout|find|brows|research|look|collect|gather|cherch|recherch|busc|such|søk|finn)|搜索|查找|寻找|検索/i],
  ["mail", "mail", /\b(?:e-?mail|mail|inbox|courriel|correo|epost|e-post)|邮件|收件箱|メール/i],
  ["sort", "sliders", /\b(?:sort|label|tag|organi[sz]|group|categor|list|flag|tri[eé]|ordn|sorter)|整理|分类|排序/i],
  ["save", "file", /\b(?:sav|overwrit|export|stor|updat|enregistr|guard|speicher|lagre)|保存|导出/i],
  ["write", "pencil", /\b(?:writ|draft|compos|report|brief|summar|digest|prepar|creat|generat|produc|make|rédig|écri|résum|escrib|schreib|skriv|lag)|写|撰写|总结|摘要|生成|作成/i],
  ["read", "book", /\b(?:read|open|fetch|inspect|profil|extract|pars|download|check out|lis|ouvr|le[ea]|lies|les|hent)|阅读|读取|打开|読/i],
];
// A clause starts a new step when an instruction begins it: "publishing job" after "and"
// is a thing, not a second action, and stays with the words before it.
const STARTS_STEP = /^(?:(?:then|also|and|next|first|finally|please|in short:?)\s+)*(?!\w+ing\b)(?:self-)?(?:search|scout|find|brows|research|look|collect|gather|translat|publish|post|deploy|upload|send|email|mail|notif|run|execut|writ|draft|compos|summar|digest|sav|overwrit|export|updat|read|open|fetch|inspect|profil|extract|pars|check|compar|judg|review|verif|validat|analy|calculat|draw|generat|creat|prepar|prep|produc|make|list|flag|sort|label|organi[sz])\w*\b/i;
const MAX_STEPS = 8;
const MAX_WORDS = 130; // letters: about four lines on a card

function picture(step: string): (typeof KINDS)[number] | undefined {
  // The verb leads: "check the emails" is a check. Of "run a script to publish the posts"
  // the purpose says more than the script.
  const words = step.replace(/^(?:self-)/i, "").split(/\s+/);
  const purpose = /^(?:run|execut)/i.test(words[0]) ? step.match(/\sto\s+(\w+)/i)?.[1] : undefined;
  // Without spaces between words the first word is the whole sentence, so the earliest
  // match in it wins, not the first kind in the list. After 把 the verb comes last.
  const pick = (text = "") => {
    const found = KINDS.map((k) => ({ k, at: text.search(k[2]) })).filter((x) => x.at >= 0).sort((a, b) => a.at - b.at);
    return (/^[把将]/.test(text) ? found[found.length - 1] : found[0])?.k;
  };
  return pick(purpose) ?? pick(words[0]) ?? pick(step);
}

function clean(step: string): string {
  let text = step.replace(/[`*"“”]/g, "").replace(/^(?:(?:then|also|and|next|first|finally|in short:?)\s+)+/i, "").replace(/[\s.,;:。；，！!]+$/, "");
  const sentence = text.match(/^.{12,}?[.!?。！？](?=\s|$|[\u3400-\u9fff])/);
  if (sentence) text = sentence[0].replace(/[.。]$/, "");
  if (text.length > MAX_WORDS) text = text.slice(0, MAX_WORDS).replace(/\s+\S*$/, "") + "…";
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function stepTexts(instructions: string | null | undefined): string[] {
  const text = (instructions || "").trim();
  if (!text) return [];
  // A numbered list is taken as written.
  const numbered = text.split(/\n/).map((l) => l.trim().match(/^\d+\s*(?:[.)]\s+|[、．）]\s*)(.+)/)?.[1]).filter((l): l is string => !!l);
  if (numbered.length >= 2) return numbered.map(clean);
  // Prose: the odd entries are what stood between two clauses.
  const parts = text.replace(/\s+/g, " ").split(/([.;:]\s+|,\s+(?:then\s+|and\s+)?|\s+(?:and then|then|and)\s+)/i);
  const steps: string[] = [];
  let lead = "";
  for (let i = 0; i < parts.length; i += 2) {
    const clause = parts[i].trim();
    if (STARTS_STEP.test(clause)) steps.push(clause);
    else if (!steps.length) lead += parts[i] + (parts[i + 1] ?? "");
    // A new sentence that asks for nothing ("Use a friendly tone.") is not part of the step.
    else if (!/^[.;]/.test(parts[i - 1] ?? "")) steps[steps.length - 1] += (parts[i - 1] ?? " ") + clause;
  }
  if (steps.length) return (picture(lead) ? [lead, ...steps] : steps).map(clean);
  // No English instruction in it: every sentence is a step, whatever the language.
  return text.split(/(?<=[。！？；])|(?<=[.!?;])\s+|\n+/).map(clean).filter((s) => /[^\s\d]/.test(s));
}

/** The steps an automation's instructions describe, in order. */
export function flowSteps(instructions: string | null | undefined): FlowNode[] {
  const all = stepTexts(instructions);
  const shown = all.length > MAX_STEPS ? all.slice(0, MAX_STEPS - 1) : all;
  const nodes = shown.map((title, i): FlowNode => ({ id: `step-${i}`, icon: picture(title)?.[1] ?? "wrench", title, sub: "" }));
  if (shown.length < all.length)
    nodes.push({ id: `step-${shown.length}`, icon: "moreHorizontal", title: `${all.length - shown.length} more steps`, sub: "" });
  return nodes;
}

/** Which picture each step gets. */
export function stepPictures(instructions: string | null | undefined): PictureKind[] {
  const all = stepTexts(instructions);
  const kinds = all.map((s) => picture(s)?.[0] ?? "other");
  return all.length > MAX_STEPS ? [...kinds.slice(0, MAX_STEPS - 1), "more"] : kinds;
}

export type FlowModel = {
  trigger: FlowNode;
  agent: FlowNode;
  /** What it does, in order, read off the instructions. May be empty. */
  steps: FlowNode[];
  /** What Mimi works with: model, folder, what she may do without asking. */
  subs: FlowNode[];
  success: FlowNode;
  failure: FlowNode;
};

export function flowNodes(task: Automation): FlowModel {
  const grants = task.always_allowed || [];
  const cron = task.schedule_raw?.kind === "once" ? "" : task.schedule_raw?.cron || "";
  const delivery = grants.find((g) => g.tool.includes("send") && g.target);
  return {
    trigger: { id: "trigger", icon: "clock", title: fromCron(cron).freq === "keep" ? task.schedule || "Manual" : cronWords(cron), sub: task.enabled ? "" : "Paused" },
    agent: { id: "agent", icon: "logo", title: task.agent === "cowork" ? "Mimi" : task.agent, sub: modeLabel(task.mode) },
    steps: flowSteps(task.instructions),
    subs: [
      { id: "model", icon: "sliders", title: (task.model || "").replace(/^[^:]*:/, "") || "default model", sub: "" },
      { id: "folder", icon: "folder", title: basename(task.workspace) || "workspace", sub: "" },
      ...grants.map((g, i): FlowNode => ({
        id: `grant-${i}`,
        icon: "check",
        title: humanizeApprovalTitle(g.tool, {}).pre.trim(),
        sub: g.target ? messageTarget(g.target).platform : "",
      })),
    ],
    success: {
      id: "output",
      icon: delivery ? "mail" : "inbox",
      title: delivery
        ? tr("Sends the result to {place}").replace("{place}", messageTarget(delivery.target!).platform)
        : task.notify_on_completion ? "The result waits here under Runs, and you get a note" : "The result waits here under Runs",
      sub: "",
    },
    // What the app actually does then, and the half every flow diagram leaves out.
    failure: {
      id: "failure",
      icon: "alert",
      title: task.last_status === "error" ? "The last run failed. It is marked below." : "If a run fails, it is marked below and in the sidebar.",
      sub: "",
    },
  };
}

const DAYS: Record<string, number[]> = {
  daily: [1, 2, 3, 4, 5, 6, 0], weekdays: [1, 2, 3, 4, 5], weekends: [6, 0],
  monday: [1], tuesday: [2], wednesday: [3], thursday: [4], friday: [5], saturday: [6], sunday: [0],
};

/** Monday to Sunday, the days it runs filled in. */
function Week({ freq }: { freq: string }) {
  const name = new Intl.DateTimeFormat(getLang() === "no" ? "nb" : getLang(), { weekday: "narrow", timeZone: "UTC" });
  return (
    <span className="story-week" aria-hidden="true" data-no-translate>
      {/* 7 January 2024 was a Sunday. */}
      {[1, 2, 3, 4, 5, 6, 0].map((d) => (
        <i key={d} data-day={DAYS[freq].includes(d) ? "on" : "off"}>{name.format(Date.UTC(2024, 0, 7 + d))}</i>
      ))}
    </span>
  );
}

export function AutomationFlow({
  task,
  running,
  onNodeClick,
  notedNodes,
  activeNode,
}: {
  task: Automation;
  running?: boolean;
  onNodeClick?: (id: string) => void;
  notedNodes?: Set<string>;
  activeNode?: string | null;
}) {
  const t = useT();
  const modelName = useModelName();
  const { trigger, agent, steps, subs, success, failure } = flowNodes(task);
  const kinds = stepPictures(task.instructions);
  const cron = fromCron(task.schedule_raw?.kind === "once" ? null : task.schedule_raw?.cron);
  const timed = cron.freq !== "keep";

  const press = (n: FlowNode) => ({
    type: "button" as const,
    title: n.title,
    "aria-expanded": onNodeClick ? n.id === activeNode : undefined,
    onClick: () => onNodeClick?.(n.id),
    "data-changed": notedNodes?.has(n.id) || undefined,
  });
  const card = (n: FlowNode, kind: string, art: ReactNode, text: ReactNode) => (
    <li key={n.id} className="story-cell">
      <button {...press(n)} className="story-card" data-kind={kind} data-testid={`flow-node-${n.id}`}>
        <span className="story-art">{art}</span>
        <span className="story-text">{text}</span>
      </button>
    </li>
  );
  const chip = (n: FlowNode, testid: string, mark: ReactNode, label: string) => (
    <button {...press(n)} key={n.id} className="story-chip" data-testid={testid}>
      {mark}
      <span>{label}</span>
      {n.sub && <span className="dim">{n.sub}</span>}
    </button>
  );

  return (
    <div className="story" data-testid="automation-flow" data-running={running || undefined}>
      <ol className="story-row">
        {card(trigger, "when", <ClockPicture time={timed ? cron.time : undefined} />, (
          <>
            <span>{trigger.title}</span>
            {trigger.sub && <span className="story-paused">{trigger.sub}</span>}
            {timed && <Week freq={cron.freq} />}
          </>
        ))}
        {steps.map((n, i) => card(n, kinds[i], <StepPicture kind={kinds[i]} />, (
          <span data-no-translate>{kinds[i] === "more" ? t("{n} more steps").replace("{n}", String(parseInt(n.title, 10))) : n.title}</span>
        )))}
        {card(success, "result", <StepPicture kind={success.icon === "mail" ? "send" : "keep"} />, <span>{success.title}</span>)}
      </ol>
      <div className="story-with">
        <span className="dim">Works with</span>
        {chip(agent, "flow-node-agent", <img src={mimiMark} alt="" width={16} height={16} draggable={false} />, agent.title)}
        {subs.map((n) => chip(n, `flow-sub-${n.id}`, <Icon name={n.icon} size={13} />, n.id === "model" ? modelName(task.model) || n.title : n.title))}
      </div>
      <button {...press(failure)} className="story-fail" data-failed={task.last_status === "error" || undefined} data-testid="flow-node-failure">
        <Icon name={failure.icon} size={13} />
        <span>{failure.title}</span>
      </button>
      {onNodeClick && !activeNode && <div className="story-hint">Click any part to change it.</div>}
    </div>
  );
}
