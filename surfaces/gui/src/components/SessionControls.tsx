import { useEffect, useState } from "react";
import { closeBrowser, getBrowserState, getComputerWindows, type BrowserState, type ComputerWindow } from "../api";
import type { ComputerAccess } from "../useComputerAccess";
import { useT } from "../i18n";
import { Icon } from "./Icon";

const action = "text-[12px] font-medium text-accent hover:underline disabled:opacity-50";
const label = (w: Pick<ComputerWindow, "app" | "title">) =>
  [w.app, w.title && w.title !== w.app ? w.title : ""].filter(Boolean).join(", ");

export function SharingBar({ computer }: { computer: ComputerAccess }) {
  const t = useT();
  const { state, busy, error, change } = computer;
  if (!state?.enabled) return null;
  return (
    <div data-testid="computer-sharing" className="shrink-0 rounded-lg border border-warnInk/20 bg-warnSoft px-3 py-1.5 mx-3 mb-2 text-[12px]">
      <div className="flex items-center gap-2">
        <Icon name="shield" size={14} className="shrink-0 text-warnInk" />
        <span className="shrink-0 text-warnInk">{t("Sharing window")}</span>
        <span className="truncate" title={label(state)} data-no-translate>{label(state)}</span>
        <button className="ml-auto shrink-0 font-semibold underline" disabled={busy} onClick={() => void change(null)}>
          {t("Stop sharing")}
        </button>
      </div>
      {error && <p role="alert" className="text-danger">{t(error)}</p>}
    </div>
  );
}

export function ComputerControls({ computer }: { computer: ComputerAccess }) {
  const t = useT();
  const { session, state, connected, busy, error, change, refresh, running, unattended } = computer;
  const [choices, setChoices] = useState<ComputerWindow[]>();
  const [selected, setSelected] = useState("");
  const [listing, setListing] = useState(false);
  const [listError, setListError] = useState("");
  const target = choices?.find((w) => w.id === selected);
  const pick = async () => {
    setListing(true);
    setListError("");
    setSelected("");
    const result = await getComputerWindows(session).catch(() => null);
    if (!result?.windows || result.error) setListError(result?.error || t("Could not list windows."));
    setChoices(result?.windows);
    setListing(false);
  };
  const problem = !connected ? t("Connection lost. Reconnecting…")
    : unattended ? t("Turn off Inbox approvals to share a window.")
    : running ? t("Choose a window after this task ends.")
    : !state?.supported ? state?.detail || (state ? t("Window sharing is unavailable.") : "") : "";

  return (
    <div className="text-[12px] space-y-1.5" data-testid="computer-controls">
      <div className="font-semibold">{t("Computer use")}</div>
      {state?.enabled ? (
        <p className="break-words text-muted" data-no-translate>{label(state)}</p>
      ) : (
        <>
          <p className="text-muted">{t("Share one window in this chat. Each screenshot sent to the model and each action needs your approval.")}</p>
          <p className="text-muted">{t("Stop sharing before you sign in, send email or handle private data.")}</p>
          {(listError || error) && <p role="alert" className="text-danger break-words">{listError || t(error || "")}</p>}
          {problem ? (
            <p className="text-muted">{problem}</p>
          ) : state?.supported && !choices ? (
            <button disabled={listing || busy} className={action} onClick={pick}>
              {t(listing ? "Loading…" : "Choose a window")}
            </button>
          ) : state?.supported && choices ? (
            <>
              {choices.length > 0 ? (
                <select
                  aria-label={t("Choose a window")} data-no-translate title={target && label(target)}
                  className="w-full border border-line rounded-lg bg-paper p-1.5 text-ink"
                  value={selected} disabled={listing || busy} onChange={(e) => setSelected(e.target.value)}
                >
                  <option value="">{t("Choose a window")}</option>
                  {choices.map((w) => <option value={w.id} key={w.id}>{label(w)}</option>)}
                </select>
              ) : !listError && <p>{t("No windows available.")}</p>}
              <div className="flex flex-wrap gap-2">
                <button className="rounded-lg bg-ink px-2 py-1 text-paper font-medium disabled:opacity-40" disabled={listing || busy || !target} onClick={() => {
                  if (!target) return;
                  void change(target);
                  setChoices(undefined);
                  setSelected("");
                }}>{t("Share window")}</button>
                <button className={action} disabled={listing || busy} onClick={pick}>{t("Refresh")}</button>
                <button className={action} disabled={listing || busy} onClick={() => {
                  setChoices(undefined);
                  setSelected("");
                  setListError("");
                }}>{t("Cancel")}</button>
              </div>
            </>
          ) : null}
          {connected && !state?.supported && (error || state) && (
            <button className={action} onClick={refresh}>{t("Try again")}</button>
          )}
        </>
      )}
    </div>
  );
}

export function BrowserControls({ sessionId, refreshKey, enabled }: {
  sessionId: string;
  refreshKey: number;
  enabled: boolean;
}) {
  const t = useT();
  const [state, setState] = useState<BrowserState>();
  const [error, setError] = useState("");
  const [closing, setClosing] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let live = true;
    getBrowserState(sessionId).then((next) => {
      if (!live) return;
      setState(next);
      setError("");
    }).catch(() => {
      if (live) setError("Could not check the browser.");
    });
    return () => { live = false; };
  }, [sessionId, refreshKey, revision, enabled]);

  const close = async () => {
    setClosing(true);
    const result = await closeBrowser(sessionId).catch(() => null);
    if (result?.ok) setRevision((n) => n + 1);
    else setError(result?.error || "Could not close the browser.");
    setClosing(false);
  };

  if (!enabled && !state?.open) return null;
  return (
    <div className="text-[12px] space-y-1.5" data-testid="browser-controls">
      <div className="flex items-center gap-2">
        <span className="font-semibold">{t("Browser use")}</span>
        {state?.available && !state.open && !error && <span className="text-muted">{t("Ready")}</span>}
        <button className={action + " ml-auto"} disabled={closing} onClick={() => setRevision((n) => n + 1)}
          aria-label={t("Refresh browser status")} title={t("Refresh browser status")}>
          <Icon name="refresh" size={14} />
        </button>
      </div>
      {state?.open ? (
        <>
          <p className="truncate" data-no-translate title={state.url}>{state.title || state.url || t("Browser open")}</p>
          <button className={action} disabled={closing} onClick={close}>{t("Close browser")}</button>
        </>
      ) : state?.available === false ? (
        <p className="text-muted">{state.detail || t("Browser unavailable.")}</p>
      ) : (
        <p className="text-muted">{t("Ask Mimi to open a website in a separate browser for this chat.")}</p>
      )}
      {(error || (state?.last_error && state.last_error !== state.detail)) && (
        <p className="text-danger break-words" role="alert">{t(error || state?.last_error || "")}</p>
      )}
    </div>
  );
}
