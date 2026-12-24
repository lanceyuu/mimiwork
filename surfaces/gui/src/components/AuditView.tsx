import { useEffect, useMemo, useState } from "react";
import {
  getAudit,
  getSettings,
  qualitatiCredits,
  type AuditEvent,
  type QualitatiCreditRow,
  type QualitatiCredits,
} from "../api";
import { humanizeAsk, humanizeTool, type HumanLine } from "../humanize";
import { useT } from "../i18n";
import type { EdgeProfile, FiveAProfile } from "../timesaved";
import type { SessionInfo } from "../types";
import { TitleText } from "./ApprovalCard";
import { EdgeRadar } from "./EdgeRadar";
import { FiveABars } from "./FiveABars";
import { Icon } from "./Icon";
import { PanelHead } from "./IntegrationsView";

// Activity: what Mimi did, one plain line for each action, with the tool's name and its
// arguments behind a click. Read-only.
const CARD = "rounded-xl2 border border-line bg-panel";
const INPUT = "px-3 py-1.5 rounded-lg border border-line bg-paper text-[13px] text-ink outline-none focus:border-accent";

/** The log keeps every step of an action (proposed, asked, allowed, started, finished), newest
 *  first. Here one action is one group. */
// ponytail: two identical calls made at the same moment fold into one; a call id in the log would tell them apart.
export function foldActions(events: AuditEvent[]): AuditEvent[][] {
  const open = new Map<string, AuditEvent[]>();
  const actions: AuditEvent[][] = [];
  for (const ev of events) {
    const key = JSON.stringify([ev.session_id, ev.tool, ev.args]);
    let steps = open.get(key);
    if (!steps) {
      steps = [];
      open.set(key, steps);
      actions.push(steps);
    }
    steps.push(ev);
    if (ev.stage === "proposed") open.delete(key);
  }
  return actions;
}

/** How an action ended. "" for the usual case: it ran and nobody had to be asked. */
export function outcomeOf(steps: AuditEvent[]): "" | "You allowed it" | "Not allowed" | "Not answered" | "Stopped" | "Failed" {
  const had = (status: string) => steps.some((s) => s.status === status);
  if (had("denied")) return "Not allowed";
  if (/requested$|^plan_proposed$/.test(steps[0].stage)) return "Not answered";
  if (had("interrupted") || had("indeterminate")) return "Stopped";
  if (steps.some((s) => s.stage === "finished" && s.status !== "ok")) return "Failed";
  return had("approved") ? "You allowed it" : "";
}

const lineOf = (steps: AuditEvent[]): HumanLine =>
  (/^Not /.test(outcomeOf(steps)) ? humanizeAsk : humanizeTool)(steps[0].tool, steps[0].args);

/** The log is stamped in UTC and does not say so. */
const localTime = (stamp: string) => {
  const at = new Date(stamp.replace(" ", "T") + "Z");
  return Number.isNaN(at.getTime()) ? stamp : at.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
};

export function AuditView({ site = "global", sessions = [], onOpenSession }: {
  site?: "global" | "cn";
  sessions?: SessionInfo[];
  onOpenSession?: (session: SessionInfo) => void;
}) {
  const t = useT();
  const [edge, setEdge] = useState<EdgeProfile | null>(null);
  const [fiveA, setFiveA] = useState<FiveAProfile | null>(null);
  const [events, setEvents] = useState<AuditEvent[] | null>(null);
  const [query, setQuery] = useState("");
  const [credits, setCredits] = useState<QualitatiCredits | null>(null);
  // An empty list means three different things; saying "nothing yet" after a typo in the
  // search, or after the server failed to answer, reads as "nothing was ever done".
  const [failed, setFailed] = useState(false);

  const load = () =>
    getAudit({ limit: 500 })
      .then((rows) => {
        setEvents(rows);
        setFailed(false);
      })
      .catch(() => {
        setEvents([]);
        setFailed(true);
      });
  const chat = (steps: AuditEvent[]) => sessions.find((x) => x.session_id === steps[0].session_id);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const actions = useMemo(() => foldActions(events ?? []), [events]);
  const shown = actions.filter((steps) => {
    const line = lineOf(steps);
    const text = [line.pre, line.obj, line.post, t(outcomeOf(steps)), steps[0].tool, steps[0].connector, chat(steps)?.title,
      formatAuditArgs(steps[0].args)].join(" ").toLowerCase();
    return words.every((word) => text.includes(word));
  });

  useEffect(() => {
    void load();
    // Credits load alongside the tool log; signed out, the panel simply isn't there.
    let active = true;
    qualitatiCredits(50, site)
      .then((ledger) => { if (active) setCredits(ledger); })
      .catch(() => { if (active) setCredits(null); });
    return () => { active = false; };
  }, [site]);

  // The EDGE profile rides on the same settings payload as the hours-saved total,
  // so the shape and the hours can never disagree — they are the same minutes.
  useEffect(() => {
    getSettings()
      .then((s) => {
        setEdge(s.time_saved?.edge ?? null);
        setFiveA(s.time_saved?.five_a ?? null);
      })
      .catch(() => {
        setEdge(null);
        setFiveA(null);
      });
  }, []);

  return (
    <main className="flex-1 min-w-0 flex bg-paper">
      <div className="flex-1 min-w-0 overflow-y-auto hairline-scroll">
        <div className="max-w-4xl mx-auto px-7 py-6">
          <PanelHead
            title="Activity"
            sub={
              // Cost is only on this page for a QualiTaTi account; promising it to a
              // bring-your-own-key user sends them looking for a number that is not there.
              credits?.ok
                ? "What Mimi did, and what it cost. Passwords and message texts are left out."
                : "What Mimi did. Passwords and message texts are left out."
            }
          />

          {edge?.ready && (
            <div className={CARD + " p-4 mb-4"} data-testid="edge-panel">
              <div className="text-[13px] font-medium text-ink mb-0.5">
                {t("How Mimi helps you")}
              </div>
              <div className="text-[11.5px] text-muted mb-3">
                {t("The same hours, grouped by the kind of help — the EDGE framework.")}
              </div>
              <EdgeRadar edge={edge} />
              {edge.pillars?.some((p) => p.key === "Growth" && p.percent === 0) && (
                <div className="text-[11px] text-faint mt-3 pt-2.5 border-t border-line">
                  {t("Growth is empty so far — it fills when you reach for something you have not used before, so it grows by trying a new kind of work rather than by doing more of the same.")}
                </div>
              )}
            </div>
          )}

          {fiveA?.ready && (
            <div className={CARD + " p-4 mb-4"} data-testid="fivea-panel">
              <div className="text-[13px] font-medium text-ink mb-0.5">
                {t("How you work with Mimi")}
              </div>
              <div className="text-[11.5px] text-muted mb-3">
                {t("Your turns placed on the Five A's continuum — by what they did, not what they were called.")}
              </div>
              <FiveABars five={fiveA} />
            </div>
          )}

          {credits?.ok && <CreditsPanel credits={credits} />}

          {actions.length > 0 && (
            <input className={INPUT + " w-full mb-3"} type="search" placeholder={t("Search what Mimi did")}
              aria-label={t("Search what Mimi did")} data-testid="activity-search" value={query} onChange={(e) => setQuery(e.target.value)} />
          )}

          {events === null ? null : shown.length === 0 ? (
            <div className={CARD + " p-4 text-[13px] text-muted"} data-testid="activity-empty">
              {failed ? (
                <>
                  {t("Activity could not be loaded.")}{" "}
                  <button className="text-accent hover:underline" onClick={() => void load()}>{t("Try again")}</button>
                </>
              ) : actions.length ? (
                <>
                  {t("Nothing here matches your search.")}{" "}
                  <button className="text-accent hover:underline" onClick={() => setQuery("")}>{t("Clear search")}</button>
                </>
              ) : (
                t("Nothing yet. What Mimi does for you is listed here.")
              )}
            </div>
          ) : (
            <div className={CARD}>
              {shown.map((steps) => (
                <ActionRow steps={steps} key={steps[0].id} chat={chat(steps)} onOpenSession={onOpenSession} />
              ))}
            </div>
          )}
        </div>
      </div>
    </main>
  );
}

// Credit spend, straight from the QualiTaTi ledger — the account's own record of
// what MimiWork billed, so the number here is the number on the bill. Which pool
// paid matters: a team pool and this month's points both expire, purchased
// credits don't, and the gateway spends them in that order.
function CreditsPanel({ credits }: { credits: QualitatiCredits }) {
  const [open, setOpen] = useState(false);
  const rows = credits.entries ?? [];
  const balance = credits.balance;
  return (
    <div className={CARD + " p-4 mb-4"} data-testid="activity-credits">
      <div className="flex items-baseline gap-2 flex-wrap">
        <span className="text-[13px] font-medium text-ink">Credits</span>
        <span className="text-[12.5px] text-muted">
          <b className="text-ink">{credits.spent ?? 0}</b> spent over{" "}
          {credits.calls ?? 0} {credits.calls === 1 ? "call" : "calls"}
          {credits.free_calls ? ` · ${credits.free_calls} free` : ""}
        </span>
        {balance && (
          <span className="text-[12.5px] text-muted ml-auto" data-testid="activity-credits-balance">
            <b className="text-ink">{balance.available}</b> left
            {balance.team_points ? ` · team ${balance.team_points}` : ""}
            {balance.monthly_points ? ` · monthly ${balance.monthly_points}` : ""}
            {balance.lifelong_credits ? ` · lifelong ${balance.lifelong_credits}` : ""}
          </span>
        )}
      </div>
      {rows.length === 0 ? (
        <div className="text-[11.5px] text-faint mt-1.5">
          Nothing billed yet — Mimi Puppy and Mimi Hound answer free every day.
        </div>
      ) : (
        <>
          <button
            className="text-[11.5px] text-muted hover:text-ink mt-1.5"
            onClick={() => setOpen((v) => !v)}
            data-testid="activity-credits-toggle"
          >
            {open ? "Hide" : "Show"} the last {rows.length}
          </button>
          {open && (
            <div className="mt-2 space-y-1">
              {rows.map((row, i) => (
                <CreditRow row={row} key={row.id ?? i} />
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function CreditRow({ row }: { row: QualitatiCreditRow }) {
  const paid = [
    row.team_points ? `${row.team_points} team` : "",
    row.monthly_points ? `${row.monthly_points} monthly` : "",
    row.lifelong_credits ? `${row.lifelong_credits} lifelong` : "",
  ]
    .filter(Boolean)
    .join(" + ");
  return (
    <div className="flex items-baseline gap-2 text-[11.5px] flex-wrap">
      <span className="font-mono text-ink w-14 shrink-0">
        {row.free ? "free" : `${row.credits}`}
      </span>
      <span className="text-muted">{row.model || row.route || "model call"}</span>
      <span className="text-faint">
        {row.tokens_in.toLocaleString()} in · {row.tokens_out.toLocaleString()} out
        {row.estimated && (
          <span title="The model's provider did not report token counts for this call, so QualiTaTi estimated them from the length of the text.">
            {" "}
            · estimated
          </span>
        )}
      </span>
      {paid && <span className="text-faint">{paid}</span>}
      <span className="text-faint ml-auto">{row.at ?? ""}</span>
    </div>
  );
}

function ActionRow({ steps, chat, onOpenSession }: {
  steps: AuditEvent[]; chat?: SessionInfo; onOpenSession?: (session: SessionInfo) => void;
}) {
  const t = useT();
  const [ev] = steps;
  const outcome = outcomeOf(steps);
  const preview = steps.find((s) => s.result_preview)?.result_preview;
  const reasons = [...new Set(steps.map((s) => s.reason).filter(Boolean))].join(" · ");
  return (
    <details className="group border-t border-line first:border-t-0" data-testid="activity-row">
      <summary className="list-none [&::-webkit-details-marker]:hidden px-4 py-2.5 flex items-baseline gap-3 cursor-pointer text-[13px]">
        <Icon name="chevronRight" size={12} className="shrink-0 self-center text-faint group-open:rotate-90" />
        <span className="min-w-0 flex-1 truncate text-ink"><TitleText line={lineOf(steps)} /></span>
        {outcome && <span className="shrink-0 text-[12px] text-muted">{t(outcome)}</span>}
        <time className="shrink-0 text-[12px] text-faint tabular-nums">{localTime(ev.timestamp)}</time>
      </summary>
      <div className="pl-10 pr-4 pb-3 space-y-1 text-[11.5px] text-muted break-words">
        {chat && onOpenSession && (
          <button className="block max-w-full truncate text-[12.5px] text-accent hover:underline" data-no-translate onClick={() => onOpenSession(chat)}>
            {chat.title || chat.session_id}
          </button>
        )}
        <div className="font-mono" data-no-translate>{[ev.connector, ev.tool, formatAuditArgs(ev.args)].filter(Boolean).join("  ")}</div>
        {ev.resource && <div data-no-translate>{ev.resource}</div>}
        {(reasons || preview) && <div className="text-faint" data-no-translate>{[reasons, preview].filter(Boolean).join(" · ")}</div>}
      </div>
    </details>
  );
}

function formatAuditArgs(args: Record<string, any> | null) {
  return Object.entries(args ?? {})
    .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join("  ");
}
