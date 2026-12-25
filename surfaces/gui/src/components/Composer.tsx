import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useT } from "../i18n";
import type { Attachment, SessionUsage } from "../types";
import { isPdfFile, readFile } from "../attach";
import {
  expandCommand,
  getSettings,
  inspectPdf,
  listCommands,
  saveDroppedFile,
  searchFiles,
  sessionSkills,
  type FileHit,
  type QualitatiStatus,
  type SavedCommand,
  type SessionSkillRow,
} from "../api";
import { formatTokens, totalTokens } from "../usage";
import { formatSaved, worthShowing, type TimeSaved } from "../timesaved";
import { allowanceLabel, allowanceRequest, resetLabel, taskAllowance } from "../mimiAllowance";
import { Dropdown, type Option } from "./Dropdown";
import { Icon } from "./Icon";
import { MenuBackdrop } from "./MenuBackdrop";
import { Toggle } from "./Toggle";
import {
  cancelDictation,
  getDictationLevel,
  getDictationStatus,
  isTauri,
  startDictation,
  stopDictation,
  type DictationStatus,
  platformOS,
} from "../tauri";
import { ReportProblem } from "./ReportProblem";

// Three modes, in escalating order — ⇧⇥ cycles them, like Claude Code. Kept to three on
// purpose (owner ask 2026-08-23: the four-row menu read as complex): Plan takes the slot
// Discuss had, since a read-only conversation that also proposes a plan is strictly more
// useful than one that only talks. Discuss and Custom still work server-side — a session
// already in one keeps running; the picker just doesn't offer them. How these map onto
// Cowork and Claude Code lives on the Transfer guide, not in this menu.
const ACCEPT_EDITS_MAC = "Edit files and run scripts in the folder without asking; ask before anything that reaches further";
const PERMISSION_OPTIONS: Option[] = [
  {
    value: "interactive",
    label: "Default",
    description: "Ask before edits and commands",
  },
  {
    value: "accept_edits",
    label: "Accept edits",
    description: "Edit files in the folder without asking; still ask before commands",
  },
  {
    value: "plan",
    label: "Plan",
    description: "Explore and propose a plan — nothing runs until you approve",
  },
  { value: "auto", label: "Bypass permissions", description: "Run everything without asking" },
];
// Claude Code's names and order (owner ask 2026-09-17). ⇧⇥ cycles the first three the
// way Claude Code does; Bypass is a deliberate pick from the menu, never a keystroke away.
const CYCLE = ["interactive", "accept_edits", "plan"];

/** The built-in "/" commands. Names match Claude Code and Cowork so the muscle memory
 *  transfers; each one does something real here, none are decoration. */
export const APP_COMMANDS: { name: string; description: string }[] = [
  { name: "help", description: "How MimiWork maps to Claude Code, Cowork and Codex" },
  { name: "init", description: "Write an AGENTS.md of house rules for this folder" },
  { name: "clear", description: "Start a fresh conversation in this folder" },
  { name: "compact", description: "Condense this conversation's history now" },
  { name: "plan", description: "Switch to Plan — propose before acting" },
  { name: "permissions", description: "Change what needs your approval" },
  { name: "model", description: "Switch the model for this conversation" },
  { name: "memory", description: "What MimiWork remembers about this work" },
  { name: "skills", description: "Skills, plugins and what's enabled here" },
];

type PaletteRow =
  | { kind: "app"; name: string; description: string }
  | { kind: "command"; name: string; description: string; scope: string }
  | { kind: "skill"; name: string; description: string; scope: string; skill: SessionSkillRow };

const KIND_LABEL: Record<PaletteRow["kind"], string> = {
  app: "app",
  command: "command",
  skill: "skill",
};

// No hardcoded model fallback: until the server supplies the list (a few seconds after a
// cold app boot), the picker renders a disabled "Loading models…" chip. A baked-in list
// goes stale and silently offers ids the backend never confirmed (caught 2026-07-21).

// Drop the provider prefix for display (anthropic:claude-opus-4-8 → claude-opus-4-8); full id on hover.
const shortModel = (m: string) => (m.includes(":") ? m.split(":").slice(1).join(":") : m);

function localReset(when: string, t: (key: string) => string) {
  const date = new Date(when);
  if (Number.isNaN(date.getTime())) return "";
  const at = date.toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
  return `${at} ${t("local time")}`;
}

function freeAutoOption(model: string, choices: Props["autoModels"], tier: Props["freeTier"]) {
  if (!tier) return;
  const prefix = model.split(":")[0] + ":";
  const auto = prefix + "mimi-auto";
  const free = new Set(allowanceRequest(auto, tier)?.models);
  if (tier.remaining > 0) {
    free.add("mimi-puppy");
    free.add("mimi-hound");
  }
  if (choices?.[auto]?.some((id) => id.startsWith(prefix) && free.has(id.slice(prefix.length)))) return auto;
}

// Identify an attachment by name + payload size so duplicates (e.g. the same file picked twice,
// or a prefill applied twice) collapse to one chip.
const attKey = (a: Attachment) =>
  a.kind === "text"
    ? `t:${a.name}:${a.text?.length ?? 0}`
    : `${a.kind[0]}:${a.name}:${a.data_url?.length ?? 0}`;
const mergeAttachments = (cur: Attachment[], add: Attachment[]): Attachment[] => {
  const seen = new Set(cur.map(attKey));
  return [...cur, ...add.filter((a) => !seen.has(attKey(a)))].slice(0, 8);
};

export interface ComposerDraft {
  text: string;
  attachments: Attachment[];
  pendingSkill: SessionSkillRow | null;
}

function rememberDraft(
  drafts: Map<string, ComposerDraft> | undefined,
  sessionId: string | undefined,
  draft: ComposerDraft,
) {
  if (!drafts || !sessionId) return;
  if (draft.text || draft.attachments.length) drafts.set(sessionId, draft);
  else drafts.delete(sessionId);
}

interface Props {
  mode: string;
  model: string;
  models?: string[];
  autoModels?: Record<string, string[]>;
  modelLabels?: Record<string, string>; // curated display names (raw id when absent)
  running: boolean;
  connected: boolean;
  // False when the default model's provider has no key — the composer shows a "connect a model"
  // banner and routes sends to setup (preserving the draft) instead of dropping them.
  modelReady?: boolean;
  onConnectModel?: () => void;
  onConfigureVoiceInput?: () => void;
  onSend: (text: string, attachments?: Attachment[], skill?: string, autoCredits?: boolean) => boolean | void;
  // A built-in "/" command the composer can't perform itself (open Settings, start a
  // fresh conversation, compact…). Absent = those rows don't appear.
  onAppCommand?: (name: string) => void;
  // Feeds the "/" force-run popup (SKILLS-SPEC §4.1 #3): the popup lists this session's
  // effective skill menu. Absent (e.g. tests without sessions) → the popup never opens.
  sessionId?: string;
  onInterrupt: () => void;
  stopping?: boolean;
  onForceStop?: () => void;
  onModeChange: (mode: string) => void;
  onModelChange: (model: string) => void;
  // Puppy and Hound share a daily limit. The task counts belong to this site.
  accountCredits?: number | null;
  freeTier?: QualitatiStatus["free_tier"];
  onRefreshAllowance?: () => void;
  // When set (Code/Cowork), the Mode menu is shown. The folder/roots + branch controls left the
  // composer for the Session settings drawer (§22) — folder access is standing session config.
  workspace?: string;
  // The status line under the box: the project folder's name (only a real project — a
  // conversation's temporary space has nothing worth naming) and its git branch.
  folderLabel?: string;
  branch?: string | null;
  // Set while an approval is pending in the transcript: y / a / n answer it.
  onQuickApprove?: (answer: "yes" | "always" | "no") => void;
  onOpenAccess?: () => void;
  // Unattended / send-approvals-to-Inbox — folded into the Mode menu (§22): "who approves, and
  // when" is one mental model. Absent handler = no toggle (e.g. Chat).
  unattended?: boolean;
  onUnattendedChange?: (on: boolean) => void;
  approvalSlot?: ReactNode;
  // Push text + attachments into the composer (e.g. a start-panel task card). The `nonce` makes
  // repeated identical prefills re-apply; the user can still edit before sending.
  prefill?: { text: string; attachments?: Attachment[]; nonce: number; restore?: boolean };
  /** Fired once the prefill has landed in the box, so the host can drop it. A prefill left
   *  standing in the host's state re-applies on every remount — that is how a starter-card
   *  sentence ended up reappearing forever (owner report 2026-08-23). */
  onPrefillConsumed?: () => void;
  // Settings replaces the conversation view. The window owns the drafts so closing
  // it also releases any unsent files, without putting their contents on disk.
  drafts?: Map<string, ComposerDraft>;
  tourActive?: boolean;
  resetKey?: string;
  // Surface-specific hint shown in the empty textarea.
  placeholder?: string;
  // Per-session token usage (OPE-42) — absent/empty hides the usage chip entirely
  // (older servers, backends that don't report usage, fresh sessions).
  usage?: SessionUsage;
  timeSaved?: TimeSaved;
  // Context-window size (tokens) of the ACTIVE model, from the curated matrix;
  // undefined hides the fill meter (unverified/custom models) but keeps the counts.
  contextWindow?: number;
  // Settings toggle (default off): true shows the fill bar instead of the session total.
  contextBar?: boolean;
}

export function Composer(props: Props) {
  // A fresh instance prevents a late file read from landing in the next conversation.
  return <SessionComposer key={props.resetKey ?? props.sessionId} {...props} />;
}

function SessionComposer(props: Props) {
  const t = useT();
  const { drafts, sessionId } = props;
  const draft = sessionId ? drafts?.get(sessionId) : undefined;
  const [text, setText] = useState(draft?.text ?? "");
  const [attachments, setAttachments] = useState<Attachment[]>(draft?.attachments ?? []);
  // "/" force-run (SKILLS-SPEC §4.1 #3). The popup derives from the draft: it is open while
  // the text is a bare "/query" (no whitespace yet) and no skill is picked. Selecting a row
  // inserts "/name " INLINE in the box (Claude-Code style — the slash text IS the state);
  // the user keeps typing after it, and on send the prefix is stripped while the skill name
  // rides the user_message as its own field. Editing the prefix away un-picks the skill.
  // Caret offset, tracked so "@" mentions know which token is being typed.
  const caretRef = useRef<number | null>(null);
  const [pendingSkill, setPendingSkill] = useState<SessionSkillRow | null>(draft?.pendingSkill ?? null);
  useLayoutEffect(() => {
    rememberDraft(drafts, sessionId, { text, attachments, pendingSkill });
  }, [drafts, sessionId, text, attachments, pendingSkill]);
  const [slashSkills, setSlashSkills] = useState<SessionSkillRow[] | null>(null);
  const [savedCommands, setSavedCommands] = useState<SavedCommand[] | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  // "@" file mentions — the same gesture as Claude Code, Cowork and Codex. The query is
  // the token being typed at the caret; picking a hit rewrites that token.
  // null while looking, undefined once closed with Escape.
  const [mentionHits, setMentionHits] = useState<FileHit[] | null | undefined>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const prefixIntact =
    pendingSkill !== null &&
    (text === `/${pendingSkill.name}` || text.startsWith(`/${pendingSkill.name} `));
  useEffect(() => {
    if (pendingSkill && !prefixIntact) setPendingSkill(null);
  }, [pendingSkill, prefixIntact]);
  const slashQuery =
    !prefixIntact && props.sessionId && text.startsWith("/") && !/\s/.test(text.slice(1))
      ? text.slice(1).toLowerCase()
      : null;
  // "/" lists everything at once — app commands, saved commands, then the installed
  // skills — so a skill can be picked from the menu without knowing its name (owner
  // ask 2026-09-16; the old two-characters-first rule hid the skills entirely).
  const wantsSavedCommands = slashQuery !== null;
  const wantsSkills = slashQuery !== null;
  const paletteRows: PaletteRow[] = [
    ...(props.onAppCommand
      ? APP_COMMANDS.map((c) => ({ kind: "app" as const, ...c }))
      : []),
    ...(wantsSavedCommands
      ? (savedCommands ?? []).map((c) => ({
          kind: "command" as const,
          name: c.name,
          description: c.description,
          scope: c.scope,
        }))
      : []),
    ...(wantsSkills
      ? (slashSkills ?? [])
          .map((s) => ({
            kind: "skill" as const,
            name: s.name,
            description: s.description,
            scope: s.scope,
            skill: s,
          }))
      : []),
  ];
  const slashMatches = paletteRows.filter((row) => {
    // QualiTaTi entries are implementation capabilities Mimi chooses automatically,
    // not commands or skills a person should have to know by name.
    if (row.name.toLowerCase().startsWith("qualitati-")) return false;
    const query = slashQuery ?? "";
    const searchable =
      row.kind === "skill" ? `${row.name} ${row.description}` : row.name;
    return searchable.toLowerCase().includes(query);
  });
  const slashLoading =
    (wantsSavedCommands && savedCommands === null) ||
    (wantsSkills && slashSkills === null);
  const activeSlashIndex = Math.min(slashIndex, Math.max(slashMatches.length - 1, 0));

  useEffect(() => {
    if (!wantsSavedCommands) return;
    let live = true;
    listCommands(props.workspace)
      .then((all) => live && setSavedCommands(all))
      .catch(() => live && setSavedCommands([]));
    return () => {
      live = false;
    };
  }, [wantsSavedCommands, props.workspace]);

  useEffect(() => {
    if (!wantsSkills || !props.sessionId) return;
    let live = true;
    sessionSkills(props.sessionId, props.workspace)
      .then((all) => live && setSlashSkills(all.filter((s) => s.enabled)))
      .catch(() => live && setSlashSkills([]));
    return () => {
      live = false;
    };
  }, [wantsSkills, props.sessionId, props.workspace]);

  // `activeSlashIndex` clamps a late async result to a real row; the textarea change
  // handler resets the stored index whenever the person changes their query.
  const pickSkill = (s: SessionSkillRow) => {
    setPendingSkill(s);
    setText(`/${s.name} `);
    textareaRef.current?.focus();
  };
  const pickPaletteRow = (row: PaletteRow) => {
    if (row.kind === "skill") return pickSkill(row.skill);
    if (row.kind === "app") {
      // App commands take no arguments: run on pick, exactly like picking from a menu.
      runAppCommand(row.name);
      return;
    }
    // Saved commands take $ARGUMENTS: leave the prefix in the box so the user can type them.
    setText(`/${row.name} `);
    textareaRef.current?.focus();
  };

  // "@" mentions: the token at the caret, e.g. "…look at @chap" → "chap".
  const mentionQuery = (() => {
    const upToCaret = text.slice(0, caretRef.current ?? text.length);
    const m = /(?:^|\s)@([^\s@]*)$/.exec(upToCaret);
    return m ? m[1] : null;
  })();
  useEffect(() => {
    if (mentionQuery === null) {
      setMentionHits(null);
      setMentionIndex(0);
      return;
    }
    let live = true;
    const id = window.setTimeout(() => {
      searchFiles(mentionQuery, {
        workspace: props.workspace,
        sessionId: props.sessionId,
        limit: 8,
      })
        .then((hits) => live && setMentionHits(hits))
        .catch(() => live && setMentionHits(undefined));
    }, 120);
    return () => {
      live = false;
      window.clearTimeout(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mentionQuery, props.workspace, props.sessionId]);
  const pickMention = (hit: FileHit) => {
    const caret = caretRef.current ?? text.length;
    const before = text.slice(0, caret).replace(/@[^\s@]*$/, `@${hit.path} `);
    setText(before + text.slice(caret));
    caretRef.current = before.length;
    setMentionHits(null);
    textareaRef.current?.focus();
  };
  /** Insert one or more "@path" mentions at the caret, as if they had been picked from
   *  the "@" popup. */
  const insertMentions = (paths: string[]) => {
    if (!paths.length) return;
    const caret = caretRef.current ?? text.length;
    const head = text.slice(0, caret);
    const joined = paths.map((p) => `@${p}`).join(" ");
    const before = head + (head && !/\s$/.test(head) ? " " : "") + joined + " ";
    setText(before + text.slice(caret));
    caretRef.current = before.length;
    textareaRef.current?.focus();
  };

  /** A dropped file is a REFERENCE first, an upload second (owner ask 2026-08-24).
   *
   *  Dragging a document in means "work on this one", not "make a copy of it inside the
   *  conversation" — and uploading refused whatever the attachment path couldn't parse,
   *  so dropping a .docx from a folder Mimi can already read said "file type not
   *  supported" about a file it reads perfectly well. So: look the drop up by name in
   *  the folders this session was granted and mention the path it finds. Only a file
   *  from OUTSIDE those folders (nothing to point at) falls back to attaching. */
  const dropFiles = async (list: FileList) => {
    const files = Array.from(list);
    const mentions: string[] = [];
    const leftovers: File[] = [];
    for (const file of files) {
      let hit: FileHit | undefined;
      try {
        const hits = await searchFiles(file.name, {
          workspace: props.workspace,
          sessionId: props.sessionId,
          limit: 8,
        });
        const named = hits.filter((h) => h.path.split("/").pop() === file.name);
        // Same name in two granted folders: the size says which one was actually dragged.
        hit = named.find((h) => h.size === file.size) ?? named[0];
      } catch {
        hit = undefined;
      }
      if (hit) mentions.push(hit.path);
      else leftovers.push(file);
    }
    insertMentions(mentions);
    if (leftovers.length) addFiles(leftovers);
  };

  const [dragging, setDragging] = useState(false);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const [dictation, setDictation] = useState<DictationStatus | null>(null);
  const [dictationBusy, setDictationBusy] = useState<string | null>(null);
  const [dictationError, setDictationError] = useState<string | null>(null);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [attachNotice, setAttachNotice] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const noticeTimer = useRef<number | null>(null);

  // Rejected-attachment notice: visible ~8s, then clears (or on ✕).
  const showAttachNotice = (message: string) => {
    setAttachNotice(message);
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setAttachNotice(null), 8000);
  };

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const max = parseFloat(getComputedStyle(el).lineHeight || "22") * 4;
    const next = Math.min(el.scrollHeight, max);
    el.style.height = `${Math.max(next, 24)}px`;
    el.style.overflowY = el.scrollHeight > max ? "auto" : "hidden";
  }, [text]);

  // Apply a prefill (text + attachments) pushed from outside, then focus the composer. Applied at
  // most once per nonce (a ref guards against StrictMode/re-render double-fires), and attachments
  // are de-duplicated so the same file never lands twice.
  const appliedNonce = useRef<number>(-1);
  useEffect(() => {
    const p = props.prefill;
    if (!p || p.nonce === appliedNonce.current) return;
    appliedNonce.current = p.nonce;
    setText((current) => p.restore && current ? p.text + "\n\n" + current : p.text);
    if (p.attachments?.length) setAttachments((cur) => mergeAttachments(cur, p.attachments!));
    textareaRef.current?.focus();
    props.onPrefillConsumed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.prefill?.nonce]);

  // Dictation is intentionally native-only: the browser/dev build remains a local server client
  // and never turns on the browser microphone or ships audio anywhere.
  useEffect(() => {
    if (!isTauri()) return;
    const refresh = (event?: Event) => {
      const supplied = (event as CustomEvent<DictationStatus> | undefined)?.detail;
      if (supplied) {
        setDictation(supplied);
        return;
      }
      void getDictationStatus().then((status) => status && setDictation(status));
    };
    refresh();
    window.addEventListener("coworker:voice-input-changed", refresh);
    return () => window.removeEventListener("coworker:voice-input-changed", refresh);
  }, []);

  useEffect(() => {
    if (!dictation?.recording) {
      setRecordingSeconds(0);
      return;
    }
    const started = Date.now();
    const timer = window.setInterval(() => {
      setRecordingSeconds(Math.floor((Date.now() - started) / 1000));
    }, 250);
    return () => window.clearInterval(timer);
  }, [dictation?.recording]);

  // Live waveform: poll mic loudness at ~10Hz while recording; the bars scroll left so the
  // trace reads as a real input meter (owner catch on DMG #28 — the first cut's bars were
  // decorative constants and read as fake).
  const [levels, setLevels] = useState<number[]>([]);
  useEffect(() => {
    if (!dictation?.recording) {
      setLevels([]);
      return;
    }
    const timer = window.setInterval(() => {
      getDictationLevel().then((level) => {
        if (typeof level === "number") setLevels((cur) => [...cur.slice(-13), level]);
      });
    }, 100);
    return () => window.clearInterval(timer);
  }, [dictation?.recording]);

  useEffect(() => {
    if (!dictation?.recording) return;
    const cancelOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      void cancelDictation()
        .catch(() => undefined)
        .finally(() => {
          void getDictationStatus().then((status) => status && setDictation(status));
        });
    };
    window.addEventListener("keydown", cancelOnEscape);
    return () => window.removeEventListener("keydown", cancelOnEscape);
  }, [dictation?.recording]);

  const voiceReady = !!dictation?.supported && !!dictation?.model_verified && !!dictation?.test_passed;
  const recordingTime = `${Math.floor(recordingSeconds / 60)}:${String(recordingSeconds % 60).padStart(2, "0")}`;

  // Attach-time PDF thresholds (Settings > Models > Token savings): a big PDF must not ride whole in
  // every turn of the conversation, so one over the user's page or size limit goes in as a
  // file instead — saved to the chat's folder and read on demand with read_pdf, the same as
  // a Word file. Rejecting it (the old rule) left a drop of long papers with no way in
  // (owner hit it 2026-10-24: "I thought it just links the path").
  const addFiles = async (files: FileList | File[]) => {
    const list = Array.from(files);
    let maxPages = 20;
    let maxMb = 10;
    if (list.some(isPdfFile)) {
      try {
        const s = await getSettings();
        if (s.pdf_max_pages) maxPages = s.pdf_max_pages;
        if (s.pdf_max_mb) maxMb = s.pdf_max_mb;
      } catch {
        /* offline settings fetch — fall back to defaults */
      }
    }
    const readAll = await Promise.all(list.map(readFile));
    // A file a message cannot carry (over 10 MB, or a type that is not sent inline) is
    // saved into the chat's folder and mentioned, like a file that was already there.
    // The old notice blamed "folders this chat can read" for what was a size limit
    // (owner hit it 2026-11-11 with a 25 MB PDF).
    const savedNames: string[] = [];
    for (const [i, r] of readAll.entries()) {
      if (r !== null) continue;
      const name = props.sessionId ? await saveDroppedFile(props.sessionId, list[i]) : null;
      if (name) savedNames.push(name);
      else
        showAttachNotice(
          `${list[i].name} could not be added. It is too large or not a kind of file ` +
            `that can be attached. Put it in a folder this chat can read, then mention it with @.`,
        );
    }
    insertMentions(savedNames);
    const next: Attachment[] = [];
    const saved: string[] = [];
    for (const [i, a] of readAll.entries()) {
      if (!a) continue;
      if (a.kind === "pdf" && a.data_url) {
        const info = await inspectPdf(a.data_url).catch(() => null);
        if (info && !info.ok) {
          showAttachNotice(`${a.name} skipped — ${info.error || "could not read PDF"}`);
          continue;
        }
        if ((info?.pages ?? 0) > maxPages || list[i].size > maxMb * 1024 * 1024) {
          next.push({ ...a, kind: "file" });
          saved.push(a.name);
          continue;
        }
      }
      next.push(a);
    }
    if (saved.length)
      showAttachNotice(
        `${saved.join(", ")} ${saved.length > 1 ? "are" : "is"} over your PDF limit ` +
          `(Settings, Models, Token savings), so Mimi will save a copy in this chat's folder and ` +
          `read it from there instead of sending it whole.`,
      );
    if (next.length) setAttachments((a) => mergeAttachments(a, next));
  };

  // The "+" menu offers typed shortcuts; each just narrows the OS picker's filter.
  const pickFiles = (accept: string) => {
    setAttachMenuOpen(false);
    if (fileInput.current) {
      fileInput.current.accept = accept;
      fileInput.current.click();
    }
  };

  const needsModel = props.modelReady === false;
  const autoChoices = props.autoModels?.[props.model];
  const manualTaskModel = /^qualitati(_cn)?:mimi-(wolf|werewolf)$/.test(props.model);
  const pool = taskAllowance(props.model, props.freeTier);
  const autoPools = autoChoices?.flatMap((id) => {
    const offer = taskAllowance(id, props.freeTier);
    return offer ? [{ id, offer }] : [];
  });
  const offersPaid = autoChoices?.some((id) => /:mimi-(wolf|werewolf)$/.test(id));
  // Without a catalogue, a manual selection would become an ordinary
  // paid request. Leave the draft intact until we know which label applies.
  const manual = manualTaskModel && !props.running && !needsModel;
  const waitForAllowance = manual && !allowanceRequest(props.model, props.freeTier);
  const needsCredits = manual && !waitForAllowance && !pool?.remaining;
  const freeAuto = needsCredits && freeAutoOption(props.model, props.autoModels, props.freeTier);
  // This checkbox belongs to one send. Keep it out of saved drafts, and
  // consume it synchronously so even a second Enter cannot reuse consent.
  const creditPermission = useRef<HTMLInputElement | null>(null);
  const [paidModel, setPaidModel] = useState("");
  const sendBlocked = waitForAllowance || (needsCredits && paidModel !== props.model);
  // The keyed checkbox is replaced on a model change and removed during a turn.
  const bindCreditPermission = useCallback((input: HTMLInputElement | null) => {
    creditPermission.current = input;
    if (!input) setPaidModel("");
  }, []);
  const sendDraft = (body: string, ...skill: [string?]) => {
    const box = creditPermission.current;
    if (box?.checked && box.value === props.model && !props.running) {
      box.checked = false;
      setPaidModel("");
      return props.onSend(body, attachments, skill[0], true) !== false;
    }
    return !needsCredits && props.onSend(body, attachments, ...skill) !== false;
  };

  // Two of the built-in commands are about controls the composer itself owns; the rest
  // are the app's business (open Settings, start a fresh conversation, compact…).
  const [modeMenuNonce, setModeMenuNonce] = useState(0);
  const runAppCommand = (name: string) => {
    // A command such as /model opens Settings in the same event, before setText commits.
    rememberDraft(drafts, sessionId, { text: "", attachments, pendingSkill: null });
    setText("");
    if (name === "plan") return props.onModeChange("plan");
    if (name === "permissions") return setModeMenuNonce((n) => n + 1);
    props.onAppCommand?.(name);
  };

  // A saved command is expanded server-side ($ARGUMENTS substituted) and sent as the
  // message, so running one is deterministic: same command, same prompt, every time.
  const [commandError, setCommandError] = useState<string | null>(null);
  const runSavedCommand = async (name: string, args: string, fallback?: string) => {
    const out = await expandCommand(name, args.trim(), props.workspace).catch(() => ({
      ok: false as const,
      error: "could not reach the server",
    }));
    // The host sends over the active session's socket, which may have changed.
    if (!textareaRef.current) return;
    if (!out.ok || !out.text) {
      // Not a command after all: send what the user typed rather than swallowing it.
      if (fallback !== undefined) {
        if (!sendDraft(fallback.trim())) return;
        setText("");
        setAttachments([]);
        setPendingSkill(null);
        return;
      }
      setCommandError(out.error || `could not run /${name}`);
      return;
    }
    setCommandError(null);
    if (!sendDraft(out.text)) return;
    setText("");
    setAttachments([]);
    setPendingSkill(null);
  };

  // Force stop is offered only after a normal stop has had a moment to land: a
  // double-click or double-Esc on Stop task must not detach a tool about to finish.
  const [forceReady, setForceReady] = useState(false);
  useEffect(() => {
    if (!props.stopping) return;
    const timer = setTimeout(() => setForceReady(true), 1500);
    return () => { clearTimeout(timer); setForceReady(false); };
  }, [props.stopping]);
  const onForceStop = props.stopping && forceReady ? props.onForceStop : undefined;

  const submit = () => {
    if (!props.connected || props.stopping || props.tourActive || waitForAllowance) return;
    // While a popup is open the draft is a query, not a message — never send it.
    if (slashQuery !== null || mentionQuery !== null) return;
    // "/name …" that isn't a skill: an app command runs, a saved command expands.
    const typed = /^\/([\w-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (typed && !prefixIntact) {
      const [, name, rest] = typed;
      if (props.onAppCommand && APP_COMMANDS.some((c) => c.name === name)) {
        runAppCommand(name);
        return;
      }
      // Try it as a saved command even when the palette was never opened — someone who
      // knows their commands types them from memory. Unknown names fall through and send
      // as ordinary text.
      void runSavedCommand(name, rest ?? "", text);
      return;
    }
    // The visible "/name " prefix is UI state, not message text — strip it for the send;
    // the skill rides as its own field.
    const skill = prefixIntact ? pendingSkill!.name : undefined;
    const t = (skill ? text.slice(skill.length + 1) : text).trim();
    // While a turn runs, a PLAIN text message still sends — it steers the running
    // turn (injected at the next safe boundary, FrontierAgent-style). Attachments
    // and /skill runs still wait: they need a fresh turn's framing.
    const steering = props.running && !!t && attachments.length === 0 && !skill;
    if (
      (!t && attachments.length === 0 && !skill) ||
      (props.running && !steering) ||
      dictation?.recording ||
      dictationBusy
    )
      return;
    // No model connected: keep the draft (don't drop it) and send the user to setup instead.
    if (needsModel) {
      props.onConnectModel?.();
      return;
    }
    if (!sendDraft(t, skill)) return;
    setText("");
    setAttachments([]);
    setPendingSkill(null);
  };

  const onKey = (e: React.KeyboardEvent) => {
    // The starter may have focused this box just before the tour took over Enter.
    if (props.tourActive) return;
    // IME composition (Chinese/Japanese/Korean): Enter confirms the candidate, not the message.
    // Safari still reports keyCode 229 without isComposing on the confirming keydown.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape" && props.running && slashQuery === null && mentionQuery === null && !dictation?.recording) {
      e.preventDefault();
      if (props.stopping) onForceStop?.();
      else props.onInterrupt();
      return;
    }
    // ⇧⇥ cycles permission modes — the Claude Code gesture, same order as the menu.
    if (e.key === "Tab" && e.shiftKey && props.workspace !== undefined) {
      e.preventDefault();
      const i = CYCLE.indexOf(props.mode);
      props.onModeChange(CYCLE[(i + 1) % CYCLE.length]);
      return;
    }
    // y / a / n answer the pending approval while the box is empty — Claude Code's keys.
    if (props.onQuickApprove && text === "" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const k = e.key.toLowerCase();
      const answer = k === "y" ? "yes" : k === "a" ? "always" : k === "n" ? "no" : null;
      if (answer) {
        e.preventDefault();
        props.onQuickApprove(answer);
        return;
      }
    }
    if (mentionQuery !== null && mentionHits && e.key === "Escape") {
      e.preventDefault();
      setMentionHits(undefined);
      return;
    }
    if (mentionQuery !== null && (mentionHits?.length ?? 0) > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMentionIndex((i) => Math.min(i + 1, (mentionHits?.length ?? 1) - 1));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMentionIndex((i) => Math.max(i - 1, 0));
        return;
      }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        e.preventDefault();
        const hit = mentionHits?.[mentionIndex];
        if (hit) pickMention(hit);
        return;
      }
    }
    if (slashQuery !== null) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSlashIndex(Math.min(activeSlashIndex + 1, Math.max(slashMatches.length - 1, 0)));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSlashIndex(Math.max(activeSlashIndex - 1, 0));
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setText("");
        return;
      }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        e.preventDefault();
        const chosen = slashMatches[activeSlashIndex];
        if (chosen) pickPaletteRow(chosen);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };

  const onPaste = (e: React.ClipboardEvent) => {
    const imgs = Array.from(e.clipboardData.items)
      .filter((it) => it.kind === "file" && it.type.startsWith("image/"))
      .map((it) => it.getAsFile())
      .filter(Boolean) as File[];
    if (imgs.length) {
      e.preventDefault();
      addFiles(imgs);
    }
  };

  const toggleDictation = async () => {
    if (!isTauri() || dictationBusy) return;
    setDictationError(null);
    try {
      if (dictation?.recording) {
        setDictationBusy("Transcribing…");
        const transcript = await stopDictation();
        if (transcript === null) throw new Error("Could not transcribe your recording.");
        if (transcript.trim()) {
          setText((draft) => (draft.trim() ? `${draft.trimEnd()} ${transcript.trim()}` : transcript.trim()));
        }
        setDictation(await getDictationStatus());
        textareaRef.current?.focus();
        return;
      }

      const status = dictation || (await getDictationStatus());
      if (!status) throw new Error("Voice dictation is unavailable.");
      if (!status.supported || !status.model_verified || !status.test_passed) {
        props.onConfigureVoiceInput?.();
        return;
      }
      setDictationBusy("Starting microphone…");
      const recording = await startDictation();
      if (!recording?.recording) throw new Error("Could not start the microphone.");
      setDictation(recording);
    } catch (error) {
      setDictationError(error instanceof Error ? error.message : "Voice dictation is unavailable.");
      const status = await getDictationStatus();
      if (status) setDictation(status);
    } finally {
      setDictationBusy(null);
    }
  };

  const modelsLoaded = !!(props.models && props.models.length);
  const modelOptions: Option[] = Array.from(
    new Set([...Object.keys(props.autoModels || {}), props.model, ...(props.models || [])]),
  ).map((m): Option => {
    const mimi = /^(qualitati|qualitati_cn):mimi-(auto|puppy|hound|wolf|werewolf)$/.exec(m);
    if (!mimi) return { value: m, label: props.modelLabels?.[m] || shortModel(m) };
    const [, provider, name] = mimi;
    // The global account is also the default while a third-party model is selected.
    const activeProvider = props.model.startsWith("qualitati_cn:") ? "qualitati_cn" : "qualitati";
    const tier = provider === activeProvider ? props.freeTier : null;
    const label = `Mimi ${name[0].toUpperCase()}${name.slice(1)}${provider === "qualitati_cn" ? " (质见中国)" : ""}`;
    if (name === "auto") {
      const paid = paidModel === m;
      return {
        value: m, label,
        badge: paid ? { text: t("May use credits"), tone: "paid" } : { text: t("Free by default"), tone: "free" },
        description: t("Chooses a free model unless you allow credits."),
      };
    }
    if (name === "puppy" || name === "hound") {
      const shared = name === "puppy" ? t("shared with Mimi Hound") : t("shared with Mimi Puppy");
      const example = name === "puppy" ? t("Rewrite a sentence or translate a reply.") : t("Summarize meeting notes and list next steps.");
      return {
        value: m, label,
        badge: tier?.remaining === 0 ? { text: t("Daily limit reached") } : { text: t("Daily free allowance"), tone: "free" },
        description: tier && tier.remaining > 0 ? `${example} ${tier.remaining} ${t("free requests left today")}, ${shared}.` : example,
      };
    }
    const allowance = taskAllowance(m, tier);
    return {
      value: m, label,
      badge: { text: allowanceLabel(m, tier, t), tone: !tier ? undefined : allowance?.remaining ? "free" : "paid" },
      description: name === "wolf" ? t("Find errors in a spreadsheet and explain them.") : t("Cross-check reports and prepare a slide deck."),
    };
  });

  const iconBtn =
    "w-7 h-7 grid place-items-center rounded-md text-muted hover:text-ink hover:bg-paper shrink-0";

  // The send button is accent only when there's something to send — subtle grey otherwise, so the
  // composer isn't carrying a constant blue dot.
  // A pinned /skill is sendable content on its own (tester catch 2026-07-26: the arrow
  // stayed grey after picking a skill, reading as "stuck").
  const hasContent = text.trim().length > 0 || attachments.length > 0 || !!pendingSkill;
  // Steering injects plain text into the running task; files and skills need a turn of
  // their own. Enter does nothing then, so say why before the user presses it twice.
  const waitsForTurn = props.running && (attachments.length > 0 || !!pendingSkill);
  const waitsNote = t("Files and skills start a new task. Send this when the current one finishes, or stop it first.");

  return (
    <div className="composer-wrap px-6 pb-5 pt-4">
      {props.approvalSlot}

      <FreeTierBanner model={props.model} choices={autoChoices ?? props.models} freeTier={props.freeTier} accountCredits={props.accountCredits} onModelChange={props.onModelChange} />

      {waitsForTurn && (
        <div className="max-w-3xl mx-auto mb-1.5 px-1 text-[12px] text-muted" data-testid="steer-waits" role="status">
          {waitsNote}
        </div>
      )}

      {dictationError && (
        <div className="max-w-3xl mx-auto mb-2 px-1 text-[12px] text-danger" role="alert">
          {dictationError}
        </div>
      )}

      {/* Rejected-attachment notice (PDF over the user's Token-savings thresholds). */}
      {attachNotice && (
        <div
          data-testid="attach-notice"
          className="max-w-3xl mx-auto mb-1.5 flex items-center gap-2 rounded-lg border border-warnInk/30 bg-warnSoft px-3 py-1.5 text-[12.5px] text-warnInk"
        >
          <span className="flex-1">{attachNotice}</span>
          <button
            className="shrink-0 opacity-60 hover:opacity-100"
            onClick={() => setAttachNotice(null)}
            title="Dismiss"
          >
            ✕
          </button>
        </div>
      )}

      {/* Attachments preview — a strip ABOVE the input box (mock/Claude-style). */}
      {attachments.length > 0 && (
        <div className="max-w-3xl mx-auto mb-1.5 flex flex-wrap gap-2">
          {attachments.map((a, i) => (
            <AttachChip key={i} a={a} onRemove={() => setAttachments((all) => all.filter((_, j) => j !== i))} />
          ))}
        </div>
      )}

      <div
        className={
          "composer max-w-3xl mx-auto rounded-2xl border border-line bg-panel shadow-sm" +
          (dragging ? " dragging" : "")
        }
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          if (e.dataTransfer.files.length) void dropFiles(e.dataTransfer.files);
        }}
      >
        {/* "/" palette — compact at rest, then progressively searches saved commands and
            skills as the user types. */}
        {slashQuery !== null && (
          <div
            className="px-2 pt-2 max-h-72 overflow-y-auto"
            data-testid="skill-popup"
            role="listbox"
            aria-label="Commands and skills"
          >
            {slashMatches.length > 0 ? (
              slashMatches.map((row, i) => (
                <button
                  key={`${row.kind}:${row.name}`}
                  role="option"
                  aria-selected={i === activeSlashIndex}
                  data-kind={row.kind}
                  className={
                    "w-full text-left flex items-center gap-2 px-2 py-1.5 rounded-lg " +
                    (i === activeSlashIndex ? "bg-paper" : "hover:bg-paper")
                  }
                  onMouseEnter={() => setSlashIndex(i)}
                  onClick={() => pickPaletteRow(row)}
                >
                  <span className="text-[13px] font-medium text-accent shrink-0">/{row.name}</span>
                  <span className="text-[12px] text-faint truncate flex-1">{row.description}</span>
                  <span className="text-[10.5px] px-1.5 py-0.5 rounded-full border border-line text-faint shrink-0">
                    {row.kind === "app" ? KIND_LABEL.app : (row as any).scope}
                  </span>
                </button>
              ))
            ) : slashLoading ? (
              <div className="px-2 py-1.5 text-[12px] text-faint">
                Looking for commands and skills…
              </div>
            ) : slashMatches.length === 0 ? (
              <div className="px-2 py-1.5 text-[12px] text-faint">
                No commands or skills match “{slashQuery}”. Try another word.
              </div>
            ) : null}
          </div>
        )}

        {/* "@" file mentions — paths inside the folders this session may read. */}
        {mentionQuery !== null && mentionHits !== undefined &&
          (mentionHits === null || mentionHits.length > 0 || mentionQuery === "") && (
          <div className="px-2 pt-2" data-testid="mention-popup" role="listbox" aria-label="Files">
            {mentionHits === null ? (
              <div className="px-2 py-1.5 text-[12px] text-faint">Looking for files…</div>
            ) : mentionHits.length === 0 ? (
              <div className="px-2 py-1.5 text-[12px] text-faint">No files here yet. Add a folder, or drop a file here.</div>
            ) : (
              mentionHits.map((hit, i) => (
                <button
                  key={hit.full_path}
                  role="option"
                  aria-selected={i === mentionIndex}
                  className={
                    "w-full text-left flex items-center gap-2 px-2 py-1.5 rounded-lg " +
                    (i === mentionIndex ? "bg-paper" : "hover:bg-paper")
                  }
                  onMouseEnter={() => setMentionIndex(i)}
                  onClick={() => pickMention(hit)}
                >
                  <span className="text-[13px] truncate flex-1">{hit.path}</span>
                  <span className="text-[10.5px] px-1.5 py-0.5 rounded-full border border-line text-faint shrink-0">
                    {hit.root_label}
                  </span>
                </button>
              ))
            )}
          </div>
        )}

        {commandError && (
          <div className="px-3.5 pt-2 text-[12px] text-danger" data-testid="command-error">
            {commandError}
            <ReportProblem error={commandError} context="slash command" />
          </div>
        )}
        <textarea
          ref={textareaRef}
          className="w-full block px-3.5 pt-3.5 pb-1.5 text-[14.5px]"
          placeholder={
            props.running
              ? "Mimi is working — type to steer it mid-run…"
              : props.placeholder || t("Ask Mimi…  (drop or paste files)")
          }
          value={text}
          readOnly={props.tourActive}
          onChange={(e) => {
            caretRef.current = e.target.selectionStart;
            setSlashIndex(0);
            setText(e.target.value);
          }}
          onSelect={(e) => {
            caretRef.current = (e.target as HTMLTextAreaElement).selectionStart;
          }}
          onKeyDown={onKey}
          onPaste={onPaste}
          rows={1}
        />

        {/* Three-control row (§22): + attach · Mode ⌄ …(right)… model (fresh only) · send */}
        <div className="composer-controls px-2.5 pb-2.5 pt-1 flex items-center gap-1.5 min-w-0">
          {/* + attach menu */}
          <div className="relative">
            <button
              className={iconBtn + (attachMenuOpen ? " bg-paper text-ink" : "")}
              title="Attach"
              aria-label="Attach"
              onClick={() => setAttachMenuOpen((v) => !v)}
            >
              <Icon name="plus" size={17} />
            </button>
            {attachMenuOpen && (
              <>
                <MenuBackdrop onClose={() => setAttachMenuOpen(false)} />
                <div className="absolute z-40 bottom-full mb-1 left-0 min-w-[180px] rounded-xl border border-line bg-panel shadow-2xl py-1.5">
                  {attachItem("image", "Photo or image", () => pickFiles("image/*"))}
                  {attachItem("file", "PDF", () => pickFiles("application/pdf,.pdf"))}
                  {attachItem(
                    "file",
                    "Word, Excel, PowerPoint",
                    () => pickFiles(".doc,.docx,.xls,.xlsx,.ppt,.pptx,.odt,.ods,.odp,.rtf,.pages,.numbers,.key,.epub"),
                  )}
                  {attachItem(
                    "fileCode",
                    "Other files",
                    () => pickFiles("text/*,.md,.csv,.json,.yaml,.yml,.log,.py,.ts,.tsx,.js,.rs,.go,.toml"),
                  )}
                  {props.onOpenAccess && attachItem("globe", t("Browser and computer"), () => {
                    setAttachMenuOpen(false);
                    props.onOpenAccess?.();
                  })}
                </div>
              </>
            )}
          </div>
          <input
            ref={fileInput}
            type="file"
            multiple
            style={{ display: "none" }}
            onChange={(e) => {
              if (e.target.files) addFiles(e.target.files);
              e.target.value = "";
            }}
          />

          {/* Listening replaces the quiet middle controls with a LIVE waveform (mic RMS,
              polled ~10Hz, scrolling left) + elapsed time (§37). */}
          {dictation?.recording ? (
            <div className="voice-wave-row flex-1 flex items-center gap-2 ml-1" aria-hidden="true">
              <span className="voice-wave-line" />
              <span className="voice-wave-bars">
                {Array.from({ length: 14 }, (_, index) => {
                  const level = levels[levels.length - 14 + index] ?? 0;
                  return <i key={index} style={{ height: Math.round(4 + level * 24) }} />;
                })}
              </span>
              <span className="text-[12px] text-muted tabular-nums">{recordingTime}</span>
            </div>
          ) : props.workspace !== undefined ? (
            <ModeMenu
              mode={props.mode}
              onModeChange={props.onModeChange}
              unattended={props.unattended}
              onUnattendedChange={props.onUnattendedChange}
              openNonce={modeMenuNonce}
            />
          ) : null}

          {dictationBusy === "Transcribing…" && <span className="text-[11.5px] text-accent">Transcribing…</span>}

          <span className="ml-auto" />

          {/* token usage (OPE-42) — a quiet chip; hidden until the server reports usage.
              Shows the context-window fill bar alone (the session total lives in the
              popover), or the session total when there's no window / the bar is off. */}
          {/* Hours saved (owner ask 2026-08-30): the counterweight to the token count —
              what the work cost vs what it would have cost by hand. Estimated from the
              artifacts produced, hidden below half an hour, breakdown in the tooltip. */}
          {/* model — a quiet chip, now for the session's whole life (§17 rev 2026-07-22:
              mid-session switching shipped, so the picker stays actionable; the topbar
              subtitle still states the current model). */}
          {!dictation?.recording && (needsModel ? (
            <button
              className="pill model-warn chip"
              onClick={() => props.onConnectModel?.()}
              title="Connect a model"
              aria-label="No model connected — connect a model"
            >
              <span className="pill-label">No model</span>
              <span className="model-warn-ico" aria-hidden><Icon name="alert" size={12} className="inline-block align-[-2px]" /></span>
            </button>
          ) : modelsLoaded ? (
            <Dropdown value={props.model} options={modelOptions} onChange={props.onModelChange} align="right" />
          ) : (
            <button
              className="pill chip text-faint cursor-default"
              disabled
              data-testid="models-loading"
              title="Fetching the model list from the server"
            >
              <span className="pill-label">Loading models…</span>
            </button>
          ))}

          {/* mic — immediately before send (owner call, DMG #28 walkthrough) */}
          {isTauri() && (
            <button
              className={
                iconBtn +
                (dictation?.recording ? " bg-dangerSoft text-danger hover:bg-danger/20" : "") +
                (dictationBusy ? " opacity-60" : "") +
                (!voiceReady && !dictation?.recording ? " opacity-40" : "")
              }
              onClick={() => void toggleDictation()}
              disabled={!!dictationBusy}
              title={
                dictationBusy ||
                (dictation?.recording
                  ? "Stop recording and transcribe"
                  : voiceReady
                    ? "Start local voice dictation"
                    : "Configure Voice Input in Settings")
              }
              aria-label={dictation?.recording ? "Stop dictation" : voiceReady ? "Start dictation" : "Configure Voice Input in Settings"}
              aria-disabled={!voiceReady && !dictation?.recording}
            >
              <Icon name={dictation?.recording ? "stop" : "mic"} size={16} />
            </button>
          )}

          {/* send / stop */}
          {props.running ? (
            <>
              {hasContent && !props.stopping && (
                <button className="btn" onClick={submit} disabled={!props.connected || waitsForTurn || !!dictation?.recording || !!dictationBusy} title={waitsForTurn ? waitsNote : undefined}>
                  {t("Steer")}
                </button>
              )}
              <button className="btn danger inline-flex items-center gap-1.5 whitespace-nowrap" onClick={props.stopping ? onForceStop : props.onInterrupt} disabled={props.stopping && !onForceStop} title={t("Stop the current task (Esc)")}>
                <Icon name="stop" size={14} /> {t(props.stopping ? onForceStop ? "Force stop" : "Stopping…" : "Stop task")}
              </button>
            </>
          ) : (
            <button
              className={
                "w-7 h-7 rounded-full grid place-items-center shrink-0 transition-colors " +
                (hasContent && props.connected && !sendBlocked && !dictation?.recording && !dictationBusy
                  ? "bg-accent text-white hover:brightness-105"
                  : "bg-paper border border-line text-faint")
              }
              onClick={submit}
              disabled={!props.connected || sendBlocked || !!dictation?.recording || !!dictationBusy}
              title={needsModel ? "Connect a model to send" : undefined}
              aria-label="Send"
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 19V5M5 12l7-7 7 7" />
              </svg>
            </button>
          )}
        </div>
      </div>
      {(manualTaskModel || offersPaid) && !props.running && !needsModel && props.connected && (
        <div className="max-w-3xl mx-auto flex flex-wrap items-center gap-x-3 gap-y-1 px-2 pt-2 text-[12px] text-muted">
          {waitForAllowance && (
            <span role="status">
              {t("Check the free allowance before sending.")}{" "}
              <button type="button" className="text-accent hover:underline" onClick={props.onRefreshAllowance}>
                {t("Retry")}
              </button>
            </span>
          )}
          {pool && pool.remaining > 0 && (
            <span title={[resetLabel(pool, t), localReset(pool.resets_at, t)].join(" ").trim()}>
              {t("Text and tools only. Hound can continue within the daily allowance.")}{" "}
              {t("Up to {calls} model calls in {minutes} min. Cost limit applies.")
                .replace("{calls}", String(pool.max_calls)).replace("{minutes}", String(pool.max_minutes))}
            </span>
          )}
          {needsCredits && (
            <span>{props.model.endsWith(":mimi-wolf") ? t("Mimi Wolf uses account credits.") : t("Mimi Werewolf uses account credits.")}</span>
          )}
          {pool?.remaining === 0 && <span>{resetLabel(pool, t)} <span>{localReset(pool.resets_at, t)}</span></span>}
          {freeAuto && (
            <button type="button" className="text-accent hover:underline" onClick={() => {
              props.onModelChange(freeAuto);
              textareaRef.current?.focus();
            }}>
              {t("Continue with Auto for free")}
            </button>
          )}
          {autoPools?.map(({ id, offer }) => (
            <span key={id} className="tabular-nums" title={[resetLabel(offer, t), localReset(offer.resets_at, t)].join(" ").trim()}>
              {id.endsWith(":mimi-wolf") ? "Wolf" : "Werewolf"}{" "}
              {allowanceLabel(id, props.freeTier, t, true)}
            </span>
          ))}
          {(offersPaid || needsCredits) && <label className="inline-flex items-center gap-1.5 cursor-pointer" title={t("Several steps may use credits.")}>
            <input key={props.model} ref={bindCreditPermission} type="checkbox" value={props.model}
              onChange={(e) => setPaidModel(e.currentTarget.checked ? props.model : "")} />
            {needsCredits ? t("Use credits for this message") : t("Allow paid models for this message")}
          </label>}
        </div>
      )}
      {/* One quiet status line under the box, the way Claude Code keeps it: folder and
          branch on the left, context and time saved on the right (owner ask 2026-09-17). */}
      {(props.folderLabel || props.branch || props.freeTier || worthShowing(props.timeSaved) || (props.usage && totalTokens(props.usage) > 0)) && (
        <div
          className="composer-status max-w-3xl mx-auto flex items-center gap-x-3 px-2 pt-1.5 text-[11.5px] text-faint min-w-0"
          data-testid="composer-status"
        >
          {props.folderLabel && (
            <span className="truncate max-w-[40%]" title={props.workspace}>
              {props.folderLabel}
            </span>
          )}
          {props.branch && <span className="truncate">⎇ {props.branch}</span>}
          <FreeTierChip model={props.model} freeTier={props.freeTier} accountCredits={props.accountCredits} />
          {(manualTaskModel || offersPaid) && typeof props.accountCredits === "number" && (
            <span className="tabular-nums truncate">{t("Account credits")}: {props.accountCredits}</span>
          )}
          <span className="ml-auto" />
            {!dictation?.recording && worthShowing(props.timeSaved) && (
              <span
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[12px] text-muted tabular-nums shrink-0"
                data-testid="time-saved-chip"
                title={
                  `Estimated time saved this session: ${formatSaved(props.timeSaved!.saved_minutes)}\n` +
                  `By hand ≈${Math.round(props.timeSaved!.human_minutes)} min · with Mimi ≈${Math.round(props.timeSaved!.collab_minutes)} min\n` +
                  Object.entries(props.timeSaved!.by_category)
                    .sort((a, b) => b[1] - a[1])
                    .map(([k, v]) => `${k}: ≈${Math.round(v)} min`)
                    .join("\n") +
                  "\n\nAn estimate from what was produced, not a measurement."
                }
              >
                <Icon name="clock" size={12} className="text-faint" />
                {formatSaved(props.timeSaved!.saved_minutes)} saved
              </span>
            )}

            {!dictation?.recording && props.usage && totalTokens(props.usage) > 0 && (
              <UsageChip
                usage={props.usage}
                contextWindow={props.contextWindow}
                contextBar={props.contextBar}
                model={props.model}
                modelLabels={props.modelLabels}
              />
            )}

        </div>
      )}
      <span className="sr-only" role="status" aria-live="polite">
        {dictation?.recording ? `Listening, ${recordingTime}` : dictationBusy || ""}
      </span>
    </div>
  );
}

// Token-usage chip + popover (OPE-42). Trigger: a tiny context-fill meter (only when the
// active model's window is known) + the session's total token count. Click → per-model
// breakdown. Tokens only, never dollars (true cost is unknowable client-side — discounted
// pricing, per-provider cache billing).
function UsageChip({
  usage,
  contextWindow,
  contextBar,
  model,
  modelLabels,
}: {
  usage: SessionUsage;
  contextWindow?: number;
  contextBar?: boolean;
  model: string;
  modelLabels?: Record<string, string>;
}) {
  const [open, setOpen] = useState(false);
  // right-0 hangs the 280px panel LEFT of the chip; with the chip near the
  // window's left edge (split view, narrow window) that clipped half the panel
  // off-screen (owner report 2026-08-20). Decide the anchor side per open.
  const [alignLeft, setAlignLeft] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const total = totalTokens(usage);
  const pct = contextWindow
    ? Math.min(100, Math.round((usage.context / contextWindow) * 100))
    : null;
  // Settings can hide the bar; without a known window there is nothing to fill either.
  const showBar = pct !== null && contextBar === true;
  const labelFor = (id: string) =>
    id === "unknown" ? "Unknown model" : modelLabels?.[id] || shortModel(id);
  // One field per line, session-summed (owner ask 2026-07-28). Values are cumulative
  // across the whole session, never just the last turn; "Input" is the fresh
  // (uncached) share — the cached share sits in the cache rows at its own price.
  const stat = (label: string, value: number) => (
    <div className="flex items-baseline justify-between text-[11.5px] leading-snug">
      <span className="text-faint">{label}</span>
      <span className="text-ink tabular-nums">{formatTokens(value)}</span>
    </div>
  );
  return (
    <div className="usage-chip relative" ref={wrapRef}>
      <button
        className="inline-flex items-center gap-1.5 px-2 py-1 rounded-lg text-[11.5px] text-muted hover:text-ink hover:bg-paper shrink-0"
        onClick={() => {
          const r = wrapRef.current?.getBoundingClientRect();
          setAlignLeft(!!r && r.right - 280 < 8);
          setOpen((v) => !v);
        }}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Token usage"
        title={
          showBar
            ? `Context window ${pct}% full · ${formatTokens(total)} tokens this session`
            : `Token usage this session: ${formatTokens(total)}`
        }
        data-testid="usage-chip"
      >
        {/* The bar is the context-window fill; pairing it with the session TOTAL read as
            "total is N% of the window", which it never was. Bar alone when we have a
            window, the session total only when we don't (so the chip is never empty). */}
        {showBar ? (
          <span className="w-12 h-1.5 rounded-full bg-line overflow-hidden" aria-hidden="true">
            <span
              className="block h-full bg-accent transition-all"
              style={{ width: `${Math.max(pct as number, 4)}%` }}
            />
          </span>
        ) : (
          <span className="tabular-nums">{formatTokens(total)}</span>
        )}
      </button>
      {open && (
        <>
          <MenuBackdrop onClose={() => setOpen(false)} />
          <div
            className={
              "absolute z-40 bottom-full mb-1 w-[280px] rounded-xl border border-line bg-panel shadow-2xl p-3 " +
              (alignLeft ? "left-0" : "right-0")
            }
            role="menu"
            data-testid="usage-popover"
          >
            {contextWindow ? (
              <div className="mb-2.5">
                <div className="text-[10.5px] text-faint font-semibold mb-1">
                  Context window
                </div>
                <div className="h-1.5 rounded-full bg-line overflow-hidden">
                  <div
                    className="h-full bg-accent transition-all"
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <div className="mt-1 text-[11.5px] text-muted tabular-nums">
                  {formatTokens(usage.context)} of {formatTokens(contextWindow)} · {pct}%
                </div>
              </div>
            ) : usage.context > 0 ? (
              <div className="mb-2.5 text-[11.5px] text-muted tabular-nums">
                In context now: {formatTokens(usage.context)} tokens
              </div>
            ) : null}
            <div className="text-[10.5px] text-faint font-semibold mb-1">
              Session totals
            </div>
            <div className="flex flex-col gap-1.5">
              {Object.entries(usage.byModel).map(([id, t]) => (
                <div key={id}>
                  <div className="text-[12px] text-ink font-medium truncate" title={id}>
                    {labelFor(id)}
                  </div>
                  {/* Every row is a session sum. With a cache split, the input rows are
                      the three BILLING CLASSES of input (each priced differently) and
                      read as components: uncached + cache reads + cache writes = total.
                      Without one (Ollama, compat vendors), plain "Input" says it all. */}
                  <div className="mt-0.5 flex flex-col gap-0.5">
                    {t.cache_read + t.cache_write > 0 ? (
                      <>
                        {stat("Uncached input", t.input)}
                        {stat("Cache reads", t.cache_read)}
                        {stat("Cache writes", t.cache_write)}
                        {stat("Total input", t.input + t.cache_read + t.cache_write)}
                      </>
                    ) : (
                      stat("Input", t.input)
                    )}
                    {stat("Output", t.output)}
                  </div>
                </div>
              ))}
            </div>
            <div className="mt-2 pt-2 border-t border-line flex items-baseline justify-between text-[11.5px]">
              <span className="text-faint">Total</span>
              <span className="text-ink tabular-nums">{formatTokens(total)} tokens</span>
            </div>
            {model && !modelLabels?.[model] && contextWindow === undefined && (
              <div className="mt-1 text-[10.5px] text-faint leading-snug">
                Context meter unavailable for custom models.
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

// The composer's Mode menu (§22): a quiet "Mode ⌄" chip opening the five permission options with
// the current one marked, plus — when the session supports it — the "Send approvals to Inbox"
// toggle at the bottom (the old standalone InboxControl, folded in).
function ModeMenu({
  mode,
  onModeChange,
  unattended,
  onUnattendedChange,
  openNonce,
}: {
  mode: string;
  onModeChange: (mode: string) => void;
  unattended?: boolean;
  onUnattendedChange?: (on: boolean) => void;
  // Bumped by "/permissions" so the palette can pop this menu open.
  openNonce?: number;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (openNonce) setOpen(true);
  }, [openNonce]);
  const current = PERMISSION_OPTIONS.find((o) => o.value === mode);
  return (
    <div className="relative">
      {/* Borderless, and it names the CHOSEN mode (owner ask 2026-07-11, competitor composer
          comparison): "Ask for approval ⌄" not a generic "Mode ⌄" pill. aria-label stays
          "Mode" so the accessible name is stable across mode changes. */}
      <button
        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[12px] text-muted hover:text-ink hover:bg-paper shrink-0 whitespace-nowrap"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Mode"
        title={
          `Mode: ${current?.label || mode}` +
          (unattended ? " · approvals go to the Inbox" : "")
        }
      >
        {current ? t(current.label) : mode}
        <Icon name="chevronDown" size={11} className="text-faint" />
      </button>
      {open && (
        <>
          <MenuBackdrop onClose={() => setOpen(false)} />
          <div
            className="absolute z-40 bottom-full mb-1 left-0 w-[260px] rounded-xl border border-line bg-panel shadow-2xl p-1.5"
            role="menu"
            data-testid="mode-menu"
          >
            {PERMISSION_OPTIONS.map((o) => (
              <button
                key={o.value}
                className="w-full flex flex-col items-start px-2.5 py-1.5 rounded-lg text-left hover:bg-paper"
                onClick={() => {
                  onModeChange(o.value);
                  setOpen(false);
                }}
              >
                <span
                  className={
                    "text-[13px] " + (o.value === mode ? "font-medium text-accent" : "text-ink")
                  }
                >
                  {t(o.label)}
                  {o.value === mode && <span className="ml-1.5">✓</span>}
                </span>
                <span className="text-[11px] text-faint leading-snug">
                  {/* Only the Mac has the closed box that scripts run in without a question. */}
                  {t(o.value === "accept_edits" && platformOS() === "macos" ? ACCEPT_EDITS_MAC : o.description ?? "")}
                </span>
              </button>
            ))}
            {onUnattendedChange && (
              <>
                <div className="my-1 border-t border-line" />
                <div className="flex items-center gap-2 px-2.5 py-1.5">
                  <span className="flex-1 min-w-0">
                    <span className="block text-[13px] text-ink">Send approvals to Inbox</span>
                    <span className="block text-[11px] text-faint leading-snug">
                      Questions wait in the Inbox, and in the channel chosen there.
                    </span>
                  </span>
                  <Toggle
                    checked={!!unattended}
                    onChange={onUnattendedChange}
                    title="Send approvals to the Inbox"
                  />
                </div>
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}

// A row in the "+" attach menu.
function attachItem(icon: "image" | "file" | "fileCode" | "globe", label: string, onClick: () => void) {
  return (
    <button
      className="w-full flex items-center gap-2.5 px-3 py-1.5 text-[13px] text-left hover:bg-paper"
      onClick={onClick}
    >
      <Icon name={icon} size={15} className="shrink-0 text-muted" /> {label}
    </button>
  );
}

function AttachChip({ a, onRemove }: { a: Attachment; onRemove: () => void }) {
  return (
    <div className={"attach-chip" + (a.kind === "image" ? " img" : "")}>
      {a.kind === "image" ? (
        <img src={a.data_url} alt={a.name} />
      ) : (
        <>
          <Icon name="file" size={13} />
          <span className="attach-name">{a.name}</span>
        </>
      )}
      <button className="attach-x" onClick={onRemove} title="Remove">
        ✕
      </button>
    </div>
  );
}


/** The daily limit need not exhaust the two independent task allowances. */
function FreeTierBanner({
  model,
  choices,
  freeTier,
  accountCredits,
  onModelChange,
}: {
  model: string;
  choices?: string[];
  accountCredits?: number | null;
  freeTier?: QualitatiStatus["free_tier"];
  onModelChange: (model: string) => void;
}) {
  const t = useT();
  if (!freeTier || freeTier.remaining > 0 || !/^qualitati(_cn)?:mimi-(puppy|hound|auto)$/.test(model)) return null;
  const { resets_at } = freeTier;
  const at = (() => {
    const d = new Date(resets_at);
    return isNaN(d.getTime()) ? "" : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  })();
  const wolf = model.replace(/mimi-(puppy|hound|auto)$/, "mimi-wolf");
  const werewolf = wolf.replace(/mimi-wolf$/, "mimi-werewolf");
  const canUseWolf = !choices || choices.includes(wolf);
  // Prefer a free task to a paid switch, respecting the models enabled for this account.
  const suggestWerewolf = choices?.includes(werewolf) && taskAllowance(werewolf, freeTier)?.remaining &&
    !(canUseWolf && taskAllowance(wolf, freeTier)?.remaining);
  const target = suggestWerewolf ? werewolf : canUseWolf ? wolf : null;
  return (
    <div
      data-testid="free-tier-banner"
      role="alert"
      className="max-w-3xl mx-auto mb-1.5 flex flex-wrap items-center gap-2 rounded-lg border border-danger/30 bg-dangerSoft px-3 py-1.5 text-[12.5px] text-danger"
    >
      <span className="flex-1">
        {t("Today's free allowance for Mimi Puppy and Mimi Hound is used up")}
        {at ? `, ${t("resets at")} ${at}` : ""}
        <span className="block text-[11.5px] mt-0.5">
          {target && (taskAllowance(target, freeTier)?.remaining
            ? `${suggestWerewolf ? "Mimi Werewolf" : "Mimi Wolf"} ${allowanceLabel(target, freeTier, t)}.`
            : t("Mimi Wolf uses account credits."))}
          {typeof accountCredits === "number" ? ` ${t("Account credits")}: ${accountCredits}.` : ""}
        </span>
      </span>
      {target && <button className="btn sm shrink-0" data-testid="free-tier-switch" onClick={() => onModelChange(target)}>
        {suggestWerewolf ? t("Switch to Mimi Werewolf") : t("Switch to Mimi Wolf")}
      </button>}
    </div>
  );
}

/** The everyday free-tier line lives on the status line under the box (the two-line box
 *  above the composer was permanent noise — owner ask 2026-09-17); the detail is its tooltip. */
function FreeTierChip({
  model,
  freeTier,
  accountCredits,
}: {
  model: string;
  accountCredits?: number | null;
  freeTier?: { cap: number; remaining: number; resets_at: string } | null;
}) {
  const t = useT();
  const which = /^qualitati(?:_cn)?:mimi-(auto|puppy|hound)$/.exec(model)?.[1];
  if (!freeTier || !which || freeTier.remaining <= 0) return null;
  const { cap, remaining, resets_at } = freeTier;
  const isLow = remaining <= Math.max(10, Math.round(cap * 0.1));
  const d = new Date(resets_at);
  const at = isNaN(d.getTime()) ? "" : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const detail =
    `${t("daily limit")}: ${cap}, ${which === "auto" ? t("Mimi Puppy and Mimi Hound") : which === "hound" ? t("shared with Mimi Puppy") : t("shared with Mimi Hound")}` +
    (at ? `, ${t("resets at")} ${at}` : "") +
    `\n${t("One task can use several requests.")}` +
    (typeof accountCredits === "number" ? ` ${t("Account credits")}: ${accountCredits}.` : "");
  return (
    <span
      data-testid="free-tier-banner"
      role="status"
      title={detail}
      className={"tabular-nums truncate min-w-0" + (isLow ? " text-warnInk" : "")}
    >
      {which === "auto" ? t("Mimi Puppy and Mimi Hound") : which === "hound" ? t("Mimi Hound") : t("Mimi Puppy")}: {remaining} {t("free requests left today")}
    </span>
  );
}
