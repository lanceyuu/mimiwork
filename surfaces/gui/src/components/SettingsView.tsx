import { useEffect, useState, type ClipboardEvent } from "react";
import { LANGS, getLang, setLang, useT } from "../i18n";
import { setLanguage as apiSetLanguage } from "../api";
import {
  getGlobalInstructions,
  getScholarly,
  getScriptKeys,
  setScriptKeysFromEnv,
  setGlobalInstructions,
  getSettings,
  getTrustedWorkspaces,
  setCompactionSettings,
  setContextBar,
  setOnboarded,
  setPdfSettings,
  removeScriptKey,
  setScholarly,
  setScriptKey,
  setScratchBase,
  setDefaultFolder,
  setSessionsPeek,
  setWorkspaceTrusted,
  type CompactionSettings,
  type ModelSettings,
  type PdfSettings,
  type WorkspaceCommandTrust,
} from "../api";
import {
  cancelDictationModelDownload,
  checkForUpdate,
  deleteDictationModel,
  downloadDictationModel,
  getAutostart,
  getCompanionEnabled,
  getDictationStatus,
  getKeepAwake,
  installUpdate,
  isTauri,
  listenDictationDownloadProgress,
  markDictationTestPassed,
  openExternal,
  pickFolder,
  platformOS,
  readServerLog,
  revealServerLog,
  setAutostart,
  setCompanionEnabled,
  setKeepAwake,
  startDictation,
  stopDictation,
  type DictationDownloadProgress,
  type DictationStatus,
  verifyDictationModel,
} from "../tauri";
import { BACKGROUNDS, FONTS, setLook, useLook, useThemePref, type TextSize } from "../theme";
import { alertUser, useAlertPrefs, type AlertPrefs } from "../alerts";
import { useCompanionStyle } from "../companionStyle";
import classicMimiPreview from "../assets/mimi-pet/mimi-static.png";
import tealMimiPreview from "../assets/mimi-teal/preview.png";
import mimi3DPreview from "../assets/mimi-3d/preview.png";
import { Icon } from "./Icon";
import { PanelHead } from "./IntegrationsView";
import { AliveCard } from "./AliveCard";
import { CreditsCard } from "./CreditsCard";
import { ModelsTab } from "./ManageTabs";
import { MemorySection } from "./MemorySection";
import { PersonasTab } from "./PersonasTab";
import { SkillsTab } from "./SkillsTab";
import { TransferGuide } from "./TransferGuide";
import { showPersonas } from "../flags";
import { ReportProblem } from "./ReportProblem";

// Settings, restructured (Option 2) into a full-page surface that mirrors IntegrationsView's shell:
// a left sub-nav (Appearance · Files · Models · Personas) + centered panel, replacing the old
// top-tab ManageModal. Local/app concerns live here; anything external (Connectors, Messaging, MCP,
// Activity) stays under Integrations. Appearance + Files are re-skinned to the mock's Tailwind idiom;
// Models + Personas host the existing tab components inside the page shell (field re-skin to follow).
// "appearance" is the General tab's stable key — callers deep-link with it, so the
// rename (UX-021) changed only the label. "files" folded into General as a card.
type SetTab =
  | "appearance"
  | "models"
  | "instructions"
  | "skills"
  | "voice"
  | "memory"
  | "personas"
  | "transfer";

const CARD = "rounded-xl2 border border-line bg-panel";
const FIELD_LABEL = "text-[12.5px] font-medium text-ink";
const FIELD_HELP = "text-[12px] text-muted mt-1.5 leading-relaxed";
const INPUT =
  "flex-1 min-w-0 px-3 py-2 rounded-lg border border-line bg-paper text-[13px] text-ink outline-none focus:border-accent";
const BTN_ACCENT = "text-[12.5px] px-3 py-2 rounded-lg bg-ink text-paper shrink-0 disabled:opacity-40";
const BTN_BORDERED =
  "text-[12.5px] px-3 py-2 rounded-lg border border-line bg-paper hover:border-lineStrong shrink-0";

type TabDef = {
  key: SetTab;
  label: string;
  icon: "sliders" | "code" | "mic" | "archive" | "chat" | "upload" | "book" | "file";
};

// Eight equal entries made a first-time user's own tool look like a control panel
// they had to study. These four are what someone touches while actually working —
// they stay in front. Nothing is removed: the rest is one click away under "More",
// and any deep link into it opens the group, so a link to Memory still lands on
// Memory with its nav entry visible.
const SET_TABS: TabDef[] = [
  { key: "appearance", label: "General", icon: "sliders" },
  { key: "models", label: "Models", icon: "code" },
  { key: "instructions", label: "Instructions", icon: "file" },
  { key: "skills", label: "Skills", icon: "book" },
];

// Set once, or read once, then rarely again.
const MORE_TABS: TabDef[] = [
  { key: "voice", label: "Voice input", icon: "mic" },
  { key: "memory", label: "Memory", icon: "archive" },
  { key: "personas", label: "Personas", icon: "chat" },
  { key: "transfer", label: "Transfer guide", icon: "upload" },
];

export function SettingsView({
  initialTab,
  onOpenPersona,
  onCreateSkill,
  onOpenConnectors,
}: {
  initialTab?: SetTab;
  onOpenPersona?: (id: string) => void;
  // Connectors keep their own page; this entry is a second door to it, because
  // people look for them under Settings and the account menu was the only way in.
  onOpenConnectors?: () => void;
  // Skills doorway (SKILLS-SPEC §5.2): start a new conversation with the description
  // prefilled — the worker builds the skill and proposes it via save_skill.
  onCreateSkill?: (description: string) => void;
}) {
  const tr = useT();
  // Personas is flag-gated (hidden for launch) — filter the tab AND coerce a stale
  // deep-link to it (openSettings("personas") callers) so the page never opens on a
  // section with no nav entry.
  const personas = showPersonas();
  const tabs = SET_TABS;
  const more = personas ? MORE_TABS : MORE_TABS.filter((t) => t.key !== "personas");
  const wanted = initialTab && (personas || initialTab !== "personas") ? initialTab : "appearance";
  const [tab, setTab] = useState<SetTab>(wanted);
  // Open the group when the page was deep-linked into it — a section with no visible
  // nav entry reads as a broken page.
  const [moreOpen, setMoreOpen] = useState(() => more.some((t) => t.key === wanted));

  return (
    <main className="flex-1 min-w-0 flex bg-paper">
      <nav className="page-subnav w-[208px] shrink-0 border-r border-line bg-panel/40 px-3 py-4">
        <div className="px-2 text-[13.5px] font-semibold mb-3 flex items-center gap-2">
          <Icon name="gear" size={16} /> Settings
        </div>
        {tabs.map((t) => {
          const active = tab === t.key;
          return (
            <button
              key={t.key}
              className={
                "w-full text-left px-2.5 py-2 rounded-lg text-[13px] flex items-center gap-2 " +
                (active ? "bg-paper text-accent font-medium" : "text-muted hover:bg-paper hover:text-ink")
              }
              onClick={() => setTab(t.key)}
            >
              <Icon name={t.icon} size={15} /> {tr(t.label)}
            </button>
          );
        })}

        {onOpenConnectors && (
          <button
            className="w-full text-left px-2.5 py-2 rounded-lg text-[13px] flex items-center gap-2 text-muted hover:bg-paper hover:text-ink"
            onClick={onOpenConnectors}
            data-testid="settings-connectors"
          >
            <Icon name="plug" size={15} /> {tr("Connectors")}
            <Icon name="chevronRight" size={13} className="ml-auto text-faint" />
          </button>
        )}

        <button
          className="w-full text-left px-2.5 py-2 rounded-lg text-[13px] flex items-center gap-2 text-faint hover:bg-paper hover:text-muted mt-1"
          onClick={() => setMoreOpen((v) => !v)}
          aria-expanded={moreOpen}
          data-testid="settings-more"
        >
          <Icon name={moreOpen ? "chevronDown" : "chevronRight"} size={15} />
          {tr("More")}
        </button>
        {moreOpen &&
          more.map((t) => {
            const active = tab === t.key;
            return (
              <button
                key={t.key}
                className={
                  "w-full text-left pl-7 pr-2.5 py-2 rounded-lg text-[13px] flex items-center gap-2 " +
                  (active ? "bg-paper text-accent font-medium" : "text-muted hover:bg-paper hover:text-ink")
                }
                onClick={() => setTab(t.key)}
              >
                <Icon name={t.icon} size={15} /> {tr(t.label)}
              </button>
            );
          })}
      </nav>

      <div className="flex-1 min-w-0 overflow-y-auto hairline-scroll">
        <div className="max-w-3xl mx-auto px-7 py-6">
          {tab === "appearance" ? (
            <AppearanceSection />
          ) : tab === "models" ? (
            <section>
              <PanelHead
                title="Models"
                sub="Providers and the models offered in the composer's picker. Keys are stored only on this computer."
              />
              <ModelsTab />
              {/* Token savings is model-spend behavior, so it lives here (UX-021),
                  not under General. */}
              <div className="mt-6">
                <ScriptKeysCard />
                <PaperSearchCard />
                <TokenSavingsCard />
                <CompactionCard />
              </div>
            </section>
          ) : tab === "instructions" ? (
            <GlobalInstructionsSection />
          ) : tab === "transfer" ? (
            <TransferGuide />
          ) : tab === "skills" ? (
            <SkillsTab onCreateSkill={onCreateSkill} />
          ) : tab === "voice" ? (
            <VoiceInputSection />
          ) : tab === "memory" ? (
            <MemorySection />
          ) : (
            <PersonasSection onOpenPersona={onOpenPersona} />
          )}
        </div>
      </div>
    </main>
  );
}

// -- Voice input: deliberate model provisioning + compatibility + microphone test (§37) --------
const voiceError = (error: unknown) =>
  error instanceof Error ? error.message : typeof error === "string" ? error : "Voice Input could not complete that action.";

const formatBytes = (bytes: number) => {
  if (!bytes) return "0 MiB";
  return `${Math.round(bytes / 1024 / 1024)} MiB`;
};

function VoiceInputSection() {
  const [status, setStatus] = useState<DictationStatus | null>(null);
  const [progress, setProgress] = useState<DictationDownloadProgress | null>(null);
  const [phase, setPhase] = useState<"idle" | "downloading" | "verifying" | "testing" | "transcribing">("idle");
  const [error, setError] = useState<string | null>(null);
  const [testTranscript, setTestTranscript] = useState("");
  const desktop = isTauri();

  const publish = (next: DictationStatus) => {
    setStatus(next);
    window.dispatchEvent(new CustomEvent("coworker:voice-input-changed", { detail: next }));
  };

  useEffect(() => {
    if (!desktop) return;
    let active = true;
    let unlisten = () => {};
    void listenDictationDownloadProgress((next) => {
      if (active) setProgress(next);
    }).then((stop) => {
      unlisten = stop;
    });
    void getDictationStatus().then(async (initial) => {
      if (!active || !initial) return;
      publish(initial);
      // One-time migration for models installed by the first STT cut, before verification markers.
      if (initial.model_installed && !initial.model_verified) {
        setPhase("verifying");
        try {
          const verified = await verifyDictationModel();
          if (active) publish(verified);
        } catch (verifyError) {
          if (active) setError(voiceError(verifyError));
        } finally {
          if (active) setPhase("idle");
        }
      }
    });
    return () => {
      active = false;
      unlisten();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desktop]);

  const download = async () => {
    setError(null);
    setProgress({ downloaded_bytes: 0, total_bytes: status?.model_bytes || 0 });
    setPhase("downloading");
    try {
      publish(await downloadDictationModel());
    } catch (downloadError) {
      setError(voiceError(downloadError));
      const latest = await getDictationStatus();
      if (latest) publish(latest);
    } finally {
      setPhase("idle");
    }
  };

  const cancelDownload = async () => {
    await cancelDictationModelDownload().catch(() => undefined);
  };

  const repair = async () => {
    setError(null);
    try {
      publish(await deleteDictationModel());
      await download();
    } catch (repairError) {
      setError(voiceError(repairError));
    }
  };

  const remove = async () => {
    if (!window.confirm("Delete the local Whisper model and disable Voice Input?")) return;
    setError(null);
    try {
      publish(await deleteDictationModel());
      setTestTranscript("");
      setProgress(null);
    } catch (deleteError) {
      setError(voiceError(deleteError));
    }
  };

  const toggleTest = async () => {
    if (!status?.supported || !status.model_verified) return;
    setError(null);
    try {
      if (status.recording) {
        setPhase("transcribing");
        const transcript = (await stopDictation()).trim();
        setTestTranscript(transcript);
        if (!transcript) throw new Error("No speech was detected. Try again and speak for a little longer.");
        publish(await markDictationTestPassed());
      } else {
        setTestTranscript("");
        setPhase("testing");
        publish(await startDictation());
      }
    } catch (testError) {
      setError(voiceError(testError));
      const latest = await getDictationStatus();
      if (latest) publish(latest);
    } finally {
      setPhase("idle");
    }
  };

  const downloading = phase === "downloading" || !!status?.download_in_progress;
  const progressTotal = progress?.total_bytes || status?.model_bytes || 1;
  const progressPercent = Math.min(100, Math.round(((progress?.downloaded_bytes || 0) / progressTotal) * 100));
  const ready = !!status?.supported && !!status?.model_verified && !!status?.test_passed;

  return (
    <section>
      <PanelHead
        title="Voice input"
        sub="Speak naturally in the composer. Recordings and transcripts stay on this device."
      />

      {!desktop ? (
        <div className={CARD + " p-4 text-[13px] text-muted"}>Voice Input setup is available in the MimiWork desktop app.</div>
      ) : (
        <div className="space-y-4">
          <div className="rounded-xl border border-okLine bg-okSoft px-4 py-3 text-[12.5px] text-ok">
            <span className="font-medium">Private by design.</span> Audio is held in memory only while you record and is transcribed locally.
          </div>

          <div className={CARD}>
            <div className="p-4 flex items-start gap-3">
              <Icon name="code" size={18} className="text-accent mt-0.5" />
              <div className="min-w-0 flex-1">
                <div className="text-[13.5px] font-medium">This device</div>
                <div className="text-[12px] text-muted mt-1">{status?.device_summary || "Checking compatibility…"}</div>
                {status?.compatibility_reason && <div className="text-[12px] text-danger mt-1.5">{status.compatibility_reason}</div>}
              </div>
              {status && (
                <span className={"text-[11.5px] px-2 py-1 rounded-full " + (status.supported ? "bg-okSoft text-ok" : "bg-dangerSoft text-danger")}>
                  {status.supported ? "● Compatible" : "Unsupported"}
                </span>
              )}
            </div>
            <div className="border-t border-line bg-paper/50 px-4 py-3 grid grid-cols-2 gap-3 text-[12px] text-muted">
              <div><span className="block text-ink font-medium">Mac</span>macOS 12+ · Apple Silicon M1+</div>
              <div><span className="block text-ink font-medium">Windows</span>Windows 10 22H2/11 · x64</div>
              <div><span className="block text-ink font-medium">Memory</span>8 GB recommended</div>
              <div><span className="block text-ink font-medium">Processor</span>4 CPU cores recommended</div>
            </div>
          </div>

          <div className={CARD}>
            <div className="p-4 flex items-center gap-3">
              <div className="w-9 h-9 rounded-lg bg-accentSoft text-accent grid place-items-center font-semibold">W</div>
              <div className="min-w-0 flex-1">
                <div className="text-[13.5px] font-medium">Whisper Base · English</div>
                <div className="text-[12px] text-muted mt-0.5">
                  {status?.model_verified ? `Installed and verified · ${formatBytes(status.model_bytes)}` : `Local voice model · ${formatBytes(status?.model_bytes || 147_964_211)}`}
                </div>
              </div>
              {status?.model_verified ? (
                <>
                  <span className="text-[11.5px] px-2 py-1 rounded-full bg-okSoft text-ok">Verified</span>
                  <button className={BTN_BORDERED} onClick={() => void repair()}>Repair</button>
                  <button className="text-[12px] text-danger px-2 py-2" onClick={() => void remove()}>Delete</button>
                </>
              ) : downloading ? (
                <button className={BTN_BORDERED} onClick={() => void cancelDownload()}>Cancel</button>
              ) : phase === "verifying" ? (
                <span className="text-[12px] text-muted">Verifying…</span>
              ) : (
                <button className={BTN_ACCENT} disabled={!status?.supported} onClick={() => void download()}>Download model</button>
              )}
            </div>
            {downloading && (
              <div className="border-t border-line px-4 py-3">
                <div className="h-1.5 rounded-full bg-line overflow-hidden"><div className="h-full bg-accent transition-all" style={{ width: `${progressPercent}%` }} /></div>
                <div className="mt-1.5 text-[11.5px] text-muted flex"><span>{formatBytes(progress?.downloaded_bytes || 0)} of {formatBytes(progressTotal)}</span><span className="ml-auto">{progressPercent}%</span></div>
              </div>
            )}
          </div>

          <div className={CARD}>
            <div className="p-4 flex items-center gap-3">
              <Icon name="mic" size={18} className={ready ? "text-ok" : "text-muted"} />
              <div className="min-w-0 flex-1">
                <div className="text-[13.5px] font-medium">Microphone test</div>
                <div className="text-[12px] text-muted mt-0.5">
                  {ready ? "Your microphone and local transcription engine are working." : "Record a short phrase to enable the composer microphone."}
                </div>
              </div>
              {ready && <span className="text-[11.5px] px-2 py-1 rounded-full bg-okSoft text-ok">● Ready</span>}
              <button className={BTN_BORDERED} disabled={!status?.supported || !status?.model_verified || phase === "transcribing"} onClick={() => void toggleTest()}>
                {status?.recording ? "Stop and check" : phase === "transcribing" ? "Transcribing…" : ready ? "Test again" : "Test microphone"}
              </button>
            </div>
            {status?.recording && <div className="border-t border-line px-4 py-3 text-[12px] text-accent" role="status">● Listening… speak a short phrase, then stop.</div>}
            {testTranscript && <div className="border-t border-line bg-paper/50 px-4 py-3 text-[13px]">“{testTranscript}”</div>}
          </div>

          {error && <div role="alert" className="rounded-lg border border-danger/30 bg-dangerSoft px-3 py-2.5 text-[12px] text-danger">{error}</div>}
        </div>
      )}
    </section>
  );
}

// -- Personas: installed/enabled/delete management, the dir/Git importer, and the
// entry point to the Persona Gallery (a screen-sized modal — installs finish back
// here, disabled pending consent; a gallery install re-mounts the list in place).
function PersonasSection({ onOpenPersona }: { onOpenPersona?: (id: string) => void }) {

  return (
    <section>
      <PanelHead
        title="Personas"
        sub="Which coworkers are enabled and shown in the picker, plus installing new persona bundles."
      />
      <PersonasTab onOpenPersona={onOpenPersona} />
    </section>
  );
}

// -- Appearance + app behaviour ------------------------------------------------
function AppearanceSection() {
  const tr = useT();
  const [lang, setLangState] = useState(getLang());
  const [theme, setTheme] = useThemePref();
  const [petStyle, setPetStyle] = useCompanionStyle();
  const [autostart, setAuto] = useState(false);
  const [keepAwake, setKeep] = useState(false);
  const [companion, setCompanion] = useState(true);
  const desktop = isTauri();

  useEffect(() => {
    if (isTauri()) {
      getAutostart().then((v) => setAuto(!!v));
      getKeepAwake().then((v) => setKeep(!!v));
      getCompanionEnabled().then((v) => setCompanion(v !== false));
    }
  }, []);

  const toggleAuto = async (v: boolean) => setAuto(!!(await setAutostart(v)));
  const toggleKeep = async (v: boolean) => setKeep(!!(await setKeepAwake(v)));
  const runSetupAgain = async () => {
    await setOnboarded(false);
    window.dispatchEvent(new CustomEvent("coworker:open-onboarding"));
  };

  return (
    <section>
      <PanelHead title="General" sub="How MimiWork looks and behaves on this machine." />

      <div className={CARD + " p-4 mb-4"}>
        <div className={FIELD_LABEL}>Theme</div>
        <div className="seg mt-2.5" role="radiogroup" aria-label="Appearance">
          {(["light", "dark", "auto"] as const).map((p) => (
            <button key={p} className={p === theme ? "active" : ""} onClick={() => setTheme(p)}>
              {p === "light" ? "Light" : p === "dark" ? "Dark" : "Auto"}
            </button>
          ))}
        </div>
        <div className={FIELD_HELP}>Auto follows your Mac&rsquo;s appearance.</div>
      </div>

      <LookCard />

      <AlertsCard />

      <SidebarCard />

      <div className={CARD + " p-4 mb-4"} data-testid="companion-style-card">
        <div className={FIELD_LABEL}>{tr("Mimi style")}</div>
        <p className={FIELD_HELP}>{tr("Choose the look of your floating desktop companion.")}</p>
        <div
          className="grid gap-3 mt-3"
          style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 172px), 1fr))" }}
          role="radiogroup"
          aria-label={tr("Mimi style")}
        >
          {([
            { id: "classic", name: "Classic Mimi", image: classicMimiPreview },
            { id: "teal", name: "Teal Mimi", image: tealMimiPreview },
            { id: "3d", name: "3D Mimi", image: mimi3DPreview },
          ] as const).map((pet) => (
            <label key={pet.id} className={`flex min-w-0 items-center gap-2 rounded-lg border p-3 cursor-pointer ${petStyle === pet.id ? "border-accent bg-paper" : "border-line"}`}>
              <input type="radio" name="companion-style" value={pet.id} checked={petStyle === pet.id} onChange={() => setPetStyle(pet.id)} />
              <img src={pet.image} alt="" className="w-14 h-14 object-contain shrink-0" />
              <span className="min-w-0 break-words text-[13px] text-ink">{tr(pet.name)}</span>
            </label>
          ))}
        </div>
      </div>

      <ContextBarCard />

      <FilesCard />

      <TrustedWorkspacesCard />

      {desktop && (
        <div className={CARD + " p-4"}>
          <div className={FIELD_LABEL + " mb-2.5"}>Always-on</div>
          <label className="flex items-start gap-3 py-2">
            <input type="checkbox" className="mt-0.5" checked={autostart} onChange={(e) => toggleAuto(e.target.checked)} />
            <span>
              <span className="block text-[13px] text-ink">Open at login</span>
              <span className="block text-[12px] text-muted">Launch MimiWork automatically when you sign in.</span>
            </span>
          </label>
          <label className="flex items-start gap-3 py-2">
            <input type="checkbox" className="mt-0.5" checked={keepAwake} onChange={(e) => toggleKeep(e.target.checked)} />
            <span>
              <span className="block text-[13px] text-ink">Keep this system awake</span>
              <span className="block text-[12px] text-muted">Prevent idle sleep so scheduled tasks fire on time.</span>
            </span>
          </label>
          <label className="flex items-start gap-3 py-2">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={companion}
              data-testid="companion-toggle"
              onChange={async (e) => {
                setCompanion(e.target.checked);
                await setCompanionEnabled(e.target.checked);
              }}
            />
            <span>
              <span className="block text-[13px] text-ink">Floating Mimi</span>
              <span className="block text-[12px] text-muted">
                {tr("Show Mimi when the app is minimized, with a signal when work finishes or needs your attention.")}
              </span>
            </span>
          </label>
        </div>
      )}

      {/* One card for the app-lifecycle actions (UX-021): the onboarding replay (§24 —
          every build, the browser dev shell runs the same first-run flow) and, on
          desktop, the manual update check (launch also checks automatically). */}
      <AliveCard card={CARD} label={FIELD_LABEL} help={FIELD_HELP} />
      <CreditsCard card={CARD} label={FIELD_LABEL} />

      <div className={CARD + " p-4 mt-4"} data-testid="language-card">
        <div className={FIELD_LABEL + " mb-2"}>{tr("Language")}</div>
        <div className="flex flex-wrap gap-2">
          {LANGS.map((l) => (
            <button
              key={l.value}
              className={
                BTN_BORDERED +
                (lang === l.value ? " border-accent text-accent" : "")
              }
              aria-pressed={lang === l.value}
              data-testid={`lang-${l.value}`}
              onClick={() => {
                setLang(l.value);
                setLangState(l.value);
                void apiSetLanguage(l.value).catch(() => undefined);
              }}
            >
              {l.label}
            </button>
          ))}
        </div>
        <div className={FIELD_HELP}>
          {tr("The app's own labels and menus. Mimi replies in whatever language you write.")}
        </div>
      </div>

      <div className={CARD + " p-4 mt-4"}>
        <div className={FIELD_LABEL + " mb-2"}>{tr("Setup & updates")}</div>
        <div className="flex items-center gap-2">
          <button className={BTN_BORDERED} onClick={runSetupAgain}>
            {tr("Run setup again")}
          </button>
          <button
            className={BTN_BORDERED}
            data-testid="show-tour"
            onClick={() => window.dispatchEvent(new CustomEvent("coworker:open-tour"))}
          >
            {tr("Show the tour")}
          </button>
          {desktop && <UpdateInline />}
          {desktop && <DiagnosticLog />}
        </div>
        <div className={FIELD_HELP}>{tr("Replay the first-run setup, or the five-step tour of the interface.")}</div>
      </div>
    </section>
  );
}

const SIZE_LABELS: Record<TextSize, string> = { small: "Small", default: "Default", large: "Large", larger: "Larger", largest: "Largest" };
const FONT_LABELS: Record<(typeof FONTS)[number], string> = { default: "Default", rounded: "Rounded", serif: "Serif" };
const BG_LABELS: Record<(typeof BACKGROUNDS)[number], string> = { plain: "Plain", warm: "Warm", cool: "Cool", mint: "Mint" };
// The light-theme tints from styles.css, shown as swatches so the choice reads before it is made.
const BG_SWATCH: Record<(typeof BACKGROUNDS)[number], string> = { plain: "#fafafa", warm: "#f6f2ea", cool: "#f1f4f8", mint: "#edf6f4" };

function LookCard() {
  const tr = useT();
  const look = useLook();
  return (
    <div className={CARD + " p-4 mb-4"} data-testid="look-card">
      {/* A browser tab already has its own zoom (Cmd-plus); this drives the desktop webview's. */}
      {isTauri() && (
        <>
          <div className={FIELD_LABEL + " mb-2.5"}>{tr("Text size")}</div>
          <div className="seg mb-2" role="radiogroup" aria-label={tr("Text size")}>
            {(Object.keys(SIZE_LABELS) as TextSize[]).map((v) => (
              <button key={v} role="radio" aria-checked={look.size === v} className={look.size === v ? "active" : ""} onClick={() => setLook("size", v)}>
                {tr(SIZE_LABELS[v])}
              </button>
            ))}
          </div>
          <div className={FIELD_HELP + " mb-4"} data-testid="text-size-keys">
            {tr(platformOS() === "macos"
              ? "From anywhere: ⌘ + makes it larger, ⌘ − smaller, ⌘ 0 puts it back."
              : "From anywhere: Ctrl + makes it larger, Ctrl − smaller, Ctrl 0 puts it back.")}
          </div>
        </>
      )}

      <div className={FIELD_LABEL}>{tr("Font")}</div>
      <div className="seg mt-2.5" role="radiogroup" aria-label={tr("Font")}>
        {FONTS.map((v) => (
          <button key={v} role="radio" aria-checked={look.font === v} className={look.font === v ? "active" : ""} data-font-preview={v} onClick={() => setLook("font", v)}>
            {tr(FONT_LABELS[v])}
          </button>
        ))}
      </div>

      <div className={FIELD_LABEL + " mt-4"}>{tr("Background")}</div>
      <div className="seg mt-2.5" role="radiogroup" aria-label={tr("Background")}>
        {BACKGROUNDS.map((v) => (
          <button key={v} role="radio" aria-checked={look.bg === v} className={look.bg === v ? "active" : ""} onClick={() => setLook("bg", v)}>
            <span className="inline-block w-3 h-3 rounded-full border border-lineStrong mr-1.5 align-[-1px]" style={{ background: BG_SWATCH[v] }} />
            {tr(BG_LABELS[v])}
          </button>
        ))}
      </div>
      <div className={FIELD_HELP}>{tr("Applies to this computer only. The tint is softer in dark mode.")}</div>
    </div>
  );
}

function AlertsCard() {
  const tr = useT();
  const [prefs, setPrefs] = useAlertPrefs();
  const row = (key: keyof AlertPrefs, title: string, help: string) => (
    <label className="flex items-start gap-3 py-2">
      <input type="checkbox" className="mt-0.5" checked={prefs[key]} data-testid={`alert-${key}`} onChange={(e) => setPrefs({ ...prefs, [key]: e.target.checked })} />
      <span>
        <span className="block text-[13px] text-ink">{tr(title)}</span>
        <span className="block text-[12px] text-muted">{tr(help)}</span>
      </span>
    </label>
  );
  return (
    <div className={CARD + " p-4 mb-4"} data-testid="alerts-card">
      <div className={FIELD_LABEL + " mb-1"}>{tr("Notifications and sounds")}</div>
      {row("notify", "Show notifications", "A system notification when MimiWork is in the background.")}
      {row("sound", "Play a sound", "A short chime, even when the window is in front.")}
      <div className="border-t border-line my-2" />
      {row("done", "When a task finishes", "Mimi has finished working and the result is ready.")}
      {row("attention", "When Mimi needs you", "An approval, a question or a folder request is waiting.")}
      <button
        className={BTN_BORDERED + " mt-2"}
        data-testid="alert-test"
        onClick={() => alertUser("done", "Mimi finished", "This is how a finished task will look and sound.", true)}
      >
        {tr("Try it")}
      </button>
    </div>
  );
}

function TrustedWorkspacesCard() {
  const tr = useT();
  const [workspaces, setWorkspaces] = useState<WorkspaceCommandTrust[] | null>(null);

  const refresh = () =>
    getTrustedWorkspaces()
      .then(setWorkspaces)
      .catch(() => setWorkspaces([]));

  useEffect(() => {
    refresh();
  }, []);

  const revoke = async (path: string) => {
    if (!window.confirm(`Revoke command trust for ${path}?`)) return;
    await setWorkspaceTrusted(path, false);
    refresh();
  };

  return (
    <div className={CARD + " p-4 mb-4"} data-testid="trusted-workspaces-card">
      <div className={FIELD_LABEL}>Trusted workspaces</div>
      <div className={FIELD_HELP}>
        Trusted projects can start the programs and run the commands you agreed to.
      </div>
      {workspaces === null ? (
        <div className="text-[12px] text-muted mt-3">Loading…</div>
      ) : workspaces.length === 0 ? (
        <div className="text-[12px] text-muted mt-3">No workspaces are trusted.</div>
      ) : (
        <div className="mt-3 divide-y divide-line">
          {workspaces.map((workspace) => (
            <div key={workspace.workspace} className="py-2.5 flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <div className="text-[12.5px] text-ink break-all">{workspace.workspace}</div>
                <div className="text-[11.5px] text-muted mt-0.5">
                  {[
                    `${tr("Commands")}: ${workspace.requested_commands.length}`,
                    `${tr("Programs")}: ${workspace.requested_programs.length}`,
                    !workspace.trusted && tr("Changed since you agreed, so it will ask again"),
                    !workspace.exists && tr("Folder unavailable"),
                  ].filter(Boolean).join(" · ")}
                </div>
              </div>
              <button
                className="text-[12px] text-danger px-2 py-1"
                onClick={() => void revoke(workspace.workspace)}
              >
                Revoke
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function UpdateInline() {
  const [state, setState] = useState<"idle" | "checking" | "none" | "found" | "installing" | "error">("idle");
  const [version, setVersion] = useState("");

  const check = async () => {
    setState("checking");
    try {
      const u = await checkForUpdate();
      if (u) {
        setVersion(u.version);
        setState("found");
      } else {
        setState("none");
      }
    } catch {
      setState("error");
    }
  };

  const install = async () => {
    setState("installing");
    try {
      await installUpdate(); // success restarts the app
    } catch {
      setState("error");
    }
  };

  return (
    <span className="inline-flex items-center gap-2.5">
      {state === "found" ? (
        <button className={BTN_BORDERED} onClick={install} data-testid="settings-update-install">
          Update to v{version} and restart
        </button>
      ) : (
        <button
          className={BTN_BORDERED}
          onClick={check}
          disabled={state === "checking" || state === "installing"}
          data-testid="settings-update-check"
        >
          {state === "checking" ? "Checking…" : "Check for updates"}
        </button>
      )}
      {(state === "none" || state === "error" || state === "installing") && (
        <span className="text-[12px] text-muted">
          {state === "none"
            ? "You're on the latest version."
            : state === "error"
              ? "Couldn't check right now — try again later."
              : "Downloading — MimiWork restarts by itself when it's ready."}
        </span>
      )}
    </span>
  );
}

// "Copy diagnostic log": the sidecar log tail goes to the clipboard so a user can paste it
// into WeChat/email when reporting a problem — no upload, nothing leaves the machine unasked.
export function DiagnosticLog() {
  const tr = useT();
  const [state, setState] = useState<"idle" | "copied" | "error">("idle");
  const copy = async () => {
    try {
      const text = await readServerLog();
      const head = `MimiWork ${platformOS()} ${navigator.userAgent}\n`;
      await navigator.clipboard.writeText(head + (text || "(log is empty)"));
      setState("copied");
    } catch {
      setState("error");
    }
  };
  return (
    <span className="inline-flex items-center gap-2.5">
      <button className={BTN_BORDERED} onClick={copy} data-testid="settings-copy-log">
        {tr("Copy diagnostic log")}
      </button>
      <button className={BTN_BORDERED} onClick={() => void revealServerLog()} data-testid="settings-show-log">
        {tr("Show log file")}
      </button>
      {state !== "idle" && (
        <span className="text-[12px] text-muted">
          {state === "copied" ? tr("Copied — paste it into your message to us.") : tr("Couldn't read the log.")}
        </span>
      )}
    </span>
  );
}

// Telemetry/Privacy card removed for this release (owner ask 2026-07-22); the
// setCloudTelemetry API stays for a future opt-out surface.

// -- Sidebar density -------------------------------------------------------------
// -- Paper search (spec 2026-11-07) -----------------------------------------------
// The OpenAlex key raises the free daily limit that a whole campus network otherwise
// shares. The sidecar never sends it back, so the field is always empty.
export function PaperSearchCard() {
  const t = useT();
  const [hasKey, setHasKey] = useState<boolean | null>(null);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    // No reply is not "no key": the card waits hidden rather than tell someone with a
    // saved key that they have none.
    getScholarly()
      .then((r) => setHasKey(!!r.has_key))
      .catch(() => {});
  }, []);

  const save = async (value: string) => {
    setBusy(true);
    setFailed(false);
    try {
      const r = await setScholarly(value);
      setHasKey(!!r.has_key);
      setKey("");
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  if (hasKey === null) return null;
  return (
    <div className={CARD + " p-4 mb-4"} data-testid="paper-search-card">
      <div className={FIELD_LABEL}>{t("Paper search")}</div>
      <div className={FIELD_HELP}>
        {hasKey
          ? t("Using your OpenAlex key.")
          : t("No key: a small free daily limit shared with your network. Paper searches and reference checks both use it.")}
      </div>
      <div className="mt-3 flex items-center gap-2">
        <input
          type="password"
          autoComplete="off"
          aria-label={t("OpenAlex key")}
          placeholder={t("OpenAlex key")}
          value={key}
          className="flex-1 px-2 py-1.5 rounded-lg border border-line bg-paper text-[13px] text-ink outline-none focus:border-accent"
          onChange={(e) => setKey(e.target.value)}
        />
        <button className="btn sm" disabled={busy || !key.trim()} onClick={() => void save(key.trim())}>
          {t("Save")}
        </button>
        {hasKey && (
          <button className="btn sm" disabled={busy} onClick={() => void save("")}>
            {t("Remove")}
          </button>
        )}
      </div>
      <div className={FIELD_HELP}>
        <button className="text-accent hover:underline" onClick={() => openExternal("https://openalex.org/settings/api")}>
          {t("Create a free key")}
        </button>{" "}
        · {t("The key is stored only on this computer.")}
      </div>
      {failed && <div className="rail-error">{t("Couldn't save the key. Try again.")}<ReportProblem error={"Couldn't save the OpenAlex key."} context="paper search" /></div>}
    </div>
  );
}

// -- Keys for a person's own scripts (owner ask, 2026-11-12) ---------------------
// A script Mimi runs for someone often needs a key of theirs. The app is started from the
// Dock, so nothing set in a Terminal reaches it, and a key typed into the chat goes to the
// model. Saved here it reaches Mimi's commands by name; only the names come back.
// Offered as you type, never required: the name is whatever the person's script reads.
const SCRIPT_KEY_NAMES = [
  "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY",
  "TAVILY_API_KEY", "HF_TOKEN", "GITHUB_TOKEN", "ELEVENLABS_API_KEY", "REPLICATE_API_TOKEN",
];

export function ScriptKeysCard() {
  const t = useT();
  const [names, setNames] = useState<string[] | null>(null);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    // No reply is not "no keys": the card waits hidden rather than show an empty list.
    getScriptKeys()
      .then((r) => setNames(r.names ?? []))
      .catch(() => {});
  }, []);

  const apply = async (call: () => Promise<{ ok?: boolean; error?: string; names: string[] }>, saved: boolean) => {
    setBusy(true);
    setError("");
    try {
      const r = await call();
      setNames(r.names ?? []);
      if (r.ok === false) setError(r.error || t("Couldn't save the key. Try again."));
      else if (saved) {
        setName("");
        setValue("");
      }
    } catch {
      setError(t("Couldn't save the key. Try again."));
    } finally {
      setBusy(false);
    }
  };

  // The lines of a .env file pasted into either box are saved as they are, each under its
  // own name. One key on its own, even one with "=" in it, is left for the box.
  const pasteEnv = (event: ClipboardEvent<HTMLInputElement>) => {
    const text = event.clipboardData.getData("text");
    const lines = text.split(/\r?\n/).filter((line) => line.trim() && !line.trim().startsWith("#"));
    if (!lines.length || !lines.every((line) => /^\s*(export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=\s*\S/.test(line))) return;
    event.preventDefault();
    void apply(() => setScriptKeysFromEnv(text), true);
  };

  if (names === null) return null;
  const field = "px-2 py-1.5 rounded-lg border border-line bg-paper text-[13px] text-ink outline-none focus:border-accent";
  return (
    <div className={CARD + " p-4 mb-4"} data-testid="script-keys-card">
      <div className={FIELD_LABEL}>{t("Keys for your own scripts")}</div>
      <div className={FIELD_HELP}>
        {t("When a script you ask Mimi to run needs a key of yours, save it here under the name the script expects. Mimi's commands can then use it. Mimi is told the name, never the key.")}
      </div>
      {names.length > 0 && (
        <ul className="mt-3 divide-y divide-line rounded-lg border border-line">
          {names.map((n) => (
            <li key={n} className="flex items-center gap-2 px-3 py-1.5">
              <span className="flex-1 font-mono text-[12.5px] text-ink truncate">{n}</span>
              <button
                className="btn sm"
                disabled={busy}
                aria-label={`${t("Remove")} ${n}`}
                onClick={() => void apply(() => removeScriptKey(n), false)}
              >
                {t("Remove")}
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <input
          autoComplete="off"
          spellCheck={false}
          aria-label={t("Name")}
          placeholder={t("Name your script reads")}
          list="script-key-names"
          value={name}
          className={field + " w-[220px] font-mono"}
          onChange={(e) => setName(e.target.value.toUpperCase().replace(/\s+/g, "_"))}
          onPaste={pasteEnv}
        />
        <datalist id="script-key-names">
          {SCRIPT_KEY_NAMES.filter((n) => !names.includes(n)).map((n) => (
            <option key={n} value={n} />
          ))}
        </datalist>
        <input
          type="password"
          autoComplete="off"
          aria-label={t("Key")}
          placeholder={t("Key")}
          value={value}
          className={field + " flex-1 min-w-[160px]"}
          onChange={(e) => setValue(e.target.value)}
          onPaste={pasteEnv}
        />
        <button
          className="btn sm"
          disabled={busy || !name.trim() || !value.trim()}
          onClick={() => void apply(() => setScriptKey(name.trim(), value.trim()), true)}
        >
          {t("Save")}
        </button>
      </div>
      <div className={FIELD_HELP}>
        {t("Any key works here: OpenAI, Anthropic, Gemini, Tavily or any other. Paste the lines of a .env file into either box and every NAME=value line is saved. You can also paste a key in a chat and ask Mimi to keep it.")}
      </div>
      <div className={FIELD_HELP}>
        {t("Stored only on this computer. Any script Mimi runs can read these keys, so save only keys meant for scripts.")}
      </div>
      {error && <div className="rail-error">{error}</div>}
    </div>
  );
}

// -- Token savings (PDF attachments; owner ask, 2026-07-17) ---------------------
// Attachments replay with EVERY turn, so a big PDF quietly multiplies token spend.
// This card is the attachment dial: attach thresholds + the fallback for models
// without native PDF support. (Long-history spend is handled by auto-compaction —
// the CompactionCard below, OPE-27.)
function TokenSavingsCard() {
  const [pdf, setPdf] = useState<PdfSettings | null>(null);

  useEffect(() => {
    getSettings()
      .then((s) =>
        setPdf({
          pdf_fallback: s.pdf_fallback || "text",
          pdf_max_pages: s.pdf_max_pages || 20,
          pdf_max_mb: s.pdf_max_mb || 10,
        }),
      )
      .catch(() => setPdf({ pdf_fallback: "text", pdf_max_pages: 20, pdf_max_mb: 10 }));
  }, []);

  const save = async (patch: Partial<PdfSettings>) => {
    setPdf((p) => (p ? { ...p, ...patch } : p));
    await setPdfSettings(patch);
  };

  if (!pdf) return null;
  return (
    <div className={CARD + " p-4 mb-4"} data-testid="token-savings-card">
      <div className={FIELD_LABEL}>Token savings</div>
      <div className={FIELD_HELP}>
        PDF attachments travel with every turn of a conversation, so large documents multiply
        what you spend on tokens.
      </div>

      <div className="mt-3 text-[13px] text-ink">PDFs on models without native PDF support</div>
      <div className="seg mt-2" role="radiogroup" aria-label="PDF fallback" data-testid="pdf-fallback">
        <button
          className={pdf.pdf_fallback === "text" ? "active" : ""}
          onClick={() => save({ pdf_fallback: "text" })}
        >
          Extract text
        </button>
        <button
          className={pdf.pdf_fallback === "images" ? "active" : ""}
          onClick={() => save({ pdf_fallback: "images" })}
        >
          Send page images
        </button>
      </div>
      <div className={FIELD_HELP}>
        Claude, GPT and Gemini read PDFs natively — this only applies to models that
        don&rsquo;t (GLM, Kimi, DeepSeek, local models…). Text extraction is cheapest; page
        images cost more tokens and need a vision-capable model.
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-5">
        <label className="flex items-center gap-2.5">
          <span className="text-[13px] text-ink">Max pages</span>
          <input
            type="number"
            min={1}
            max={100}
            value={pdf.pdf_max_pages}
            data-testid="pdf-max-pages"
            className="w-16 px-2 py-1.5 rounded-lg border border-line bg-paper text-[13px] text-ink outline-none focus:border-accent"
            onChange={(e) => save({ pdf_max_pages: Math.max(1, Math.min(Number(e.target.value) || 20, 100)) })}
          />
        </label>
        <label className="flex items-center gap-2.5">
          <span className="text-[13px] text-ink">Max size</span>
          <input
            type="number"
            min={1}
            max={10}
            value={pdf.pdf_max_mb}
            data-testid="pdf-max-mb"
            className="w-16 px-2 py-1.5 rounded-lg border border-line bg-paper text-[13px] text-ink outline-none focus:border-accent"
            onChange={(e) => save({ pdf_max_mb: Math.max(1, Math.min(Number(e.target.value) || 10, 10)) })}
          />
          <span className="text-[12.5px] text-muted">MB</span>
        </label>
      </div>
      <div className={FIELD_HELP}>
        PDFs over these limits are not attached — you&rsquo;ll see a notice in the composer
        instead.
      </div>
    </div>
  );
}

// -- Context compaction (OPE-27) ------------------------------------------------
// Long sessions are summarized automatically when they approach the model's context
// limit, so work continues instead of hitting a raw provider error. Two spec'd
// overrides (trigger % + token cap) and the summarizer-model pin — nothing more.
function CompactionCard() {
  const [cfg, setCfg] = useState<CompactionSettings | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [labels, setLabels] = useState<Record<string, string>>({});

  useEffect(() => {
    getSettings()
      .then((s) => {
        setCfg({
          compaction_threshold_pct: s.compaction_threshold_pct ?? 0.8,
          compaction_cap_tokens: s.compaction_cap_tokens ?? 250_000,
          compaction_model: s.compaction_model ?? "",
        });
        setModels(s.models || []);
        setLabels(s.model_labels || {});
      })
      .catch(() =>
        setCfg({
          compaction_threshold_pct: 0.8,
          compaction_cap_tokens: 250_000,
          compaction_model: "",
        }),
      );
  }, []);

  const save = async (patch: Partial<CompactionSettings>) => {
    setCfg((p) => (p ? { ...p, ...patch } : p));
    await setCompactionSettings(patch);
  };

  if (!cfg) return null;
  const modelLabel = (id: string) => labels[id]?.split(" · ")[0] || id;
  return (
    <div className={CARD + " p-4 mb-4"} data-testid="compaction-card">
      <div className={FIELD_LABEL}>Context compaction</div>
      <div className={FIELD_HELP}>
        Long sessions are compacted automatically: older turns are summarized so the
        coworker keeps working instead of running out of context. Your visible transcript
        is never changed — a small marker shows where compaction happened.
      </div>

      <div className="mt-3 flex items-center gap-5 flex-wrap">
        <label className="flex items-center gap-2.5">
          <span className="text-[13px] text-ink">Compact at</span>
          <input
            type="number"
            min={10}
            max={95}
            value={Math.round(cfg.compaction_threshold_pct * 100)}
            data-testid="compaction-threshold"
            className="w-16 px-2 py-1.5 rounded-lg border border-line bg-paper text-[13px] text-ink outline-none focus:border-accent"
            onChange={(e) =>
              save({
                compaction_threshold_pct:
                  Math.max(10, Math.min(Number(e.target.value) || 80, 95)) / 100,
              })
            }
          />
          <span className="text-[12.5px] text-muted">% of the context window</span>
        </label>
        <label className="flex items-center gap-2.5">
          <span className="text-[13px] text-ink">or at</span>
          <input
            type="number"
            min={10_000}
            max={2_000_000}
            step={10_000}
            value={cfg.compaction_cap_tokens}
            data-testid="compaction-cap"
            className="w-28 px-2 py-1.5 rounded-lg border border-line bg-paper text-[13px] text-ink outline-none focus:border-accent"
            onChange={(e) =>
              save({
                compaction_cap_tokens: Math.max(
                  10_000,
                  Math.min(Number(e.target.value) || 250_000, 2_000_000),
                ),
              })
            }
          />
          <span className="text-[12.5px] text-muted">tokens, whichever is smaller</span>
        </label>
      </div>
      <div className={FIELD_HELP}>
        The cap makes very-large-context models compact early — quality and speed degrade
        well before their nominal limit.
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2.5">
        <span className="text-[13px] text-ink">Summarizer model</span>
        <select
          value={cfg.compaction_model}
          data-testid="compaction-model"
          className="px-2 py-1.5 rounded-lg border border-line bg-paper text-[13px] text-ink outline-none focus:border-accent"
          onChange={(e) => save({ compaction_model: e.target.value })}
        >
          <option value="">Session&rsquo;s own model (default)</option>
          {models.map((m) => (
            <option key={m} value={m}>
              {modelLabel(m)}
            </option>
          ))}
        </select>
      </div>
      <div className={FIELD_HELP}>
        The summary is written by this model. The default follows whatever model the
        session is using.
      </div>
    </div>
  );
}

// -- Composer: context-window bar (owner ask 2026-07-30) ------------------------
// The chip's bar is context-window occupancy; the session total (unbounded) lives in
// the popover. Some people would rather not watch a meter at all, hence the toggle.
function ContextBarCard() {
  const [shown, setShown] = useState<boolean | null>(null);

  useEffect(() => {
    getSettings()
      .then((s) => setShown(s.context_bar === true))
      .catch(() => setShown(false));
  }, []);

  const save = async (next: boolean) => {
    setShown(next);
    await setContextBar(next);
  };

  if (shown === null) return null;
  return (
    <div className={CARD + " p-4 mb-4"} data-testid="context-bar-card">
      <div className={FIELD_LABEL}>Composer</div>
      <label className="flex items-start gap-3 py-2">
        <input
          type="checkbox"
          className="mt-0.5"
          data-testid="context-bar-toggle"
          checked={shown}
          onChange={(e) => save(e.target.checked)}
        />
        <span>
          <span className="block text-[13px] text-ink">Show the context window bar</span>
          <span className="block text-[12px] text-muted">
            A small meter showing how full the model&rsquo;s context window is. Turn it off
            to show this session&rsquo;s token total instead; either way the full breakdown
            is one click away.
          </span>
        </span>
      </label>
    </div>
  );
}

function SidebarCard() {
  const [peek, setPeek] = useState<number | null>(null);

  useEffect(() => {
    getSettings()
      .then((s) => setPeek(s.sessions_peek || 5))
      .catch(() => setPeek(5));
  }, []);

  const save = async (n: number) => {
    const clamped = Math.max(1, Math.min(n || 5, 50));
    setPeek(clamped);
    await setSessionsPeek(clamped);
  };

  if (peek === null) return null;
  return (
    <div className={CARD + " p-4 mb-4"}>
      <div className={FIELD_LABEL}>Sidebar</div>
      <label className="flex items-center gap-3 mt-2.5">
        <span className="text-[13px] text-ink">Conversations shown per assistant</span>
        <input
          type="number"
          min={1}
          max={50}
          value={peek}
          className="w-16 px-2 py-1.5 rounded-lg border border-line bg-paper text-[13px] text-ink outline-none focus:border-accent"
          onChange={(e) => save(Number(e.target.value))}
        />
      </label>
      <div className={FIELD_HELP}>
        Longer lists collapse behind &ldquo;Show more&rdquo;. Applies per assistant and per project.
      </div>
    </div>
  );
}

// -- Files (scratch location) — one card inside General (UX-021: a single option
// doesn't earn its own tab) -----------------------------------------------------
function FilesCard() {
  const [settings, setSettings] = useState<ModelSettings | null>(null);
  const [scratchDraft, setScratchDraft] = useState("");
  const [scratchMsg, setScratchMsg] = useState<string | null>(null);
  const [folderMsg, setFolderMsg] = useState<string | null>(null);
  const desktop = isTauri();

  const refresh = () =>
    getSettings()
      .then((s) => {
        setSettings(s);
        setScratchDraft((d) => d || s.scratch_base || "");
      })
      .catch(() => setSettings(null));
  useEffect(() => {
    refresh();
  }, []);

  const saveScratch = async () => {
    setScratchMsg(null);
    const res = await setScratchBase(scratchDraft.trim());
    if (res.ok) {
      setScratchMsg("Saved. New conversations will use this location.");
      refresh();
    } else {
      setScratchMsg(res.error || "Could not use that location.");
    }
  };
  const browseScratch = async () => {
    const picked = await pickFolder();
    if (picked) setScratchDraft(picked);
  };

  // The folder every NEW conversation starts with. Folder access is otherwise per
  // conversation, so before this the folder picked at setup reached exactly one of them
  // and every later one opened blind (owner report 2026-09-02).
  const saveDefaultFolder = async (path: string, writable: boolean) => {
    setFolderMsg(null);
    const res = await setDefaultFolder(path, writable);
    if (res.ok) {
      setFolderMsg(
        path ? "Saved. New conversations start with this folder." : "Cleared.",
      );
      refresh();
    } else setFolderMsg(res.error || "Could not use that folder.");
  };
  const browseDefaultFolder = async () => {
    const picked = await pickFolder();
    if (picked) await saveDefaultFolder(picked, settings?.default_folder?.writable ?? true);
  };

  if (!settings) return null;

  return (
    <div className={CARD + " p-4 mb-4"}>
      <div className={FIELD_LABEL}>Files</div>
        <div className="flex items-center gap-2 mt-2.5">
          <input
            className={INPUT}
            type="text"
            placeholder="~/MimiWork"
            value={scratchDraft}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => setScratchDraft(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && saveScratch()}
          />
          {desktop && (
            <button className={BTN_BORDERED} onClick={browseScratch} title="Pick a folder">
              Browse
            </button>
          )}
          <button className={BTN_ACCENT} onClick={saveScratch} disabled={!scratchDraft.trim()}>
            Save
          </button>
        </div>
      <div className={FIELD_HELP}>
        Each conversation gets its own folder under this location. Existing conversations keep their current
        folder; you can grant access to more folders inside any conversation.
      </div>
      {scratchMsg && <div className="text-[12.5px] text-muted mt-2.5">{scratchMsg}</div>}

      <div className={FIELD_LABEL + " mt-5"}>Your folder</div>
      <div className="flex items-center gap-2 mt-2.5" data-testid="default-folder-row">
        <div
          className="flex-1 text-[13px] truncate"
          title={settings.default_folder?.path || ""}
          data-testid="default-folder-path"
        >
          {settings.default_folder?.path || (
            <span className="text-muted">No folder yet — new conversations start empty.</span>
          )}
        </div>
        {desktop && (
          <button className={BTN_BORDERED} onClick={browseDefaultFolder}>
            {settings.default_folder ? "Change" : "Choose"}
          </button>
        )}
        {settings.default_folder && (
          <button
            className={BTN_BORDERED}
            data-testid="default-folder-clear"
            onClick={() => void saveDefaultFolder("", true)}
          >
            Clear
          </button>
        )}
      </div>
      <div className={FIELD_HELP}>
        Mimi starts every new conversation in this folder and saves her work there — no
        temporary folder beside it. Conversations already open keep the folders they have.
      </div>
      {folderMsg && <div className="text-[12.5px] text-muted mt-2.5">{folderMsg}</div>}
    </div>
  );
}


/** Cowork's "Global instructions", by the same name: one file the coworker reads at the
 *  start of every conversation, whatever folder it's working in. It is a real AGENTS.md
 *  on disk, so Codex reads it too, and the path is shown so it can be edited elsewhere. */
function GlobalInstructionsSection() {
  const [text, setText] = useState("");
  const [saved, setSaved] = useState("");
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    getGlobalInstructions()
      .then((out) => {
        setText(out.instructions || "");
        setSaved(out.instructions || "");
        setPath(out.path || "");
      })
      .catch(() => setError("Could not read the instructions file."));
  }, []);

  const save = async () => {
    setBusy(true);
    const out = await setGlobalInstructions(text).catch(() => ({
      ok: false as const,
      error: "could not reach the server",
    }));
    setBusy(false);
    if (!out.ok) return setError(out.error || "Could not save.");
    setError(null);
    setSaved(text);
  };

  return (
    <section data-testid="global-instructions">
      <PanelHead
        title="Instructions"
        sub="Standing context for every conversation — how you like things done, what to avoid. A folder can add its own in AGENTS.md (or CLAUDE.md)."
      />
      <div className={CARD + " p-4"}>
        <textarea
          className="w-full min-h-[220px] px-3 py-2.5 rounded-lg border border-line bg-paper text-[13px] text-ink outline-none focus:border-accent leading-relaxed"
          placeholder={"e.g.\nWrite in British English.\nAsk before emailing anyone.\nKeep summaries under a page."}
          value={text}
          onChange={(e) => setText(e.target.value)}
          data-testid="global-instructions-text"
        />
        <div className="flex items-center gap-3 mt-3">
          <button
            className={BTN_ACCENT}
            onClick={() => void save()}
            disabled={busy || text === saved}
          >
            {busy ? "Saving…" : text === saved ? "Saved" : "Save"}
          </button>
          {path && (
            <span className="text-[11.5px] text-faint truncate" title={path}>
              {path}
            </span>
          )}
        </div>
        {error && <div className="text-[12px] text-danger mt-2">{error}<ReportProblem error={error} context="instructions" /></div>}
      </div>
    </section>
  );
}
