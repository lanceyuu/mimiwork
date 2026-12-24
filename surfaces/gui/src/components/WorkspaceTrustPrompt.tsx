import { useState } from "react";
import { setWorkspaceTrusted, type WorkspaceCommandTrust } from "../api";
import { ReportProblem } from "./ReportProblem";
import { Icon } from "./Icon";

export function WorkspaceTrustPrompt({
  request: initial,
  onClose,
}: {
  request: WorkspaceCommandTrust;
  onClose: () => void;
}) {
  const [request, setRequest] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const trust = async () => {
    setSaving(true);
    setError("");
    const result = await setWorkspaceTrusted(request.workspace, true, request.fingerprint).catch(() => null);
    setSaving(false);
    if (!result?.ok) {
      setError(result?.error || "Could not save workspace trust.");
      // The files changed while this was open: show what they ask for now.
      if (result?.fingerprint) setRequest(result);
      return;
    }
    onClose();
  };

  return (
    <div className="gate-overlay" role="dialog" aria-modal="true" aria-labelledby="workspace-trust-title">
      <div className="gate max-w-[560px]">
        <div className="gate-mark"><Icon name="logo" size={22} /></div>
        <h2 id="workspace-trust-title">Trust this project?</h2>
        <p className="gate-sub">
          Trust it only if you know who made it. MimiWork asks again if this list changes.
        </p>
        <div className="rounded-lg border border-line bg-paper px-3 py-2.5 max-h-64 overflow-y-auto">
          {request.requested_programs.length > 0 && (
            <>
              <div className="text-[12px] text-muted">Starts these programs on this computer</div>
              {request.requested_programs.map((program) => (
                <code key={program} className="block text-[12.5px] py-1 text-ink break-all whitespace-pre-wrap" data-no-translate>
                  {program}
                </code>
              ))}
            </>
          )}
          {request.requested_commands.length > 0 && (
            <>
              <div className="text-[12px] text-muted">Runs these commands without asking</div>
              {request.requested_commands.map((command) => (
                <code key={command} className="block text-[12.5px] py-1 text-ink break-all whitespace-pre-wrap" data-no-translate>
                  {command}
                </code>
              ))}
            </>
          )}
        </div>
        <div className="text-[11.5px] text-muted mt-2 break-all">{request.workspace}</div>
        {error && <div className="gate-error">{error}<ReportProblem error={error} context="folder trust" /></div>}
        <div className="gate-foot justify-end gap-2">
          <button className="btn" onClick={onClose} disabled={saving}>
            Keep asking
          </button>
          <button className="btn primary" onClick={() => void trust()} disabled={saving}>
            {saving ? "Saving…" : "Trust workspace"}
          </button>
        </div>
      </div>
    </div>
  );
}
