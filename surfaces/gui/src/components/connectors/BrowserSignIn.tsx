import { useEffect, useId, useRef, useState } from "react";
import {
  cancelBrowserConnect,
  getBrowserConnect,
  startBrowserConnect,
  type Connector,
} from "../../api";
import { useT } from "../../i18n";
import { openExternal } from "../../tauri";
import { PILL_ACCENT } from "./ui";

export function GoogleDisclosure({ connector, disclosureId }: { connector: string; disclosureId?: string }) {
  const t = useT();
  return (
    <div className="space-y-2 text-[13px] leading-relaxed">
      <div id={disclosureId} className="space-y-2 text-muted">
        <p className="text-ink">
          {connector === "gmail"
            ? t("MimiWork can search and read Gmail to summarize messages and prepare replies. You review each draft or email before MimiWork saves or sends it.")
            : t("MimiWork agents can search, download and read your Google Drive files to summarize documents or draft replies. Drive access is read-only.")}
        </p>
        <p>{t("This connector needs a local Ollama model that supports tools. Auto uses that model for the rest of the chat. Start a new chat for other tools.")}</p>
        <p>{t("MimiWork encrypts Google chats on this device. Disconnecting removes the sign-in tokens and keeps your saved chats.")}</p>
      </div>
      <button type="button" className="text-accent hover:underline"
        onClick={() => openExternal("https://qualitati.com/privacy-policy#mimiwork-google")}>
        {t("Privacy policy")}
      </button>
    </div>
  );
}

export function BrowserSignIn({ c, canUseManual, onConnected }: {
  c: Connector;
  canUseManual: boolean;
  onConnected: () => void;
}) {
  const t = useT();
  const slack = c.name === "slack";
  const disclosureId = useId();
  const [history, setHistory] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState("");
  const cancel = useRef<() => void>(() => {});
  useEffect(() => () => cancel.current(), []);

  const signIn = async () => {
    let closed = false;
    let id: string | undefined;
    cancel.current = () => {
      closed = true;
      if (id) void cancelBrowserConnect(c.name, id).catch(() => {});
    };
    setError("");
    setWaiting(true);
    try {
      const start = await (history ? startBrowserConnect(c.name, true) : startBrowserConnect(c.name));
      id = start.flow_id;
      // The modal may have closed while the sidecar was opening the browser.
      if (closed) return cancel.current();
      if (!start.ok || !id) {
        setError(start.error || "Could not start the sign-in. Try again.");
        return;
      }
      while (!closed) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        if (closed) return;
        const result = await getBrowserConnect(c.name, id);
        if (closed) return;
        if (result.ok && result.status === "authorizing") continue;
        id = undefined;
        if (result.ok && result.status === "connected") onConnected();
        else setError(result.error || "Could not sign in. Try again.");
        return;
      }
    } catch {
      if (!closed) {
        setError("Could not reach MimiWork. Try again.");
        if (id) void cancelBrowserConnect(c.name, id).catch(() => {});
      }
    } finally {
      if (!closed) setWaiting(false);
      cancel.current = () => {};
    }
  };

  if (!c.browser_configured) {
    return (
      <p className="px-5 py-4 text-[13px] text-muted leading-relaxed" role="status">
        {t("This copy of MimiWork is missing the settings for {provider} sign-in.")
          .replace("{provider}", slack ? "Slack" : "Google")}
        {canUseManual && <> {t("Choose Manual to connect another way.")}</>}
      </p>
    );
  }
  return (
    <div className="px-5 py-4 space-y-3">
      {slack ? (
        <p className="text-[13px] text-muted leading-relaxed">
          {t("MimiWork can find channels and send messages and files as you.")}
        </p>
      ) : (
        <GoogleDisclosure connector={c.name} disclosureId={disclosureId} />
      )}
      {slack && <label className="flex items-start gap-2 text-[12px]">
        <input type="checkbox" checked={history} disabled={waiting} onChange={(e) => setHistory(e.target.checked)} />
        {t("Allow reading public and private channel history for Mail. You choose which messages to use.")}
      </label>}
      <button
        className={PILL_ACCENT + " w-full !py-2"}
        aria-describedby={slack ? undefined : disclosureId}
        onClick={signIn}
        disabled={waiting}
        data-testid="browser-sign-in"
      >
        {waiting ? t("Signing in…") : slack ? t("Sign in with Slack") : t("Sign in with Google")}
      </button>
      {waiting && (
        <p role="status" className="text-[12px] text-muted">
          {t("Finish signing in in your browser. This page updates when you are done.")}
        </p>
      )}
      {error && <p role="alert" className="text-[12.5px] text-danger">{t(error)}</p>}
      {slack && !c.connected && (
        <p className="text-[12px] text-muted">
          {t("To receive messages or handle approvals in Slack, choose Manual for Socket Mode.")}
        </p>
      )}
    </div>
  );
}
