import { useState } from "react";
import {
  disconnectAccount,
  setDefaultAccount,
  type AccountRow,
} from "../../api";
import { ConfirmDialog } from "../ConfirmDialog";
import { useT } from "../../i18n";
import { ConnectorBadge } from "../../connectors/ConnectorIcon";
import { ConnectSetup } from "../ManageTabs";
import { AddConnectionModal } from "./AddConnectionModal";
import { LockedAccount, LockedStorageNotice } from "./LockedAccount";
import type { DetailProps } from "./ConnectorsSection";
import { ToolsDisclosure } from "./ToolsDisclosure";
import { FOOT, GRP, GRP_H, PILL_ACCENT, ROW, TAG_ACCENT, XBTN } from "./ui";

export function AccountsDetail({ c, slack: _slack, onChanged }: DetailProps) {
  const [adding, setAdding] = useState(false);
  const accounts = (c.accounts ?? []) as AccountRow[];
  const locked = c.vault_locked || accounts.some((a) => a.vault_locked);

  return (
    <div data-testid="accounts-detail">
      <div className="flex items-center gap-3.5 mb-5">
        <ConnectorBadge connector={c} size={44} title={c.title} />
        <div className="min-w-0 flex-1">
          <h2 className="text-[20px] font-semibold tracking-tight leading-tight">
            {c.title}
          </h2>
          <div className="text-[12.5px] text-muted flex items-center gap-1.5">
            {locked ? (
              <LockedStorageNotice c={c} onRetry={onChanged} />
            ) : c.connected ? (
              <>
                <span className="w-2 h-2 rounded-full bg-ok" />
                <span data-testid="accounts-status">
                  {accounts.length} account{accounts.length === 1 ? "" : "s"}
                </span>
              </>
            ) : (
              <span>Not connected</span>
            )}
          </div>
        </div>
        {!c.vault_locked && <button
          className={PILL_ACCENT}
          data-testid="add-account-btn"
          onClick={() => setAdding((v) => !v)}
        >
          ＋ Add account
        </button>}
      </div>

      {accounts.length > 0 && (
        <>
          <div className={GRP_H + " !mt-0"}>Accounts</div>
          <div className={GRP} data-testid="accounts-group">
            {accounts.map((a) => c.vault_locked || a.vault_locked ? (
              <LockedAccount key={a.account_id} connector={c.name} address={a.account_id} isDefault={a.default} onChanged={onChanged} />
            ) : (
              <Row key={a.account_id} connector={c.name} a={a} onChanged={onChanged} />
            ))}
          </div>
        </>
      )}

      {c.browser_auth ? (
        adding && <AddConnectionModal c={c} onChanged={onChanged} onClose={() => setAdding(false)} />
      ) : (adding || (!c.connected && !c.vault_locked)) && (
        <>
          <div className={GRP_H + (accounts.length ? "" : " !mt-0")}>
            {c.managed ? "Add manually" : "Add an account"}
          </div>
          <div className={GRP} data-testid="accounts-manual-add">
            <div className="px-1.5 py-1">
              <ConnectSetup
                c={c}
                onConnected={() => {
                  setAdding(false);
                  onChanged();
                }}
              />
            </div>
          </div>
        </>
      )}

      {!c.vault_locked && <ToolsDisclosure c={c} onChanged={onChanged} />}
      {!locked && <div className={FOOT + " mt-2"}>
        {c.browser_auth
          ? "To reconnect, choose Add account and sign in with the same Google account."
          : "Each account stays separate — tool results and approvals name the account they used."}
      </div>}
    </div>
  );
}

function Row({
  connector,
  a,
  onChanged,
}: {
  connector: string;
  a: AccountRow;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const t = useT();
  const disconnect = async () => {
    setConfirm(false);
    setBusy(true);
    try {
      await disconnectAccount(connector, a.account_id);
      onChanged();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={ROW} data-testid={`account-${a.account_id}`}>
      <span className="min-w-0 flex-1 flex items-center gap-2">
        <span className="text-[13px] font-medium truncate">{a.name}</span>
        {a.name !== a.account_id && (
          <span className="text-[11px] text-faint truncate" title={a.account_id}>
            {a.account_id}
          </span>
        )}
        {a.default && <span className={TAG_ACCENT}>Default</span>}
      </span>
      {!a.default && (
        <button
          className="text-[12px] text-muted hover:text-ink shrink-0"
          data-testid={`account-make-default-${a.account_id}`}
          onClick={async () => {
            await setDefaultAccount(connector, a.account_id);
            onChanged();
          }}
        >
          Make default
        </button>
      )}
      <button
        className={XBTN}
        title="Disconnect this account"
        data-testid={`account-disconnect-${a.account_id}`}
        disabled={busy}
        onClick={() => connector === "email" ? setConfirm(true) : void disconnect()}
      >
        ×
      </button>
      {confirm && (
        <ConfirmDialog
          title={t("Disconnect {address}?").replace("{address}", a.account_id)}
          body={t("This removes this mailbox’s local messages, comments and unsent drafts from MimiWork. Mail on the server stays in place.")}
          confirmLabel={t("Disconnect")}
          onCancel={() => setConfirm(false)}
          onConfirm={() => void disconnect()}
        />
      )}
    </div>
  );
}
