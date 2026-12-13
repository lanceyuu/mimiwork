import { useState } from "react";
import { AddConnectionModal } from "./AddConnectionModal";
import { LockedAccount, LockedStorageNotice } from "./LockedAccount";
import {
  disconnectGmailAccount,
  setGmailDefaultAccount,
  setGmailFilters,
  type GmailAccount,
} from "../../api";
import { ConnectorBadge } from "../../connectors/ConnectorIcon";
import { useT } from "../../i18n";
import type { DetailProps } from "./ConnectorsSection";
import { ToolsDisclosure } from "./ToolsDisclosure";
import { FOOT, GRP, GRP_H, PILL_ACCENT, ROW, TAG_ACCENT, TAG_WARN, XBTN } from "./ui";
import { Icon } from "../Icon";

const LABEL = "text-[12.5px] text-muted w-24 shrink-0";

export function GmailDetail({ c, slack: _slack, onChanged }: DetailProps) {
  const t = useT();
  const [connecting, setConnecting] = useState<{ email?: string } | null>(null);
  const accounts = (c.accounts ?? []) as GmailAccount[]; // email-keyed (pre-generic-layer shape)

  return (
    <div data-testid="gmail-detail">
      <div className="flex items-center gap-3.5 mb-5">
        <ConnectorBadge connector={c} size={44} title="Gmail" />
        <div className="min-w-0 flex-1">
          <h2 className="text-[20px] font-semibold tracking-tight leading-tight">Gmail</h2>
          <div className="text-[12.5px] text-muted flex items-center gap-1.5">
            {c.vault_locked || accounts.some((a) => a.vault_locked) ? (
              <LockedStorageNotice c={c} onRetry={onChanged} />
            ) : c.connected ? (
              <>
                <span className="w-2 h-2 rounded-full bg-ok" />
                <span data-testid="gmail-status">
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
          onClick={() => setConnecting({})}
        >
          ＋ Add account
        </button>}
      </div>

      {accounts.length > 0 && (
        <>
          <div className={GRP_H + " !mt-0"}>Accounts</div>
          <div className={GRP} data-testid="gmail-accounts">
            {accounts.map((a) => c.vault_locked || a.vault_locked ? (
              <LockedAccount key={a.email} connector={c.name} address={a.email} isDefault={a.default} onChanged={onChanged} />
            ) : (
              <AccountRow
                key={a.email}
                a={a}
                onChanged={onChanged}
                onReconnect={() => setConnecting({ email: a.email })}
              />
            ))}
          </div>
        </>
      )}

      {!c.vault_locked && <FiltersGroup c={c} onChanged={onChanged} />}

      {connecting && (
        <AddConnectionModal
          c={c}
          title={connecting.email
            ? t("Sign in again as {address}").replace("{address}", connecting.email)
            : t("Add a Gmail account")}
          onClose={() => setConnecting(null)}
          onChanged={onChanged}
        />
      )}

      {!c.vault_locked && <ToolsDisclosure c={c} onChanged={onChanged} />}
      {!c.vault_locked && <div className={FOOT + " mt-2"}>
        Filters are enforced on this computer, before an agent sees results. Hidden counts show
        on the tool card and in Activity — never the content.
      </div>}
    </div>
  );
}

function AccountRow({ a, onChanged, onReconnect }: {
  a: GmailAccount;
  onChanged: () => void;
  onReconnect: () => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <div className={ROW + " flex-wrap"} data-testid={`gmail-account-${a.email}`}>
      <span className="min-w-0 flex-1 flex items-center gap-2">
        <span className="text-[13px] font-medium truncate">{a.email}</span>
        {a.default && <span className={TAG_ACCENT}>Default</span>}
      </span>
      {a.needs_reauth && (
        <button className={TAG_WARN + " hover:underline"} onClick={onReconnect} disabled={busy}>
          <Icon name="alert" size={12} className="inline-block align-[-2px]" /> Sign in again
        </button>
      )}
      {!a.default && (
        <button
          className="text-[12px] text-muted hover:text-ink shrink-0"
          data-testid={`gmail-make-default-${a.email}`}
          onClick={async () => {
            await setGmailDefaultAccount(a.email);
            onChanged();
          }}
        >
          Make default
        </button>
      )}
      <button
        className={XBTN}
        title="Disconnect this mailbox"
        data-testid={`gmail-disconnect-${a.email}`}
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          await disconnectGmailAccount(a.email);
          setBusy(false);
          onChanged();
        }}
      >
        ×
      </button>
    </div>
  );
}

function FiltersGroup({ c, onChanged }: Pick<DetailProps, "c" | "onChanged">) {
  const filters = c.filters ?? { senders: [], labels: [] };
  return (
    <>
      <div className={GRP_H}>Never show agents</div>
      <div className={GRP} data-testid="gmail-filters">
        <ChipListRow
          label="Senders"
          testid="gmail-filter-senders"
          placeholder="name@example.com or @domain.com"
          values={filters.senders}
          onSave={async (senders) => {
            await setGmailFilters({ senders });
            onChanged();
          }}
        />
        <ChipListRow
          label="Labels"
          testid="gmail-filter-labels"
          placeholder="Label name, e.g. Personal"
          values={filters.labels}
          onSave={async (labels) => {
            await setGmailFilters({ labels });
            onChanged();
          }}
        />
      </div>
      <div className={FOOT}>
        Matching email is silently left out of what agents read — no trace they could probe.
      </div>
    </>
  );
}

function ChipListRow({
  label,
  testid,
  placeholder,
  values,
  onSave,
}: {
  label: string;
  testid: string;
  placeholder: string;
  values: string[];
  onSave: (next: string[]) => Promise<void>;
}) {
  const [draft, setDraft] = useState("");
  const add = async () => {
    const v = draft.trim();
    if (!v) return;
    setDraft("");
    await onSave([...values, v]);
  };
  return (
    <div className={ROW} data-testid={testid}>
      <span className={LABEL}>{label}</span>
      <span className="min-w-0 flex-1 flex flex-wrap items-center gap-1.5">
        {values.map((v) => (
          <span
            key={v}
            className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-paper border border-line text-[12.5px]"
          >
            {v}
            <button
              className={XBTN}
              title="remove"
              onClick={() => onSave(values.filter((x) => x !== v))}
            >
              ×
            </button>
          </span>
        ))}
        <input
          className="flex-1 min-w-[140px] bg-transparent text-[12.5px] outline-none placeholder:text-faint"
          placeholder={placeholder}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") add();
          }}
          onBlur={() => draft.trim() && add()}
        />
      </span>
    </div>
  );
}
