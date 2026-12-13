import { useState } from "react";
import { disconnectAccount, type Connector } from "../../api";
import { useT } from "../../i18n";
import { ConfirmDialog } from "../ConfirmDialog";
import { ROW, TAG_ACCENT, TAG_WARN } from "./ui";

export function LockedStorageNotice({ c, onRetry }: { c: Connector; onRetry: () => void }) {
  const t = useT();
  return (
    <div className="text-warnInk">
      {!c.accounts?.length && c.account && <div className="break-all text-ink">{c.account}</div>}
      <span role="status">{t("Unlock your computer’s secure storage and try again.")}</span>{" "}
      <button className="ms-1 text-accent hover:underline" onClick={onRetry}>{t("Refresh")}</button>
    </div>
  );
}

// Unlocking preserves the existing grant. Keep removal an explicit, per-account action.
export function LockedAccount({ connector, address, isDefault, onChanged }: {
  connector: string;
  address: string;
  isDefault: boolean;
  onChanged: () => void;
}) {
  const t = useT();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const disconnect = async () => {
    setConfirm(false);
    setError("");
    setBusy(true);
    try {
      const result = await disconnectAccount(connector, address);
      if (result.ok) onChanged();
      else setError(result.error || "Could not disconnect. Try again.");
    } catch {
      setError("Could not disconnect. Try again.");
    } finally {
      setBusy(false);
    }
  };
  const gmail = connector === "gmail";
  return (
    <div className={ROW + " flex-wrap"} data-testid={`${gmail ? "gmail-account" : "account"}-${address}`}>
      <span className="min-w-0 flex-1 flex items-center gap-2">
        <span className="text-[13px] font-medium break-all">{address}</span>
        {isDefault && <span className={TAG_ACCENT}>{t("Default")}</span>}
      </span>
      <span className={TAG_WARN}>{t("Locked")}</span>
      <button
        className="text-[12px] text-muted hover:text-danger hover:underline"
        data-testid={`${gmail ? "gmail" : "account"}-disconnect-${address}`}
        onClick={() => setConfirm(true)}
        disabled={busy}
      >
        {t("Disconnect")}
      </button>
      {error && <span role="alert" className="w-full text-[12px] text-danger">{t(error)}</span>}
      {confirm && (
        <ConfirmDialog
          title={t("Disconnect {address}?").replace("{address}", address)}
          body={t("Disconnecting removes the sign-in tokens stored on this device. Local chat and activity history may still contain excerpts.")}
          confirmLabel={t("Disconnect")}
          onCancel={() => setConfirm(false)}
          onConfirm={() => void disconnect()}
        />
      )}
    </div>
  );
}
