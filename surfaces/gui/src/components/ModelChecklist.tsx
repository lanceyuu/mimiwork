import { useState } from "react";
import { addModel, getSettings, removeModel, setDefaultModel } from "../api";
import { useT } from "../i18n";

// Cloud-account providers dispatch by a family segment baked into the model id
// (`bedrock:claude/…`, `vertex:openweight/…`). The add-model row shows a dropdown so
// users pick the family instead of memorizing the prefix; curated matrix ids already
// carry theirs.
const MODEL_FAMILIES: Record<string, { value: string; label: string }[]> = {
  bedrock: [
    { value: "claude", label: "Claude family" },
    { value: "other", label: "Other models" },
  ],
  vertex: [
    { value: "gemini", label: "Gemini family" },
    { value: "claude", label: "Claude family" },
    { value: "openweight", label: "Open-weight" },
  ],
};

// One provider's models as a checklist: tick = shown in the composer's model picker (the
// curated list), the black "default" badge marks the model new sessions use, and hovering any
// other row reveals "Make default". A free-type row below adds models by hand, so brand-new
// releases work without an app update. Shared by Onboarding and Manage → Configure Models.
export function ModelChecklist({
  provider,
  knownProviders,
  suggested,
  curated,
  defaultModel,
  labels,
  onChanged,
}: {
  provider: string; // decides the id prefix; OpenAI models stay bare
  knownProviders: string[]; // all provider names, to parse prefixes in curated ids
  suggested: string[]; // bare model names suggested by the provider
  curated: string[]; // the full curated list (all providers, full ids)
  defaultModel: string;
  labels?: Record<string, string>; // curated display names (full id → label); raw id when absent
  onChanged: (next: { models: string[]; model: string }) => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [filter, setFilter] = useState("");
  const families = MODEL_FAMILIES[provider];
  const [family, setFamily] = useState(families?.[0]?.value || "");

  const provOf = (id: string) => {
    const i = id.indexOf(":");
    return i > 0 && knownProviders.includes(id.slice(0, i)) ? id.slice(0, i) : "openai";
  };
  const prefixed = (m: string) => (provider === "openai" || provOf(m) !== "openai" ? m : `${provider}:${m}`);
  const bare = (id: string) => (id.startsWith(`${provider}:`) ? id.slice(provider.length + 1) : id);

  // A live catalog (OpenRouter's free models, refreshed from its feed) can run to dozens;
  // the list shows the first few — they arrive best-first — plus whatever the user has
  // ticked, and the rest sit behind "Show all" and the add box's autocomplete.
  const SHORTLIST = 6;
  const mine = new Set(curated.filter((id) => provOf(id) === provider));
  if (defaultModel && provOf(defaultModel) === provider) mine.add(defaultModel);
  // Catalogue entries are bare IDs. A local tag can contain a colon (llama:8b)
  // even when its model name is also the name of another provider.
  const providerId = (id: string) => provider === "openai" ? id : `${provider}:${id}`;
  const offered = new Set(suggested.map(providerId));
  const all = Array.from(new Set([...offered, ...mine]));
  const longList = all.length > SHORTLIST + 2;
  const query = filter.trim().toLowerCase();
  const rows = query
    ? all.filter((id) => bare(id).toLowerCase().includes(query) || labels?.[id]?.toLowerCase().includes(query))
    : !showAll && longList ? all.filter((id, i) => i < SHORTLIST || mine.has(id)) : all;
  const checked = (id: string) => mine.has(id);
  const refresh = async () => {
    const s = await getSettings();
    onChanged({ models: s.models, model: s.model });
  };

  // A failed save leaves the checkbox where it was, which reads as the click not
  // registering; say so, or the user keeps clicking.
  const [problem, setProblem] = useState("");
  const save = async (work: () => Promise<boolean>) => {
    setProblem("");
    let saved = false;
    try {
      saved = await work();
    } catch {
      saved = false;
    }
    if (!saved) setProblem("That change was not saved. Try again in a moment.");
  };

  const tick = (id: string, on: boolean) =>
    save(async () => {
      const res = on ? await addModel(id) : await removeModel(id);
      if (res.ok) onChanged({ models: res.models, model: res.model });
      return res.ok;
    });
  const makeDefault = (id: string) =>
    save(async () => {
      // Defaulting an unticked row ticks it too.
      if (!checked(id) && !(await addModel(id)).ok) return false;
      const res = await setDefaultModel(id);
      await refresh();
      return res.ok;
    });
  const add = () => {
    let typed = draft.trim();
    if (!typed) return;
    // Fold the family choice into the id unless the user already typed one.
    if (families && !families.some((f) => typed.startsWith(`${f.value}/`))) {
      typed = `${family}/${typed}`;
    }
    return save(async () => {
      const res = await addModel(offered.has(providerId(typed)) ? providerId(typed) : prefixed(typed));
      if (res.ok) {
        setDraft("");
        setFilter("");
        onChanged({ models: res.models, model: res.model });
      }
      return res.ok;
    });
  };

  return (
    <div className="mlist">
      {(longList || filter) && (
        <input
          type="search" className="mlist-filter" placeholder={t("Filter models")} aria-label={t("Filter models")}
          value={filter} spellCheck={false} autoComplete="off" onChange={(e) => setFilter(e.target.value)}
        />
      )}
      {query && rows.length === 0 && <div className="text-muted text-[12px] p-2">{t("No matching models.")}</div>}
      <div className={longList ? "max-h-[min(42vh,360px)] overflow-y-auto" : undefined}>
        {rows.map((id) => {
          const isDefault = id === defaultModel;
          return (
            <div className={"mlist-row" + (checked(id) ? "" : " off")} key={id}>
              <label className="mlist-main">
                <input
                  type="checkbox"
                  checked={checked(id)}
                  disabled={isDefault}
                  title={isDefault ? "The default model is always shown — make another model default first" : undefined}
                  onChange={(e) => tick(id, e.target.checked)}
                />
                <span className="mlist-name" title={id}>
                  {labels?.[id] || bare(id)}
                </span>
              </label>
              {!offered.has(id) && <span className="text-muted text-[12px]">{t("Saved")}</span>}
              {isDefault ? (
                <span className="mlist-default">default</span>
              ) : (
                <button className="mlist-make" onClick={() => makeDefault(id)}>
                  Make default
                </button>
              )}
            </div>
          );
        })}
      </div>
      {!query && longList && (rows.length < all.length || showAll) && (
        <button className="mlist-more" data-testid="mlist-more" onClick={() => setShowAll((v) => !v)}>
          {showAll ? t("Show fewer") : all.length > offered.size ? t("Show more")
            : t("Show all {count}").replace("{count}", String(all.length))}
        </button>
      )}
      <div className="mlist-add">
        {families && (
          <select
            value={family}
            onChange={(e) => setFamily(e.target.value)}
            aria-label="Model family"
            data-testid="mlist-family"
          >
            {families.map((f) => (
              <option key={f.value} value={f.value}>
                {f.label}
              </option>
            ))}
          </select>
        )}
        <input
          placeholder={t("Add another model…")}
          value={draft}
          spellCheck={false}
          autoComplete="off"
          list={`mlist-options-${provider}`}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && add()}
        />
        <datalist id={`mlist-options-${provider}`}>
          {suggested.map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
        <button className="btn-primary sm" onClick={add} disabled={!draft.trim()}>
          Add
        </button>
      </div>
      {problem && (
        <div className="mlist-problem" role="alert">
          {problem}
        </div>
      )}
    </div>
  );
}
