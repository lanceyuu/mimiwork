import { useState } from "react";
import { getConnectors, type Connector } from "../../api";
import { useT } from "../../i18n";
import { AddConnectionModal } from "../connectors/AddConnectionModal";

/** A button that connects a mailbox, or signs in to one again, without leaving Mail. It opens
 *  the form that Connectors has for Email; if that cannot be loaded, it goes there instead. */
export function ConnectMailbox({ label, className, onConnected, onOpenConnectors }: {
  label: string;
  className: string;
  onConnected: () => void;
  onOpenConnectors: () => void;
}) {
  const t = useT();
  const [email, setEmail] = useState<Connector | null>(null);
  const open = async () => {
    const connectors = await getConnectors().catch(() => []);
    const found = connectors.find((c) => c.name === "email");
    if (found && !found.vault_locked) setEmail(found);
    else onOpenConnectors();
  };
  return (
    <>
      <button className={className} data-testid="mail-connect" onClick={() => void open()}>{t(label)}</button>
      {email && <AddConnectionModal c={email} title="Connect your mailbox" onClose={() => setEmail(null)} onChanged={onConnected} />}
    </>
  );
}
