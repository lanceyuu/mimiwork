import { useEffect, useState } from "react";
import {
  connectConnector,
  type Connector,
} from "../../api";
import { ConnectorBadge } from "../../connectors/ConnectorIcon";
import { useT } from "../../i18n";
import { ConnectSetup } from "../ManageTabs";
import { PILL_LINE } from "./ui";
import { BrowserSignIn, GoogleDisclosure } from "./BrowserSignIn";
import { McpOneClick } from "./McpOneClick";
import { ReportProblem } from "../ReportProblem";

const INPUT =
  "w-full px-3 py-2 rounded-lg border border-line bg-paper text-[13px] text-ink outline-none focus:border-accent";

export function AddConnectionModal({
  c,
  title,
  onClose,
  onChanged,
}: {
  c: Connector;
  title?: string; // e.g. "Add a workspace" — defaults to "Connect {title}"
  onClose: () => void;
  onChanged: () => void;
}) {
  const t = useT();
  const heading = title ? t(title) : t("Connect {service}").replace("{service}", c.title);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-40" data-testid="add-connection-modal">
      <div className="absolute inset-0 bg-black/30" onClick={onClose} />
      <div
        // Tall forms (Email/IMAP has eight fields) must scroll inside the card: without a
        // height cap the SMTP fields sat below the window edge and nothing scrolled
        // (owner hit on a laptop, 2026-09-09).
        className="absolute left-1/2 top-[7vh] -translate-x-1/2 w-[480px] max-w-[calc(100vw-2rem)] max-h-[86vh] overflow-y-auto bg-panel rounded-2xl border border-line shadow-2xl"
        role="dialog"
        aria-label={heading}
      >
        <div className="flex items-center gap-3 px-5 pt-5">
          <ConnectorBadge connector={c} size={34} title={c.title} />
          <div className="flex-1 min-w-0 break-words font-semibold text-[16px] tracking-tight">
            {heading}
          </div>
          <button className="text-faint hover:text-ink text-[18px] leading-none" onClick={onClose} title="Close">
            ×
          </button>
        </div>

        <ConnectionOptions c={c} onConnected={() => { onChanged(); onClose(); }} />
      </div>
    </div>
  );
}

// Settings and the conversation's Access panel offer the same sign-in choices.
export function ConnectionOptions({ c, onConnected }: { c: Connector; onConnected: () => void }) {
  const t = useT();
  const [pane, setPane] = useState<"one" | "manual">("one");
  const browser = !!c.browser_auth;
  const oneClick = browser || !!c.mcp;
  const twoModes = oneClick && c.fields.length > 0 && !(c.name === "slack" && c.connected && browser);
  return (
    <>
      {twoModes && (
        <div className="px-5 pt-4">
          <div className="inline-flex rounded-full p-0.5 bg-paper text-[12.5px] font-medium">
            {(["one", "manual"] as const).map((p) => (
              <button
                key={p}
                data-testid={`modal-pane-${p}`}
                aria-pressed={pane === p}
                className={
                  "px-3.5 py-1 rounded-full " +
                  (pane === p ? "bg-panel shadow-sm text-ink border border-line" : "text-muted")
                }
                onClick={() => setPane(p)}
              >
                {p === "manual" ? t("Manual") : browser ? t("Browser sign-in") : t("One click")}
              </button>
            ))}
          </div>
        </div>
      )}
      {oneClick && pane === "one" ? (
        browser ? <BrowserSignIn c={c} canUseManual={twoModes} onConnected={onConnected} /> : <McpOneClick c={c} onConnected={onConnected} />
      ) : c.name === "slack" ? (
        <SlackManual onConnected={onConnected} />
      ) : (
        <div className="px-1.5 pb-2">
          {(c.name === "google_drive" || c.name === "gmail") && (
            <div className="px-3.5 pt-4"><GoogleDisclosure connector={c.name} /></div>
          )}
          <ConnectSetup c={c} onConnected={onConnected} manualOnly />
        </div>
      )}
    </>
  );
}

function SlackManual({ onConnected }: { onConnected: () => void }) {
  const [bot, setBot] = useState("");
  const [app, setApp] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true);
    setError(null);
    const res = await connectConnector("slack", { bot_token: bot.trim(), app_token: app.trim() });
    setBusy(false);
    if (res.ok) onConnected();
    else setError(res.error || "could not connect");
  };
  return (
    <div className="px-5 py-4 space-y-3">
      <ol className="list-decimal pl-4 text-[13px] text-muted space-y-1">
        <li>Create an app at api.slack.com/apps</li>
        <li>Enable Socket Mode, add bot scopes, install it to your workspace</li>
        <li>Paste both tokens</li>
      </ol>
      <input className={INPUT} type="password" placeholder="Bot token · xoxb-…" value={bot} spellCheck={false} onChange={(e) => setBot(e.target.value)} />
      <input className={INPUT} type="password" placeholder="App token · xapp-…" value={app} spellCheck={false} onChange={(e) => setApp(e.target.value)} />
      <button className={PILL_LINE + " w-full !py-2"} onClick={submit} disabled={busy || !bot.trim() || !app.trim()}>
        {busy ? "Validating…" : "Connect"}
      </button>
      {error && <div className="text-[12.5px] text-danger">{error}<ReportProblem error={error} context="connectors" /></div>}
      <p className="text-[12px] text-warnInk text-center">
        Socket Mode lets MimiWork receive Slack messages and handle approvals.
      </p>
    </div>
  );
}
