import { useCallback, useEffect, useRef, useState, type PointerEvent } from "react";
import { alertUser } from "./alerts";
import {
  qualitatiStatus,
  siteOfModel,
  type QualitatiStatus,
  compactSession,
  announceInboxUnlock,
  getArtifacts,
  getHealth,
  getSessionMessages,
  getSessions,
  announceAutomationsChanged,
  announceMemoryChanged,
  connectEvents,
  deleteMemory,
  updateMemory,
  getSettings,
  getPersonas,
  getInbox,
  getUnattended,
  PERSONAS_CHANGED,
  resolveInboxItem,
  revealArtifact,
  forkSession,
  addRoot,
  setDefaultFolder,
  setOnboarded,
  deleteSession,
  renameSession,
  runAutomation,
  setSessionFlags,
  setUnattended,
  Session,
  type InboxItem,
  ACCOUNT_CHANGED,
  type MessageSource,
  type PageRequest,
  type Persona,
  type RecentWorkspace,
  type SurfaceVisibility,
  type WorkspaceCommandTrust,
  createProject,
  getProjects,
  getRecentWorkspaces,
  moveSessionToProject,
  type Project,
} from "./api";
import type {
  ApprovalDecision,
  Attachment,
  Item,
  SessionInfo,
  SessionUsage,
  TodoItem,
  WsEvent,
} from "./types";
import { isProjectScoped } from "./personaScope";
import { baseName, folderName } from "./paths";
import { InlineNotice } from "./components/InlineNotice";
import { itemsFromMessages } from "./itemsFromMessages";
import { addTurnUsage, emptyUsage, usageFromMessages } from "./usage";
import { streamMode } from "./streamGate";
import { isGmailWrite } from "./components/ApprovalCard";
import { answersSoFar, InboxItemCard, isQuestionPage } from "./components/InboxItemCard";
import { saveAnswers } from "./components/QuestionPage";
import { isTauri, platformOS, startWindowDrag } from "./tauri";
import { Icon } from "./components/Icon";
import { nextPose } from "./mimiPose";
import { allowanceRequest, manualCreditsRequired } from "./mimiAllowance";
import { Sidebar } from "./components/Sidebar";
import { ThinkingBlock, Transcript } from "./components/Transcript";
import { Composer, type ComposerDraft } from "./components/Composer";
import { TaskStatus, progressFromEvent, type TaskProgress } from "./components/TaskStatus";
import { Markdown, OPEN_AGENT_SYSTEM_EVENT, OPEN_APP_EVENT } from "./components/Markdown";
import { ConnectModel } from "./components/ConnectModel";
import { SearchModal } from "./components/SearchModal";
import { SessionIntro } from "./components/SessionIntro";
import { FolderGate } from "./components/FolderGate";
import { Onboarding } from "./components/Onboarding";
import { ShortcutsSheet } from "./components/ShortcutsSheet";
import { Tour } from "./components/Tour";
import { setLang, tr, type Lang } from "./i18n";
import { emptyTimeSaved, type TimeSaved } from "./timesaved";
import { UpdateBanner } from "./components/UpdateBanner";
import { ScheduledView } from "./components/ScheduledView";
import { AppsView } from "./components/AppsView";
import { AgentsView } from "./components/agents/AgentsView";
import { RightRail } from "./components/RightRail";
import { SharingBar } from "./components/SessionControls";
import { useComputerAccess } from "./useComputerAccess";
import { IntegrationsView } from "./components/IntegrationsView";
import { SettingsView } from "./components/SettingsView";
import { PersonaView } from "./components/PersonaView";
import { ProjectView } from "./components/ProjectView";
import { AuditView } from "./components/AuditView";
import { WorkspaceView } from "./components/WorkspaceView";
import { InboxView } from "./components/InboxView";
import { MailView } from "./components/mail/MailView";
import { DirectoryRequestCard } from "./components/DirectoryRequestCard";
import { PlanCard } from "./components/PlanCard";
import { WorkspaceTrustPrompt } from "./components/WorkspaceTrustPrompt";

const newId = () =>
  (crypto as any).randomUUID ? crypto.randomUUID().slice(0, 12) : Math.random().toString(36).slice(2, 14);

const SUGGESTIONS = [
  { ico: "gear" as const, text: "Run the test suite and summarize any failures." },
  { ico: "book" as const, text: "Read the project and give me a 5-bullet overview." },
  { ico: "wrench" as const, text: "Find and fix the failing build." },
];

// Tools whose success means a new/changed file should show up under Artifacts right away.
const FILE_WRITE_TOOLS = new Set([
  "write_file", "apply_patch", "apply_unified_diff", "replace_in_file",
  "write_presentation", "edit_presentation", "write_workbook", "edit_workbook",
]);

// Models sometimes pass todo items as bare strings instead of {content, status} objects (the
// backend tool normalizes them the same way; the GUI reads the raw proposal args, so mirror it).
function normalizeTodos(raw: unknown): TodoItem[] {
  if (!Array.isArray(raw)) return [];
  const statuses = new Set(["pending", "in_progress", "done"]);
  return raw.map((entry: any) => {
    if (entry && typeof entry === "object") {
      const status = entry.status === "completed" ? "done" : entry.status; // common model alias
      return {
        content: String(entry.content ?? ""),
        status: statuses.has(status) ? status : "pending",
      };
    }
    return { content: String(entry ?? ""), status: "pending" as const };
  });
}

// Fallbacks used only before the persona list loads (the in-component, family-aware
// needsWorkspace/gatesWorkspace consult the real persona once available).
const needsWorkspaceFallback = (a: string) => a === "code" || a === "cowork";
const gatesWorkspaceFallback = (a: string) => a === "code";
const LAST_SESSION_KEY = "coworker:last-session-by-agent:v1";
const NAV_COLLAPSED_KEY = "coworker:nav-collapsed:v1";

type LastSession = { sessionId: string; workspace: string; updatedAt: number };

function readLastSessions(): Record<string, LastSession> {
  try {
    const raw = localStorage.getItem(LAST_SESSION_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function rememberLastSession(agent: string, sessionId: string, workspace: string | null) {
  if (!agent || !sessionId) return;
  try {
    const all = readLastSessions();
    all[agent] = { sessionId, workspace: workspace || "", updatedAt: Date.now() };
    localStorage.setItem(LAST_SESSION_KEY, JSON.stringify(all));
  } catch {
    /* localStorage may be unavailable; session restore is best effort. */
  }
}

function sessionTs(s: SessionInfo): number {
  return Date.parse(s.updated_at || "") || Number(s.updated_at) || 0;
}

function resumeTargetForAgent(agent: string, sessions: SessionInfo[]): LastSession | null {
  const remembered = readLastSessions()[agent];
  if (remembered?.sessionId) {
    const live = sessions.find((s) => s.session_id === remembered.sessionId && s.agent === agent);
    if (live || remembered.workspace) {
      return {
        sessionId: remembered.sessionId,
        workspace: live?.workspace ?? remembered.workspace ?? "",
        updatedAt: live ? sessionTs(live) : remembered.updatedAt,
      };
    }
  }
  const recent = sessions
    .filter((s) => s.agent === agent && s.session_id && !s.session_id.startsWith("__"))
    .sort((a, b) => sessionTs(b) - sessionTs(a))[0];
  return recent ? { sessionId: recent.session_id, workspace: recent.workspace || "", updatedAt: sessionTs(recent) } : null;
}

function fallbackWorkspace(current: string | null, projects: RecentWorkspace[]): string {
  if (current) return current;
  const existing = projects.find((p) => p.exists);
  return existing?.path || projects[0]?.path || "";
}

type Surface =
  | "session"
  | "scheduled"
  | "apps"
  | "agents"
  | "integrations"
  | "audit"
  | "inbox"
  | "mail"
  | "persona"
  | "settings"
  | "project"
  | "files";

type SettingsTab =
  | "appearance"
  | "models"
  | "instructions"
  | "skills"
  | "voice"
  | "memory"
  | "personas"
  | "transfer";

export function App() {
  const [workspace, setWorkspace] = useState<string | null>(null);
  const [branch, setBranch] = useState<string | null>(null);
  const [showGate, setShowGate] = useState(false);
  const [workspaceTrustRequest, setWorkspaceTrustRequest] =
    useState<WorkspaceCommandTrust | null>(null);
  const [agent, setAgent] = useState("cowork");
  const [model, setModel] = useState("gpt-5.6-sol");
  const [models, setModels] = useState<string[]>([]);
  const [autoModels, setAutoModels] = useState<Record<string, string[]>>({});
  const [modelLabels, setModelLabels] = useState<Record<string, string>>({});
  // {full model id → context window in tokens} from the curated matrix (verified only);
  // drives the composer usage chip's context-fill meter.
  const [modelContextWindows, setModelContextWindows] = useState<Record<string, number>>({});
  // Settings: show the composer's context-window fill bar. OFF by default (owner ask),
  // so an older backend without the field also shows the session total.
  const [contextBar, setContextBar] = useState(false);
  // Per-session token usage (OPE-42): rebuilt from the transcript on session load,
  // accumulated live from assistant_message events, reset with the transcript.
  const [usage, setUsage] = useState<SessionUsage>(emptyUsage());
  // Session estimate (from each turn_end) and the install's all-time total (settings).
  const [timeSaved, setTimeSaved] = useState<TimeSaved>(emptyTimeSaved());
  const [timeSavedTotal, setTimeSavedTotal] = useState<TimeSaved>(emptyTimeSaved());
  const [surfaces, setSurfaces] = useState<SurfaceVisibility>({ cowork: true });
  const [mode, setMode] = useState("accept_edits"); // the server default; `ready` confirms it
  const [connected, setConnected] = useState(false);
  const [running, setRunning] = useState(false);
  // Mimi Puppy's free allowance today (owner ask 2026-09-04: warn before the gateway
  // refuses). Polled every minute and after every turn; the composer shows the banner.
  const [activitySite, setActivitySite] = useState<"global" | "cn">("global");
  const [accountCredits, setAccountCredits] = useState<number | null>(null);
  const [allowance, setAllowance] = useState<Pick<QualitatiStatus, "site" | "free_tier">>({});
  const accountSite = siteOfModel(model) ?? "global";
  const freeTier = allowance.site === accountSite ? allowance.free_tier : null;
  const currentSite = useRef(accountSite);
  const allowanceSequence = useRef(0);
  // The banner follows the site of the selected model: Puppy on 质见中国 has its own allowance.
  const refreshFreeTier = useCallback(() => {
    const site = currentSite.current;
    const request = ++allowanceSequence.current;
    qualitatiStatus(site)
      .then((st) => {
        if (request !== allowanceSequence.current) return;
        setAllowance({ site, free_tier: st.free_tier });
        setAccountCredits(typeof st.profile?.credits === "number" ? st.profile.credits : null);
      })
      .catch(() => {
        if (request !== allowanceSequence.current) return;
        setAllowance({});
        setAccountCredits(null);
      });
  }, []);
  useEffect(() => {
    currentSite.current = accountSite;
    refreshFreeTier();
    const t = setInterval(refreshFreeTier, 60_000);
    window.addEventListener("focus", refreshFreeTier);
    return () => {
      clearInterval(t);
      window.removeEventListener("focus", refreshFreeTier);
    };
  }, [accountSite, model, refreshFreeTier]);
  // Retire the old counts at rollover even when the minute poll is still pending.
  const allowanceReset = freeTier?.werewolf_daily?.resets_at ?? freeTier?.werewolf_weekly?.resets_at;
  useEffect(() => {
    const delay = Date.parse(allowanceReset ?? "") - Date.now();
    if (!(delay > 0) || delay > 7 * 86400_000) return;
    const timer = setTimeout(() => {
      setAllowance({});
      refreshFreeTier();
    }, delay);
    return () => clearTimeout(timer);
  }, [allowanceReset, refreshFreeTier]);
  // When the in-flight turn began (ms) — the waiting line counts up from it, so a long
  // tool step reads as "still going, 3m in" rather than "hung?" (owner report 2026-09-04).
  const [runningSince, setRunningSince] = useState<number | null>(null);
  const [progress, setProgress] = useState<TaskProgress>(() => ({ phase: "model", lastActivity: Date.now() }));
  const [lastReceived, setLastReceived] = useState(Date.now);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState("");
  const [items, setItems] = useState<Item[]>([]);
  const [streaming, setStreamingState] = useState("");
  // Ref mirror of `streaming`: the WS handler closure is built once per socket and can't read
  // fresh state — the interrupted/error flush below needs the live buffer at event time.
  const streamingRef = useRef("");
  const setStreaming = (value: string | ((s: string) => string)) => {
    streamingRef.current = typeof value === "function" ? value(streamingRef.current) : value;
    setStreamingState(streamingRef.current);
  };
  // The turn's live thinking text (reasoning_delta events) — same ref-mirror pattern.
  // Folded onto the assistant item when the message finalizes; cleared on turn_start.
  const [reasoningStream, setReasoningStreamState] = useState("");
  const reasoningRef = useRef("");
  const setReasoningStream = (value: string) => {
    reasoningRef.current = value;
    setReasoningStreamState(value);
  };
  const [todo, setTodo] = useState<TodoItem[]>([]);
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  // Folders the user has worked in — drives the folder gate and the workspace
  // fallback. Separate from `projects`, which are groups and have no folder.
  const [recentFolders, setRecentFolders] = useState<RecentWorkspace[]>([]);
  const [sessionId, setCurrentSessionId] = useState<string>(newId());
  // A socket can deliver live work before its history request finishes. A
  // second click may even return to the same id, so track each visit separately.
  const visit = useRef<{ id: string; firstTurn?: string | MessageSource }>({ id: sessionId });
  // Automation-run context (§ owner ask 2026-07-04): which task an open __run__ session belongs
  // to, driving the banner + "Back to runs". Best-effort — a run session without context still
  // shows a generic banner (detected by its __run__ id).
  const [runContext, setRunContext] = useState<{ id: string; title: string } | null>(null);
  // Which automation the Automations surface opens on (set by the banner's Back link
  // or a sidebar Scheduled-band click). Cleared on leaving the surface: a remembered
  // id going stale (e.g. the automation was deleted) reopened a dead detail —
  // "Loading…" forever (owner-hit 2026-07-20). Nav re-entry should land on the list.
  const [scheduledOpenId, setScheduledOpenId] = useState<string | null>(null);
  // Which app the Apps surface opens on (sidebar row click); same lifetime rule as above.
  const [appsOpenId, setAppsOpenId] = useState<string | null>(null);
  // Which agent system the Agents surface opens on; same lifetime rule as above.
  const [connectorOpenId, setConnectorOpenId] = useState<string | null>(null);
  const [agentsOpenId, setAgentsOpenId] = useState<string | null>(null);
  const [gateCreate, setGateCreate] = useState(false);
  // Which Settings section the full-page Settings surface opens on (§ Settings-as-page).
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("appearance");
  const openSettings = (tab: SettingsTab = "appearance") => {
    setSettingsTab(tab);
    setSurface("settings");
  };
  // Whether the default model's provider is actually configured (any provider). Drives the
  // composer's "No model connected" chip. Default true so we don't flash the chip before settings
  // load; corrected by loadSettings.
  const [modelReady, setModelReady] = useState(true);
  const [surface, setSurface] = useState<Surface>("session");
  // PROJECTS: which group the Project page shows (surface === "project").
  const [projectId, setProjectId] = useState<string | null>(null);
  // Navigation history (owner ask 2026-08-21: "very confusing for navigation"). Every
  // surface change pushes the one it left, so the frame's "← Back" always returns to
  // where the user actually came from — Settings → Persona → Back lands on Settings.
  const surfaceHistory = useRef<Surface[]>([]);
  const surfacePrev = useRef<Surface>("session");
  const surfaceBackNav = useRef(false);
  useEffect(() => {
    if (surface === surfacePrev.current) return;
    if (!surfaceBackNav.current) {
      surfaceHistory.current.push(surfacePrev.current);
      if (surfaceHistory.current.length > 20) surfaceHistory.current.shift();
    }
    surfaceBackNav.current = false;
    surfacePrev.current = surface;
  }, [surface]);
  const goBack = () => {
    const prev = surfaceHistory.current.pop() ?? "session";
    surfaceBackNav.current = true;
    setSurface(prev);
  };
  const openProject = (id: string) => {
    setProjectId(id);
    setSurface("project");
  };
  // A remembered Scheduled-detail target must not outlive the surface (see the
  // scheduledOpenId comment above): nav re-entry lands on the list, never a
  // possibly-deleted automation's dead detail.
  useEffect(() => {
    if (surface !== "scheduled") setScheduledOpenId(null);
    if (surface !== "apps") setAppsOpenId(null);
    if (surface !== "agents") setAgentsOpenId(null);
    if (surface !== "integrations") setConnectorOpenId(null);
  }, [surface]);
  // The persona whose detail page is showing (surface === "persona"); empty falls back to the
  // active session's persona. Phase 5 wires the grouped-nav gear + "Manage personas…" entry points.
  const [personaViewId, setPersonaViewId] = useState<string>("");
  // Where the persona page returns on "back": the active session, or Settings ▸ Personas when it
  // was opened from there (persona config now lives in Settings).
  const [, setPersonaViewReturn] = useState<"session" | "settings">("session");
  const openPersona = (id: string, from: "session" | "settings" = "session") => {
    setPersonaViewReturn(from);
    setPersonaViewId(id);
    setSurface("persona");
  };
  const [browserRefreshKey, setBrowserRefreshKey] = useState(0);
  const [railHidden, setRailHidden] = useState(false);
  // Left-nav collapse (⌘B): when collapsed the sidebar leaves the grid so content reclaims the
  // width; hovering the left edge peeks it back as a floating overlay. Persisted per-device.
  const [navCollapsed, setNavCollapsed] = useState<boolean>(() => {
    try { return localStorage.getItem(NAV_COLLAPSED_KEY) === "1"; } catch { return false; }
  });
  const [navPeek, setNavPeek] = useState(false);
  // While an artifact preview is open we auto-collapse the nav (#3). Remember the pre-preview
  // collapse state so we can restore it on close — unless the user re-opened the nav meanwhile.
  const navBeforePreview = useRef<boolean | null>(null);
  const setNavCollapsedPersist = useCallback((v: boolean) => {
    setNavCollapsed(v);
    try { localStorage.setItem(NAV_COLLAPSED_KEY, v ? "1" : "0"); } catch { /* best effort */ }
  }, []);
  const toggleNav = useCallback(() => {
    setNavPeek(false);
    navBeforePreview.current = null; // a manual toggle takes control from the artifact auto-collapse
    autoNav.current = false; // …and from the narrow-window fold below
    setNavCollapsedPersist(!navCollapsed);
  }, [navCollapsed, setNavCollapsedPersist]);
  // A narrow window folds the panels in steps, the way Claude Code does (owner ask
  // 2026-09-17: at 820px both panels stayed open and the chat was a third of the window):
  // under 1100px the sidebar collapses, under 860px the right rail hides. Only what the
  // window folded unfolds again when it widens — a panel the user closed stays closed,
  // one the user opened while narrow stays open. Transient: never written to the pref.
  const autoNav = useRef(false);
  const autoRail = useRef(false);
  const navCollapsedRef = useRef(navCollapsed);
  navCollapsedRef.current = navCollapsed;
  const railHiddenRef = useRef(railHidden);
  railHiddenRef.current = railHidden;
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const narrow = window.matchMedia("(max-width: 1099px)");
    const tight = window.matchMedia("(max-width: 859px)");
    const apply = () => {
      if (narrow.matches) {
        if (!navCollapsedRef.current) {
          setNavPeek(false);
          setNavCollapsed(true);
          autoNav.current = true;
        }
      } else if (autoNav.current && navBeforePreview.current === null) {
        // Never unfold under an open preview: that collapse is the preview's own (#3)
        // and the chat column has no room beside it.
        setNavCollapsed(false);
        autoNav.current = false;
      }
      if (tight.matches) {
        if (!railHiddenRef.current) {
          setRailHidden(true);
          autoRail.current = true;
        }
      } else if (autoRail.current) {
        setRailHidden(false);
        autoRail.current = false;
      }
    };
    apply();
    narrow.addEventListener?.("change", apply);
    tight.addEventListener?.("change", apply);
    return () => {
      narrow.removeEventListener?.("change", apply);
      tight.removeEventListener?.("change", apply);
    };
  }, []);
  // #3: collapse the nav while a full artifact preview is open, restore it on close (unless the
  // user manually toggled meanwhile). The collapse is transient — it never overwrites the pref.
  const onArtifactPreview = useCallback((open: boolean) => {
    if (open) {
      if (navBeforePreview.current === null) navBeforePreview.current = navCollapsed;
      setNavPeek(false);
      setNavCollapsed(true);
    } else if (navBeforePreview.current !== null) {
      setNavCollapsed(navBeforePreview.current);
      navBeforePreview.current = null;
    }
  }, [navCollapsed]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b") {
        e.preventDefault();
        toggleNav();
      }
      // ⌘, — the platform Settings shortcut (advertised in the account menu, §26).
      if ((e.metaKey || e.ctrlKey) && e.key === ",") {
        e.preventDefault();
        setSurface("settings");
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchOpen(true);
      }
      // Outside a text box: "?" opens the shortcuts sheet, y / a / n answer an approval.
      const t = e.target as HTMLElement | null;
      const editing = !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable);
      if (editing || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "?") {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
        return;
      }
      const k = e.key.toLowerCase();
      const answer = k === "y" ? "yes" : k === "a" ? "always" : k === "n" ? "no" : null;
      if (answer && quickApproveRef.current) {
        e.preventDefault();
        quickApproveRef.current(answer);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleNav]);
  // Count of files this Cowork conversation has produced — surfaces an "Artifacts (N)" button in
  // the topbar when the side panel is hidden, so produced files are never buried.
  const [artifactCount, setArtifactCount] = useState(0);
  // §32 deep link into the rail's Access section (the former Session-settings drawer): bumping
  // the key expands the section and scrolls it into view. Callers also un-hide the rail.
  const [accessRequest, setAccessRequest] = useState({ sessionId: "", key: 0 });
  const openAccess = (target: string) => {
    setRailHidden(false);
    setAccessRequest((prev) => ({ sessionId: target, key: prev.key + 1 }));
  };
  // §34 (UX-016): clicking an artifact chip in the transcript must land somewhere visible —
  // RightRail opens the viewer; this just makes sure the rail isn't hidden.
  useEffect(() => {
    const show = () => setRailHidden(false);
    window.addEventListener("ocw-open-artifact", show);
    return () => window.removeEventListener("ocw-open-artifact", show);
  }, []);
  // The command-palette search, openable from the collapsed-sidebar topbar cluster (§22). The
  // expanded sidebar owns its own instance; this one exists so search never disappears with it.
  const [searchOpen, setSearchOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  // A pending composer prefill (text + attachments) pushed from the session start panel.
  const [composerPrefill, setComposerPrefill] = useState<{ text: string; attachments?: Attachment[]; nonce: number; restore?: boolean }>();
  // The nonce must never go backwards: the composer ignores a nonce it has already applied,
  // and the prefill state is cleared once consumed — so deriving the next nonce from the
  // state restarted at 1 and the SECOND starter card silently did nothing.
  const prefillNonce = useRef(0);
  const prefillComposer = (text: string, attachments?: Attachment[]) =>
    setComposerPrefill({ text, attachments, nonce: ++prefillNonce.current });
  // A problem the user has to know about but that belongs to no page they are on (a
  // sidebar drag, a background step of setup). It stays until dismissed: a native
  // alert() blocked the whole window and carried the server's own wording.
  const [appNotice, setAppNotice] = useState("");
  const [composerDrafts] = useState(() => new Map<string, ComposerDraft>());

  // Persona metadata drives workspace behavior by FAMILY, not by hardcoded id (so a DevOps/SecOps
  // code-family persona gates a folder like Code, and a knowledge persona starts orphan like Cowork).
  const [personas, setPersonas] = useState<Persona[] | null>(null);
  useEffect(() => {
    getPersonas().then(setPersonas).catch(() => {});
  }, []);
  const personaOf = (a: string) => personas?.find((p) => p.id === a);

  // Pending Inbox items for the ACTIVE session — surfaced inline above the composer so an
  // unattended session's blocking question/approval can be answered in context (resolving the
  // same item the Inbox shows; first responder wins).
  const [sessionInbox, setSessionInbox] = useState<InboxItem[]>([]);
  // Whether the active session is Unattended — when true, the agent's prompts route to the Inbox,
  // so we suppress the inline live cards (the Inbox / answer-in-context path shows them instead).
  // A ref too, because the WS event handler closes over stale state.
  const [unattended, setUnattendedState] = useState(false);
  // The socket opens before the server creates this session's controllers.
  const [controlSession, setControlSession] = useState("");
  const computer = useComputerAccess(
    agent === "cowork" && !sessionId.startsWith("__") ? sessionId : "",
    connected && controlSession === sessionId, running, unattended,
  );
  const unattendedRef = useRef(false);
  const markUnattended = useCallback((on: boolean) => {
    unattendedRef.current = on;
    setUnattendedState(on);
  }, []);
  const setSessionId = (id: string) => {
    if (visit.current.id !== id) {
      setSessionInbox([]);
      markUnattended(false);
    }
    visit.current = { id };
    setCurrentSessionId(id);
  };
  // The Mode menu's "Send approvals to Inbox" toggle (§22 — the old InboxControl, folded in).
  const toggleUnattended = async (on: boolean) => {
    const target = visit.current;
    await setUnattended(sessionId, on);
    if (visit.current === target) markUnattended(on);
    // First Unattended enable = Inbox machinery engaged → the account row's chip unlocks (§26).
    if (on) announceInboxUnlock();
  };
  const resolveSessionInbox = async (id: string, resolution: string) => {
    const target = visit.current;
    const { ok } = await resolveInboxItem(id, resolution);
    if (visit.current === target) {
      if (ok) {
        // The live copy of the same question, and the polled one (see dropSessionInbox).
        setItems((p) => p.map((it) => (it.kind === "question" && it.id === id ? { ...it, resolved: resolution } : it)));
        setSessionInbox((cur) => cur.filter((it) => it.id !== id));
      }
      const pending = await getInbox(sessionId, "pending").catch(() => []);
      if (visit.current === target) setSessionInbox(pending);
    }
    refreshSessions(); // attention badge should drop right away
    return ok;
  };
  // Shows a working-area chip / project grouping. Persona's needs_workspace; fallback before load.
  const needsWorkspace = (a: string) => personaOf(a)?.needs_workspace ?? needsWorkspaceFallback(a);
  // MUST pick a folder before starting — project-scoped personas (git-bound Code, project-bound
  // Ops). Scratch/deliverable personas start orphan: the server auto-provisions a per-conversation
  // scratch dir and reports it in the `ready` event.
  const gatesWorkspace = (a: string) => {
    const p = personaOf(a);
    return p ? isProjectScoped(p) : gatesWorkspaceFallback(a);
  };

  // A link to an agent system or an app in a chat reply opens it on its own page.
  useEffect(() => {
    const open = (e: Event) => {
      const id = (e as CustomEvent).detail?.id;
      if (typeof id !== "string" || !id) return;
      const apps = e.type === OPEN_APP_EVENT;
      (apps ? setAppsOpenId : setAgentsOpenId)(id);
      setSurface(apps ? "apps" : "agents");
    };
    window.addEventListener(OPEN_AGENT_SYSTEM_EVENT, open);
    window.addEventListener(OPEN_APP_EVENT, open);
    return () => {
      window.removeEventListener(OPEN_AGENT_SYSTEM_EVENT, open);
      window.removeEventListener(OPEN_APP_EVENT, open);
    };
  }, []);

  // The desktop tray's "Settings" item dispatches this on the window.
  useEffect(() => {
    const open = () => openSettings("appearance");
    window.addEventListener("coworker:open-settings", open);
    return () => window.removeEventListener("coworker:open-settings", open);
  }, []);

  // "Run setup again" (from Settings) re-opens the wizard.
  useEffect(() => {
    const open = () => {
      setOnboarding(true);
    };
    window.addEventListener("coworker:open-onboarding", open);
    return () => window.removeEventListener("coworker:open-onboarding", open);
  }, []);

  // "Show the tour" (Settings ▸ General, and right after first-run setup): return to the
  // conversation view first — the spotlights point at live session elements.
  useEffect(() => {
    const open = () => {
      setSurface("session");
      window.setTimeout(() => setTour(true), 350);
    };
    window.addEventListener("coworker:open-tour", open);
    return () => window.removeEventListener("coworker:open-tour", open);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const sessionRef = useRef<Session | null>(null);
  const pendingManual = useRef<{ session: Session; item: Extract<Item, { kind: "user" }> } | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // Only the intended chat may send the prompt, even if another socket opens first.
  const pendingPromptRef = useRef<
    ({ sessionId: string; text: string; skill?: string; model?: string; mode?: string; attachments?: Attachment[] } & PageRequest) | null
  >(null);
  // Bumped to rebuild the session socket without a session change (folder adoption).
  const [socketKey, setSocketKey] = useState(0);

  // Fetch ALL sessions + known projects so the sidebar can group them.
  const refreshSessions = useCallback(() => {
    getSessions().then(setSessions).catch(() => setSessions([]));
    getProjects().then(setProjects).catch(() => setProjects([]));
  }, []);

  const awaitingFirstModel = useRef<string | null>(null);
  useEffect(() => {
    awaitingFirstModel.current = !modelReady && !items.length && !running ? sessionId : null;
  }, [modelReady, items.length, running, sessionId]);

  const loadSettings = useCallback(() =>
    getSettings()
      .then((s) => {
        if (s.language) setLang(s.language as Lang);
        if (s.time_saved) setTimeSavedTotal(s.time_saved as TimeSaved);
        setModels(s.models || []);
        setAutoModels(s.auto_models || {});
        setModelLabels(s.model_labels || {});
        setModelContextWindows(s.model_context_windows || {});
        setContextBar(s.context_bar === true);
        // A blank conversation can predate the first sign-in. Its socket still
        // points at the unconfigured provider until the next session is opened.
        if (s.model_ready && s.chat_model && awaitingFirstModel.current === visit.current.id && !visit.current.firstTurn) {
          awaitingFirstModel.current = null;
          setModel(s.chat_model);
          sessionRef.current?.setModel(s.chat_model);
          refreshFreeTier();
        }
        setModelReady(s.model_ready);
        if (s.surfaces) setSurfaces(s.surfaces);
      })
      .catch(() => {}), [refreshFreeTier]);

  // initial: adopt the server's seed workspace if any, else force the gate.
  // Retry health for a while: the desktop shell starts its sidecar in parallel, so the
  // server may not answer for a second or two. Only fall back to the gate once it's truly up.
  const [booting, setBooting] = useState(true);
  // Chosen once per launch, not per render: the lazy initialiser also ADVANCES the
  // stored counter, so calling it on every render would race through all ten poses
  // while the splash was still on screen.
  const [bootPose] = useState(nextPose);
  const [onboarding, setOnboarding] = useState(false);
  const [tour, setTour] = useState(false);
  // True once we've resumed a prior conversation on boot (drives the splash wording).
  const [resumedExisting, setResumedExisting] = useState(false);
  // Latched: keep the boot splash up until the restored session is actually CONNECTED (not just
  // until `booting` clears), so an early click can't land on a session that's still settling.
  const [uiReady, setUiReady] = useState(false);

  // On boot with no seeded workspace, reopen the last thing the user had — most recent
  // conversation (restores its folder + agent + transcript), else the most recent project
  // folder. Only a true first run (nothing to resume) falls through to the folder gate.
  const resumeLastOrGate = async () => {
    let loadedSessions: SessionInfo[] = [];
    try {
      loadedSessions = (await getSessions()).filter((s) => s.session_id && !s.session_id.startsWith("__"));
      setSessions(loadedSessions);
      const sess = loadedSessions;
      const ts = (s: SessionInfo) => Date.parse(s.updated_at || "") || Number(s.updated_at) || 0;
      const last = [...sess].sort((a, b) => ts(b) - ts(a))[0];
      if (last) {
        setResumedExisting(true);
        if (last.agent) setAgent(last.agent);
        if (last.workspace) {
          setWorkspace(last.workspace);
          setBranch(null);
        }
        try {
          const messages = await getSessionMessages(last.session_id);
          setItems(itemsFromMessages(messages));
          setUsage(usageFromMessages(messages));
        } catch {
          setItems([]);
          setUsage(emptyUsage());
        }
        setSessionId(last.session_id);
        setShowGate(false);
        return;
      }
    } catch {
      /* fall through */
    }
    try {
      // Recent FOLDERS, not groups: this picks a working directory. They used to be
      // the same list only because a project was a folder (2026-08-31).
      const recents = await getRecentWorkspaces();
      setRecentFolders(recents);
      // Only auto-adopt a recent folder for gated surfaces (Code). Cowork starts orphan.
      if (gatesWorkspace(agent)) {
        const ws = recents.find((w) => w.exists) || recents[0];
        if (ws) {
          setWorkspace(ws.path);
          setShowGate(false);
          return;
        }
      }
    } catch {
      /* fall through */
    }
    setShowGate(gatesWorkspace(agent)); // only Code forces a first-run folder gate
  };

  useEffect(() => {
    let cancelled = false;
    const attempt = (tries: number) => {
      getHealth()
        .then(async (h) => {
          if (cancelled) return;
          // Only ever a string: an error body (401 from a sidecar whose token rotated,
          // or a payload from a mismatched version) has no `model`, and setting state
          // to undefined white-screened the whole app at the subtitle below — the
          // worst failure mode there is, from the most ordinary cause.
          if (typeof h?.model === "string" && h.model) setModel(h.model);
          // First-run setup wizard (desktop): show until the user completes/dismisses it.
          if (isTauri()) {
            getSettings()
              .then((s) => !cancelled && !s.onboarded && setOnboarding(true))
              .catch(() => {});
          }
          // Settle the active session BEFORE clearing `booting` (which unblocks the connection
          // effect). resumeLastOrGate is async — if we cleared `booting` first, the throwaway
          // initial sessionId would connect against an empty/stale workspace and the server
          // would provision a junk per-conversation scratch dir for it before resume could
          // flip to the real session. Cowork ignores default_workspace (a Code concept).
          if (h.default_workspace && gatesWorkspace(agent)) setWorkspace(h.default_workspace);
          else await resumeLastOrGate();
          // The mount-time loadSettings races the sidecar boot and swallows its failure —
          // on a cold start that left "Loading models…" stuck until the user visited
          // Settings (owner-hit 2026-07-23). Health just answered, so this one lands.
          loadSettings();
          if (!cancelled) setBooting(false);
        })
        .catch(() => {
          if (cancelled) return;
          if (tries <= 0) {
            setBooting(false);
            setShowGate(true);
          } else {
            setTimeout(() => attempt(tries - 1), 500);
          }
        });
    };
    attempt(40); // ~20s of 500ms retries
    return () => {
      cancelled = true;
    };
  }, []);

  // Reveal the UI once boot has settled AND the restored session is connected (or we're showing
  // the folder gate). Latched, so later reconnects never flash the splash again.
  useEffect(() => {
    if (uiReady || booting) return;
    if (connected || showGate) setUiReady(true);
  }, [uiReady, booting, connected, showGate]);
  // Safety net: if the restored session never reports connected (backend slow/unreachable), reveal
  // the UI anyway. Boot already passed the health check, so a live connect is sub-second; this only
  // bites in the failure case, so keep it short.
  useEffect(() => {
    if (uiReady || booting) return;
    const t = setTimeout(() => setUiReady(true), 1500);
    return () => clearTimeout(t);
  }, [uiReady, booting]);

  // Open Settings → Configure Models (from the composer's "No model connected" chip).
  const [connecting, setConnecting] = useState(false);
  useEffect(() => {
    if (modelReady) setConnecting(false);
  }, [modelReady]);
  useEffect(() => {
    const look = () => void loadSettings();
    window.addEventListener(ACCOUNT_CHANGED, look);
    return () => window.removeEventListener(ACCOUNT_CHANGED, look);
  }, [loadSettings]);

  // Leaving the Settings page: pick up any model/surface changes for the composer (the modal used to
  // do this on close).
  useEffect(() => {
    if (surface === "settings") return;
    loadSettings();
  }, [surface, loadSettings]);
  useEffect(() => {
    // A sign-out and sign-in on the same site can change the account without
    // changing the selected model. Retire the previous account's balance too.
    if (surface !== "settings" && !onboarding) return;
    return () => {
      setAllowance({});
      setAccountCredits(null);
      refreshFreeTier();
    };
  }, [surface, onboarding, refreshFreeTier]);

  useEffect(() => {
    refreshSessions();
    loadSettings(); // selectable models + which session surfaces are visible
  }, [refreshSessions, loadSettings]);

  // Poll the session list so the attention/liveness badges stay live and sessions created
  // out-of-band (unattended work, messaging, automations) appear without a manual refresh.
  useEffect(() => {
    const t = setInterval(refreshSessions, 5000);
    return () => clearInterval(t);
  }, [refreshSessions]);

  // Persona toggles can archive sessions server-side (disable-archives, §18): refetch on the
  // personas-changed event so the sidebar section disappears immediately, not on the next poll.
  useEffect(() => {
    const onPersonas = () => refreshSessions();
    window.addEventListener(PERSONAS_CHANGED, onPersonas);
    return () => window.removeEventListener(PERSONAS_CHANGED, onPersonas);
  }, [refreshSessions]);

  // If the active surface isn't visible (hidden in Settings, or a resumed session landed on a
  // hidden surface), fall back to Cowork (always visible). Watches both agent and surfaces so it
  // corrects regardless of which settled last.
  useEffect(() => {
    if ((agent === "chat" && !surfaces.chat) || (agent === "code" && !surfaces.code)) {
      // Legacy surfaces are gone; sessions on them resolve to cowork server-side.
      switchAgent("cowork");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent, surfaces]);

  useEffect(() => {
    if (surface === "session") rememberLastSession(agent, sessionId, workspace);
  }, [surface, agent, sessionId, workspace]);

  // (re)connect when workspace, session, or agent changes
  useEffect(() => {
    if (booting) return; // wait until boot/resume settles the session before connecting
    if (gatesWorkspace(agent) && !workspace) return; // Code needs a folder (gate handles it)
    setStopping(false);
    setStopError("");
    setConnected(false);
    let wasRunning = false;
    let missedEvents = false;
    let revision = 0;
    const handleEvent = (ev: WsEvent) => {
      if (visit.current.id !== sessionId) return;
      const d = ev.data || {};
      setLastReceived(Date.now());
      setProgress((p) => progressFromEvent(p, ev));
      if (ev.type !== "session_status") {
        revision++;
        setItems((p) => (p.some((it) => it.kind === "notice" && it.retry) ? p.filter((it) => !(it.kind === "notice" && it.retry)) : p));
      }
      // An interrupted/errored turn never emits assistant_message, so its streamed partial
      // would otherwise live only in the ephemeral buffer until the next turn_start wipes it
      // (owner-hit 2026-07-22). Promote it to a durable transcript item — the engine persists
      // the same text server-side, so the live view and a session reload now agree.
      const flushPartialStream = () => {
        const partial = streamingRef.current;
        const thinking = reasoningRef.current;
        if (!partial && !thinking) return;
        setStreaming("");
        setReasoningStream("");
        setItems((p) => [
          ...p,
          {
            kind: "assistant",
            text: partial,
            ts: Date.now() / 1000,
            ...(thinking ? { reasoning: thinking } : {}),
          },
        ]);
      };
      switch (ev.type) {
        case "ready":
        case "session_status": {
          if (ev.type === "ready") {
            setControlSession(sessionId);
            if (d.model) setModel(d.model);
            if (d.mode) setMode(d.mode);
            // Wait for the session's actual model before sending Mail questions,
            // app work and other prompts opened directly in a new conversation.
            const req = pendingPromptRef.current;
            if (req?.sessionId === sessionId && sessionRef.current === session) {
              pendingPromptRef.current = null;
              const selected = req.model || d.model || "";
              if (req.model) {
                setModel(req.model);
                session.setModel(req.model);
              }
              if (req.mode) {
                setMode(req.mode);
                session.setMode(req.mode);
              }
              const typed = req.skill ? `/${req.skill} ${req.text}` : req.text;
              const shown = req.display || typed;
              const dispatch = (tier?: QualitatiStatus["free_tier"]) => {
                if (visit.current.id !== sessionId || sessionRef.current !== session) return;
                const scheduled = sessionId.startsWith("__run__");
                const offer = allowanceRequest(scheduled ? "" : selected, tier);
                if (!offer || (!scheduled && manualCreditsRequired(selected, offer))) {
                  prefillComposer(typed, req.attachments);
                  setAppNotice(!offer ? "Check the free allowance before sending." : "Choose Auto or allow credits for this task.");
                  return;
                }
                visit.current.firstTurn ??= shown;
                setItems((prev) => [...prev, { kind: "user", text: shown, attachments: req.attachments, ts: Date.now() / 1000 }]);
                session.userMessage(req.text, req.attachments, scheduled ? req.model : selected || undefined,
                  req.skill, false, offer, false, req);
              };
              const site = siteOfModel(selected);
              if (site && !sessionId.startsWith("__run__")) {
                void qualitatiStatus(site).then((st) => dispatch(st.free_tier), () => dispatch());
              } else dispatch();
            }
            if (d.command_trust?.required) setWorkspaceTrustRequest(d.command_trust);
            if (d.workspace) setWorkspace((cur) => cur || d.workspace);
          }
          setConnected(true);
          if (typeof d.running !== "boolean") break;
          const shouldRecover = !d.running && (wasRunning || missedEvents);
          wasRunning = d.running;
          setRunning(d.running);
          if (d.running) {
            setRunningSince((current) => typeof d.running_since === "number" ? d.running_since * 1000 : current || Date.now());
            if (d.phase === "stopping") setStopping(true);
          } else {
            setStopping(false);
            setStopError("");
          }
          if (d.reply) { // Written before this window opened the chat.
            setStreaming(d.reply.text);
            setReasoningStream(d.reply.reasoning);
          }
          if (shouldRecover) {
            const atRevision = revision;
            void getSessionMessages(sessionId).then((messages) => {
              if (visit.current.id !== sessionId || sessionRef.current !== session || revision !== atRevision || wasRunning) return;
              visit.current = { id: sessionId }; // Recovery supersedes an older history request.
              setItems(itemsFromMessages(messages));
              setUsage(usageFromMessages(messages));
              setStreaming("");
              setReasoningStream("");
              missedEvents = false;
            }).catch(() => { missedEvents = true; });
          }
          break;
        }
        case "turn_start":
          if (pendingManual.current?.session === session) pendingManual.current = null;
          wasRunning = true;
          setRunning(true);
          setStopping(false);
          setStopError("");
          setRunningSince(typeof d.running_since === "number" ? d.running_since * 1000 : Date.now());
          setStreaming("");
          setReasoningStream("");
          // Background-delivered turns (channel message, self-wake, durable resume) have no local
          // send(), so the triggering message isn't in `items` yet — surface it. A connector message
          // carries a structured `source` (§3.1) → render the rich card; otherwise a plain user item.
          // Foreground turns already appended it in send(); skip the duplicate.
          if (d.source?.connector) {
            const src = d.source as MessageSource;
            visit.current.firstTurn ??= src;
            setItems((p) => {
              const last = p[p.length - 1];
              return last && last.kind === "connector" && last.source.ts === src.ts && last.source.text === src.text
                ? p
                : [...p, { kind: "connector", source: src }];
            });
          } else if (typeof d.input === "string" && d.input) {
            // `display` (force-run) is the user's literal "/name …" line; the framed
            // `input` is model-facing. Surface/dedupe on what the user actually sees.
            const shown = (typeof d.display === "string" && d.display) || (d.input as string);
            visit.current.firstTurn ??= shown;
            // Messages typed while the session was busy (a reference write holds it) are
            // on screen already, each followed by its "queued" notice, and their turn
            // brings them joined by blank lines. Any trailing run of them is a duplicate.
            setItems((p) => {
              const typed: string[] = [];
              for (let i = p.length - 1; i >= 0; i--) {
                const item = p[i];
                if (item.kind === "user") typed.unshift(item.text);
                else if (item.kind !== "notice") break;
              }
              return typed.some((_, k) => typed.slice(k).join("\n\n") === shown)
                ? p
                : [...p, { kind: "user", text: shown, ts: Date.now() / 1000 }];
            });
          }
          break;
        case "assistant_delta":
          setStreaming((s) => s + (d.text || ""));
          break;
        case "reasoning_delta":
          setReasoningStream(reasoningRef.current + (d.text || ""));
          break;
        case "assistant_message": {
          if (d.usage) setUsage((u) => addTurnUsage(u, d.usage));
          // The event's reasoning is authoritative (covers background-delivered turns);
          // the local buffer is the fallback for older servers.
          const reasoning = d.reasoning || reasoningRef.current;
          if (d.text || reasoning)
            setItems((p) => [
              ...p,
              {
                kind: "assistant",
                text: d.text || "",
                ts: Date.now() / 1000,
                ...(reasoning ? { reasoning } : {}),
              },
            ]);
          setStreaming(""); // finalized into items (or empty tool-only turn)
          setReasoningStream("");
          break;
        }
        case "tool_proposed":
          if (d.name === "todo_write" && (d.arguments?.todos || d.arguments?.items))
            setTodo(normalizeTodos(d.arguments.todos ?? d.arguments.items));
          setItems((p) => [
            ...p,
            { kind: "tool", id: newId(), name: d.name, args: d.arguments, status: "…" },
          ]);
          break;
        case "permission_required":
          // Unattended → the backend parked it in the Inbox; don't also surface a live card.
          if (unattendedRef.current) break;
          setItems((p) => [
            ...p,
            {
              kind: "approval",
              approvalId: d.approval_id,
              name: d.name,
              args: d.arguments,
              reason: d.reason,
              category: d.category,
              standingTarget: d.standing_target || undefined,
            },
          ]);
          break;
        case "directory_requested":
          if (unattendedRef.current) break;
          setItems((p) => [
            ...p,
            { kind: "dirreq", reason: d.reason || "", path: d.path || "", writable: !!d.writable },
          ]);
          break;
        case "plan_proposed":
          if (unattendedRef.current) break;
          setItems((p) => [...p, { kind: "planreq", plan: d.plan || "" }]);
          break;
        case "question_requested":
          // ask_user in an attended session — answered inline (not routed to the Inbox).
          setItems((p) => [
            ...p,
            {
              kind: "question",
              id: d.id,
              question: d.question || "",
              body: d.body || "",
              options: d.options || [],
              allow_text: d.allow_text !== false,
              multi: !!d.multi,
              header: d.header || "",
              questions: d.questions || [],
            },
          ]);
          break;
        case "tool_progress":
          setItems((p) => setToolProgress(p, d.name, String(d.text || "")));
          break;
        case "tool_finished":
          // However the question ended (answered in the Inbox, overtaken by a message), its card
          // goes with it.
          if (d.name === "ask_user") setSessionInbox((cur) => cur.filter((it) => it.kind !== "question"));
          setItems((p) =>
            updateLastTool(
              d.name === "ask_user" ? resolveLastQuestion(p, "closed")
                : String(d.name).startsWith("computer_") ? clearComputerPrompts(p) : p,
              d.name,
              d.status,
              d.result_preview || d.reason,
              d.display?.hidden_by_filters,
              d.standing_rule,
            ),
          );
          // Refresh the right rail when something it shows may have changed: browser state, or a
          // file write that should appear under Artifacts immediately (not only after the turn).
          if (String(d.name || "").startsWith("browser_") || FILE_WRITE_TOOLS.has(d.name)) {
            setBrowserRefreshKey((k) => k + 1);
          }
          break;
        case "turn_end":
          if (d.status === "max_iterations_exceeded")
            setItems((p) => [...p, { kind: "notice", tone: "warn", goOn: true, text: "Mimi stopped here because this took more steps than one message allows." }]);
          // The turn's cumulative session estimate rides the event; the server has
          // already banked the delta, so re-read the all-time total for the badge.
          if (d.time_saved) {
            setTimeSaved(d.time_saved as TimeSaved);
            getSettings()
              .then((s) => s.time_saved && setTimeSavedTotal(s.time_saved as TimeSaved))
              .catch(() => undefined);
          }
          break;
        case "model_changed":
          // Mid-session switch (server-applied): update the header fact and drop the
          // persisted marker into the live transcript (replay renders it from history).
          if (d.model) setModel(d.model);
          setItems((p) => [...p, { kind: "notice", tone: "info", text: d.text || "Model switched" }]);
          break;
        case "memory_saved":
          // §5.1 save notice — inline in the transcript, where the user is already
          // looking and where it keeps until they act (a corner toast disappeared
          // before it could be read or undone — owner-hit 2026-07-28). Summary is the
          // friendly one-liner; content is the fallback when the model skipped it.
          setItems((p) => [
            ...p,
            {
              kind: "memory",
              id: Number(d.id),
              text: String(d.summary || d.content || ""),
              // Present when an existing memory was edited rather than added — the
              // notice says so, and Undo restores this text instead of deleting.
              ...(d.previous ? { previous: String(d.previous) } : {}),
            },
          ]);
          announceMemoryChanged(); // Settings ▸ Memory, if open, is now stale
          break;
        case "compacted":
          // Auto-compaction marker (OPE-27): outbound-only — the transcript stays intact,
          // this divider just shows where the model's memory was summarized.
          setItems((p) => [...p, { kind: "notice", tone: "info", text: d.text || "Context compacted" }]);
          break;
        case "notice":
          setItems((p) => [...p, {
            kind: "notice", tone: d.kind === "source_warning" ? "warn" : "info", text: d.text || "",
            ...(d.kind === "task_usage" ? { activitySite: d.site === "cn" ? "cn" as const : "global" as const } : {}),
            ...(d.kind === "retry" ? { retry: true } : {}),
          }]);
          break;
        case "interrupted":
          flushPartialStream();
          setItems((p) => [...p, { kind: "notice", tone: "warn", text: d.text || "Interrupted.", goOn: true }]);
          break;
        case "interrupt_requested":
          setStopping(true);
          break;
        case "error": {
          flushPartialStream();
          const text = "Error: " + (d.error || "unknown");
          // A failed handshake re-sends the same error on every reconnect: show it once.
          setItems((p) => {
            const last = p[p.length - 1];
            if (last?.kind === "notice" && last.text === text) return p;
            return [...p, { kind: "notice", tone: "warn", text, retriable: true }];
          });
          break;
        }
        case "steer_queued":
          // The message bubble is already on screen (optimistic add in send()); this
          // tells the user it reaches Mimi mid-run rather than starting a new turn.
          setItems((p) => [
            ...p,
            { kind: "notice", tone: "info", text: "Your message takes priority. Mimi will follow it as soon as the current step can stop safely." },
          ]);
          break;
        case "input_rejected": {
          // A paid choice is checked again by the sidecar. A failed check
          // returns the message to the composer without restoring consent.
          const rejected = pendingManual.current?.session === session ? pendingManual.current.item : null;
          if (rejected) {
            pendingManual.current = null;
            setComposerPrefill({ text: rejected.text, attachments: rejected.attachments, nonce: ++prefillNonce.current, restore: true });
            refreshFreeTier();
          }
          setItems((p) => [
            ...p.filter((item) => item !== rejected),
            { kind: "notice", tone: "warn", text: d.error || "That message was rejected." },
          ]);
          break;
        }
        case "turn_done":
          setItems(clearComputerPrompts);
          if (wasRunning && d.completed === true) alertUser("done", "Mimi finished", "Your task is done. Open MimiWork to see the result.");
          // Mimi answers with the last step still in progress: a message only to tick it off
          // would keep the person waiting.
          if (d.completed === true)
            setTodo((list) => list.some((it) => it.status === "pending") ? list : list.map((it) => ({ ...it, status: "done" })));
          wasRunning = false;
          setRunning(false);
          setStopping(false);
          setStopError("");
          refreshSessions();
          refreshFreeTier();
          // Catch-all artifact refresh: files created via shell or on a brand-new session (whose
          // record only exists after the first save) appear once the turn completes.
          setBrowserRefreshKey((k) => k + 1);
          if (sessionId.startsWith("__run__")) announceAutomationsChanged();
          break;
      }
    };

    const session = new Session(sessionId, workspace || "", agent, {
      onEvent: handleEvent,
      onOpen: () => {
        if (visit.current.id !== sessionId) return;
        setConnected(true);
      },
      onClose: () => {
        if (pendingManual.current?.session === session) pendingManual.current = null;
        setControlSession("");
        setConnected(false);
        missedEvents = true;
      },
    });
    sessionRef.current = session;
    return () => {
      if (pendingManual.current?.session === session) pendingManual.current = null;
      session.close();
    };
    // NOTE: `workspace` is intentionally NOT a dependency. Every real workspace change
    // (pick folder, select/switch session, new session) is paired with a `sessionId`
    // change, so the socket still reconnects when it should. The one workspace-only change
    // is the `ready` handler adopting the server's provisioned Cowork scratch dir — listing
    // `workspace` here made that adoption tear down and rebuild the socket immediately after
    // first connect, dropping the user's first message (the "send twice" bug). The scratch
    // dir is deterministic from `sessionId` server-side, so skipping that reconnect is safe.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [booting, sessionId, agent, refreshSessions, socketKey]);

  // A folder granted before the first message became the conversation's own folder
  // server-side (no temp dir). Adopt it and reconnect so the engine rebuilds on it —
  // the socket effect above deliberately ignores `workspace`, hence the key.
  useEffect(() => {
    const onAdopted = (e: Event) => {
      const d = (e as CustomEvent).detail as { sessionId: string; workspace: string };
      if (!d || d.sessionId !== sessionId) return;
      setWorkspace(d.workspace);
      setSocketKey((k) => k + 1);
    };
    window.addEventListener("coworker:workspace-adopted", onAdopted);
    return () => window.removeEventListener("coworker:workspace-adopted", onAdopted);
  }, [sessionId]);

  // Stream-following (FB-004): auto-scroll only while the user is AT the bottom, so scrolling
  // up to read during a streaming turn sticks. `atBottomRef` is the live truth (per scroll
  // event, no re-render); `following` mirrors it into state for the jump-to-latest pill.
  // Programmatic smooth-scrolls fire scroll events of their own — while one is in flight
  // (`autoScrollingRef`) they must not read as "the user scrolled up", or every stream tick
  // would disengage its OWN follow. The animation only moves down, so a decreasing scrollTop
  // mid-flight can only be the user taking over.
  const atBottomRef = useRef(true);
  const autoScrollingRef = useRef(false);
  const lastScrollTopRef = useRef(0);
  const [following, setFollowing] = useState(true);
  const scrollToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    autoScrollingRef.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };
  const followLatest = () => {
    atBottomRef.current = true;
    setFollowing(true);
    scrollToBottom();
  };
  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const top = el.scrollTop;
    const atBottom = el.scrollHeight - top - el.clientHeight < 48;
    if (autoScrollingRef.current) {
      if (atBottom) autoScrollingRef.current = false; // landed
      else if (top >= lastScrollTopRef.current) {
        lastScrollTopRef.current = top; // still animating down — not the user
        return;
      } else autoScrollingRef.current = false; // moved UP mid-flight — user takeover
    }
    lastScrollTopRef.current = top;
    atBottomRef.current = atBottom;
    setFollowing(atBottom);
  };
  // A different session is a fresh viewport — never inherit a scrolled-up state. Declared
  // BEFORE the auto-scroll effect: when a session switch and its hydrated items land in one
  // commit, the reset must run first or the stale ref would skip the initial bottom-scroll.
  useEffect(() => {
    atBottomRef.current = true;
    setFollowing(true);
  }, [sessionId]);
  useEffect(() => {
    if (atBottomRef.current) scrollToBottom();
  }, [items, streaming]);

  // Track produced-file count for the topbar "Artifacts" affordance (works even when the rail is
  // hidden, where the rail itself doesn't fetch). Cowork only; refreshes on file writes/turn end.
  useEffect(() => {
    if (agent !== "cowork" || surface !== "session") {
      setArtifactCount(0);
      return;
    }
    getArtifacts(sessionId).then((a) => setArtifactCount(a.length)).catch(() => {});
  }, [agent, surface, sessionId, browserRefreshKey]);

  // Keep the active session's pending Inbox items fresh (answer-in-context card). Loads on session
  // change + after each turn, plus a slow poll so an unattended agent's new question surfaces.
  useEffect(() => {
    if (surface !== "session") return;
    let active = true;
    const load = () => {
      const target = visit.current;
      if (target.id !== sessionId) return;
      getInbox(sessionId, "pending").then((pending) => {
        if (active && visit.current === target) setSessionInbox(pending);
      }).catch(() => {});
      getUnattended(sessionId).then((on) => {
        if (active && visit.current === target) markUnattended(on);
      }).catch(() => {});
    };
    load();
    const t = setInterval(load, 4000);
    return () => { active = false; clearInterval(t); };
  }, [surface, sessionId, browserRefreshKey, markUnattended]);

  // An attended approval is ALSO a pending item in this session's Inbox (visibility
  // "inline"), and the transcript already shows it as a live card. Docking that item above
  // the composer too showed every permission request twice (owner report 2026-10-18).
  const inlineApproval = !unattended && items.some((it) => it.kind === "approval" && !it.resolved);
  const dockedInbox = sessionInbox.find((it) => !(inlineApproval && it.kind === "approval"));
  const pendingQuestion = [...items].reverse().find((i) => i.kind === "question" && !i.resolved);
  // Live ask_user in an attended session: answered inline, on the same card as in the Inbox.
  const liveQuestion: InboxItem | null = !unattended && pendingQuestion?.kind === "question" ? {
    id: pendingQuestion.id || "live-question",
    session_id: sessionId,
    kind: "question",
    title: pendingQuestion.question,
    body: pendingQuestion.body || "",
    state: "pending",
    resolution: null,
    inbox: "default",
    created_at: "",
    resolved_at: null,
    options: pendingQuestion.options,
    allow_text: pendingQuestion.allow_text,
    multi: pendingQuestion.multi,
    header: pendingQuestion.header,
    questions: pendingQuestion.questions,
  } : null;
  const waitingQuestion = liveQuestion ?? dockedInbox;
  // A message or Stop ends the questions that wait in this conversation. What is already filled in
  // on their page goes to Mimi first and the rest right behind it, so that no answer is lost.
  const afterAnswers = (then: () => void) => {
    const answers = waitingQuestion ? answersSoFar(waitingQuestion) : "";
    if (!waitingQuestion || !answers) return then();
    const { id } = waitingQuestion;
    void resolveSessionInbox(id, answers)
      .then((ok) => { if (ok) saveAnswers(id, {}); })
      .catch(() => {})
      .finally(then);
  };

  const send = (text: string, attachments?: Attachment[], skill?: string, autoCredits = false, selected = model, page: PageRequest = {}) => {
    const answers = waitingQuestion ? answersSoFar(waitingQuestion) : "";
    // After a restart nothing runs while a page of questions waits. Files and skills need a task
    // of their own, and starting one here would throw the answers away.
    if (answers && !running && (attachments?.length || skill)) {
      setAppNotice("Send your answers to Mimi first, then this message.");
      return false;
    }
    // Answers that go ahead of the message set Mimi to work, so the message joins that task.
    const busy = running || !!answers;
    const offer = allowanceRequest(busy ? "" : selected, siteOfModel(selected) === allowance.site ? freeTier : null);
    if (!offer || (!busy && manualCreditsRequired(selected, offer) && !autoCredits)) {
      setAppNotice(!offer ? "Check the free allowance before sending." : "Choose Auto or allow credits for this task.");
      refreshFreeTier();
      return false;
    }
    const session = sessionRef.current;
    if (!session || pendingManual.current?.session === session) return false;
    // Force-run shows exactly what the user typed: "/name rest". Must match the server's
    // `display` sidecar formula so the turn_start dedupe recognizes the local echo.
    const shown = page.display || (skill ? `/${skill}${text ? ` ${text}` : ""}` : text);
    visit.current.firstTurn ??= shown;
    const item = { kind: "user" as const, text: shown, attachments, ts: Date.now() / 1000 };
    if (!busy && manualCreditsRequired(selected, offer)) pendingManual.current = { session, item };
    setItems((p) => [...p, item]);
    // The visible model rides along with the message (single source of truth per turn).
    afterAnswers(() => session.userMessage(text, attachments, selected, skill, autoCredits, offer,
      busy && /^qualitati(_cn)?:mimi-(wolf|werewolf)$/.test(selected), page));
    followLatest(); // sending always re-engages stream-following, wherever the user had scrolled
    return true;
  };

  // The built-in "/" commands the composer hands over — same names as Claude Code and
  // Cowork, so what a user learns here works there (owner ask 2026-08-23).
  const runAppCommand = (name: string) => {
    switch (name) {
      case "help":
        return openSettings("transfer");
      case "skills":
        return openSettings("skills");
      case "memory":
        return openSettings("memory");
      case "model":
        return openSettings("models");
      case "clear":
        startNewSession(agent);
        return;
      case "init":
        // Claude Code's /init, in this app's vocabulary: read the folder, write the
        // house rules the next session will start from.
        send(
          "Set up this folder's house rules: look at what is here, then write an " +
            "AGENTS.md at the folder root with the conventions you should follow — how " +
            "I like documents written, where things go, what to leave alone. Keep it " +
            "short and concrete, and show me the file when it's written.",
        );
        return;
      case "compact": {
        if (!sessionId) return;
        void compactSession(sessionId).then((out) => {
          setItems((p) => [
            ...p,
            {
              kind: "notice",
              tone: out.ok ? "info" : "warn",
              text: out.ok
                ? out.compacted
                  ? out.notice || "Conversation compacted — older turns are now a summary."
                  : "Nothing to compact yet — this conversation still fits comfortably."
                : out.error || "Could not compact this conversation.",
            },
          ]);
        });
        return;
      }
      default:
        return;
    }
  };
  // Resolving a LIVE prompt also resolves its parked Inbox mirror server-side, but the polled
  // `sessionInbox` copy stays "pending" for up to a poll cycle — long enough for the docked
  // answer-in-context card to flash the SAME request again right after the user answered it
  // (tester catch 2026-07-12: a Slack send "asked twice"). Drop the mirror optimistically;
  // the 4s poll restores anything genuinely still pending.
  const dropSessionInbox = (kind: string) =>
    setSessionInbox((cur) => cur.filter((it) => it.kind !== kind));
  const approve = (decision: ApprovalDecision, approvalId?: string) => {
    setItems((p) => resolveLastApproval(p, decision, approvalId));
    if (!approvalId) dropSessionInbox("approval");
    sessionRef.current?.approve(decision, approvalId);
  };
  // y / a / n on the pending card (Claude Code's keys). "Always" means what the card's own
  // button means for that tool: the command for run_shell, the tool otherwise — and nothing
  // for a connector or a skill proposal, which get no standing grant.
  const quickApprove = (answer: "yes" | "always" | "no") => {
    const ap = pendingApproval?.kind === "approval" ? pendingApproval : null;
    if (!ap || unattended) return;
    if (answer === "yes") return approve("once");
    if (answer === "no") return approve("deny");
    if (ap.category === "connector" || isGmailWrite(ap.name) || ap.name === "save_skill") return;
    if (/always asks/.test(ap.reason || "")) return; // the card offers no standing grant here either
    approve(ap.name === "run_shell" ? "always_command" : "always_tool");
  };
  const respondPlan = (approved: boolean, mode?: string, feedback?: string) => {
    setItems((p) => resolveLastPlan(p, approved ? "approved" : "rejected"));
    dropSessionInbox("plan");
    sessionRef.current?.respondPlan(approved, mode, feedback);
    if (approved && mode) setMode(mode); // the server flips the live engine to this mode
  };
  const respondDirectory = (granted: boolean, path?: string, writable?: boolean) => {
    setItems((p) => resolveLastDirReq(p, granted ? "granted" : "denied"));
    dropSessionInbox("directory");
    sessionRef.current?.respondDirectory(granted, path, writable);
  };
  const answerQuestion = (answer: string) => {
    setItems((p) => resolveLastQuestion(p, answer));
    dropSessionInbox("question");
    sessionRef.current?.respondQuestion(answer);
  };
  const interrupt = (force = false) => {
    const session = sessionRef.current;
    if (!session) return;
    setStopping(true);
    setStopError("");
    const stop = () => void session.interrupt(force).catch((error: unknown) => {
      if (sessionRef.current !== session) return;
      setStopError(error instanceof Error ? error.message : "Could not reach MimiWork. Try Force stop again.");
    });
    if (force) stop();
    else afterAnswers(stop);
  };
  const retryOffer = allowanceRequest(model, freeTier);
  const retryNeedsCredits = manualCreditsRequired(model, retryOffer);
  const retry = () => {
    const offer = retryOffer;
    if (!offer) {
      setAppNotice("Check the free allowance before sending.");
      refreshFreeTier();
      return;
    }
    setRunning(true);
    sessionRef.current?.retry(model, model.endsWith(":mimi-auto") ? undefined : offer, retryNeedsCredits);
  };
  const changeMode = (m: string) => {
    setMode(m);
    sessionRef.current?.setMode(m);
  };
  const changeModel = (m: string) => {
    if (running) return; // the server refuses mid-turn rebinds — don't let the header lie
    setModel(m);
    sessionRef.current?.setModel(m);
  };

  const startNewSession = (forAgent?: string, id = newId()) => {
    const target = forAgent || agent;
    setSurface("session"); // return to the conversation view if we were on a sub-view
    setItems([]);
    setUsage(emptyUsage());
    setStreaming("");
    setTodo([]);
    setRunning(false);
    // "New session" under a browsed persona switches to it (expand≠switch: the header alone
    // doesn't switch; this explicit action does).
    if (target !== agent) {
      setAgent(target);
      if (gatesWorkspace(target)) {
        // Never inherit the previous persona's folder — it may be a scratch dir. Clearing it
        // also blocks the connection effect, so nothing can chat behind the open gate.
        setWorkspace(null);
        setBranch(null);
        setShowGate(true);
      } else setShowGate(false);
    }
    // Knowledge family: a new conversation starts fresh (orphan) — clear the workspace so the
    // server provisions a NEW scratch dir for the new session id. Code keeps its repo.
    if (!gatesWorkspace(target)) setWorkspace(null);
    setSessionId(id);
    return id;
  };
  // Inbox → session: the item carries its session's workspace/agent, so open it directly.
  // UX-026: 5s top-right toast when a SCHEDULED automation run starts (never for
  // manual Run-now — the user is already watching). Rides the app-wide /ws/events
  // stream; View run opens the run's live session.
  const [runToast, setRunToast] = useState<{
    kind: "started" | "finished"; title: string; sessionId: string; workspace: string; agent: string; time: string;
  } | null>(null);
  useEffect(() => {
    let waitingOnUser = false;
    const stop = connectEvents((msg) => {
      const d = (msg.data ?? {}) as Record<string, string>;
      if (msg.type === "activity") {
        // Frames arrive when busy OR needs-you flips, so ring only on the needs-you edge.
        const waiting = Number((msg.data as { pending_input?: number } | undefined)?.pending_input) > 0;
        if (waiting && !waitingOnUser) alertUser("attention", "Mimi needs you", "An approval or a question is waiting for your answer.");
        waitingOnUser = waiting;
        return;
      }
      if (msg.type === "session_finished") {
        refreshSessions();
        if (msg.data?.completed === false) return;
        alertUser("done", "Mimi finished", d.title || "A task is done.");
        // The bell (owner ask 2026-09-17): a conversation finished while another was on
        // screen. The sidebar dot stays until it is opened; the toast is the nudge.
        setRunToast({
          kind: "finished",
          title: d.title || "New session",
          sessionId: d.session_id || "",
          workspace: d.workspace || "",
          agent: d.agent || "cowork",
          time: new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }),
        });
        return;
      }
      if (msg.type !== "automation_run_started") return;
      setRunToast({
        kind: "started",
        title: d.task_title || "Automation",
        sessionId: d.session_id || "",
        workspace: d.workspace || "",
        agent: d.agent || "cowork",
        time: new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }),
      });
      announceAutomationsChanged(); // the Scheduled band's badge is now stale
    });
    return stop;
  }, []);
  useEffect(() => {
    if (!runToast) return;
    const t = window.setTimeout(() => setRunToast(null), 5000);
    return () => window.clearTimeout(t);
  }, [runToast]);

  // MEMORY-SPEC §5.1: undo a write the transcript just announced. A new memory is
  // deleted; an EDIT is rolled back to its previous text (deleting there would throw
  // away whatever the memory already held). The notice confirms in place either way.
  const undoMemorySave = async (id: number, previous?: string) => {
    if (previous) await updateMemory(id, previous).catch(() => {});
    else await deleteMemory(id).catch(() => {});
    announceMemoryChanged();
    setItems((p) =>
      p.map((it) => (it.kind === "memory" && it.id === id ? { ...it, undone: true } : it)),
    );
  };

  const openSessionFromInbox = (sid: string, ws: string, ag: string) => selectSession(sid, ws, ag);
  const restoreConversation = async (id: string) => {
    setSessionId(id);
    const target = visit.current;
    const started = Date.now() / 1000;
    setItems([]);
    setUsage(emptyUsage());
    setReasoningStream("");
    const messages = await getSessionMessages(id).catch(() => null);
    if (visit.current !== target || !messages?.length) return;
    // The local sidecar stamps user messages. If a just-sent turn already
    // reached disk, keep its live cards and replay only the earlier turns.
    const first = target.firstTurn;
    const overlap = first === undefined ? -1 : messages.findIndex((m) => {
      if (m.role !== "user" || typeof m.ts !== "number" || m.ts < started) return false;
      if (typeof first === "string") {
        const [item] = itemsFromMessages([m]);
        return item?.kind === "user" && item.text === first;
      }
      return m.source?.connector === first.connector && m.source?.ts === first.ts && m.source?.text === first.text;
    });
    const history = overlap < 0 ? messages : messages.slice(0, overlap);
    const older = itemsFromMessages(history);
    setItems((live) => [...older, ...live]);
    setUsage((live) => {
      const previous = usageFromMessages(history);
      if (!Object.keys(live.byModel).length) return previous;
      const sum = Object.values(live.byModel).reduce(addTurnUsage, previous);
      return { ...sum, context: live.context };
    });
  };
  const selectSession = async (id: string, ws: string, ag: string) => {
    setSurface("session"); // selecting a conversation always returns to the conversation view
    if (id === visit.current.id && running) return;
    setTodo([]);
    setStreaming("");
    setRunning(false);
    if (ag) setAgent(ag);
    if (!gatesWorkspace(ag)) setShowGate(false);
    if (ws && ws !== workspace) {
      setWorkspace(ws); // switch project to the session's folder
      setBranch(null);
    }
    await restoreConversation(id);
  };
  const switchAgent = async (name: string) => {
    setSurface("session");
    if (name === agent) return;
    const before = visit.current;
    rememberLastSession(agent, sessionId, workspace);
    const knownSessions = sessions.length ? sessions : await getSessions().catch(() => []);
    const knownFolders = recentFolders.length
      ? recentFolders
      : await getRecentWorkspaces().catch(() => []);
    if (visit.current !== before) return;
    const target = resumeTargetForAgent(name, knownSessions);

    setAgent(name);
    setItems([]);
    setUsage(emptyUsage());
    setStreaming("");
    setTodo([]);
    setRunning(false);

    // The live workspace is only a valid fallback for a gated persona if it came from
    // another gated persona — a knowledge persona's workspace is a scratch dir, and a
    // code-family session must never adopt one. (`agent` is still the previous persona here.)
    const inheritable = gatesWorkspace(agent) ? workspace : null;

    if (target) {
      // Code falls back to a recent folder; Cowork resumes its scratch (target.workspace) or
      // starts orphan ("" → server provisions). Chat has no workspace.
      const targetWorkspace = gatesWorkspace(name)
        ? target.workspace || fallbackWorkspace(inheritable, knownFolders)
        : needsWorkspace(name)
          ? target.workspace || ""
          : "";
      if (targetWorkspace && targetWorkspace !== workspace) {
        setWorkspace(targetWorkspace);
        setBranch(null);
      } else if (!targetWorkspace) {
        setWorkspace(null); // orphan cowork: clear so the next `ready` adopts a fresh scratch
      }
      if (!gatesWorkspace(name)) setShowGate(false);
      else if (targetWorkspace) setShowGate(false);
      else setShowGate(true);
      await restoreConversation(target.sessionId);
      return;
    }

    const id = newId();
    const fallback = gatesWorkspace(name) ? fallbackWorkspace(inheritable, knownFolders) : "";
    if (fallback && fallback !== workspace) {
      setWorkspace(fallback);
      setBranch(null);
    } else if (!fallback && needsWorkspace(name)) {
      setWorkspace(null); // orphan cowork: server provisions a fresh scratch on connect
    }
    setSessionId(id);
    rememberLastSession(name, id, fallback);
    if (!gatesWorkspace(name)) setShowGate(false);
    else setShowGate(!fallback);
  };
  const chooseWorkspace = (path: string, b?: string | null) => {
    setWorkspace(path);
    setBranch(b ?? null);
    setShowGate(false);
    setGateCreate(false);
    setItems([]);
    setUsage(emptyUsage());
    setStreaming("");
    setTodo([]);
    setSessionId(newId());
    getProjects().then(setProjects).catch(() => {});
  };
  // "New project" lives under a project-scoped persona's accordion. Switch to that persona, start a
  // fresh session with no folder yet, and open the gate in create mode — so the gate's
  // surface==="session" && gatesWorkspace(agent) guard passes even if the active session was Chat/Cowork.
  // PROJECTS: start a fresh conversation bound to a known project folder (no gate — the
  // folder was already chosen when the project was created).
  const renameConversation = async (id: string, title: string) => {
    const res = await renameSession(id, title);
    if (res.ok) refreshSessions();
  };
  // Dragging a conversation onto a project FILES it there. It does not move files: the
  // session keeps the workspace it already had, because how you organise conversations
  // and where their documents live are different questions now (2026-08-31).
  const moveConversation = async (id: string, projectId: string | null) => {
    const res = await moveSessionToProject(id, projectId).catch(() => ({
      ok: false,
      error: "server unreachable",
    }));
    if (!res.ok) {
      setAppNotice("That conversation could not be moved into the project. Try again in a moment.");
      return;
    }
    refreshSessions();
    void getProjects().then(setProjects).catch(() => {});
  };

  // "+" on the Projects band: a group needs only a name, so make one and open it —
  // no folder picker, because a project is not a folder any more.
  const createGroup = async () => {
    const out = await createProject("New project").catch(() => null);
    if (!out?.ok || !out.project) return;
    await getProjects().then(setProjects).catch(() => {});
    openProject(out.project.id);
  };
  // Fork (design spec 2026-08-20 §3): duplicate the thread server-side, then open the
  // copy — the original stays untouched in the list.
  const forkConversation = async (id: string) => {
    const res = await forkSession(id).catch(() => null);
    if (res?.ok && res.id) {
      refreshSessions();
      void selectSession(res.id, res.workspace || "", res.agent || "cowork");
    }
  };
  const togglePinned = async (id: string, pinned: boolean) => {
    await setSessionFlags(id, { pinned });
    refreshSessions();
  };
  const toggleArchived = async (id: string, archived: boolean) => {
    await setSessionFlags(id, { archived });
    refreshSessions();
    // Archiving the open chat: leave it and start fresh (it moves to the Archived section).
    if (archived && id === visit.current.id) {
      setItems([]);
      setUsage(emptyUsage());
      setStreaming("");
      setTodo([]);
      setRunning(false);
      setSessionId(newId());
    }
  };
  const deleteConversation = async (id: string) => {
    const res = await deleteSession(id);
    if (!res.ok) return;
    composerDrafts.delete(id);
    refreshSessions();
    if (id === visit.current.id) {
      setItems([]);
      setUsage(emptyUsage());
      setStreaming("");
      setTodo([]);
      setRunning(false);
      setSessionId(newId());
    }
  };

  // "Run now": prepare a manual run, open its session, and auto-send the task so the agent
  // runs LIVE in the main view; finalize it in history once the first turn finishes.
  const openRunSession = (
    sessionId: string,
    ws: string,
    ag: string,
    task?: { id: string; title: string },
  ) => {
    setRunContext(task ?? null);
    setSurface("session");
    setShowGate(false);
    selectSession(sessionId, ws, ag);
  };
  // Apps (spec 2026-09-03): build or improve one in a conversation under the mimi-apps
  // skill. The session that built an app is reopened when it still exists, so Mimi has
  // the context; otherwise a fresh one starts and the prompt carries the current HTML.
  const buildApp = (text: string, opts?: { builderSession?: string; model?: string; mode?: string; display?: string }) => {
    const builderSession = opts?.builderSession;
    const known = builderSession ? sessions.find((s) => s.session_id === builderSession) : undefined;
    if (known && known.session_id === sessionId) {
      setSurface("session");
      if (opts?.model && !running) changeModel(opts.model);
      if (opts?.mode) changeMode(opts.mode);
      send(text, undefined, "mimi-apps", false, running ? model : opts?.model, { display: opts?.display });
      return;
    }
    pendingPromptRef.current = {
      sessionId: known?.session_id ?? startNewSession("cowork"),
      text, skill: "mimi-apps", model: opts?.model, mode: opts?.mode, display: opts?.display,
    };
    if (known) void selectSession(known.session_id, known.workspace || "", known.agent || "cowork");
  };
  // Agents: designing a system ("describe what you need") and running one both happen in
  // a fresh conversation under the mimi-agents skill, which knows the agent-system tools.
  const buildAgents = async (text: string, { folder, ...page }: PageRequest & { folder?: string } = {}) => {
    const id = newId();
    // The folder is bound before the conversation opens, so the first turn already works in it.
    if (folder && !(await addRoot(id, folder, true, { starter: true }).catch(() => null))?.ok) return false;
    pendingPromptRef.current = { sessionId: id, text, skill: "mimi-agents", ...page };
    startNewSession("cowork", id);
    return true;
  };
  const runTaskNow = async (taskId: string, title?: string) => {
    const r = await runAutomation(taskId);
    if (!r?.ok) throw new Error(r?.error || "Could not start the run.");
    pendingPromptRef.current = { sessionId: r.session_id, text: r.prompt };
    openRunSession(r.session_id, r.workspace, r.agent, { id: taskId, title: title || "" });
  };

  const idle = items.length === 0 && !streaming;
  const pendingApproval = [...items].reverse().find((i) => i.kind === "approval" && !i.resolved);
  // The global key handler is bound once; it reads the current answerer through this ref.
  const quickApproveRef = useRef<((answer: "yes" | "always" | "no") => void) | null>(null);
  // A stray key in another panel must never send a window to the model, and a letter
  // pressed on another page (in Mail, "a" is Reply all) must never answer a card that is
  // not on screen.
  const canQuickApprove = surface === "session" && pendingApproval?.kind === "approval" && !unattended && !pendingApproval.name.startsWith("computer_");
  quickApproveRef.current = canQuickApprove ? quickApprove : null;
  const pendingDirReq = [...items].reverse().find((i) => i.kind === "dirreq" && !i.resolved);
  const pendingPlan = [...items].reverse().find((i) => i.kind === "planreq" && !i.resolved);
  // Facts subtitle (§22): the session's FIXED facts, not controls — model (+ the
  // workspace folder for project-scoped sessions). Renders only once the session has history;
  // until then the model is still choosable in the composer, so there's no locked fact to state.
  const hasHistory = items.length > 0;
  // Curated labels read "Claude Opus 4.8 · Anthropic" — the provider suffix is dropdown context,
  // noise in a facts line. Fall back to the raw id without its provider prefix.
  const modelName = typeof model === "string" ? model : "";
  const modelDisplay =
    modelLabels[modelName]?.split(" · ")[0] ||
    (modelName.includes(":") ? modelName.split(":").slice(1).join(":") : modelName);
  // Persona name dropped for this release (owner ask 2026-07-22): personas are hidden,
  // so "Coworker" read as noise. The model (+ project folder) are the real fixed facts.
  const subtitleParts = [modelDisplay];
  if (isProjectScoped(personaOf(agent)) && workspace) subtitleParts.push(baseName(workspace));
  const activeInfo = sessions.find((s) => s.session_id === sessionId);
  const activeTitle = activeInfo?.title || "New session";

  const desktop = isTauri();
  // Dev-only: `?overlay=1` simulates the desktop overlay layout in the browser (adds the
  // tauri-overlay class + draws fake traffic lights at the real position) so the top-left can be
  // tuned in the preview without a DMG build. Never active in the real app (isTauri() short-circuits).
  const simOverlay = !desktop && new URLSearchParams(window.location.search).has("overlay");
  // Overlay layout is macOS-ONLY: Windows/Linux keep the native title bar, so the mac
  // compensations (traffic-light insets, lowered top strips) must not apply there —
  // they rendered as misalignments under Windows' native bar (caught 2026-07-21).
  const overlay = (desktop && platformOS() === "macos") || simOverlay;
  const beginWindowDrag = (event: PointerEvent) => {
    if (!desktop || event.button !== 0) return;
    startWindowDrag();
  };

  if (booting || !uiReady) {
    return (
      <div className={"app boot-splash" + (overlay ? " tauri-overlay" : "")}>
        {/* overlay (not desktop): ?overlay=1 previews the splash's top-left in the browser
            too — the wordmark/traffic-light alignment is exactly what it exists to tune. */}
        {overlay && (
          <div className="titlebar-drag" data-tauri-drag-region onPointerDown={beginWindowDrag}>
            <span className="titlebar-brand brand-wordmark">
              <Icon name="logo" size={13} className="mark" /> MimiWork<span className="beta-tag">BETA</span>
            </span>
          </div>
        )}
        {simOverlay && (
          <div className="sim-traffic-lights" aria-hidden="true">
            <span /><span /><span />
          </div>
        )}
        {/* Mimi, not a mark. Opening the app is the one moment it has a face, and a star
            is nobody's face — so a puppy greets you, a different pose each launch
            (owner ask 2026-08-31). */}
        <div className="boot-mark">
          <img src={bootPose} alt="" className="boot-mimi" draggable={false} />
        </div>
        <div className="boot-text">
          {resumedExisting ? "Restoring your session…" : "Starting MimiWork…"}
          <span className="beta-tag">BETA</span>
        </div>
      </div>
    );
  }

  return (
    <div
      className={
        "app" +
        (overlay ? " tauri-overlay" : "") +
        (navCollapsed ? " nav-collapsed" : "") +
        (navCollapsed && navPeek ? " nav-peek" : "")
      }
    >
      {/* Dev-only fake traffic lights so ?overlay=1 previews the real desktop top-left. */}
      {simOverlay && (
        <div className="sim-traffic-lights" aria-hidden="true">
          <span /><span /><span />
        </div>
      )}
      {/* Desktop-only auto-update prompt (15s after boot, then every 30 min; inert in browser). */}
      <UpdateBanner />
      {appNotice && (
        <div className="fixed top-3 left-1/2 -translate-x-1/2 z-[46] w-[440px] max-w-[92vw] shadow-lg rounded-lg" data-testid="app-notice">
          <InlineNotice text={appNotice} onDismiss={() => setAppNotice("")} />
        </div>
      )}
      {/* UX-026: automation-start toast — quiet panel, neutral dot/drain, accent only
          on the action (rev 2); auto-dismisses with the 5s drain bar. */}
      {runToast && (
        <div
          className="fixed top-3 right-3 z-[45] w-[290px] bg-panel border border-line rounded-xl shadow-lg px-3.5 pt-3 pb-2.5"
          data-testid="automation-toast"
        >
          <div className="flex items-center gap-2 text-[12.5px] font-semibold">
            <span className={"w-[7px] h-[7px] rounded-full " + (runToast.kind === "finished" ? "bg-accent" : "bg-faint toast-pulse")} />
            {runToast.kind === "finished" ? "Finished while you were away" : "Automation started"}
          </div>
          <div className="text-[12.5px] text-muted mt-0.5 ml-[15px] truncate">
            {runToast.title} · {runToast.time}{runToast.kind === "started" ? " run" : ""}
          </div>
          <div className="flex items-center justify-between ml-[15px] mt-1.5">
            <button
              className="text-[12.5px] text-accent font-medium"
              data-testid="toast-view-run"
              onClick={() => {
                selectSession(runToast.sessionId, runToast.workspace, runToast.agent);
                setRunToast(null);
              }}
            >
              {runToast.kind === "finished" ? "Open ›" : "View run ›"}
            </button>
            <button
              className="text-[12px] text-faint px-0.5"
              data-testid="toast-dismiss"
              title="Dismiss"
              onClick={() => setRunToast(null)}
            >
              ✕
            </button>
          </div>
          <div className="absolute left-3 right-3 bottom-1 h-[2px] rounded bg-line overflow-hidden">
            <span className="block h-full bg-faint toast-drain" />
          </div>
        </div>
      )}
      {/* When collapsed, a thin left-edge zone peeks the nav back as a floating overlay. */}
      {navCollapsed && (
        <div
          className="nav-hover-zone"
          onMouseEnter={() => setNavPeek(true)}
          aria-hidden="true"
        />
      )}
      {/* Explicit reveal affordance while collapsed (alongside hover-peek + ⌘B) — on every
          surface EXCEPT the session view, whose topbar carries the [sidebar][+][search] cluster
          instead (§22; no duplicate reveal buttons). */}
      {navCollapsed && !navPeek && surface !== "session" && (
        <button
          className="nav-reveal-btn"
          onClick={toggleNav}
          onMouseEnter={() => setNavPeek(true)}
          title="Show sidebar (⌘B)"
          aria-label="Show sidebar"
        >
          <Icon name="sidebar" size={16} />
        </button>
      )}
      {tour && !onboarding && <Tour onDone={() => setTour(false)} />}
      {surface !== "session" && computer.state?.enabled && (
        <div className="fixed bottom-1 right-2 z-50 max-w-sm">
          <SharingBar computer={computer} />
        </div>
      )}
      {onboarding && (
        <Onboarding
          onDone={async (next, starter) => {
            const firstSession = newId();
            // Bind the chosen folder before the socket opens. Otherwise a previously
            // saved writable default can win the race with a read-only selection.
            if (next === "work" && starter?.workspace) {
              const folder = starter.workspace;
              const writable = starter.writable === true;
              const result = await addRoot(firstSession, folder, writable, { starter: true }).catch(() => null);
              if (!result?.ok) return false;
              if (writable && starter.remember) {
                const saved = await setDefaultFolder(folder, true).catch(() => null);
                if (!saved?.ok) setAppNotice("The folder is available here, but MimiWork could not save it for new conversations.");
              }
            }
            await setOnboarded(true).catch(() => {});
            setOnboarding(false);
            getHealth()
              .then((h) => {
                if (typeof h?.model === "string" && h.model) setModel(h.model);
              })
              .catch(() => {});
            loadSettings(); // pick up a model connected during setup (clears the composer chip)
            // First-run tour (owner ask 2026-08-29): via the open-tour handler, which
            // returns to the session view first — the spotlights point at live session
            // elements, and setup may have been replayed from Settings. Skipped when
            // setup hands off to another surface.
            if (next !== "gallery" && next !== "automations" && next !== "connectors")
              window.setTimeout(
                () => window.dispatchEvent(new CustomEvent("coworker:open-tour")),
                600,
              );
            if (next === "gallery") {
              // The specialists tip: land on Settings ▸ Personas, where the Gallery link lives.
              openSettings("personas");
            } else if (next === "automations") {
              // "Create your first automation" (§29) lands on the Automations quickstart.
              setSurface("scheduled");
            } else if (next === "connectors") {
              setSurface("integrations");
            } else if (next === "work") {
              startNewSession("cowork", firstSession);
              openAccess(firstSession);
              if (starter?.prompt) prefillComposer(starter.prompt);
            }
          }}
        />
      )}
      <Sidebar
        agent={agent}
        workspace={workspace || ""}
        surfaces={surfaces}
        sessions={sessions}
        projects={projects}
        activeSession={sessionId}
        timeSaved={timeSavedTotal}
        onSwitchAgent={switchAgent}
        onNewSession={startNewSession}
        onSelectSession={selectSession}
        onNewProject={() => void createGroup()}
        onOpenProject={openProject}
        onRenameSession={renameConversation}
        onMoveSession={moveConversation}
        onForkSession={forkConversation}
        onDeleteSession={deleteConversation}
        onArchiveSession={toggleArchived}
        onTogglePin={togglePinned}
        onManage={() => openSettings("appearance")}
        onOpenModelSettings={() => openSettings("models")}
        onOpenPersona={(id) => {
          openPersona(id, "session");
        }}
        onManagePersonas={() => openSettings("personas")}
        onOpenScheduled={() => setSurface("scheduled")}
        onOpenAutomation={(id) => {
          setScheduledOpenId(id);
          setSurface("scheduled");
        }}
        onOpenApps={() => setSurface("apps")}
        onOpenApp={(id) => {
          setAppsOpenId(id);
          setSurface("apps");
        }}
        appsActive={surface === "apps"}
        onOpenAgents={() => setSurface("agents")}
        onOpenAgentSystem={(id) => {
          setAgentsOpenId(id);
          setSurface("agents");
        }}
        agentsActive={surface === "agents"}
        onOpenIntegrations={() => setSurface("integrations")}
        onOpenAudit={() => { setActivitySite(accountSite); setSurface("audit"); }}
        onOpenInbox={() => setSurface("inbox")}
        onOpenMail={() => setSurface("mail")}
        onOpenFiles={() => setSurface("files")}
        scheduledActive={surface === "scheduled"}
        integrationsActive={surface === "integrations"}
        auditActive={surface === "audit"}
        inboxActive={surface === "inbox"}
        mailActive={surface === "mail"}
        filesActive={surface === "files"}
        collapsed={navCollapsed}
        onCollapse={toggleNav}
        onPeekLeave={() => setNavPeek(false)}
      />
      {(() => {
      const surfaceTitles: Record<Surface, string> = {
        session: "",
        scheduled: "Automations",
        apps: "Apps",
        agents: "Agents",
        integrations: "Connectors",
        audit: "Activity",
        inbox: "Inbox",
        mail: "Mail",
        persona: "Persona",
        settings: "Settings",
        project: projects.find((p) => p.id === projectId)?.name || "Project",
        files: "Files",
      };
      const view = surface === "apps" ? (
        <AppsView onBuild={buildApp} initialOpenId={appsOpenId} />
      ) : surface === "agents" ? (
        <AgentsView
          onBuild={buildAgents}
          onOpenChat={(id) => {
            const chat = sessions.find((s) => s.session_id === id);
            void selectSession(id, chat?.workspace || "", chat?.agent || "cowork");
          }}
          initialOpenId={agentsOpenId}
        />
      ) : surface === "scheduled" ? (
        <ScheduledView
          onOpenRun={openRunSession}
          onRunNow={runTaskNow}
          initialOpenId={scheduledOpenId}
          onDiscuss={(text) => {
            pendingPromptRef.current = { sessionId: startNewSession("cowork"), text };
          }}
        />
      ) : surface === "integrations" ? (
        <IntegrationsView initialConnector={connectorOpenId} />
      ) : surface === "settings" ? (
        <SettingsView
          key={settingsTab}
          initialTab={settingsTab}
          onOpenPersona={(id) => openPersona(id, "settings")}
          onOpenConnectors={() => setSurface("integrations")}
          onCreateSkill={(description) => {
            // The Skills doorway (SKILLS-SPEC §5.2): creation is a conversation. Fresh
            // session, description in the composer — the user reads and hits send. With
            // no description, the prefill invites them to finish the sentence there.
            startNewSession();
            prefillComposer(
              description
                ? `Build a new skill for me: ${description}`
                : "Build a new skill for me: (describe what the skill should do)",
            );
          }}
        />
      ) : surface === "audit" ? (
        <AuditView key={activitySite} site={activitySite} sessions={sessions}
          onOpenSession={(s) => void selectSession(s.session_id, s.workspace, s.agent)} />
      ) : surface === "files" ? (
        <WorkspaceView workspace={workspace} sessionId={sessionId} />
      ) : surface === "inbox" ? (
        <InboxView onOpenSession={openSessionFromInbox} />
      ) : surface === "mail" ? (
        <MailView
          onOpenConnectors={() => {
            setConnectorOpenId("email");
            setSurface("integrations");
          }}
          onAsk={(text, attachments) => {
            // A question asked in Mail is answered in a chat of its own, sent as it opens.
            pendingPromptRef.current = { sessionId: startNewSession("cowork"), text, attachments };
          }}
        />
      ) : surface === "persona" ? (
        <PersonaView
          personaId={personaViewId || agent}
          onOpenIntegrations={() => setSurface("integrations")}
        />
      ) : surface === "project" && projectId ? (
        <ProjectView
          projectId={projectId}
          onSelectSession={(id, ws, ag) => void selectSession(id, ws, ag)}
          onChanged={() => getProjects().then(setProjects).catch(() => {})}
          onDeleted={() => {
            // The page's subject is gone — leave it before it can re-fetch a dead id.
            setProjectId(null);
            setSurface("session");
            void getProjects().then(setProjects).catch(() => {});
            void refreshSessions();
          }}
        />
      ) : null;
      if (view) {
        return (
          <div className="surface-frame" data-testid="surface-frame">
            <div className="surface-back" data-tauri-drag-region onPointerDown={beginWindowDrag}>
              <button
                className="surface-back-btn"
                onMouseDown={(e) => e.stopPropagation()}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={goBack}
                data-testid="surface-back"
              >
                <Icon name="arrowLeft" size={14} /> Back
              </button>
              <span className="surface-back-sep">·</span>
              <span className="surface-back-title">{surfaceTitles[surface]}</span>
            </div>
            {view}
          </div>
        );
      }
      return (
      <div className={"main" + (surface === "session" && agent !== "chat" && !railHidden ? " rail-open" : "")}>
        <div className="main-topbar">
          {/* Left: the contextual cluster — [sidebar] [+ new session] [search] — rendered ONLY
              while the sidebar is collapsed (§22; the expanded sidebar already owns those
              actions). Clicks must not start a window drag. */}
          <div className="main-topbar-side" onPointerDown={beginWindowDrag}>
            {navCollapsed && (
              <div
                className="flex items-center gap-1"
                data-testid="topbar-cluster"
                onPointerDown={(e) => e.stopPropagation()}
              >
                <button
                  className="topbar-icon-btn"
                  onClick={toggleNav}
                  aria-label="Show sidebar"
                  title="Show sidebar (⌘B)"
                >
                  <Icon name="sidebar" size={16} />
                </button>
                <button
                  className="topbar-icon-btn"
                  onClick={() => startNewSession()}
                  aria-label="New session"
                  title="New session"
                >
                  <Icon name="plus" size={16} />
                </button>
                <button
                  className="topbar-icon-btn"
                  onClick={() => setSearchOpen(true)}
                  aria-label="Search"
                  title="Search"
                >
                  <Icon name="search" size={16} />
                </button>
              </div>
            )}
            {/* §32: no session-settings row up here anymore — the §23 rest/hover/click glance
                machinery retired with the drawer. "What can this touch" lives permanently on
                the rail's Access section header; the panel toggle is the one entry. */}
          </div>
          {/* Center: title + facts subtitle (§22, amended: the ⋯ menu removed — the nav row's
              hover cluster owns pin/rename/archive/delete). The title stays: with the sidebar
              collapsed it is the only session identifier, and it anchors the subtitle. */}
          <div className="main-title" onPointerDown={beginWindowDrag}>
            <span
              className={"main-title-text" + (activeInfo ? "" : " title-ghost")}
              title={activeTitle}
            >
              {activeTitle}
            </span>
            {/* Plain facts, no affordance: the persona page it used to open is hidden for
                this release (owner ask 2026-07-22). */}
            {hasHistory && (
              <span className="title-sub" data-testid="session-subtitle">
                {subtitleParts.join(" · ")}
              </span>
            )}
          </div>
          {/* Right: session-settings icon (§23) + panel toggle. Model/mode/persona chrome is
              gone — the facts live in the subtitle, the controls in the composer (§22). */}
          <div className="main-topbar-side main-topbar-actions" onPointerDown={beginWindowDrag}>
            {/* The working folder, always on show (owner ask 2026-08-20): which folder
                Mimi is pointed at should never require opening a panel to learn.
                Click opens it in the OS file manager via the artifact-reveal route
                (the workspace root is inside the session's roots). */}
            {workspace && (
              <button
                className="topbar-workspace-chip"
                data-testid="topbar-workspace"
                onMouseDown={(e) => e.stopPropagation()}
                // The chip names the session's FOLDER, which is no longer a project —
                // clicking it opens that folder (2026-08-31).
                onClick={() =>
                  void revealArtifact(sessionId, workspace, "open").catch(() => undefined)
                }
                title={workspace}
              >
                <Icon name="folder" size={13} />
                <span className="topbar-workspace-name">{folderName(workspace)}</span>
              </button>
            )}
            {agent === "cowork" && railHidden && artifactCount > 0 && (
              <button
                className="topbar-artifacts-btn"
                onMouseDown={(e) => e.stopPropagation()}
                onClick={() => setRailHidden(false)}
                title="Show files this conversation produced"
              >
                <Icon name="file" size={14} />
                <span>Artifacts</span>
                <span className="topbar-artifacts-count">{artifactCount}</span>
              </button>
            )}
            {/* §32: the panel toggle is the ONE session-panel entry, for every non-chat persona
                (the rail now carries Access, so code-family gets it too). */}
            {agent !== "chat" && (
              <button
                className="topbar-icon-btn"
                onMouseDown={(e) => e.stopPropagation()}
                onClick={() => {
                  autoRail.current = false; // a manual toggle takes control from the narrow-window fold
                  setRailHidden((h) => !h);
                }}
                aria-label={railHidden ? "Show side panel" : "Hide side panel"}
                title={railHidden ? "Show side panel" : "Hide side panel"}
              >
                <Icon name="sidebarRight" size={16} />
              </button>
            )}
          </div>
        </div>
        <div className={"main-workspace" + (railHidden ? " rail-hidden" : "")}>
          <div className="main-chat">
            {/* Automation-run context (owner ask 2026-07-04): a __run__ session looked like any
                other chat with no way back to the runs list. Lives INSIDE the chat column (which
                is padded to clear the absolute glass topbar — rendering above .main-workspace put
                it underneath the topbar; owner-reported CSS bug). */}
            {sessionId.startsWith("__run__") && (
              <div
                className="flex items-center gap-2 px-4 py-2 mb-1 rounded-lg text-[12.5px] border border-line bg-accentSoft/40"
                data-testid="run-banner"
              >
                <Icon name="clock" size={14} className="text-accent shrink-0" />
                <span className="truncate text-muted">
                  Scheduled run
                  {runContext?.title ? (
                    <>
                      {" — "}
                      <span className="text-ink font-medium">{runContext.title}</span>
                    </>
                  ) : null}{" "}
                  · started by an automation
                </span>
                <button
                  className="ml-auto shrink-0 text-accent font-medium hover:underline"
                  onClick={() => {
                    if (runContext) setScheduledOpenId(runContext.id);
                    setSurface("scheduled");
                  }}
                >
                  ← Back to runs
                </button>
              </div>
            )}
            <div className="main-scroll" ref={scrollRef} onScroll={handleScroll}>
              {idle ? (
                agent === "cowork" ? (
                  <SessionIntro
                    sessionId={sessionId}
                    onOpenSessionSettings={() => openAccess(sessionId)}
                    onPrefill={prefillComposer}
                  />
                ) : (
                  <div className="hero">
                    <h1 className="greeting">
                      <span className="mark"><Icon name="logo" size={22} className="inline-block align-[-2px]" /></span>
                      {agent === "chat" ? "How can I help?" : "Let's build something."}
                    </h1>
                    {needsWorkspace(agent) && (
                      <div className="suggestions">
                        <div className="suggest-head">Try a task</div>
                        {SUGGESTIONS.map((s, i) => (
                          <div className="suggest" key={i} onClick={() => workspace && send(s.text)}>
                            <span className="ico"><Icon name={s.ico} size={14} /></span>
                            {s.text}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )
              ) : (
                <>
                  <Transcript
                    items={items}
                    onApprove={approve}
                    runTask={runContext}
                    unattended={unattended}
                    running={running}
                    since={runningSince}
                    onRetry={retry}
                    onContinue={() => send(tr("Continue"))}
                    retryNeedsCredits={retryNeedsCredits}
                    onOpenActivity={(site) => { setActivitySite(site); setSurface("audit"); }}
                    onUndoMemory={(id, previous) => void undoMemorySave(id, previous)}
                    onShowMe={() =>
                      // Short on purpose: it is the user's bubble. The skill's own "how the
                      // last task was done" section carries the detail.
                      send("Visualize this task.", undefined, "show-me")
                    }
                    // §33 ref #3: sub-threshold streamed text renders INSIDE the live turn
                    // group (header when collapsed, quiet line when expanded) — never as a
                    // floating paragraph.
                    streamingText={streamMode(streaming, items, running) === "quiet" ? streaming : undefined}
                  />
                  {/* Live thinking (reasoning models): a quiet collapsed block that streams the
                      trace for anyone who expands it; folds into the answer's disclosure when
                      the message finalizes. */}
                  {running && reasoningStream && !streaming && (
                    <div className="transcript">
                      <ThinkingBlock text={reasoningStream} live />
                    </div>
                  )}
                  {streaming && streamMode(streaming, items, running) === "answer" && (
                    <div className="transcript">
                      <div className="bubble-assistant">
                        <Markdown text={streaming} />
                        <span className="stream-cursor">▍</span>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Scrolled up while the transcript is still growing → offer the way back down.
                Zero-height strip keeps the pill floating over the scroll area, above the
                composer, without reserving layout space. */}
            {!following && (running || !!streaming) && (
              <div className="relative h-0 z-10">
                <button
                  className="absolute bottom-3 left-1/2 -translate-x-1/2 flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-line bg-panel shadow-md text-[12px] text-muted hover:text-ink cursor-pointer whitespace-nowrap"
                  data-testid="jump-to-latest"
                  onClick={followLatest}
                >
                  <Icon name="chevronDown" size={13} />
                  Jump to latest
                </button>
              </div>
            )}

            <SharingBar computer={computer} />
            {/* A team at work keeps reporting while its review waits here, so the last event
                alone would say "Running a step" above a question only the person can answer. */}
            <TaskStatus running={running} connected={connected} since={runningSince}
              progress={dockedInbox || inlineApproval ? { ...progress, phase: "waiting" } : progress}
              lastReceived={lastReceived} stopping={stopping} error={stopError} />
            <Composer
              drafts={composerDrafts}
              tourActive={tour}
              mode={mode}
              model={model}
              models={models}
              autoModels={autoModels}
              modelLabels={modelLabels}
              running={running}
              connected={connected}
              modelReady={modelReady}
              onConnectModel={() => setConnecting(true)}
              onConfigureVoiceInput={() => openSettings("voice")}
              onSend={send}
              onAppCommand={runAppCommand}
              onInterrupt={() => interrupt()}
              stopping={stopping}
              onForceStop={() => interrupt(true)}
              onModeChange={changeMode}
              onModelChange={changeModel}
              freeTier={freeTier}
              onRefreshAllowance={refreshFreeTier}
              accountCredits={allowance.site === accountSite ? accountCredits : null}
              sessionId={sessionId}
              workspace={needsWorkspace(agent) ? workspace || "" : undefined}
              folderLabel={isProjectScoped(personaOf(agent)) && workspace ? baseName(workspace) : undefined}
              branch={branch}
              onQuickApprove={canQuickApprove ? quickApprove : undefined}
              onOpenAccess={computer.session ? () => openAccess(sessionId) : undefined}
              unattended={unattended}
              onUnattendedChange={agent !== "chat" ? toggleUnattended : undefined}
              prefill={composerPrefill}
              onPrefillConsumed={() => setComposerPrefill(undefined)}
              resetKey={sessionId}
              usage={usage}
              timeSaved={timeSaved}
              contextWindow={modelContextWindows[model]}
              contextBar={contextBar}
              placeholder={
                agent === "code"
                  ? "Ask the coder to build, fix, or explain…  (drop or paste files)"
                  : agent === "chat"
                    ? "Ask anything…  (drop or paste files)"
                    : "Ask Mimi…  (drop or paste files)"
              }
              approvalSlot={
                // Live inline cards are for ATTENDED sessions only; when Unattended the prompt is
                // parked in the Inbox and surfaced via the answer-in-context card below.
                !unattended && pendingPlan?.kind === "planreq" ? (
                  <PlanCard item={pendingPlan} onRespond={respondPlan} />
                ) : !unattended && pendingDirReq?.kind === "dirreq" ? (
                  <DirectoryRequestCard item={pendingDirReq} onRespond={respondDirectory} />
                ) : liveQuestion ? (
                  <InboxItemCard
                    item={liveQuestion}
                    // A page goes by its item's id: over the socket it would vanish without a
                    // word when the connection is down.
                    onResolve={(id, answer) => (isQuestionPage(liveQuestion) ? resolveSessionInbox(id, answer) : answerQuestion(answer))}
                    compact
                  />
                ) : dockedInbox ? (
                  // Unattended session blocked on an Inbox item — answer it in context.
                  <InboxItemCard item={dockedInbox} onResolve={resolveSessionInbox} compact />
                ) : undefined
              }
            />
                  </div>
          <RightRail
            active={surface === "session" && agent !== "chat" && !railHidden}
            sessionId={sessionId}
            refreshKey={browserRefreshKey}
            items={items}
            toolNames={items.filter((i) => i.kind === "tool").map((i: any) => i.name)}
            todo={todo}
            running={running}
            onPreviewChange={onArtifactPreview}
            showArtifacts={agent === "cowork"}
            personaId={agent}
            projectScoped={isProjectScoped(personaOf(agent))}
            workspace={workspace || undefined}
            branch={branch}
            scratchPrimary={agent === "cowork"}
            openAccessKey={accessRequest.sessionId === sessionId ? accessRequest.key : 0}
            computer={computer.session ? computer : undefined}
            onOpenIntegrations={() => setSurface("integrations")}
            onFeedback={(text, attachments) => send(text, attachments)}
            onRevise={(path) => prefillComposer(`Please revise the file ${JSON.stringify(path)}.

Changes I want:

Keep the original and save a revised copy. Check the requested changes and give me a link to the revised file.`)}
            onOpenApp={(id) => {
              setAppsOpenId(id);
              setSurface("apps");
            }}
            onFixApp={buildApp}
          />
        </div>
      </div>
      );
      })()}

      {/* Search from the collapsed-sidebar topbar cluster (the sidebar's own instance is
          unreachable while it's collapsed). */}
      {shortcutsOpen && <ShortcutsSheet onClose={() => setShortcutsOpen(false)} />}
      {connecting && (
        <ConnectModel
          onOwnKey={() => {
            setConnecting(false);
            openSettings("models");
          }}
          onClose={() => setConnecting(false)}
        />
      )}
      {searchOpen && (
        <SearchModal
          sessions={sessions}
          personas={personas ?? undefined}
          onSelect={(id, ws, ag) => {
            setSearchOpen(false);
            selectSession(id, ws, ag);
          }}
          onClose={() => setSearchOpen(false)}
        />
      )}

      {showGate && surface === "session" && gatesWorkspace(agent) && (
        <FolderGate
          create={gateCreate}
          onChoose={chooseWorkspace}
          onCancel={
            workspace
              ? () => {
                  setShowGate(false);
                  setGateCreate(false);
                }
              : undefined
          }
        />
      )}
      {workspaceTrustRequest && (
        <WorkspaceTrustPrompt
          request={workspaceTrustRequest}
          onClose={() => setWorkspaceTrustRequest(null)}
        />
      )}
    </div>
  );
}

// Revoking access may end a turn while a one-time approval is still visible.
function clearComputerPrompts(items: Item[]): Item[] {
  const keep = (it: Item) => it.kind !== "approval" || !!it.resolved || !it.name.startsWith("computer_");
  return items.every(keep) ? items : items.filter(keep);
}

function updateLastTool(
  items: Item[],
  name: string,
  status: string,
  preview?: string,
  hidden?: number,
  standingRule?: string,
): Item[] {
  const copy = [...items];
  for (let i = copy.length - 1; i >= 0; i--) {
    const it = copy[i];
    if (it.kind === "tool" && it.name === name && it.status === "…") {
      copy[i] = {
        ...it,
        status,
        preview,
        ...(hidden ? { hidden } : {}),
        ...(standingRule ? { standingRule } : {}),
      };
      break;
    }
  }
  return copy;
}

function setToolProgress(items: Item[], name: string, text: string): Item[] {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === "tool" && it.name === name && it.status === "…") {
      const copy = [...items];
      copy[i] = { ...it, progress: text };
      return copy;
    }
  }
  return items;
}

function resolveLastApproval(items: Item[], decision: ApprovalDecision, approvalId?: string): Item[] {
  const copy = [...items];
  for (let i = copy.length - 1; i >= 0; i--) {
    const it = copy[i];
    if (it.kind === "approval" && !it.resolved && it.approvalId === approvalId) {
      copy[i] = { ...it, resolved: decision };
      break;
    }
  }
  return copy;
}

function resolveLastDirReq(items: Item[], resolved: "granted" | "denied"): Item[] {
  const copy = [...items];
  for (let i = copy.length - 1; i >= 0; i--) {
    const it = copy[i];
    if (it.kind === "dirreq" && !it.resolved) {
      copy[i] = { ...it, resolved };
      break;
    }
  }
  return copy;
}

function resolveLastPlan(items: Item[], resolved: "approved" | "rejected"): Item[] {
  const copy = [...items];
  for (let i = copy.length - 1; i >= 0; i--) {
    const it = copy[i];
    if (it.kind === "planreq" && !it.resolved) {
      copy[i] = { ...it, resolved };
      break;
    }
  }
  return copy;
}

function resolveLastQuestion(items: Item[], answer: string): Item[] {
  const copy = [...items];
  for (let i = copy.length - 1; i >= 0; i--) {
    const it = copy[i];
    if (it.kind === "question" && !it.resolved) {
      copy[i] = { ...it, resolved: answer };
      break;
    }
  }
  return copy;
}
