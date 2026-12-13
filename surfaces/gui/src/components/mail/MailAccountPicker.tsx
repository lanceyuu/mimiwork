import { useT } from "../../i18n";

// Account IDs are email addresses, so this value cannot be a real mailbox.
export const ALL_ACCOUNTS = "all";

export function MailAccountPicker({ accounts, account, onSwitch, onManage }: {
  accounts: string[];
  account: string;
  onSwitch: (address: string) => void;
  onManage: () => void;
}) {
  const t = useT();
  return (
    <select
      className="mail-account" aria-label={t("Email account")} data-testid="mail-account"
      value={account} onChange={(event) => event.target.value ? onSwitch(event.target.value) : onManage()}
    >
      {accounts.length > 1 && <option value={ALL_ACCOUNTS}>{t("All accounts")}</option>}
      {accounts.map((id) => <option value={id} key={id}>{id}</option>)}
      <option value="">{t("Manage email accounts…")}</option>
    </select>
  );
}
