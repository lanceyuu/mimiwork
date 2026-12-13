import { useCallback, useEffect, useRef, useState } from "react";
import {
  getCodingAgentRuns,
  getCodingAgents,
  setCodingAgent,
  signInCodingAgent,
  testCodingAgent,
  type CodingAgent,
  type CodingAgentRun,
} from "../../api";
import { useT } from "../../i18n";
import { openExternal } from "../../tauri";
import { Toggle } from "../Toggle";
import { CHIP_OFF, CHIP_OK, CHIP_WARN, FOOT, GRP, PILL_ACCENT, PILL_LINE, ROW } from "./ui";
import { effortsFor, firstModelOption, modelListSource, modelOption } from "./codingAgentModels";
import { ReportProblem } from "../ReportProblem";

// Claude Code, Codex, opencode, Cursor and Gemini CLI, connected like any other tool: installed where, signed in as whom,
// a real test call, and the model and effort Mimi's hand-offs will use. Delegation reads the
// same status, so what this page says is what start_agent will find.

type TestResult = { ok: boolean; reply?: string; seconds?: number; error?: string; model?: string };
// The dropdown's value for a model typed by hand.
const CUSTOM = "__custom";

export function CodingAgentsSection() {
  const t = useT();
  const [agents, setAgents] = useState<CodingAgent[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [runs, setRuns] = useState<CodingAgentRun[]>([]);
  // Agents whose browser sign-in is under way: the page polls until they report signed in.
  const [waiting, setWaiting] = useState<Record<string, boolean>>({});

  const [refreshing, setRefreshing] = useState(true);
  const request = useRef(0);
  const load = useCallback((force = false) => {
    const current = ++request.current;
    getCodingAgents(force)
      .then((a) => {
        if (request.current !== current) return;
        setAgents(a);
        setFailed(false);
        setWaiting((w) => {
          const next = { ...w };
          for (const x of a) if (x.signed_in) delete next[x.key];
          return next;
        });
      })
      .catch(() => {
        if (request.current === current) setFailed(true);
      })
      .finally(() => {
        if (request.current === current) setRefreshing(false);
      });
    getCodingAgentRuns()
      .then(setRuns)
      .catch(() => {}); // the list is a convenience; the agents above still work without it
  }, []);

  useEffect(load, [load]);
  const refresh = useCallback((force = false) => {
    setRefreshing(true);
    load(force);
  }, [load]);
  const pending = Object.keys(waiting).length > 0;
  useEffect(() => {
    if (!pending || refreshing) return;
    const id = setTimeout(refresh, 3000);
    return () => clearTimeout(id);
  }, [pending, refresh, refreshing]);

  if (failed && !agents) {
    return (
      <div className="text-[13px] text-muted flex items-center gap-3" data-testid="coding-agents-error">
        {t("Could not load the coding agents. Try again.")}
        <button className={PILL_LINE} onClick={() => refresh(true)} disabled={refreshing}>
          {t("Try again")}
        </button>
      </div>
    );
  }
  if (!agents) return <div className="text-[13px] text-muted">{t("Loading…")}</div>;

  return (
    <div className="space-y-6">
      {/* What start_agent / wait_for_agents / message_agent do together today; Mimi relays
          between the agents, they never talk to each other directly. */}
      <div className="rounded-xl2 border border-line bg-panel px-4 py-3 text-[12.5px]" data-testid="coding-agents-together">
        <div className="flex items-center justify-between flex-wrap gap-2 mb-1">
          <div className="font-semibold text-[13px]">{t("Your coding agents can work together")}</div>
          <button className={PILL_LINE} onClick={() => refresh(true)} disabled={refreshing} data-testid="coding-agents-refresh">
            {refreshing ? t("Refreshing models…") : t("Refresh models")}
          </button>
        </div>
        {failed && <p className="text-danger" role="alert">{t("Could not refresh models.")}</p>}
        <p className="text-muted">
          {t(
            "Ask Mimi to use more than one on a job. Mimi splits the work and gives each agent its own part on its own branch, can have one review another's branch, and passes what one found back to the others as feedback until the work is right. You see each agent's progress while they work.",
          )}
        </p>
      </div>
      {agents.map((a) => (
        <AgentCard
          key={a.key}
          a={a}
          waiting={!!waiting[a.key]}
          onSignInStarted={() => setWaiting((w) => ({ ...w, [a.key]: true }))}
          onChanged={(next) => {
            // A sign-in poll that started before this save may still hold the previous pin.
            request.current++;
            setRefreshing(false);
            setAgents((list) => list?.map((row) => row.key === a.key ? { ...row, ...next } : row) ?? null);
          }}
        />
      ))}
      <RecentRuns runs={runs} />
    </div>
  );
}

function modelHint(a: CodingAgent): string {
  if (a.key === "cursor")
    return a.models_listed
      ? "From your Cursor account's own list. Default is the model your account uses when none is chosen."
      : "Cursor did not share its model list. Type a model name, or leave it empty for your account's default.";
  if (a.key === "gemini")
    return "Gemini CLI cannot list its models. Default lets Gemini choose the model for each request, and each tier follows its newest model as your installed Gemini CLI knows it.";
  if (a.key === "claude_code")
    return "Claude Code cannot list its models. Latest is the model Claude Code recommends for your account, and each family follows its newest model as your installed Claude Code knows it. Updating Claude Code moves them forward.";
  if (a.key === "opencode" && a.models_listed && !a.latest)
    return "No free model with tool support was found. Your opencode default may incur charges.";
  if (a.key === "opencode")
    return a.models_listed
      ? "From opencode's own list: its free models and the providers you set up, newest first. Latest free model is the newest of opencode's free models that can use tools, so a hand-off costs nothing unless you pick another."
      : "opencode did not share its model list. Type a model as provider/model, or leave it empty for opencode's own choice.";
  if (a.bundled) return "Showing models bundled with Codex. Your account may offer different models.";
  if (a.models_listed) return "From Codex's own model list. Recommended follows its first choice.";
  return "Codex did not share its model list. Type a model name, or leave it empty for Codex's own default.";
}

// What each agent does in a hand-off without asking; Claude Code and Codex use their own
// approval modes, which their cards do not need to explain.
const UNATTENDED: Partial<Record<CodingAgent["key"], string>> = {
  opencode:
    "In a hand-off, opencode does not stop to ask: it edits files and runs commands in its folder on its own. Anything your opencode settings mark to ask about, like reading outside that folder, is refused. Mimi still asks you before every hand-off, and in a git project opencode works on its own branch.",
  cursor:
    "In a hand-off, Cursor does not stop to ask: it edits files and runs commands in its folder on its own. Commands your Cursor settings deny stay denied. Mimi still asks you before every hand-off, and in a git project Cursor works on its own branch.",
  gemini:
    "In a hand-off, Gemini CLI does not stop to ask: it edits files and runs commands on its own. Mimi still asks you before every hand-off, and in a git project Gemini CLI works on its own branch.",
};

const PAYS: Record<CodingAgent["key"], string> = {
  claude_code: "Runs on your own Claude account, not QualiTaTi credits.",
  codex: "Runs on your own OpenAI account, not QualiTaTi credits.",
  opencode: "Runs on the providers you set up in opencode, or its free models, not QualiTaTi credits.",
  cursor: "Runs on your own Cursor account, not QualiTaTi credits.",
  gemini: "Runs on your own Google account or Gemini API key, not QualiTaTi credits.",
};

function statusOf(a: CodingAgent): { label: string; chip: string } {
  if (!a.installed) return { label: "Not installed", chip: CHIP_OFF };
  if (a.error) return { label: "Needs attention", chip: CHIP_WARN };
  if (!a.signed_in) return { label: "Not signed in", chip: CHIP_WARN };
  return { label: "Connected", chip: CHIP_OK };
}

function AgentCard({
  a,
  waiting,
  onSignInStarted,
  onChanged,
}: {
  a: CodingAgent;
  waiting: boolean;
  onSignInStarted: () => void;
  onChanged: (next: Pick<CodingAgent, "model" | "effort"> & { keep_hooks?: boolean }) => void;
}) {
  const t = useT();
  const status = statusOf(a);
  // A refresh may add or remove a saved model. Never replace a pin with the new first entry.
  const [draft, setDraft] = useState<string | null>(null);
  const custom = draft !== null || (!!a.model && !a.models.some((m) => m.id === a.model));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [saved, setSaved] = useState(false);
  const [signIn, setSignIn] = useState<{ url?: string; error?: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<TestResult | null>(null);

  const save = (next: { model: string; effort: string; keep_hooks?: boolean }) => {
    setSaved(false);
    setSaving(true);
    setCodingAgent(a.key, next)
      .then((r) => {
        setSaveError(r.ok ? "" : r.error || "");
        if (r.ok) {
          setDraft(null);
          setSaved(true);
          onChanged({ ...next, model: r.model ?? next.model, effort: r.effort ?? next.effort });
        }
      })
      .catch(() => setSaveError(t("Could not save. Try again.")))
      .finally(() => setSaving(false));
  };

  const chooseModel = (model: string) => {
    save({ model, effort: effortsFor(a, model).includes(a.effort) ? a.effort : "" });
  };

  const startSignIn = () => {
    setSignIn(null);
    signInCodingAgent(a.key)
      .then((r) => {
        setSignIn(r.started ? { url: r.url } : { error: r.error });
        if (r.started) onSignInStarted();
      })
      .catch(() => setSignIn({ error: t("Could not start the sign-in. Try again.") }));
  };

  const runTest = () => {
    setTesting(true);
    setResult(null);
    testCodingAgent(a.key)
      .then(setResult)
      .catch(() => setResult({ ok: false, error: t("The test could not reach MimiWork. Try again.") }))
      .finally(() => setTesting(false));
  };

  const connected = a.installed && a.signed_in && !a.error;
  const opencode = a.key === "opencode";
  const firstOption = firstModelOption(a, t);
  const efforts = effortsFor(a);

  return (
    <section data-testid={`coding-agent-${a.key}`}>
      <div className="flex items-center gap-2 px-1 mb-1.5">
        <h3 className="text-[14px] font-semibold">{a.label}</h3>
        <span className={status.chip} data-testid="coding-agent-status">
          {t(status.label)}
        </span>
      </div>

      {a.error && (
        <div
          className="mb-2 rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-[12.5px] text-danger"
          role="alert"
          data-testid="coding-agent-error"
        >
          {a.error}
          <ReportProblem error={a.error} context="coding agents" />
        </div>
      )}

      <div className={GRP}>
        <div className={ROW}>
          <span className="w-24 shrink-0 text-[13px] text-muted">{t("Installed")}</span>
          {a.installed ? (
            <span className="min-w-0 text-[12.5px]">
              <span className="font-mono break-all" data-no-translate>{a.path}</span>
              {a.version && <span className="text-faint" data-no-translate> · {a.version}</span>}
            </span>
          ) : (
            <span className="min-w-0 text-[12.5px]">
              {t("Not found on this computer.")} {t("To install it, run this in a terminal, then check again:")}
              <Command text={a.install_command} />
            </span>
          )}
        </div>

        <div className={ROW}>
          <span className="w-24 shrink-0 text-[13px] text-muted">{opencode ? t("Providers") : t("Signed in")}</span>
          <div className="min-w-0 flex-1 text-[12.5px]">
            {!a.installed ? (
              <span className="text-faint">{t("Install it first.")}</span>
            ) : opencode ? (
              // No sign-in: opencode's free models work as installed. Adding a provider is an
              // interactive picker in the terminal.
              <div className="space-y-0.5" data-testid="coding-agent-providers">
                <div>
                  {a.account ? (
                    <span data-no-translate>{a.account}</span>
                  ) : (
                    t("None added. opencode's free models work without one.")
                  )}
                </div>
                <div className="text-faint">
                  {t("To add a provider, run this in a terminal:")} <Command text={a.sign_in_command} />
                </div>
              </div>
            ) : a.signed_in ? (
              <span data-no-translate>{a.account || t("Signed in")}</span>
            ) : a.key === "gemini" ? (
              // Gemini CLI has no sign-in command: its first interactive run asks how.
              <div className="space-y-0.5" data-testid="coding-agent-first-run">
                <div>{t("Not signed in")}</div>
                <div className="text-faint">
                  {t(
                    "To sign in, run this in a terminal once, choose Use Gemini API Key and paste a key from Google AI Studio, then check again. A personal Google sign-in no longer works for Gemini CLI.",
                  )}{" "}
                  <Command text={a.sign_in_command} />
                </div>
              </div>
            ) : (
              <div className="space-y-1.5">
                <div className="flex items-center gap-3">
                  <span>{t("Not signed in")}</span>
                  <button className={PILL_ACCENT} onClick={startSignIn} data-testid="coding-agent-sign-in">
                    {t("Sign in")}
                  </button>
                </div>
                {waiting && (
                  <div className="text-muted" data-testid="coding-agent-sign-in-waiting">
                    {t("Finish signing in in your browser. This page updates when you are done.")}{" "}
                    {signIn?.url && (
                      <button className="text-accent underline" onClick={() => openExternal(signIn.url!)}>
                        {t("Open the sign-in page")}
                      </button>
                    )}
                  </div>
                )}
                {signIn?.error && <div className="text-danger">{signIn.error}<ReportProblem error={signIn.error} context="coding agents" /></div>}
                <div className="text-faint">
                  {t("Or run this in a terminal:")} <Command text={a.sign_in_command} />
                </div>
              </div>
            )}
          </div>
        </div>

        <div className={ROW}>
          <label className="w-24 shrink-0 self-start pt-1 text-[13px] text-muted" htmlFor={`model-${a.key}`}>
            {t("Model")}
          </label>
          <div className="min-w-0 flex-1 space-y-1.5">
            {a.models.length > 0 && (
              <select
                id={`model-${a.key}`}
                className="max-w-full rounded-md border border-line bg-paper px-2 py-1 text-[12.5px]"
                disabled={saving}
                value={custom ? CUSTOM : a.model}
                onChange={(e) => {
                  const v = e.target.value;
                  if (v === CUSTOM) setDraft("");
                  else chooseModel(v);
                }}
                data-testid="coding-agent-model-select"
              >
                <option value="">{firstOption}</option>
                <optgroup label={modelListSource(a, t)}>
                  {a.models.map((m) => (
                    <option key={m.id} value={m.id} title={m.description}>
                      {modelOption(m, t)}
                    </option>
                  ))}
                </optgroup>
                <option value={CUSTOM}>{custom && draft === null ? t("Saved") + " (" + a.model + ")" : t("Custom…")}</option>
              </select>
            )}
            {(custom || a.models.length === 0) && (
              <input
                id={a.models.length ? undefined : `model-${a.key}`}
                className="w-full rounded-md border border-line bg-paper px-2 py-1 text-[12.5px]"
                disabled={saving}
                value={draft ?? a.model}
                placeholder={t("Type a model name, or leave empty for the latest")}
                onChange={(e) => setDraft(e.target.value)}
                onBlur={() => {
                  if (draft !== null && draft.trim() !== a.model) chooseModel(draft.trim());
                }}
                onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
                data-testid="coding-agent-model"
              />
            )}
            <p className="text-[12px] text-faint">{t(modelHint(a))}</p>
          </div>
        </div>

        {efforts.length > 0 && (
        <div className={ROW}>
          <label className="w-24 shrink-0 text-[13px] text-muted" htmlFor={`effort-${a.key}`}>
            {t("Effort")}
          </label>
          <select
            id={`effort-${a.key}`}
            className="rounded-md border border-line bg-paper px-2 py-1 text-[12.5px]"
            disabled={saving}
            value={efforts.includes(a.effort) ? a.effort : ""}
            onChange={(e) => save({ model: a.model, effort: e.target.value })}
            data-testid="coding-agent-effort"
          >
            <option value="">
              {efforts.includes(a.defaults.effort) ? t("Default: {model}").replace("{model}", a.defaults.effort) : t("Default")}
            </option>
            {efforts.map((e) => (
              <option key={e} value={e}>
                {e}
              </option>
            ))}
          </select>
          {saved && <span className="text-[12px] text-ok">{t("Saved")}</span>}
          {saveError && <span className="text-[12px] text-danger">{saveError}<ReportProblem error={saveError} context="coding agents" /></span>}
        </div>
        )}
        {efforts.length === 0 && (saved || saveError) && (
          <div className={ROW}>
            {saved && <span className="text-[12px] text-ok">{t("Saved")}</span>}
            {saveError && <span className="text-[12px] text-danger">{saveError}<ReportProblem error={saveError} context="coding agents" /></span>}
          </div>
        )}

        {a.key === "claude_code" && (
          <div className={ROW} data-testid="coding-agent-hooks">
            <span className="w-24 shrink-0 self-start pt-0.5 text-[13px] text-muted">{t("Your hooks")}</span>
            <div className="min-w-0 flex-1 text-[12.5px]">
              <div className="flex items-center gap-3">
                <Toggle
                  checked={a.keep_hooks}
                  onChange={(on) => save({ model: a.model, effort: a.effort, keep_hooks: on })}
                  title={t("Run hand-offs with your own Claude Code hooks")}
                />
                <span>{a.keep_hooks ? t("On for hand-offs") : t("Off for hand-offs (faster)")}</span>
              </div>
              <p className="text-[12px] text-faint mt-1">
                {t(
                  "Hooks you set up for your own Claude Code sessions can slow every hand-off and add text to its answers, so they are off here by default. Your plugins, MCP servers, skills and permissions still load. Turn this on if a hook of yours guards what Claude Code may do.",
                )}
              </p>
            </div>
          </div>
        )}

        {UNATTENDED[a.key] && (
          <div className={ROW} data-testid="coding-agent-unattended">
            <span className="w-24 shrink-0 text-[13px] text-muted">{t("Approvals")}</span>
            <p className="min-w-0 flex-1 text-[12.5px]">{t(UNATTENDED[a.key]!)}</p>
          </div>
        )}

        <div className={ROW}>
          <span className="w-24 shrink-0 text-[13px] text-muted">{t("Test")}</span>
          <div className="min-w-0 flex-1 text-[12.5px] space-y-1">
            <div className="flex items-center gap-3">
              <button
                className={PILL_LINE}
                disabled={!connected || testing || saving}
                onClick={runTest}
                data-testid="coding-agent-test"
              >
                {testing ? t("Testing…") : t("Test")}
              </button>
              <span className="text-faint">
                {t("Makes one small real call on your own account. It can take a minute or two.")}
              </span>
            </div>
            {result && (
              <div className={result.ok ? "text-ok" : "text-danger"} data-testid="coding-agent-test-result">
                {result.ok
                  ? (result.model ? t("It answered in {s} seconds, using {model}.") : t("It answered in {s} seconds."))
                      .replace("{s}", String(result.seconds ?? ""))
                      .replace("{model}", result.model ?? "")
                  : result.error}
              </div>
            )}
          </div>
        </div>
      </div>
      <p className={FOOT}>{t(PAYS[a.key])}</p>
    </section>
  );
}

const RUN_STATUS: Record<CodingAgentRun["status"], { label: string; chip: string }> = {
  running: { label: "Working now", chip: CHIP_OK },
  finished: { label: "Done", chip: CHIP_OK },
  failed: { label: "Did not finish", chip: CHIP_WARN },
  stopped: { label: "Stopped", chip: CHIP_OFF },
};

// Each hand-off is a real conversation in the agent itself, but none of them lists it where
// people look (it lives under the agent's own copy of the project, and Codex hides runs it
// did not start interactively). The command opens it there, to read it or carry on by hand.
function RecentRuns({ runs }: { runs: CodingAgentRun[] }) {
  const t = useT();
  return (
    <section data-testid="coding-agent-runs">
      <h3 className="text-[14px] font-semibold px-1 mb-0.5">{t("Recent hand-offs")}</h3>
      <p className="text-[12px] text-muted px-1 mb-2">
        {t("Each hand-off is a conversation in the coding agent itself. Run its command in a terminal to read it or carry on yourself.")}
      </p>
      {runs.length === 0 ? (
        <div className="text-[12.5px] text-faint px-1">
          {t("No hand-offs yet. When Mimi gives work to a coding agent, it appears here.")}
        </div>
      ) : (
        <div className={GRP}>
          {runs.map((r) => {
            const st = RUN_STATUS[r.status] ?? RUN_STATUS.stopped;
            return (
              <div key={r.job} className="px-4 py-2.5 text-[12.5px]" data-testid="coding-agent-run">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="font-medium shrink-0">{r.agent}</span>
                  <span className="truncate" data-no-translate>{r.name}</span>
                  <span className={st.chip}>{t(st.label)}</span>
                  <span className="ml-auto text-faint shrink-0">{new Date(r.at * 1000).toLocaleString()}</span>
                </div>
                <div className="text-faint mt-0.5">
                  {r.branch && <span data-no-translate>{r.branch} · </span>}
                  {t("Session")} <span className="font-mono" data-no-translate>{r.session_id}</span>
                </div>
                <Command text={r.resume_command} />
                {!r.folder_exists && (
                  <div className="text-faint mt-0.5">
                    {t("Its folder has been removed; the conversation can still be read.")}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

function Command({ text }: { text: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  return (
    <span className="mt-1 flex items-center gap-2">
      <code className="rounded bg-paper border border-line px-1.5 py-0.5 text-[12px] break-all">{text}</code>
      <button
        className="text-[12px] text-accent shrink-0"
        onClick={() =>
          navigator.clipboard
            ?.writeText(text)
            .then(() => setCopied(true))
            .catch(() => {})
        }
      >
        {copied ? t("Copied") : t("Copy")}
      </button>
    </span>
  );
}
