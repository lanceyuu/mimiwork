import { useLibraryItems } from "./useLibraryItems";
import { useCallback, useEffect, useRef, useState } from "react";
import { AutomationFlow } from "./AutomationFlow";
import { FlowNodePanel } from "./FlowNodePanel";
import { useT } from "../i18n";
import { LibrarySearch, matchesSearch } from "./LibrarySearch";
import { RunSettings, ScheduleFields, fromCron, modeLabel, toCron, useModelName } from "./RunSettings";
export { RunSettings, modeLabel };
import {
  createAutomation,
  getSettings,
  deleteAutomation,
  exportBlueprint,
  listBuiltinBlueprints,
  getAutomation,
  getAutomations,
  markAutomationSeen,
  announceAutomationsChanged,
  reviseAutomation,
  updateAutomation,
  type Automation,
  type AutomationRun,
  type Blueprint,
} from "../api";
import { ConfirmDialog } from "./ConfirmDialog";
import { Icon } from "./Icon";
import { InlineNotice } from "./InlineNotice";
import { PanelHead } from "./IntegrationsView";
import { SelectMenu } from "./SelectMenu";
import { AutomationQuickstart } from "./AutomationQuickstart";
import { ReportProblem } from "./ReportProblem";

// Shared utility strings (the §28 page shell — mirrors IntegrationsView's constants).
const CARD = "rounded-xl2 border border-line bg-panel";

const fmt = (t: number | null) =>
  t ? new Date(t * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "—";


// The §28 page shell: full-bleed main, centered ≤4xl column — same as Connectors/Activity/Inbox.

/** The model + permission pair, as two selects. Shared by the create form and the
 * detail's edit mode so an automation reads the same way in both. */
function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main className="flex-1 min-w-0 flex bg-paper">
      <div className="flex-1 min-w-0 overflow-y-auto hairline-scroll">
        <div className="max-w-4xl mx-auto px-7 py-6">{children}</div>
      </div>
    </main>
  );
}

interface Props {
  // `task` gives the opened run session its context (banner + "Back to runs"; owner ask 2026-07-04).
  onOpenRun: (
    sessionId: string,
    workspace: string,
    agent: string,
    task?: { id: string; title: string },
  ) => void;
  onRunNow: (taskId: string, title?: string) => void | Promise<void>;
  // Open directly on a task's detail (set by the run banner's "Back to runs").
  initialOpenId?: string | null;
  // "Discuss with Mimi" from a flow node: open a conversation with this prompt.
  onDiscuss?: (prompt: string) => void;
}

export function ScheduledView({ onOpenRun, onRunNow, initialOpenId, onDiscuss }: Props) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const { items: tasks, error: listError, refresh } = useLibraryItems(getAutomations, true);
  const [openId, setOpenId] = useState<string | null>(initialOpenId ?? null);
  const [showForm, setShowForm] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState("");
  // The automation the delete dialog is asking about (null = not asking).
  const [confirmDel, setConfirmDel] = useState<{ id: string; title: string } | null>(null);
  // A parsed .mimiflow.json waiting in the creation form (import flow).
  const [prefill, setPrefill] = useState<Blueprint | null>(null);
  // Starter blueprints bundled with the app — one click prefills the review form.
  const [starters, setStarters] = useState<{ name: string; blueprint: Blueprint }[]>([]);
  // The model menu an automation can pin, from the same settings the composer reads.
  const [models, setModels] = useState<string[]>([]);
  const [defaultModel, setDefaultModel] = useState<string>("");
  useEffect(() => {
    listBuiltinBlueprints().then((l) => setStarters(Array.isArray(l) ? l : [])).catch(() => {});
  }, []);

  // The sidebar's Scheduled band can retarget an ALREADY-open Automations surface —
  // initial state alone would ignore the change (UX-023).
  useEffect(() => {
    if (initialOpenId) setOpenId(initialOpenId);
  }, [initialOpenId]);

  const back = useCallback(() => {
    setOpenId(null);
    void refresh();
  }, [refresh]);

  useEffect(() => {
    getSettings()
      .then((s) => {
        setModels(s.models || []);
        setDefaultModel(s.model || "");
      })
      .catch(() => setModels([]));
  }, []);

  // Create from a payload, refresh the list, and open the new task's detail. `permissions`
  // rides through for quickstart recipes (§25 write grants).
  const create = async (payload: {
    title: string;
    instructions: string;
    cron?: string;
    fire_at?: string;
    timezone?: string;
    permissions?: { tool: string; target: string; access: "read" | "write" }[];
    workspace?: string;
    files?: { name: string; data_b64: string }[];
    model?: string;
    mode?: string;
  }) => {
    setBusy(payload.title);
    setProblem("");
    try {
      const res = await createAutomation(payload);
      announceAutomationsChanged(); // new entry shows in the sidebar band right away
      await refresh();
      if (res.ok && res.task) {
        setShowForm(false);
        setPrefill(null);
        setOpenId(res.task.id);
      } else {
        // The server's reason ("invalid cron expression", "folder not found") is what
        // the user needs to fix it; the lead sentence says what did not happen.
        setProblem(`The automation was not created${res.error ? ` (${res.error})` : ""}.`);
      }
    } catch {
      setProblem("The automation was not created. Try again in a moment.");
    } finally {
      setBusy(null);
    }
  };

  if (openId) {
    return (
      <TaskDetail
        key={openId}
        onDiscuss={onDiscuss}
        id={openId}
        onBack={back}
        onOpenRun={onOpenRun}
        onRunNow={onRunNow}
        models={models}
        defaultModel={defaultModel}
      />
    );
  }

  const empty = tasks.length === 0 && !listError;
  const visible = tasks.filter((task) => {
    if (!matchesSearch(query, task.title, task.instructions, task.schedule)) return false;
    if (filter === "issues") return task.unseen_failed || ["failed", "error"].includes(task.last_status || "");
    if (filter === "active") return task.enabled;
    if (filter === "paused") return !task.enabled;
    return true;
  });

  return (
    <Shell>
      <div className="flex flex-wrap items-start gap-3">
        <div className="flex-1 min-w-[190px]">
          <PanelHead title={t("Automations")} sub="Recurring tasks MimiWork runs on a schedule." />
        </div>
        <label
          className="text-[12.5px] px-3 py-1.5 rounded-lg border border-line bg-panel hover:border-lineStrong shrink-0 cursor-pointer"
          title="Import a shared .mimiflow.json blueprint — you review everything before it's created"
        >
          Import blueprint
          <input
            type="file"
            accept=".json,.mimiflow.json,application/json"
            className="hidden"
            data-testid="import-blueprint"
            onChange={async (e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (!file) return;
              try {
                const bp = JSON.parse(await file.text()) as Blueprint;
                if (!bp || bp.mimiwork_blueprint !== 1 ||
                    typeof bp.title !== "string" || !bp.title.trim() ||
                    typeof bp.instructions !== "string" || !bp.instructions.trim() ||
                    (bp.schedule != null && (typeof bp.schedule !== "object" ||
                      [bp.schedule.cron, bp.schedule.fire_at, bp.schedule.timezone].some((v) => v != null && typeof v !== "string") ||
                      (bp.schedule.kind === "once" ? !bp.schedule.fire_at : !bp.schedule.cron))) ||
                    (bp.permissions != null && (!Array.isArray(bp.permissions) || bp.permissions.some(
                      (g) => !g || typeof g.tool !== "string" || typeof g.target !== "string" || !["read", "write"].includes(g.access)
                    )))) {
                  setProblem("That file isn't a MimiWork blueprint.");
                  return;
                }
                setProblem("");
                setPrefill(bp);
                setShowForm(true);
              } catch {
                setProblem("That file could not be read. Pick a .mimiflow.json blueprint.");
              }
            }}
          />
        </label>
        {starters.length > 0 && (
          <div className="relative shrink-0" data-testid="starter-blueprints">
            <SelectMenu
              ariaLabel="Starter blueprints"
              value="__starters"
              options={[
                { value: "__starters", label: "Starter blueprints" },
                ...starters.map((s) => ({
                  value: s.name,
                  label: s.blueprint.title,
                  sub: "Prefills the form — review, then create",
                })),
              ]}
              onChange={(v) => {
                const hit = starters.find((s) => s.name === v);
                if (!hit) return;
                setPrefill(hit.blueprint);
                setShowForm(true);
              }}
            />
          </div>
        )}
        <button
          className="text-[12.5px] px-3 py-1.5 rounded-lg border border-lineStrong bg-panel hover:border-accent hover:text-accent shrink-0"
          onClick={() => { setPrefill(null); setShowForm((v) => !v); }}
        >
          + New automation
        </button>
      </div>

      {listError && <div role="alert" className="text-[13px] mb-3">
        Could not refresh automations. <button className="link" onClick={refresh}>{t("Retry")}</button>
      </div>}
      {problem && <InlineNotice text={problem} onDismiss={() => setProblem("")} />}

      <div className="text-[12px] text-faint flex gap-1.5 mb-4">
        <span aria-hidden>ⓘ</span>
        <span>
          Runs only while MimiWork is open — a missed schedule catches up once when it next
          starts.
        </span>
      </div>

      {showForm && (
        <NewAutomationForm
          key={prefill ? `bp-${prefill.title}` : "blank"}
          busy={busy !== null}
          initial={prefill}
          models={models}
          defaultModel={defaultModel}
          onCancel={() => {
            setShowForm(false);
            setPrefill(null);
          }}
          onCreate={create}
        />
      )}

      {/* The quickstart (§29): ONE template system — role recipes + generic templates, each
          card with §27 connector dots; picking one expands the configure card. */}
      {(empty || showForm) && <AutomationQuickstart busy={busy !== null} onCreate={create} />}

      {empty ? (
        !showForm && (
          <div className={CARD + " p-4 text-[12.5px] text-muted"}>
            No scheduled tasks yet — use a template above, click <strong>+ New automation</strong>,
            or just ask MimiWork in a session.
          </div>
        )
      ) : (
        <div className="flex flex-col gap-2.5">
          {tasks.length > 0 && <div className="flex flex-wrap gap-2">
            <div className="flex-1 min-w-[170px]">
              <LibrarySearch value={query} onChange={setQuery} label={t("Search automations")} />
            </div>
            <select className="tmpl-input tmpl-select" aria-label="Filter automations" value={filter} onChange={(e) => setFilter(e.target.value)}>
              <option value="all">All automations</option>
              <option value="active">Active</option>
              <option value="paused">Paused</option>
              <option value="issues">Needs attention</option>
            </select>
          </div>}
          {!!tasks.length && !visible.length && (
            <div role="status" className="dim">No matching automations.{" "}
              <button className="link" onClick={() => { setQuery(""); setFilter("all"); }}>Show all</button>
            </div>
          )}
          {visible.map((t) => (
            <div
              className={CARD + " sched-card px-4 py-3 cursor-pointer hover:border-lineStrong transition-colors"}
              key={t.id}
              onClick={() => setOpenId(t.id)}
            >
              <div className="flex items-center justify-between gap-2.5 mb-1">
                <button className="text-[13.5px] font-semibold truncate" onClick={(e) => { e.stopPropagation(); setOpenId(t.id); }}>{t.title}</button>
                <button
                  className="sched-card-del"
                  title="Delete automation"
                  aria-label={`Delete ${t.title}`}
                  data-testid="automation-card-delete"
                  onClick={(e) => {
                    e.stopPropagation();
                    // This used to delete on the click itself, with no question asked,
                    // from a list you scroll past — the trash icon sits inches from the
                    // card you were aiming for (2026-08-31).
                    setConfirmDel({ id: t.id, title: t.title });
                  }}
                >
                  <Icon name="trash" size={14} />
                </button>
              </div>
              <div className="flex items-center gap-1.5 text-[12px] text-muted">
                <Icon name="clock" size={13} className="text-faint shrink-0" />
                {t.enabled ? t.schedule + (t.next_run ? ", next " + fmt(t.next_run) : "") : "Paused, " + t.schedule}, {t.run_count} run{t.run_count === 1 ? "" : "s"}
                {t.last_status ? `, last ${t.last_status}` : ""}
              </div>
            </div>
          ))}
        </div>
      )}
      {confirmDel && (
        <ConfirmDialog
          title="Delete this automation?"
          body={`${confirmDel.title} — it stops running and its past runs are removed. Files it produced stay where they are.`}
          confirmLabel="Delete automation"
          onCancel={() => setConfirmDel(null)}
          onConfirm={async () => {
            const id = confirmDel.id;
            setConfirmDel(null);
            const result = await deleteAutomation(id).catch(() => null);
            if (!result?.ok) return setProblem("Could not delete the automation. Try again.");
            announceAutomationsChanged();
            refresh();
          }}
        />
      )}
    </Shell>
  );
}

async function fileToB64(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function NewAutomationForm({
  busy,
  onCancel,
  onCreate,
  initial,
  models,
  defaultModel,
}: {
  busy: boolean;
  models: string[];
  defaultModel?: string;
  onCancel: () => void;
  onCreate: (p: {
    title: string;
    instructions: string;
    cron?: string;
    fire_at?: string;
    timezone?: string;
    workspace?: string;
    files?: { name: string; data_b64: string }[];
    permissions?: { tool: string; target: string; access: "read" | "write" }[];
    model?: string;
    mode?: string;
  }) => void;
  // A blueprint being imported: prefills every field; the user reviews (grants
  // shown below) and the Create click IS the consent (§25).
  initial?: Blueprint | null;
}) {
  const raw = initial?.schedule;
  const initialSched = fromCron(raw?.kind === "once" ? null : raw?.cron);
  const [reading, setReading] = useState(false);
  const [fileError, setFileError] = useState("");
  const [title, setTitle] = useState(initial?.title ?? "");
  const [instructions, setInstructions] = useState(initial?.instructions ?? "");
  const [time, setTime] = useState(initial ? initialSched.time : "09:00");
  const [freq, setFreq] = useState(raw ? initialSched.freq : "daily");
  const grants = initial?.permissions ?? [];
  const [folder, setFolder] = useState<string>("");
  const [files, setFiles] = useState<File[]>([]);
  const [model, setModel] = useState<string>("");
  // Accept edits, like a new conversation (owner's choice, 2026-10-16): it writes its
  // files, while commands and sends still wait in the Inbox. Full access stays a choice.
  const [mode, setMode] = useState<string>("accept_edits");
  const fileProblem = files.length > 10 ? "Choose up to 10 files." :
    files.some((f) => f.size > 10_000_000) ? "Each file must be 10 MB or smaller." :
    new Set(files.map((f) => f.name.toLowerCase())).size !== files.length ? "Remove duplicate file names." : "";
  const valid = title.trim() && instructions.trim() && (time || freq === "keep") && !fileProblem;

  // The flow diagram used to live here, drawn from a half-filled draft — so it showed a
  // schedule before one was chosen and "Approval-gated" whatever permission was set. A
  // diagram of a thing that does not exist yet can only guess. It moved to the
  // automation's own page, where it describes something real (owner ask 2026-08-31).
  const submit = async () => {
    if (!valid || busy || reading) return;
    setReading(true);
    setFileError("");
    try {
      const attachments = await Promise.all(files.map(async (f) => ({ name: f.name, data_b64: await fileToB64(f) })));
      await onCreate({
        title: title.trim(),
        instructions: instructions.trim(),
        ...(freq !== "keep" ? { cron: toCron(time, freq) } : raw?.kind === "once"
          ? { fire_at: raw.fire_at || undefined } : { cron: raw?.cron || undefined }),
        ...(raw?.timezone ? { timezone: raw.timezone } : {}),
        ...(model ? { model } : {}),
        mode,
        ...(grants.length ? { permissions: grants } : {}),
        ...(folder ? { workspace: folder } : {}),
        ...(attachments.length ? { files: attachments } : {}),
      });
    } catch {
      setFileError("Could not read the attachments. Remove them and choose the files again.");
    } finally {
      setReading(false);
    }
  };

  return (
    <div className={CARD + " tmpl-form p-4 mb-4"} data-testid="new-automation-form">
      <div className="text-[11px] text-faint mb-2.5">
        {initial ? "Import blueprint — review, then create" : "New automation"}
      </div>
      {grants.length > 0 && (
        <div
          className="mb-2.5 rounded-lg border border-line bg-paper px-3 py-2 text-[12px]"
          data-testid="blueprint-grants"
        >
          <span className="font-medium">This blueprint asks for standing permissions: </span>
          {grants.map((g, i) => (
            <span key={i} className="text-muted">
              {g.tool} → {g.target}
              {i < grants.length - 1 ? ", " : ""}
            </span>
          ))}
          <span className="text-muted"> — creating the automation grants them.</span>
        </div>
      )}
      <input
        className="tmpl-input"
        placeholder="Title (e.g. Daily standup notes)"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
      />
      <textarea
        className="tmpl-input tmpl-textarea"
        placeholder="What should it do each run? (e.g. Summarize today's calendar and open tasks.)"
        value={instructions}
        onChange={(e) => setInstructions(e.target.value)}
      />
      <div className="tmpl-sched">
        <ScheduleFields schedule={raw} time={time} freq={freq} onTime={setTime} onFreq={setFreq} allowKeep={!!raw && initialSched.freq === "keep"} />
      </div>

      <RunSettings
        model={model}
        mode={mode}
        models={models}
        defaultModel={defaultModel}
        onModel={setModel}
        onMode={setMode}
      />

      {/* Folder + files: run against real material, not an empty scratch dir. */}
      <div className="flex flex-wrap items-center gap-2 mt-2.5 text-[12.5px]">
        <span className="text-muted">Works in:</span>
        <button
          className="px-2.5 py-1 rounded-lg border border-line bg-paper hover:border-lineStrong"
          data-testid="auto-pick-folder"
          onClick={async () => {
            const { chooseFolder } = await import("../tauri");
            const picked = await chooseFolder();
            if (picked) setFolder(picked);
          }}
        >
          {folder ? folder.split("/").filter(Boolean).slice(-1)[0] : "Choose folder…"}
        </button>
        {folder ? (
          <button className="link" onClick={() => setFolder("")}>
            use a fresh folder instead
          </button>
        ) : (
          <span className="text-faint">(otherwise it gets its own fresh folder)</span>
        )}
        <label className="px-2.5 py-1 rounded-lg border border-line bg-paper hover:border-lineStrong cursor-pointer">
          + Attach files
          <input
            type="file"
            multiple
            className="hidden"
            data-testid="auto-files"
            onChange={(e) => {
              const picked = Array.from(e.target.files ?? []);
              setFileError("");
              setFiles((prev) => [...prev, ...picked]);
              e.target.value = "";
            }}
          />
        </label>
      </div>
      {files.length > 0 && (
        <div className="flex flex-wrap gap-1.5 mt-1.5">
          {files.map((f, i) => (
            <span
              key={`${f.name}-${i}`}
              className="text-[11.5px] px-2 py-0.5 rounded-full border border-line bg-paper text-muted"
            >
              {f.name}{" "}
              <button className="link" onClick={() => setFiles(files.filter((_, j) => j !== i))}>
                ×
              </button>
            </span>
          ))}
        </div>
      )}

      {(fileProblem || fileError) && <div role="alert" className="mcp-error">{fileProblem || fileError}</div>}
      <div className="tmpl-form-actions">
        <button className="btn-primary sm" disabled={!valid || busy || reading} onClick={submit}>
          {busy ? "Creating…" : "Create automation"}
        </button>
        <button className="link" disabled={busy || reading} onClick={onCancel}>cancel</button>
      </div>
    </div>
  );
}

function TaskDetail({
  id,
  onBack,
  onOpenRun,
  onRunNow,
  onDiscuss,
  models,
  defaultModel,
}: {
  id: string;
  models: string[];
  defaultModel?: string;
  onDiscuss?: (prompt: string) => void;
  onBack: () => void;
  onOpenRun: (
    sessionId: string,
    workspace: string,
    agent: string,
    task?: { id: string; title: string },
  ) => void;
  onRunNow: (taskId: string, title?: string) => void | Promise<void>;
}) {
  const modelName = useModelName();
  const [task, setTask] = useState<Automation | null>(null);
  const [runs, setRuns] = useState<AutomationRun[]>([]);
  const [shared, setShared] = useState<{ text: string; tone: "error" | "info" } | null>(null);
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState("");
  const [instructions, setInstructions] = useState("");
  const [time, setTime] = useState("09:00");
  const [freq, setFreq] = useState("daily");
  const [model, setModel] = useState("");
  const [mode, setMode] = useState("accept_edits");
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [starting, setStarting] = useState(false);
  const request = useRef(0);

  // The seen mark AS OF opening — the "new" pills compare against this frozen value
  // while mark-seen advances the stored one (badge clears; highlights survive).
  const [seenMark, setSeenMark] = useState<number | null>(null);
  // Declared with the other hooks and ABOVE the `if (!task)` early return: a useState
  // below it runs conditionally, which crashes the whole detail page on the render
  // where the task has not arrived yet.
  const [confirmRemove, setConfirmRemove] = useState(false);
  // A comment on one node of the flow diagram. Submitting it has Mimi rewrite the
  // instructions; the node keeps an amber dot for the rest of the visit so the user
  // can see which parts they have already spoken to.
  const [note, setNote] = useState<string | null>(null);
  const [noted, setNoted] = useState<Set<string>>(() => new Set());

  const refresh = useCallback((signal?: AbortSignal) => {
    const n = ++request.current;
    return getAutomation(id).catch(() => null).then((d) => {
      if (signal?.aborted || request.current !== n) return false;
      setLoadError(!d);
      if (!d) return false;
      if (!d.task) {
        onBack();
        return false;
      }
      setTask(d.task);
      setRuns(d.runs || []);
      setSeenMark((cur) => cur ?? d.task.seen_runs_at ?? 0);
      return true;
    });
  }, [id, onBack]);

  const readTask = useCallback(async (signal?: AbortSignal) => {
    if (await refresh(signal)) {
      await markAutomationSeen(id).then(() => announceAutomationsChanged()).catch(() => {});
    }
  }, [refresh, id]);

  useEffect(() => {
    // Opening the detail IS reading it: advance the seen mark and nudge the
    // sidebar so the badge clears immediately (UX-023). But READ the old mark
    // first — fired together, a mark-seen that lands before the GET returns
    // makes every run look already-seen and erases the "new" pills the badge
    // just promised. Order them (owner-hit 2026-08-31).
    const lifetime = new AbortController();
    void readTask(lifetime.signal);
    return () => lifetime.abort();
  }, [readTask]);

  const running = task?.last_status === "running" || runs.some((r) => r.status === "running");
  useEffect(() => {
    if (!running || editing || saving) return;
    const lifetime = new AbortController();
    const timer = setInterval(() => void refresh(lifetime.signal), 5000);
    return () => { lifetime.abort(); clearInterval(timer); };
  }, [running, editing, saving, refresh]);

  if (!task)
    return (
      <Shell>
        {loadError ? <div role="alert">
          Could not load this automation. <button className="link" onClick={() => void readTask()}>Retry</button>{" "}
          <button className="link" onClick={onBack}>Back to automations</button>
        </div> : <div className="text-[13px] text-muted">Loading…</div>}
      </Shell>
    );

  const original = fromCron(task.schedule_raw?.kind === "once" ? null : task.schedule_raw?.cron);
  const startEdit = () => {
    setTitle(task.title);
    setInstructions(task.instructions);
    setTime(original.time);
    setFreq(original.freq);
    setModel(task.model ?? "");
    setMode(task.mode ?? "interactive");
    setEditing(true);
  };
  const change = async (changes: Record<string, unknown>) => {
    setSaving(true);
    setShared(null);
    try {
      const result = await updateAutomation(id, changes);
      if (!result?.ok) throw new Error(result?.error || "Try again.");
      if (result.task) setTask(result.task);
      announceAutomationsChanged();
      await refresh();
      return true;
    } catch (e) {
      setShared({ text: "Changes were not saved. " + (e instanceof Error ? e.message : "Try again."), tone: "error" });
      return false;
    } finally {
      setSaving(false);
    }
  };
  const saveEdit = async () => {
    const changed = freq !== "keep" && (freq !== original.freq || time !== original.time);
    if (await change({
      title: title.trim(),
      instructions: instructions.trim(),
      ...(changed ? { cron: toCron(time, freq) } : {}),
      model,
      mode,
    })) setEditing(false);
  };
  const remove = async () => {
    const result = await deleteAutomation(id).catch(() => null);
    if (!result?.ok) return setShared({ tone: "error", text: "Could not delete the automation. Try again." });
    announceAutomationsChanged();
    onBack();
  };
  const runNow = async () => {
    if (starting) return;
    setStarting(true);
    setShared(null);
    try {
      await onRunNow(id, task.title);
    } catch (e) {
      setShared({ text: "Could not start the run. " + (e instanceof Error ? e.message : "Try again."), tone: "error" });
    } finally {
      setStarting(false);
    }
  };

  return (
    <Shell>
      <button className="text-[13px] text-muted hover:text-ink mb-3" onClick={onBack}>
        ← Automations
      </button>
      <div className="sched-detail">
        <div className="sched-detail-head">
          {editing ? (
            <input
              className="tmpl-input sched-edit-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Title"
            />
          ) : (
            <h2 className="text-[18px] font-semibold tracking-tight">{task.title}</h2>
          )}
          <div className="sched-actions">
            {editing ? (
              <>
                <button className="btn-primary sm" disabled={saving || !title.trim() || !instructions.trim() || (!time && freq !== "keep")} onClick={saveEdit}>
                  {saving ? "Saving…" : "Save"}
                </button>
                <button className="link" disabled={saving} onClick={() => setEditing(false)}>cancel</button>
              </>
            ) : (
              <>
                <button className="btn-primary sm" onClick={runNow} disabled={starting || saving}>
                  {starting ? "Starting…" : "Run now"}
                </button>
                <button
                  className="btn sm"
                  data-testid="share-blueprint"
                  title="Save this automation's design as a shareable .mimiflow.json file"
                  onClick={async () => {
                    const res = await exportBlueprint(id).catch(() => ({ ok: false as const, path: "" }));
                    setShared(
                      res.ok
                        ? {
                            tone: "info",
                            text: `Blueprint saved to ${res.path}. Share the file — anyone can import it from Automations → Import blueprint.`,
                          }
                        : { tone: "error", text: "The blueprint could not be saved. Try again in a moment." },
                    );
                  }}
                >
                  Share blueprint
                </button>
                <button className="btn sm" onClick={startEdit}>Edit</button>
                <button
                  className="btn sm danger-btn"
                  data-testid="automation-detail-delete"
                  onClick={() => setConfirmRemove(true)}
                >
                  <Icon name="trash" size={14} /> Delete
                </button>
              </>
            )}
          </div>
        </div>
        {loadError && <div role="alert">Could not refresh this task. <button className="link" onClick={() => void refresh()}>Retry</button></div>}
        {shared && <InlineNotice text={shared.text} tone={shared.tone} onDismiss={() => setShared(null)} />}

        {editing ? (
          <div className="tmpl-sched sched-edit-sched">
            <ScheduleFields schedule={task.schedule_raw} time={time} freq={freq} onTime={setTime} onFreq={setFreq} allowKeep={original.freq === "keep"} />
            <RunSettings
              model={model}
              mode={mode}
              models={models}
              defaultModel={defaultModel}
              onModel={setModel}
              onMode={setMode}
            />
          </div>
        ) : (
          <div className="conn-meta">
            <label className="switch">
              <input type="checkbox" checked={task.enabled} aria-label={task.enabled ? "Pause automation" : "Resume automation"} disabled={saving} onChange={() => void change({ enabled: !task.enabled })} />
              <span className="slider" />
            </label>{" "}
            {task.enabled ? (task.next_run ? `Active, next ${fmt(task.next_run)}` : "No upcoming runs") : "Paused"}, {task.schedule}
            {task.schedule_raw?.timezone && task.schedule_raw.timezone !== "local" ? ", " + task.schedule_raw.timezone : ""}
            <span data-testid="task-run-settings">
              {" · "}
              {modelName(task.model) || "default model"} · {modeLabel(task.mode)}
            </span>
          </div>
        )}

        {!editing && (
          <>
            <div className="sa-sub">What it does</div>
            <AutomationFlow
              task={task}
              running={task.last_status === "running"}
              notedNodes={noted}
              activeNode={note}
              onNodeClick={(nid) => setNote((cur) => (cur === nid ? null : nid))}
            />
            {note && (
              <FlowNodePanel
                key={note}
                task={task}
                nodeId={note}
                models={models}
                defaultModel={defaultModel}
                onClose={() => setNote(null)}
                onRevise={async (nodeTitle, comment) => {
                  const res = await reviseAutomation(id, nodeTitle, comment).catch(() => ({
                    ok: false,
                    error: "Could not reach Mimi.",
                  }));
                  if (res.ok) {
                    setNoted((s) => new Set(s).add(note));
                    setNote(null);
                    refresh();
                    announceAutomationsChanged();
                  }
                  return res;
                }}
                onPatch={async (changes) => { await change(changes); }}
                onRevoke={async (entry) => { await change({ revoke: entry }); }}
                onDiscuss={onDiscuss}
              />
            )}
          </>
        )}

        <div className="sa-sub">Instructions</div>
        {editing ? (
          <textarea
            className="tmpl-input tmpl-textarea sched-edit-instr"
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
          />
        ) : (
          <div className="sched-instructions">{task.instructions}</div>
        )}

        {(task.always_allowed || []).length > 0 && (
          <>
            <div className="sa-sub">Allowed without asking</div>
            <div className="dim" style={{ marginBottom: 8, fontSize: 12.5 }}>
              Standing approvals this automation may use — everything else still asks first.
            </div>
            <div className="sched-grants" data-testid="task-grants">
              {(task.always_allowed || []).map((rule) => (
                <div className="sched-grant" key={rule.entry}>
                  <span className="sched-grant-rule">
                    <code>{rule.tool}</code>
                    {rule.target && <span className="sched-grant-target"> → {rule.target}</span>}
                  </span>
                  <button
                    className="link"
                    title="This automation will ask for approval again"
                    disabled={saving}
                    onClick={() => void change({ revoke: rule.entry })}
                  >
                    Revoke
                  </button>
                </div>
              ))}
            </div>
          </>
        )}

        <div className="sa-sub">Runs</div>
        <div className="dim" style={{ marginBottom: 8, fontSize: 12.5 }}>
          Each run is a live conversation — open one to see what the agent did and ask a follow-up.
        </div>
        {runs.length === 0 && <div className="dim">No runs yet.</div>}
        {runs.map((r) => (
          <div
            className="sched-run open"
            key={r.run_id}
            onClick={() =>
              r.session_id &&
              onOpenRun(r.session_id, task.workspace, task.agent, {
                id: task.id,
                title: task.title,
              })
            }
            title={r.session_id ? "Open this run's conversation" : undefined}
          >
            <div className="sched-run-row">
              <span>
                {seenMark !== null && r.started_at > seenMark && (
                  <span className="run-new-pill" data-testid="run-new">new</span>
                )}
                {fmt(r.started_at)} · <span className={"run-" + r.status}>{r.status}</span> · {r.trigger}
                {r.artifacts.length > 0 && <span className="dim"> · {r.artifacts.length} file(s)</span>}
              </span>
              {r.session_id && <button className="sched-run-go" aria-label={`Open run from ${fmt(r.started_at)}`}>
                Open ›
              </button>}
            </div>
            {r.result_text && <div className="sched-run-peek">{r.result_text}</div>}
            {/* While it runs, this is a note: the model was out of reach, and when it tries again. */}
            {r.error && r.status === "running" && <div className="sched-run-peek">{r.error}</div>}
            {r.error && r.status !== "running" && <div className="mcp-error">{r.error}<ReportProblem error={r.error} context="scheduled run" /></div>}
          </div>
        ))}
      </div>
      {confirmRemove && (
        <ConfirmDialog
          title="Delete this automation?"
          body={`${task.title} — it stops running and its past runs are removed. Files it produced stay where they are.`}
          confirmLabel="Delete automation"
          onCancel={() => setConfirmRemove(false)}
          onConfirm={() => {
            setConfirmRemove(false);
            void remove();
          }}
        />
      )}
    </Shell>
  );
}
