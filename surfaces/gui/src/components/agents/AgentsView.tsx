/** Agents — teams of agents the user designs once and runs again (backend: agent systems).
 *
 *  Mirrors Apps: an overview (saved systems, "describe what you need", and the nine
 *  patterns from the owner's Agentic AI deck), and a detail page that is mostly the
 *  diagram. Runs happen in a chat, where Mimi can ask the user at a review step; this page
 *  polls the newest run and lights up each agent as it works.
 */
import { useLibraryItems } from "../useLibraryItems";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  announceAgentSystemsChanged,
  createAgentSystem,
  deleteAgentSystem,
  exportAgentSystem,
  getAgentSystem,
  getAgentSystemPatterns,
  getAgentSystemRuns,
  getAgentSystems,
  getCodingAgents,
  getSettings,
  updateAgentSystem,
  type AgentSystem,
  type AgentSystemPattern,
  type AgentSystemProblem,
  type AgentSystemRun,
  type CodingAgent,
} from "../../api";
import { ConfirmDialog } from "../ConfirmDialog";
import { Icon } from "../Icon";
import { InlineNotice } from "../InlineNotice";
import { PanelHead } from "../IntegrationsView";
import { useT } from "../../i18n";
import { LibrarySearch, matchesSearch } from "../LibrarySearch";
import { AgentCanvas, STATE_LABELS } from "./AgentCanvas";
import { HelpTip } from "./HelpTip";

const CARD = "rounded-xl2 border border-line bg-panel";
const EXAMPLES = [
  ["Summarize interviews", "Read the interviews in the folder I choose. Group common themes, check each quote against the source and draft a Word report."],
  ["Review a spreadsheet", "Check my workbook for missing values and inconsistent totals. Have a second agent verify the findings and show me the cells to review."],
  ["Draft email replies", "Sort incoming requests, draft replies using our policies and flag exceptions for my review. Leave every reply as a draft."],
];

const GROUPS = ["Flow", "Loops", "Capabilities", "Collaboration"];

const RUN_LABELS: Record<string, string> = {
  working: "Running",
  done: "Finished",
  failed: "Stopped with an error",
  stopped: "Stopped",
};

interface Props {
  /** Open a conversation with Mimi and send `prompt` under the mimi-agents skill. */
  onBuild: (prompt: string) => void;
  initialOpenId?: string | null;
}

export function AgentsView({ onBuild, initialOpenId }: Props) {
  const t = useT();
  const wishField = useRef<HTMLTextAreaElement>(null);
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState("");
  const [preview, setPreview] = useState<AgentSystemPattern | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const { items: systems, error: listError, refresh } = useLibraryItems(getAgentSystems, true);
  const { items: patterns, error: patternError, refresh: loadPatterns } = useLibraryItems(getAgentSystemPatterns);
  const [openId, setOpenId] = useState<string | null>(initialOpenId ?? null);
  const [wish, setWish] = useState("");
  const [problem, setProblem] = useState("");
  const [confirmDel, setConfirmDel] = useState<AgentSystem | null>(null);

  const back = useCallback(() => {
    setOpenId(null);
    void refresh();
  }, [refresh]);
  useEffect(() => {
    if (initialOpenId) setOpenId(initialOpenId);
  }, [initialOpenId]);

  if (openId) {
    return (
      <AgentSystemDetail
        key={openId}
        id={openId}
        onOpen={setOpenId}
        onBack={back}
        onBuild={onBuild}
      />
    );
  }

  const describe = () => {
    const text = wish.trim();
    if (!text) return;
    onBuild(`Design an agent system for me: ${text}`);
    setWish("");
  };

  const addPattern = async (p: AgentSystemPattern) => {
    if (adding) return;
    setAdding(p.pattern);
    setProblem("");
    const r = await createAgentSystem(p.system).catch(() => ({ ok: false as const, system: undefined }));
    setAdding("");
    if (r.ok && r.system) {
      announceAgentSystemsChanged();
      setOpenId(r.system.id);
    } else setProblem(`"${p.title}" could not be added. Try again in a moment.`);
  };

  const found = systems.filter((s) => matchesSearch(query, s.title, s.description, ...s.nodes.map((n) => n.name)));
  const choices = patterns.filter((p) => matchesSearch(query, p.title, p.group, p.summary, p.when));

  return (
    <Shell>
      <PanelHead
        title={t("Agents")}
        sub="Create a team for a task you repeat. Describe the job or choose a pattern below."
      />

      <div className={CARD + " p-4 mb-5"} data-testid="agents-describe">
        <div className="text-[13px] font-medium mb-1 ag-field-head">
          Describe what you need{" "}
          <HelpTip title="What makes a good description" testId="help-describe">
            <ul className="help-tip-list">
              <li>What comes in: an email, a folder of transcripts, a code change.</li>
              <li>What should come out: a reply, a report, a reviewed branch.</li>
              <li>What must be checked, and against what: your policies, the facts, the tests.</li>
              <li>Where you want to decide yourself before anything is sent, paid or merged.</li>
            </ul>
            <span className="help-tip-foot">
              Mimi asks only what is missing, picks a pattern and shows you the team. You can change everything
              afterwards on this page.
            </span>
          </HelpTip>
        </div>
        <div className="text-[12px] text-muted mb-2">
          Mimi will help you design the team in chat. You can edit it before you run it.
        </div>
        <textarea
          ref={wishField}
          aria-label="Describe what you need"
          className="tmpl-input tmpl-textarea w-full"
          data-testid="agents-wish"
          rows={3}
          placeholder="What should the team read, check and deliver?"
          value={wish}
          onChange={(e) => setWish(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) describe();
          }}
        />
        <div className="mt-2 flex gap-2 items-center flex-wrap">
          <button className="btn-primary sm" data-testid="agents-describe-go" disabled={!wish.trim()} onClick={describe}>
            Design it with Mimi
          </button>
          {!wish.trim() && EXAMPLES.map(([label, prompt]) => (
            <button key={label} className="btn sm" onClick={() => { setWish(prompt); wishField.current?.focus(); }}>
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="mb-4">
        <LibrarySearch label={t("Search agents")} value={query} onChange={setQuery} />
      </div>
      {listError && <div role="alert" className="text-[13px] mb-3">
        Could not load your teams. <button className="link" onClick={refresh}>{t("Retry")}</button>
      </div>}
      {patternError && <div role="alert" className="text-[13px] mb-3">
        Could not load patterns. <button className="link" onClick={loadPatterns}>{t("Retry")}</button>
      </div>}
      {problem && <InlineNotice text={problem} onDismiss={() => setProblem("")} />}
      {query.trim() && !found.length && !choices.length && (
        <div role="status" className="dim">No matching teams or patterns. Try a task or an agent name.</div>
      )}
      {found.length > 0 && (
        <>
          <div className="sa-sub">Your agent systems</div>
          <div className="grid gap-2.5 mb-5" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))" }}>
            {found.map((s) => (
              <div key={s.id} className={CARD + " relative hover:border-accent"}>
                <button
                  className="p-3.5 pr-10 w-full text-left flex flex-col gap-1.5"
                  data-testid={`agent-system-card-${s.id}`}
                  onClick={() => setOpenId(s.id)}
                >
                  <span className="text-[13.5px] font-medium truncate w-full">{s.title}</span>
                  {s.description && <span className="text-[12.5px] text-muted">{s.description}</span>}
                  <span className="text-[11.5px] text-faint">
                    {s.nodes.length} {s.nodes.length === 1 ? "agent" : "agents"}
                  </span>
                </button>
                <button className="artifact-icon-btn absolute right-2 top-2" aria-label={`Delete ${s.title}`} onClick={() => setConfirmDel(s)}>
                  <Icon name="trash" size={14} />
                </button>
              </div>
            ))}
          </div>
        </>
      )}

      {choices.length > 0 && (
        <div className="ag-gallery" data-testid="agents-gallery">
          <div className="sa-sub ag-field-head">
            Start from a pattern{" "}
            <HelpTip title="Which pattern?" testId="help-patterns">
              <ul className="help-tip-list">
                <li>Steps that depend on each other: Sequence.</li>
                <li>Different kinds of request need different handling: Routing.</li>
                <li>Parts can be done at the same time: Parallel work.</li>
                <li>Quality matters and can be checked: Reflection.</li>
                <li>The next step depends on what was just found: ReAct or Tool use.</li>
                <li>One request hides several tasks: Planning or Multi-agent.</li>
                <li>Money, promises or exceptions: add Human review.</li>
              </ul>
              <span className="help-tip-foot">
                Each card is a working example. Add one, then change the agents to fit your work. Not sure? Describe
                what you need above and Mimi chooses.
              </span>
            </HelpTip>
          </div>
          <div className="dim" style={{ marginBottom: 10, fontSize: 12.5 }}>
            Choose a hotel front desk example to save an editable copy.
          </div>
          <dialog ref={dialog} className="ag-enlarged" aria-label={preview?.title}
            onClose={() => setPreview(null)}>
            {preview && <>
              <div className="flex items-center justify-between gap-3 p-4">
                <h2 className="text-lg font-semibold">{preview.title}</h2>
                <button className="btn" onClick={() => dialog.current?.close()}>{t("Close")}</button>
              </div>
              <div className="overflow-auto"><AgentCanvas system={preview.system} readOnly /></div>
              <div className="flex items-center justify-between gap-3 p-4 flex-wrap">
                <p className="text-[14px] flex-1 min-w-48">{preview.summary}</p>
                <button className="btn-primary" disabled={!!adding} onClick={() => {
                  dialog.current?.close();
                  void addPattern(preview);
                }}>{t("Use pattern")}</button>
              </div>
            </>}
          </dialog>
          {[...GROUPS, ...new Set(patterns.map((p) => p.group).filter((g) => !GROUPS.includes(g)))].map((g) => {
            const items = choices.filter((p) => p.group === g);
            if (!items.length) return null;
            return (
              <div key={g} className="ag-gallery-group">
                <div className="apps-gallery-cat">{g}</div>
                <div className="grid gap-4">
                  {items.map((p) => (
                    <article key={p.pattern} className={CARD + " ag-pattern"}>
                      <div className="ag-pattern-info">
                        <h3 className="font-semibold text-[17px]">{p.title}</h3>
                        <p className="text-[14px]">{p.summary}</p>
                        <p className="text-[13px] text-muted">{p.when}</p>
                        <div className="flex items-center gap-2 flex-wrap mt-2">
                          <button className="btn sm" onClick={() => {
                            setPreview(p);
                            dialog.current?.showModal();
                          }} aria-label={`Enlarge ${p.title}`}>{t("Enlarge")}</button>
                          <button className="btn-primary sm" data-testid={`use-pattern-${p.pattern}`}
                            onClick={() => void addPattern(p)} disabled={!!adding}>{t("Use pattern")}</button>
                        </div>
                      </div>
                      <button className="ag-diagram" data-testid={`agent-pattern-${p.pattern}`}
                        aria-label={`Use ${p.title} pattern`} disabled={!!adding} onClick={() => void addPattern(p)}>
                        <AgentCanvas system={p.system} readOnly />
                      </button>
                    </article>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {confirmDel && (
        <ConfirmDialog
          title="Delete this agent system?"
          body={`${confirmDel.title} is removed from Agents. Chats that ran it keep their results.`}
          confirmLabel="Delete"
          onCancel={() => setConfirmDel(null)}
          onConfirm={async () => {
            const target = confirmDel;
            setConfirmDel(null);
            const result = await deleteAgentSystem(target.id).catch(() => null);
            if (!result?.ok) return setProblem("Could not delete the team. Try again.");
            announceAgentSystemsChanged();
            refresh();
          }}
        />
      )}
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main className="flex-1 min-w-0 flex bg-paper">
      <div className="flex-1 min-w-0 overflow-y-auto hairline-scroll">
        <div className="max-w-[1160px] mx-auto px-5 lg:px-7 py-6">{children}</div>
      </div>
    </main>
  );
}

/** Save system.json. The sidecar writes it to Downloads when it can (the desktop webview
 *  does not reliably download); otherwise the browser saves it. */
async function exportSystem(system: AgentSystem): Promise<string> {
  const saved = await exportAgentSystem(system.id).catch(() => null);
  if (saved?.path) return `Saved to ${saved.path}.`;
  const url = URL.createObjectURL(new Blob([JSON.stringify(system, null, 2)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = "system.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return "Saved system.json to your downloads.";
}

function AgentSystemDetail({
  id,
  onOpen,
  onBack,
  onBuild,
}: {
  id: string;
  onOpen: (id: string) => void;
  onBack: () => void;
  onBuild: (prompt: string) => void;
}) {
  const [system, setSystem] = useState<AgentSystem | null>(null);
  const [problems, setProblems] = useState<AgentSystemProblem[]>([]);
  const t = useT();
  const [runs, setRuns] = useState<AgentSystemRun[]>([]);
  const run = runs[0];
  const [historyOpen, setHistoryOpen] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [copying, setCopying] = useState(false);
  const pending = useRef<Partial<AgentSystem>>({});
  const writing = useRef(false);
  const runField = useRef<HTMLTextAreaElement>(null);
  const [models, setModels] = useState<string[]>([]);
  const [labels, setLabels] = useState<Record<string, string>>({});
  const [defaultModel, setDefaultModel] = useState("");
  const [codingAgents, setCodingAgents] = useState<CodingAgent[]>([]);
  const [runOpen, setRunOpen] = useState(false);
  const [input, setInput] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [title, setTitle] = useState("");
  const [confirmDel, setConfirmDel] = useState(false);
  const [notice, setNotice] = useState<{ text: string; tone: "error" | "info" } | null>(null);
  const [saving, setSaving] = useState<"" | "saving" | "saved" | "failed">("");

  useEffect(() => {
    getAgentSystem(id)
      .then((r) => {
        if (!r.ok || !r.system) return onBack();
        setSystem(r.system);
        setProblems(r.problems || []);
      })
      .catch(() => onBack());
    getSettings()
      .then((s) => {
        setModels(s.models || []);
        setLabels(s.model_labels || {});
        setDefaultModel(s.model || "");
      })
      .catch(() => {});
    getCodingAgents().then(setCodingAgents).catch(() => {});
    // ponytail: edits Mimi makes from a chat while this page is open show on reopening;
    // merging them live would need conflict handling with the user's own unsaved edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  // The newest run, polled: it starts in a chat, so this page only learns of it here.
  useEffect(() => {
    let stop = false;
    let h: ReturnType<typeof setTimeout>;
    const poll = async () => {
      // Each listed run is the full saved run, newest first.
      const latest = await getAgentSystemRuns(id).catch(() => null);
      if (stop) return;
      if (latest) setRuns(latest);
      h = setTimeout(poll, 3000);
    };
    void poll();
    return () => {
      stop = true;
      clearTimeout(h);
    };
  }, [id]);

  if (!system) {
    return (
      <Shell>
        <div className="dim">Loading…</div>
      </Shell>
    );
  }

  // A rename and a diagram edit can overlap. Send patches in order and
  // keep unacknowledged fields available for retry, including across edits.
  const save = async (parts: Partial<AgentSystem> = {}) => {
    pending.current = { ...pending.current, ...parts };
    if (writing.current) return;
    writing.current = true;
    setSaving("saving");
    while (Object.keys(pending.current).length) {
      const patch = pending.current;
      pending.current = {};
      const r = await updateAgentSystem(id, patch).catch(() => null);
      if (!r?.ok || !r.system) {
        pending.current = { ...patch, ...pending.current };
        writing.current = false;
        setSaving("failed");
        return;
      }
      setProblems(r.problems || []);
      setSystem(r.system);
      announceAgentSystemsChanged();
    }
    writing.current = false;
    setSaving("saved");
  };

  const startRun = () => {
    const text = input.trim();
    if (!text || !runnable) return;
    onBuild(
      `Run the agent system "${system.title}" (id ${system.id}) with run_agent_system on this input:\n\n${text}`,
    );
    setRunOpen(false);
    setInput("");
  };

  const busy = dirty || saving === "saving" || copying;
  const unsaved = busy || saving === "failed";
  const runnable = !unsaved && problems.length === 0;

  return (
    <div className="app-page ag-page" data-testid="agent-system-page">
      <div className="app-head">
        <button className="artifact-icon-btn" disabled={busy} onClick={onBack} aria-label="Back to agents" title="Back">
          <Icon name="arrowLeft" size={16} />
        </button>
        <div className="app-head-text">
          {renaming ? (
            <input
              className="tmpl-input app-title-input"
              autoFocus
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") setRenaming(false);
                if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur();
              }}
              onBlur={() => {
                setRenaming(false);
                if (title.trim() && title.trim() !== system.title) void save({ title: title.trim() });
              }}
            />
          ) : (
            <button
              className="app-title"
              title="Rename"
              data-testid="agent-system-title"
              onClick={() => {
                setTitle(system.title);
                setRenaming(true);
              }}
            >
              {system.title}
            </button>
          )}
          <div className="app-desc" title={system.description}>
            {system.description || "No description yet."}
          </div>
        </div>
        <span className="ag-save-state" data-testid="agent-save-state" aria-live="polite">
          {saving === "failed" ? (
            <>Save failed. <button className="link" onClick={() => void save()}>{t("Retry")}</button></>
          ) : dirty || saving === "saving" ? "Saving…" : saving === "saved" ? "Saved" : ""}
        </span>
        <div className="app-head-actions">
          <button className="btn-primary sm" data-testid="agent-system-run" onClick={() => setRunOpen((v) => !v)}>
            {t("Run")}
          </button>
          <button
            className="btn sm"
            data-testid="agent-system-duplicate"
            disabled={unsaved}
            onClick={async () => {
              setCopying(true);
              const { id: _id, created_at: _c, updated_at: _u, builder_session: _b, card: _card, ...rest } = system;
              const r = await createAgentSystem({ ...rest, title: `${system.title} (copy)` }).catch(() => null);
              setCopying(false);
              if (r?.ok && r.system) {
                announceAgentSystemsChanged();
                onOpen(r.system.id);
              } else setNotice({ tone: "error", text: "The copy could not be made. Try again in a moment." });
            }}
          >
            {t("Duplicate")}
          </button>
          <button
            className="btn sm"
            data-testid="agent-system-export"
            disabled={unsaved}
            title="Save the design as a file to share or keep"
            onClick={async () => setNotice({ tone: "info", text: await exportSystem(system) })}
          >
            {t("Export")}
          </button>
          <button className="btn sm danger-btn" disabled={busy} data-testid="agent-system-delete" onClick={() => setConfirmDel(true)}>
            <Icon name="trash" size={14} /> {t("Delete")}
          </button>
        </div>
      </div>
      {notice && <InlineNotice text={notice.text} tone={notice.tone} onDismiss={() => setNotice(null)} />}
      {runOpen && (
        <div className="flow-note app-note" data-testid="agent-run-box">
          <div className="flow-note-head">
            <span>
              What should the agents work on?
              <span className="dim"> Mimi will pause in chat for any review steps.</span>
            </span>
            <button className="link" onClick={() => setRunOpen(false)}>
              {t("Close")}
            </button>
          </div>
          <textarea
            autoFocus
            className="tmpl-input tmpl-textarea flow-note-text"
            data-testid="agent-run-input"
            ref={runField}
            aria-label="What should the agents work on?"
            placeholder="Paste the request, instructions or source text."
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && runnable) startRun();
            }}
          />
          <div className="flow-note-actions">
            <button
              className="btn-primary sm"
              data-testid="agent-run-go"
              disabled={!input.trim() || !runnable}
              onClick={startRun}
            >
              Run in a chat
            </button>
            {!runnable && <span className="text-[12px] text-muted">
              {saving === "failed" ? "Retry the save before running." : busy ? "Waiting for changes to save…" : "Fix what is marked on the diagram first."}
            </span>}
          </div>
        </div>
      )}
      {run && (
        <div className={`ag-run-status run-${run.status}`} data-testid="agent-run-status">
          <button aria-expanded={historyOpen} onClick={() => setHistoryOpen((open) => !open)}>
            <Icon name={historyOpen ? "chevronDown" : "chevronRight"} size={14} />
            <strong>{RUN_LABELS[run.status] || run.status}</strong>
            {run.status === "working" && Object.values(run.node_states || {}).includes("waiting_for_person")
              ? "Waiting for your answer in chat"
              : <span>{Object.values(run.node_states || {}).filter((s) => s === "done").length} completed</span>}
            <span className="ml-auto">{t("Run history")} ({runs.length})</span>
          </button>
          {historyOpen && (
            <div className="ag-history">
              {runs.map((past, i) => (
                <details key={past.run_id} open={i === 0}>
                  <summary>
                    {RUN_LABELS[past.status] || past.status}
                    {past.started_at ? ", " + new Date(past.started_at * 1000).toLocaleString() : ""}
                  </summary>
                  {past.notes?.map((note, index) => <p key={index}>{note}</p>)}
                  {past.input && (
                    <>
                      <p><strong>Input</strong>{"\n"}{past.input}</p>
                      <button
                        className="btn sm mb-2"
                        disabled={!!input.trim()}
                        onClick={() => {
                          setInput(past.input!);
                          setRunOpen(true);
                          setHistoryOpen(false);
                          runField.current?.focus();
                        }}
                      >
                        {t("Use this input")}
                      </button>
                      {input.trim() && <p>Clear the current input to reuse this one.</p>}
                    </>
                  )}
                  {past.status === "done" && past.result && <p><strong>Result</strong>{"\n"}{past.result}</p>}
                  {Object.entries(past.node_states || {}).map(([nodeId, state]) => (
                    <details key={nodeId} className="ag-past-node">
                      <summary>
                        {past.node_names?.[nodeId] ?? system.nodes.find((n) => n.id === nodeId)?.name ?? nodeId}
                        {", "}{state === "queued" && past.status !== "working" ? "Did not run" : STATE_LABELS[state]}
                      </summary>
                      <p>{past.outputs?.[nodeId] || "No output recorded."}</p>
                    </details>
                  ))}
                </details>
              ))}
            </div>
          )}
        </div>
      )}
      <div className="ag-stage">
        <AgentCanvas
          system={system}
          problems={problems}
          nodeStates={run?.node_states}
          onDirty={() => setDirty(true)}
          onSave={(parts) => { setDirty(false); void save(parts); }}
          models={models}
          modelLabels={labels}
          defaultModel={defaultModel}
          codingAgents={codingAgents}
        />
      </div>
      {confirmDel && (
        <ConfirmDialog
          title="Delete this agent system?"
          body={`${system.title} is removed from Agents. Chats that ran it keep their results.`}
          confirmLabel="Delete"
          onCancel={() => setConfirmDel(false)}
          onConfirm={async () => {
            setConfirmDel(false);
            const result = await deleteAgentSystem(system.id).catch(() => null);
            if (!result?.ok) return setNotice({ text: "Could not delete the team. Try again.", tone: "error" });
            announceAgentSystemsChanged();
            onBack();
          }}
        />
      )}
    </div>
  );
}
