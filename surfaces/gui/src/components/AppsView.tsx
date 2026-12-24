/** Apps — small HTML tools Mimi writes and the user runs inside MimiWork.
 *
 * Mirrors Automations: an overview (cards + starters + "build one"), and a detail page
 * that is mostly the app itself, full-width, with the comment loop the flow diagram got
 * on 2026-09-02: say what should change, Mimi rewrites the file, the frame reloads.
 * Spec: docs/superpowers/specs/2026-09-03-apps-section-design.md.
 */
import { useLibraryItems } from "./useLibraryItems";
import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../i18n";
import { LibrarySearch, matchesSearch } from "./LibrarySearch";
import {
  announceAppsChanged,
  deleteApp,
  exportApp,
  getApp,
  getApps,
  getSettings,
  importApp,
  listAppStarters,
  revertApp,
  updateApp,
  type AppStarter,
  type MimiApp,
} from "../api";
import { readFile } from "../attach";
import { AppFrame, AskLog, changeRequest, type AskEntry } from "./AppFrame";
import { ConfirmDialog } from "./ConfirmDialog";
import { EditableText } from "./EditableText";
import { Icon, chosenIcon } from "./Icon";
import { IconPicker } from "./IconPicker";
import { InlineNotice } from "./InlineNotice";
import { PanelHead } from "./IntegrationsView";
import { RunSettings, useModelName } from "./RunSettings";

/** What the build conversation should run with, and what the app should be pinned to. */
export interface BuildOptions {
  builderSession?: string;
  model?: string;
  mode?: string;
  /** What the chat shows for the request, when the request carries the app's whole file. */
  display?: string;
}

const EXAMPLES = [
  ["Compare offers", "Let me paste two proposals, pick criteria and see a side-by-side comparison with sources for each difference. Add a copy button."],
  ["Check a budget", "Let me enter expenses, category limits and a currency. Calculate totals locally, flag overspending and export a CSV."],
  ["Plan a lesson", "Ask me for a topic, learning goal and class duration. Make an editable lesson plan with timings that add up to the class duration."],
];

const CARD = "rounded-xl2 border border-line bg-panel";

interface Props {
  // Open a conversation with Mimi and send `prompt` under the mimi-apps skill. When the
  // app remembers the session that built it, that one is reopened so Mimi has context.
  onBuild: (prompt: string, opts?: BuildOptions) => void;
  initialOpenId?: string | null;
}

export function AppsView({ onBuild, initialOpenId }: Props) {
  const t = useT();
  const field = useRef<HTMLTextAreaElement>(null);
  const importer = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("");
  const [adding, setAdding] = useState("");
  const { items: apps, error: listError, refresh } = useLibraryItems(getApps, true);
  const { items: starters, error: templateError, refresh: loadTemplates } = useLibraryItems(listAppStarters);
  const [openId, setOpenId] = useState<string | null>(initialOpenId ?? null);
  const [wish, setWish] = useState("");
  const [confirmDel, setConfirmDel] = useState<MimiApp | null>(null);
  const [problem, setProblem] = useState("");
  // The build conversation's model and permission level, and the model the app is pinned
  // to — the same two controls an automation has (owner ask 2026-09-02).
  const [model, setModel] = useState("");
  const [mode, setMode] = useState("interactive");
  const [models, setModels] = useState<string[]>([]);
  const [defaultModel, setDefaultModel] = useState("");
  useEffect(() => {
    getSettings()
      .then((s) => {
        setModels(s.models || []);
        setDefaultModel(s.model || "");
      })
      .catch(() => setModels([]));
  }, []);

  const back = useCallback(() => {
    setOpenId(null);
    void refresh();
  }, [refresh]);
  useEffect(() => {
    if (initialOpenId) setOpenId(initialOpenId);
  }, [initialOpenId]);

  if (openId) {
    return (
      <AppDetail
        key={openId}
        id={openId}
        onOpen={setOpenId}
        onBack={back}
        onBuild={onBuild}
      />
    );
  }

  const build = () => {
    const text = wish.trim();
    if (!text) return;
    const pin = model ? `\n\nWhen you save it with create_app, pass model="${model}" so the app asks that model.` : "";
    const display = `Build me an app: ${text}`;
    onBuild(display + pin, { model: model || undefined, mode, display });
    setWish("");
  };

  const saved = apps.filter((app) => matchesSearch(query, app.title, app.description, app.intro));
  const categories = [...new Set(starters.map((s) => s.category))];
  const visible = starters.filter((s) => (!category || category === s.category) &&
    matchesSearch(query, s.title, s.description, s.category, s.intro, ...(s.suggestions || [])));

  const save = async (name: string, app: Parameters<typeof importApp>[0], failed: string) => {
    if (adding) return;
    setAdding(name);
    setProblem("");
    const r = await importApp(app).catch(() => null);
    setAdding("");
    if (r?.ok && r.app) {
      announceAppsChanged();
      setOpenId(r.app.id);
    } else setProblem(failed);
  };
  const add = ({ name, title, icon, description, intro, suggestions, html }: AppStarter) =>
    save(name, { title, icon, description, intro, suggestions, html }, `Could not add ${title}. Try again.`);
  // The file as it is: an exported app carries its own name, icon and description.
  const importFile = async (file: File) => {
    const html = (await readFile(file).catch(() => null))?.text || "";
    const notOne = `${file.name} is not an app. Choose a file saved with Export on an app's page.`;
    if (!/<(html|body|script|div)\b/i.test(html)) return setProblem(notOne);
    await save("import", { title: file.name.replace(/(\.mimiapp)?\.html?$/i, ""), html }, notOne);
  };

  return (
    <Shell>
      <PanelHead title={t("Apps")} sub="Open a saved app, add a template or describe a tool for Mimi to build." />
      <div className="mb-4">
        <LibrarySearch label={t("Search apps")} value={query} onChange={setQuery} />
      </div>
      {listError && <div role="alert" className="text-[13px] mb-3">
        Could not refresh your apps. <button className="link" onClick={refresh}>{t("Retry")}</button>
      </div>}
      {problem && <InlineNotice text={problem} onDismiss={() => setProblem("")} />}
      {saved.length > 0 && (
        <>
          <div className="sa-sub">{t("Your apps")}</div>
          <div className="apps-grid mb-5">
            {saved.map((a) => (
              <div key={a.id} className={CARD + " relative hover:border-accent"}>
                <button className="p-3.5 pr-10 w-full text-left flex flex-col gap-1.5" data-testid={`app-card-${a.id}`} onClick={() => setOpenId(a.id)}>
                  <span className="flex items-center gap-2 text-[13.5px] font-medium w-full">
                    <Icon name={chosenIcon(a.icon, "diamond")} size={15} className="shrink-0 text-muted" />
                    <span className="truncate">{a.title}</span>
                  </span>
                  {a.description && <span className="text-[12.5px] text-muted">{a.description}</span>}
                </button>
                <button
                  className="artifact-icon-btn absolute top-2 right-2"
                  aria-label={`Delete ${a.title}`}
                  data-testid="app-card-delete"
                  onClick={() => setConfirmDel(a)}
                >
                  <Icon name="trash" size={14} />
                </button>
              </div>
            ))}
          </div>
        </>
      )}
      {query.trim() && !saved.length && !visible.length && (
        <div role="status" className="text-[13px] text-muted mb-3">
          No matches. <button className="link" onClick={() => { setQuery(""); setCategory(""); }}>Show all</button>
        </div>
      )}

      <div className={CARD + " p-4 mb-5 apps-build"} data-testid="apps-build">
        <label htmlFor="apps-wish" className="block text-[13px] font-medium mb-2">What should the app do?</label>
        <textarea
          id="apps-wish" ref={field}
          className="tmpl-input tmpl-textarea apps-wish"
          data-testid="apps-wish"
          rows={3}
          placeholder="Describe what you’ll enter and the result you want."
          value={wish}
          onChange={(e) => setWish(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) build();
          }}
        />
        <div className="apps-build-actions">
          <button className="btn-primary sm" data-testid="apps-build-go" disabled={!wish.trim()} onClick={build}>
            {t("Build with Mimi")}
          </button>
          {!wish.trim() && EXAMPLES.map(([label, prompt]) => (
            <button key={label} className="btn sm" onClick={() => { setWish(prompt); field.current?.focus(); }}>{label}</button>
          ))}
          <button className="link ml-auto text-[12.5px]" data-testid="apps-import" disabled={!!adding} onClick={() => importer.current?.click()}>
            {t("Import an app")}
          </button>
          <input ref={importer} type="file" accept=".html,text/html" hidden data-testid="apps-import-file"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void importFile(file);
            }} />
        </div>
        <details className="apps-build-settings text-[12px] text-muted">
          <summary className="cursor-pointer">{t("Model and permissions")}</summary>
          <RunSettings model={model} mode={mode} models={models} defaultModel={defaultModel} onModel={setModel} onMode={setMode} />
        </details>
        <p className="mt-2 text-[12px] text-muted">
          Apps run here. Questions go to the selected model and may use credits.
        </p>
      </div>

      {templateError && <div role="alert" className="text-[13px]">
        Could not load templates. <button className="link" onClick={loadTemplates}>{t("Retry")}</button>
      </div>}
      {starters.length > 0 && (
        <div className="apps-gallery" data-testid="apps-gallery">
          <div className="flex gap-2 items-center justify-between flex-wrap mb-2">
            <div className="text-[14px] font-semibold">{t("Templates")}</div>
            <select className="tmpl-input tmpl-select" value={category} aria-label="Template category" onChange={(e) => setCategory(e.target.value)}>
              <option value="">{t("All categories")}</option>
              {categories.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
          {!apps.length && !listError && <div className="dim mb-3 text-[12.5px]" data-testid="apps-empty">
            Add a template to open your first app. You can change it later.
          </div>}
          {!visible.length && <div className="dim text-[13px]">No templates match these filters.</div>}
          <div className="apps-grid">
            {visible.map((s) => (
              <div className={CARD + " p-3.5 flex flex-col gap-2"} key={s.name} data-testid={`app-starter-${s.name}`}>
                <div className="flex items-center gap-2 text-[13.5px] font-medium">
                  <Icon name={chosenIcon(s.icon, "diamond")} size={15} className="shrink-0 text-accent" />
                  {s.title}
                </div>
                <div className="text-[12.5px] text-muted flex-1">{s.description}</div>
                {s.intro && (
                  <details className="text-[12px] text-muted">
                    <summary className="cursor-pointer">{t("How it works")}</summary>
                    <p className="pt-1">{s.intro}</p>
                  </details>
                )}
                <div className="flex items-center justify-between gap-1">
                  <span className="text-[11.5px] text-faint">{s.category}</span>
                  <button className="btn sm" disabled={!!adding} onClick={() => void add(s)}>
                    {adding === s.name ? "Adding…" : t("Add")}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {confirmDel && (
        <ConfirmDialog
          title="Delete this app?"
          body={`${confirmDel.title}, including its saved data, will be removed.`}
          confirmLabel="Delete app"
          onCancel={() => setConfirmDel(null)}
          onConfirm={async () => {
            const target = confirmDel;
            setConfirmDel(null);
            const result = await deleteApp(target.id).catch(() => null);
            if (!result?.ok) return setProblem("Could not delete the app. Try again.");
            announceAppsChanged();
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
        <div className="max-w-4xl mx-auto px-7 py-6">{children}</div>
      </div>
    </main>
  );
}

function AppDetail({
  id,
  onOpen,
  onBack,
  onBuild,
}: {
  id: string;
  onOpen: (id: string) => void;
  onBack: () => void;
  onBuild: (prompt: string, opts?: BuildOptions) => void;
}) {
  const t = useT();
  const [loadingFailed, setLoadingFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [copying, setCopying] = useState(false);
  const [exporting, setExporting] = useState(false);
  const request = useRef(0);
  const [app, setApp] = useState<MimiApp | null>(null);
  const [html, setHtml] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const modelName = useModelName();
  const [defaultModel, setDefaultModel] = useState("");
  const [note, setNote] = useState(false);
  const [noteText, setNoteText] = useState("");
  const [confirmDel, setConfirmDel] = useState(false);
  const [asks, setAsks] = useState<AskEntry[]>([]);
  const [suggestion, setSuggestion] = useState<{ text: string; nonce: number } | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [notice, setNotice] = useState<{ text: string; tone: "error" | "info" } | null>(null);

  const load = useCallback((signal?: AbortSignal) => {
    const n = ++request.current;
    return getApp(id).catch(() => null).then((d) => {
      if (signal?.aborted || n !== request.current) return;
      setLoadingFailed(!d);
      if (!d) return;
      if (!d.ok || !d.app) return onBack();
      setApp(d.app);
      setHtml(d.html ?? "");
    });
  }, [id, onBack]);
  useEffect(() => {
    const lifetime = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = () => load(lifetime.signal).then(() => {
      if (!lifetime.signal.aborted) timer = setTimeout(poll, 4000);
    });
    void poll();
    return () => { lifetime.abort(); clearTimeout(timer); };
  }, [load]);
  useEffect(() => {
    getSettings()
      .then((s) => {
        setModels(s.models || []);
        setDefaultModel(s.model || "");
      })
      .catch(() => setModels([]));
  }, []);

  if (!app) {
    return (
      <Shell>
        {loadingFailed ? <div role="alert">
          Could not open this app. <button className="link" onClick={() => void load()}>{t("Retry")}</button>{" "}
          <button className="link" onClick={onBack}>Back to apps</button>
        </div> : <div className="dim">Loading…</div>}
      </Shell>
    );
  }

  const busy = saving || copying || undoing;
  const change = async (patch: { title?: string; description?: string; icon?: string; model?: string }) => {
    setSaving(true);
    setNotice(null);
    const r = await updateApp(id, patch).catch(() => null);
    request.current++;
    setSaving(false);
    if (r?.ok && r.app) {
      setApp(r.app);
      announceAppsChanged();
    } else setNotice({ tone: "error", text: "Changes were not saved. Try again." });
  };
  const duplicate = async () => {
    if (busy) return;
    setCopying(true);
    const { title, icon, description, intro, suggestions, model } = app;
    const r = await importApp({ title: title.slice(0, 73) + " (copy)", icon, description, intro, suggestions, model, html }).catch(() => null);
    setCopying(false);
    if (r?.ok && r.app) {
      announceAppsChanged();
      onOpen(r.app.id);
    } else setNotice({ tone: "error", text: "Could not make a copy. Try again." });
  };

  // The chat that built the app goes on with the model it has. The one chosen on this page
  // answers the app's questions, and may be far too small to write code.
  const ask = (display: string, request: string) =>
    onBuild(request, { builderSession: app.builder_session || undefined, display });
  const improve = () => {
    const text = noteText.trim();
    if (!text) return;
    ask(`Change ${app.title}: ${text}`, changeRequest(app, html, text));
    setNote(false);
    setNoteText("");
  };

  return (
    <div className="app-page apps-detail" data-testid="app-page">
      <div className="app-head">
        <button className="artifact-icon-btn" onClick={onBack} aria-label="Back to apps" title="Back">
          <Icon name="arrowLeft" size={16} />
        </button>
        <IconPicker kind="app" value={chosenIcon(app.icon, "diamond")} className="app-icon-btn"
          onPick={(icon) => void change({ icon })} />
        <div className="app-head-text">
          <EditableText value={app.title} label={t("App name")} className="app-title" testId="app-title" maxLength={80}
            onSave={(title) => title && void change({ title })} />
          <EditableText value={app.description} empty={t("Add a description")} label={t("Description")}
            className="app-desc" testId="app-desc" maxLength={300}
            onSave={(description) => void change({ description })} />
        </div>
        <label className="app-model-field" title="Which model answers this app's questions">
          <span>{t("Model")}</span>
          <select
            className="tmpl-input tmpl-select app-model"
            value={app.model || ""}
            data-testid="app-model"
            disabled={busy}
            onChange={(e) => void change({ model: e.target.value })}
          >
            <option value="">Default{defaultModel ? `, ${modelName(defaultModel)}` : ""}</option>
            {models.map((m) => (
              <option value={m} key={m}>
                {modelName(m)}
              </option>
            ))}
          </select>
        </label>
        <div className="app-head-actions">
          {app.has_previous && (
            <button
              className="btn sm"
              data-testid="app-undo"
              title="Swap back to the version before the last change (press again to redo)"
              disabled={busy}
              onClick={async () => {
                setUndoing(true);
                const r = await revertApp(app.id).catch(() => ({ ok: false as const }));
                request.current++;
                setUndoing(false);
                if (r.ok && r.app) {
                  setApp(r.app);
                  setHtml(r.html ?? "");
                  announceAppsChanged();
                } else setNotice({ tone: "error", text: "The last change could not be undone. Try again in a moment." });
              }}
            >
              Undo last change
            </button>
          )}
          <button className="btn-primary sm" data-testid="app-improve" onClick={() => setNote((v) => !v)}>
            {t("Improve")}
          </button>
          <button className="btn sm" title="Copy the design and model with fresh app data" data-testid="app-duplicate" disabled={busy} onClick={duplicate}>
            {t("Duplicate")}
          </button>
          <button
            className="btn sm"
            title="Save a shareable .mimiapp.html file" disabled={exporting || busy}
            onClick={async () => {
              setExporting(true);
              const r = await exportApp(app.id).catch(() => ({ ok: false as const, path: "" }));
              setExporting(false);
              setNotice(
                r.ok
                  ? { tone: "info", text: `Saved to ${r.path}.` }
                  : { tone: "error", text: "The app could not be exported. Try again in a moment." },
              );
            }}
          >
            {t("Export")}
          </button>
          <button className="btn sm danger-btn" data-testid="app-delete" disabled={busy} onClick={() => setConfirmDel(true)}>
            <Icon name="trash" size={14} /> {t("Delete")}
          </button>
        </div>
      </div>
      {loadingFailed && <div role="alert" className="text-[13px] px-4 py-2">
        Could not refresh this app. <button className="link" onClick={() => void load()}>{t("Retry")}</button>
      </div>}
      {notice && <InlineNotice text={notice.text} tone={notice.tone} onDismiss={() => setNotice(null)} />}
      {note && (
        <div className="flow-note app-note" data-testid="app-note">
          <div className="flow-note-head">
            <span>
              What should be different?
              <span className="dim"> Describe the change in chat. You can undo the last change.</span>
            </span>
            <button className="link" onClick={() => setNote(false)}>
              {t("Close")}
            </button>
          </div>
          <textarea
            autoFocus
            className="tmpl-input tmpl-textarea flow-note-text"
            data-testid="app-note-text"
            placeholder="e.g. “add a copy button under the result” or “remember the last language I picked”"
            value={noteText}
            onChange={(e) => setNoteText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) improve();
            }}
          />
          <div className="flow-note-actions">
            <button className="btn-primary sm" data-testid="app-note-submit" disabled={!noteText.trim()} onClick={improve}>
              Ask Mimi to change it
            </button>
            {!noteText.trim() && ["Add a copy button for the result", "Remember my last settings", "Check for missing inputs"].map((item) => (
              <button key={item} className="btn sm" onClick={() => setNoteText(item)}>{item}</button>
            ))}
          </div>
        </div>
      )}
      {(app.intro || (app.suggestions && app.suggestions.length > 0)) && (
        <div className="app-intro" data-testid="app-intro">
          {app.intro && <span className="app-intro-text">{app.intro}</span>}
          {(app.suggestions || []).map((s) => (
            <button
              key={s}
              type="button"
              // Some apps only take note of a chip and wait for text: say here that it was taken.
              className={"app-chip" + (suggestion?.text === s ? " active" : "")}
              aria-pressed={suggestion?.text === s}
              data-testid="app-chip"
              onClick={() => setSuggestion({ text: s, nonce: Date.now() })}
            >
              {s}
            </button>
          ))}
        </div>
      )}
      <div className="app-stage">
        <AppFrame
          key={html}
          app={{ id: app.id, title: app.title }}
          html={html}
          suggestion={suggestion}
          onAsk={(e) => setAsks((cur) => [...cur.slice(-49), e])}
          onFix={ask}
        />
      </div>
      <AskLog entries={asks} />
      {confirmDel && (
        <ConfirmDialog
          title="Delete this app?"
          body={`${app.title}, including its saved data, will be removed.`}
          confirmLabel="Delete app"
          onCancel={() => setConfirmDel(false)}
          onConfirm={async () => {
            setConfirmDel(false);
            const result = await deleteApp(app.id).catch(() => null);
            if (!result?.ok) return setNotice({ text: "Could not delete the app. Try again.", tone: "error" });
            announceAppsChanged();
            onBack();
          }}
        />
      )}
    </div>
  );
}
