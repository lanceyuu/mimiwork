import { useEffect, useRef, useState } from "react";
import type { MailAudience, MailQuestion, MailStyle, MailThreadRow, MailTraits } from "../../api";
import { useT } from "../../i18n";
import { useMailbox } from "./mailbox";
import { OFFLINE } from "./mailWork";
import "./mailWriting.css";

const AUDIENCES = {
  default: "Mailbox default",
  colleagues: "Colleagues",
  students: "Students",
  clients: "Clients",
} as const;

export function MailAudienceSelect({ value, onChange, disabled }: {
  value: MailAudience;
  onChange: (audience: MailAudience) => void;
  disabled?: boolean;
}) {
  const t = useT();
  return (
    <label className="mail-style-audience">
      <span>{t("Writing style")}</span>
      <select className="tmpl-input" disabled={disabled} value={value}
        aria-label={t("Writing style")} onChange={(e) => onChange(e.target.value as MailAudience)}>
        {Object.entries(AUDIENCES).map(([id, label]) => <option key={id} value={id}>{t(label)}</option>)}
      </select>
    </label>
  );
}

export function MailFollowUp({ question, busy, onAnswer, onDismiss }: {
  question: MailQuestion;
  busy: boolean;
  onAnswer: (value: string) => void;
  onDismiss: () => void;
}) {
  const t = useT();
  const [answer, setAnswer] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.scrollIntoView?.({ block: "nearest" }), [question]);
  return (
    <div ref={ref} className="mail-follow-up" data-testid="mail-follow-up">
      <strong role="status" data-no-translate>{question.prompt}</strong>
      <p className="mail-side-hint">{t("Your answer guides the draft. The question stays private.")}</p>
      {question.had_sources && <p className="mail-side-hint">{t("Select Slack or Drive excerpts again if the reply needs them.")}</p>}
      {!!question.choices.length && (
        <div className="mail-composer-actions">
          {question.choices.map((choice) => (
            <button type="button" className="btn sm" key={choice} disabled={busy}
              onClick={() => onAnswer(choice)} data-no-translate>{choice}</button>
          ))}
        </div>
      )}
      <form className="mail-composer-actions" onSubmit={(e) => {
        e.preventDefault();
        if (answer.trim() && !busy) onAnswer(answer.trim());
      }}>
        <input className="tmpl-input" aria-label={t("Your answer")} placeholder={t("Your answer")}
          disabled={busy} maxLength={1000} value={answer} onChange={(e) => setAnswer(e.target.value)} />
        <button type="submit" className="btn sm" disabled={busy || !answer.trim()}>{t("Update draft")}</button>
      </form>
      <button type="button" className="mail-inline-link" disabled={busy} onClick={onDismiss}>{t("I'll edit it myself")}</button>
    </div>
  );
}

const EMPTY: MailStyle = { tone: "", greeting: "", length: "", signoff: "", learn: false };
const FIELDS = {
  tone: ["Tone", "Warm and direct"],
  length: ["Length", "A few sentences"],
  greeting: ["Greeting", "Hello"],
  signoff: ["Sign-off", "Best regards"],
} as const;
const fieldNames = Object.keys(FIELDS) as (keyof MailTraits)[];

function MailStyleExamples({ onApply, onClose }: {
  onApply: (traits: MailTraits) => void;
  onClose: () => void;
}) {
  const t = useT();
  const { client: { getMailThreads, suggestMailStyle } } = useMailbox();
  const [rows, setRows] = useState<MailThreadRow[] | null>(null);
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    getMailThreads("sent").then((found) => { if (alive) setRows(found); })
      .catch(() => { if (alive) setError(OFFLINE); });
    return () => { alive = false; };
  }, [getMailThreads]);

  const read = async () => {
    setBusy(true);
    setError("");
    const response = await suggestMailStyle(selected).catch(() => null);
    setBusy(false);
    if (!response?.ok || !response.suggestion) return setError(response?.error || OFFLINE);
    onApply(response.suggestion);
  };
  const filtered = (rows ?? []).filter((row) =>
    [row.to, row.subject].join(" ").toLowerCase().includes(filter.trim().toLowerCase()));
  return (
    <section className="mail-style-options">
      <p>{t("Choose up to five conversations. Mimi checks your latest reply in each one on this device. The examples stay out of future prompts.")}</p>
      {!!rows?.length && <input className="tmpl-input" type="search" value={filter}
        placeholder={t("Search Sent")} aria-label={t("Search Sent")} onChange={(e) => setFilter(e.target.value)} />}
      {filtered.length > 0 ? (
        <div className="mail-style-examples">
          {filtered.map((row) => {
            const checked = selected.includes(row.key);
            return (
              <label key={row.key}>
                <input type="checkbox" checked={checked} disabled={busy || (!checked && selected.length >= 5)}
                  onChange={() => setSelected(checked ? selected.filter((id) => id !== row.key) : [...selected, row.key])} />
                <span data-no-translate>{row.subject || t("No subject")}</span>
                <span data-no-translate>{row.to}</span>
              </label>
            );
          })}
        </div>
      ) : !error && <span>{!rows ? t("Loading…") : t("No matching sent messages.")}</span>}
      {error && <div role="alert" className="mail-error">{t(error)}</div>}
      <div className="mail-composer-actions">
        <button className="btn sm" disabled={!selected.length || busy} onClick={() => void read()}>
          {busy ? t("Reading…") : t("Suggest preferences")} ({selected.length}/5)
        </button>
        <button className="mail-inline-link" disabled={busy} onClick={onClose}>{t("Cancel")}</button>
      </div>
    </section>
  );
}

export function MailStyleSettings() {
  const t = useT();
  const { account, client: { getMailStyles, putMailStyle } } = useMailbox();
  const [audience, setAudience] = useState<MailAudience>("default");
  const [styles, setStyles] = useState<Partial<Record<MailAudience, MailStyle>> | null>(null);
  const [examples, setExamples] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [edited, setEdited] = useState<MailStyle | null>(null);
  const style = edited ?? styles?.[audience] ?? EMPTY;
  const overrides = fieldNames.filter((key) => style.learn && style.learned?.[key] && style[key]);
  useEffect(() => {
    let alive = true;
    getMailStyles().then((result) => {
      if (!alive) return;
      if (result.ok && result.styles) setStyles(result.styles);
      else setError(result.error || OFFLINE);
    }).catch(() => { if (alive) setError(OFFLINE); });
    return () => { alive = false; };
  }, [getMailStyles]);
  const change = (patch: Partial<MailStyle>) => {
    setEdited({ ...style, ...patch });
    setSaved(false);
  };
  const save = async () => {
    setSaving(true);
    const result = await putMailStyle(audience, style).catch(() => null);
    setSaving(false);
    if (!result?.ok || !result.styles) return setError(result?.error || OFFLINE);
    setStyles(result.styles);
    setError("");
    setEdited(null);
    setSaved(true);
  };

  return (
    <div className="mail-style-options" data-testid="mail-writing-settings">
      {account && <span data-no-translate>{account}</span>}
      {styles ? <>
        <div className="mail-composer-actions">
          <MailAudienceSelect value={audience} onChange={(value) => { setAudience(value); setSaved(false); }}
            disabled={saving || !!edited || examples} />
          {!examples && <button className="btn sm" disabled={saving} onClick={() => setExamples(true)}>{t("Choose examples from Sent")}</button>}
        </div>
        {examples && <MailStyleExamples onApply={(traits) => { change(traits); setExamples(false); }} onClose={() => setExamples(false)} />}
        <p className="mail-side-hint">
          {t("Review the suggestions before saving. Only the preferences are shared with the model when drafting.")}
        </p>
        <div className="mail-style-fields">
          {fieldNames.map((field) => (
            <label key={field} className="mail-side-label">
              {t(FIELDS[field][0])}
              <input className="tmpl-input" maxLength={160} disabled={saving || examples} value={style[field]}
                onChange={(e) => change({ [field]: e.target.value })}
                placeholder={(style.learn && style.learned?.[field]) ||
                  (audience !== "default" && (styles.default?.[field] || styles.default?.learned?.[field])) || t(FIELDS[field][1])} />
            </label>
          ))}
        </div>
        <label className="mail-settings-switch">
          <input type="checkbox" checked={style.learn} disabled={saving || examples}
            onChange={(e) => change({ learn: e.target.checked })} />
          <span>{t("Learn from replies I edit and send in this style")}</span>
        </label>
        <p className="mail-side-hint">{t("Learning fills blank fields using patterns from up to ten edited replies. Turning it off clears those patterns.")}</p>
        <div className="mail-composer-actions">
          <button className="btn sm" disabled={saving || examples || !edited} onClick={() => void save()}>{t("Save style")}</button>
          {!!overrides.length && (
            <button className="mail-inline-link" disabled={saving || examples}
              onClick={() => change(Object.fromEntries(overrides.map((field) => [field, ""])))}>
              {t("Use learned style")}
            </button>
          )}
          <button className="mail-inline-link" disabled={saving || examples} onClick={() => change(EMPTY)}>{t("Reset style")}</button>
          {edited && !examples && <button className="mail-inline-link" disabled={saving} onClick={() => {
            setEdited(null);
            setError("");
          }}>{t("Cancel")}</button>}
          {saved && <span role="status">{t("Saved.")}</span>}
        </div>
      </> : !error && t("Loading…")}
      {error && <div role="alert" className="mail-error">{t(error)}</div>}
    </div>
  );
}
