/** The pieces an automation's settings are made of, shared by the detail page, its
 *  editor, the flow diagram's node panel and the Apps creator: the three permission
 *  levels, the time-of-day ⇄ cron helpers, and the Model + Permission control. */

import { useEffect, useState } from "react";
import { getSettings, type Blueprint } from "../api";
import { tr, useT } from "../i18n";
import { platformOS } from "../tauri";
import { Icon } from "./Icon";

const frequencies: Record<string, [string, string]> = {
  daily: ["Every day", "*"],
  weekdays: ["Weekdays", "1-5"],
  weekends: ["Weekends", "0,6"],
  monday: ["Every Monday", "1"],
  tuesday: ["Every Tuesday", "2"],
  wednesday: ["Every Wednesday", "3"],
  thursday: ["Every Thursday", "4"],
  friday: ["Every Friday", "5"],
  saturday: ["Every Saturday", "6"],
  sunday: ["Every Sunday", "0"],
};

// Unrepresentable schedules must survive edits to the title, instructions or model.
export function fromCron(cron?: string | null): { time: string; freq: string } {
  const parts = (cron || "").trim().split(/\s+/);
  const [m, h, date, month, day] = parts;
  const dow = day === "7" ? "0" : day === "6,0" || day === "6,7" ? "0,6" : day;
  const freq = Object.keys(frequencies).find((key) => frequencies[key][1] === dow);
  if (!freq || parts.length !== 5 || date !== "*" || month !== "*" ||
      !/^\d{1,2}$/.test(m) || !/^\d{1,2}$/.test(h) || +h > 23 || +m > 59) {
    return { time: "09:00", freq: "keep" };
  }
  return { time: `${h.padStart(2, "0")}:${m.padStart(2, "0")}`, freq };
}

export function toCron(time: string, freq: string): string {
  const [h, m] = time.split(":").map(Number);
  return `${m} ${h} * * ${frequencies[freq][1]}`;
}

/** "Every Monday at 09:00", or the cron text itself when it says more than that. */
export function cronWords(cron: string): string {
  const { time, freq } = fromCron(cron);
  return freq === "keep" ? cron : tr("{day} at {time}").replace("{day}", tr(frequencies[freq][0])).replace("{time}", time);
}

export function ScheduleFields({ schedule, time, freq, onTime, onFreq, allowKeep = false, inPanel = false }: {
  schedule?: Blueprint["schedule"];
  time: string;
  freq: string;
  onTime: (time: string) => void;
  onFreq: (freq: string) => void;
  allowKeep?: boolean;
  inPanel?: boolean;
}) {
  const t = useT();
  const zone = schedule?.timezone && schedule.timezone !== "local" ? schedule.timezone : null;
  const custom = schedule?.kind === "once" ? schedule.fire_at : schedule?.cron;
  const timeLabel = zone ? `${t("Time")}, ${zone}` : t("Local time");
  const preview = freq === "keep"
    ? [!inPanel && t("Keep current schedule"), custom]
    : [time ? cronWords(toCron(time, freq)) : t("Choose a time")];
  const timeField = freq !== "keep" && (
    <label className="tmpl-field schedule-time">
      <span>{inPanel ? timeLabel : t("At")}</span>
      {/* WebKit reverses the hour and minute fields when the page reads right to left. */}
      <input type="time" dir="ltr" className="tmpl-input tmpl-time" value={time} onChange={(e) => onTime(e.target.value)} data-testid="auto-time" />
    </label>
  );
  return (
    <>
      {!inPanel && timeField}
      <label className="tmpl-field schedule-repeat">
        <span>{t("Repeat")}</span>
        <span className="schedule-select">
          <select className="tmpl-input tmpl-select" value={freq} onChange={(e) => onFreq(e.target.value)} autoFocus={inPanel}>
            {allowKeep && <option value="keep">{t("Keep current schedule")}</option>}
            {Object.entries(frequencies).map(([key, [label]]) => <option key={key} value={key}>{t(label)}</option>)}
          </select>
          <Icon name="chevronDown" size={15} />
        </span>
      </label>
      {inPanel && timeField}
      <span
        className={inPanel && time && freq !== "keep" ? "sr-only" : "self-end text-[12px] text-muted pb-2"}
        aria-live="polite"
        data-testid="schedule-preview"
      >
        {[...preview, zone || t("local time")].filter(Boolean).join(", ")}
      </span>
    </>
  );
}

// The three permission levels, in the composer's own words — what you learned in
// a session is what an automation means. The difference: nobody is watching at
// 7am, so "ask" parks its question in the Inbox and the run waits there.
const EDITS_HINT = platformOS() === "macos"
  ? "Edits files and runs scripts in the folder; parks the rest in your Inbox."
  : "Edits files in the folder; parks commands and sends in your Inbox.";
export const MODES: { value: string; label: string; hint: string }[] = [
  { value: "interactive", label: "Default", hint: "Parks the question in your Inbox and waits." },
  { value: "accept_edits", label: "Accept edits", hint: EDITS_HINT },
  { value: "plan", label: "Plan", hint: "Proposes what it would do; never acts." },
  { value: "auto", label: "Bypass permissions", hint: "Runs everything without asking." },
];

export function modeLabel(mode?: string): string {
  return MODES.find((m) => m.value === (mode || "interactive"))?.label ?? "Default";
}

/** Names models as the composer does: "Mimi Hound", not "qualitati:mimi-hound". */
export function useModelName(): (id?: string | null) => string {
  const [labels, setLabels] = useState<Record<string, string>>({});
  useEffect(() => {
    getSettings().then((s) => setLabels(s.model_labels || {})).catch(() => {});
  }, []);
  return (id) => labels[id || ""]?.split(" · ")[0] || (id || "").replace(/^[^:]*:/, "");
}

export function RunSettings({
  model,
  mode,
  models,
  defaultModel,
  onModel,
  onMode,
}: {
  model: string;
  mode: string;
  models: string[];
  defaultModel?: string;
  onModel: (v: string) => void;
  onMode: (v: string) => void;
}) {
  const modelName = useModelName();
  return (
    <div className="tmpl-sched">
      <label className="tmpl-field">
        <span>Model</span>
        <select
          className="tmpl-input tmpl-select"
          value={model}
          onChange={(e) => onModel(e.target.value)}
          data-testid="auto-model"
        >
          <option value="">Default{defaultModel ? ` (${modelName(defaultModel)})` : ""}</option>
          {models.map((m) => (
            <option value={m} key={m}>
              {modelName(m)}
            </option>
          ))}
        </select>
      </label>
      <label className="tmpl-field">
        <span>Permission</span>
        <select
          className="tmpl-input tmpl-select"
          value={mode}
          onChange={(e) => onMode(e.target.value)}
          data-testid="auto-mode"
        >
          {MODES.map((m) => (
            <option value={m.value} key={m.value}>
              {m.label}
            </option>
          ))}
        </select>
      </label>
      <span className="text-[11.5px] text-faint self-center">
        {MODES.find((m) => m.value === mode)?.hint}
      </span>
    </div>
  );
}
