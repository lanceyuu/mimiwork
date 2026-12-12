import { useEffect, useState } from "react";
import { getComputerState, setComputerWindow, type ComputerState, type ComputerWindow } from "./api";

interface Access {
  session: string;
  state?: ComputerState;
  busy?: boolean;
  actionError?: string;
  checkFailed?: boolean;
}

// The Stop button must survive closing the rail, opening a document or changing
// settings. Keep the current grant with the conversation, above its panels.
export function useComputerAccess(session: string, connected: boolean, running: boolean, unattended: boolean) {
  const [access, setAccess] = useState<Access>({ session: "" });
  const [revision, setRevision] = useState(0);
  const current: Access = access.session === session ? access : { session };
  const enabled = !!current.state?.enabled;

  useEffect(() => {
    if (!session || !connected || current.busy) return;
    let live = true;
    const load = () => getComputerState(session).then((state) => {
      if (!live) return;
      setAccess((prev) => ({
        session, state, actionError: prev.session === session ? prev.actionError : undefined,
      }));
    }).catch(() => {
      // A failed check is not evidence that a share has stopped.
      if (live) setAccess((prev) => ({
        session, state: prev.session === session ? prev.state : undefined,
        checkFailed: true,
      }));
    });
    void load();
    // Closing a native window or disconnecting from the session revokes access.
    const timer = enabled ? window.setInterval(load, 5000) : undefined;
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [session, connected, enabled, current.busy, revision, unattended]);

  const change = async (target: ComputerWindow | null) => {
    if (!session || current.busy) return;
    setAccess({ session, state: current.state, busy: true });
    const result = await setComputerWindow(session, target?.id ?? "").catch(() => null);
    setAccess((prev) => {
      if (prev.session !== session) return prev;
      if (!result?.ok) return {
        session, state: prev.state, actionError: result?.error || "Could not change window sharing.",
      };
      return { session, state: {
        supported: true, enabled: !!target, window_id: target?.id || "",
        title: target?.title || "", app: target?.app || "", detail: "",
      } };
    });
  };

  const error = current.checkFailed ? "Could not check window sharing." : current.actionError;
  return { ...current, error, refresh: () => setRevision((n) => n + 1), change, connected, running, unattended };
}

export type ComputerAccess = ReturnType<typeof useComputerAccess>;
