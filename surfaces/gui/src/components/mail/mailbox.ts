import { createContext, useContext } from "react";
import * as api from "../../api";

export type MailClient = ReturnType<typeof api.mailFor>;

// A Mail view and all its children share one immutable connection. The root
// client only discovers the default address and supports older sidecars.
export const MailboxContext = createContext<{ account: string; client: MailClient }>({ account: "", client: api });
export const useMailbox = () => useContext(MailboxContext);
