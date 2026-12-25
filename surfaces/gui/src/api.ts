import type { GroupedQuestion, QuestionOption, SessionInfo, WsEvent } from "./types";

declare const __COWORKER_DEV_TOKEN__: string;

// Endpoint resolution order: runtime-injected globals (Tauri sets `window.__COWORKER_HTTP__`
// for its dynamically-chosen sidecar port) → Vite env → the 127.0.0.1:8765 dev default. This
// keeps a single codebase: browser `npm run dev` hits 8765; the desktop shell hits its sidecar.
export const httpBase = (): string =>
  (globalThis as any).__COWORKER_HTTP__ ||
  (import.meta as any).env?.VITE_COWORKER_HTTP ||
  "http://127.0.0.1:8765";
const wsBase = (): string =>
  (globalThis as any).__COWORKER_WS__ ||
  (import.meta as any).env?.VITE_COWORKER_WS ||
  "ws://127.0.0.1:8765";
export const apiToken = (): string =>
  (globalThis as any).__COWORKER_API_TOKEN__ ||
  (import.meta as any).env?.VITE_COWORKER_API_TOKEN ||
  (typeof __COWORKER_DEV_TOKEN__ === "string" ? __COWORKER_DEV_TOKEN__ : "");

// All local REST calls pass through this module, so a module-local wrapper applies launch
// authentication without asking every endpoint helper to remember the security header.
const fetch = (
  input: RequestInfo | URL,
  init: RequestInit = {},
): Promise<Response> => {
  const headers = new Headers(init.headers);
  const token = apiToken();
  if (token) headers.set("X-OpenWorker-Token", token);
  return globalThis.fetch(input, { ...init, headers });
};

const openWebSocket = (url: string): WebSocket => {
  const token = apiToken();
  return token
    ? new WebSocket(url, ["openworker", token])
    : new WebSocket(url);
};

export interface Health {
  status: string;
  default_workspace: string | null;
  model: string;
}

export interface RecentWorkspace {
  path: string;
  name: string;
  exists: boolean;
}

export interface WorkspaceCommandTrust {
  workspace: string;
  requested_commands: string[];
  /** What the project's .coworker/mcp.json would start or contact, one line per server. */
  requested_programs: string[];
  /** The project settings these lists were read from; trust is given to exactly this. */
  fingerprint: string;
  trusted: boolean;
  required: boolean;
  exists?: boolean;
}

export async function getHealth(): Promise<Health> {
  const res = await fetch(`${httpBase()}/v1/health`);
  return res.json();
}

export async function getRecentWorkspaces(): Promise<RecentWorkspace[]> {
  const res = await fetch(`${httpBase()}/v1/workspaces/recent`);
  return (await res.json()).workspaces ?? [];
}

/** Ask the LOCAL sidecar to open the OS folder picker — the browser GUI can't obtain absolute
 * paths from web file dialogs. Blocks until the user picks or cancels; null on cancel/unavailable. */
export async function pickFolderViaServer(): Promise<string | null> {
  try {
    const res = await fetch(`${httpBase()}/v1/workspaces/pick`, { method: "POST" });
    const d = await res.json();
    return d.ok && d.path ? d.path : null;
  } catch {
    return null;
  }
}

export async function openWorkspace(
  path: string,
  create = false,
): Promise<{
  path: string;
  ok: boolean;
  error?: string;
  git_branch?: string | null;
  command_trust?: WorkspaceCommandTrust;
}> {
  const res = await fetch(`${httpBase()}/v1/workspaces/open`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path, create }),
  });
  return res.json();
}

export async function getTrustedWorkspaces(): Promise<WorkspaceCommandTrust[]> {
  const res = await fetch(`${httpBase()}/v1/workspaces/trusted`);
  return (await res.json()).workspaces ?? [];
}

export async function setWorkspaceTrusted(
  path: string,
  trusted: boolean,
  fingerprint = "",
): Promise<{ ok: boolean; error?: string } & WorkspaceCommandTrust> {
  const res = await fetch(`${httpBase()}/v1/workspaces/trust`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path, trusted, fingerprint }),
  });
  return res.json();
}

/** What a page adds to a request it words for the model: the line the person sees in the chat,
 *  and the agent system whose Run button they pressed (the press is the approval). */
export interface PageRequest {
  display?: string;
  runSystem?: string;
}

/** Conversations with a message containing these words, each with the passage that matched. */
export async function searchSessions(q: string): Promise<{ session_id: string; snippet: string }[]> {
  const res = await fetch(`${httpBase()}/v1/sessions/search?q=${encodeURIComponent(q)}`);
  const data = await res.json().catch(() => ({}));
  return Array.isArray(data?.hits) ? data.hits : [];
}

export async function getSessions(workspace?: string): Promise<SessionInfo[]> {
  const q = workspace ? `?workspace=${encodeURIComponent(workspace)}` : "";
  const res = await fetch(`${httpBase()}/v1/sessions${q}`);
  return (await res.json()).sessions ?? [];
}

// A structured connector-delivered inbound message (§3.1). Attached to the user message it framed,
// for display only — the model still sees the framed `content`; this drives the ConnectorMessageCard.
export interface MessageSource {
  connector: string; // platform id, e.g. "slack"
  kind: "channel" | "dm";
  channel_id: string; // e.g. "C0BD7KZ1AH5"
  channel_name: string; // resolved; may equal the id (e.g. "#ocw-test")
  sender_id: string;
  sender_name: string; // resolved; may equal the id
  ts: number; // epoch seconds
  text: string; // the RAW message (what the card shows)
}

// A transcript message from GET /v1/sessions/{id}/messages. Kept permissive (open shape) because
// itemsFromMessages reads several role-specific fields; `source` is the optional connector sidecar.
export interface ConversationMessage {
  role: string;
  content?: any;
  tool_calls?: any[];
  tool_call_id?: string;
  source?: MessageSource;
  // Token counts for the round-trip that produced an assistant message
  // ({model, input, output, cache_read, cache_write}); absent on older servers.
  usage?: import("./types").TurnUsage;
  [key: string]: any;
}

export async function getSessionMessages(sessionId: string): Promise<ConversationMessage[]> {
  const res = await fetch(`${httpBase()}/v1/sessions/${sessionId}/messages`);
  return (await res.json()).messages ?? [];
}

/** Move a conversation into another project folder (sidebar drag-and-drop). */
export async function moveSession(
  sessionId: string,
  workspace: string,
): Promise<{ ok: boolean; workspace?: string; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ workspace }),
  });
  return res.json();
}

export async function renameSession(sessionId: string, title: string): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title }),
  });
  return res.json();
}

export async function setSessionFlags(
  sessionId: string,
  flags: { pinned?: boolean; archived?: boolean },
): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(flags),
  });
  return res.json();
}

export async function deleteSession(sessionId: string): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
  return res.json();
}

export interface ArtifactInfo {
  /** 0 deliverable · 1 figure · 2 data · 3 working file. Server-ranked. */
  tier?: number;
  path: string; // workspace-relative (the display/API identifier)
  abs_path?: string; // absolute — what "Copy path" copies
  name: string;
  kind: "markdown" | "html" | "image" | "code" | "text" | string;
  size: number;
  modified_at: number;
}

export interface ArtifactContent {
  ok: boolean;
  error?: string;
  path: string;
  abs_path?: string; // resolved Word file, including for links outside the artifact list
  kind: string;
  content?: string;
  data_url?: string;
  truncated?: boolean;
  // kind === "folder": a directory listing (models sometimes link a whole package dir).
  entries?: { name: string; dir: boolean; size: number }[];
  // kind === "docx" / "slides": reading-quality HTML from the sidecar; every body
  // paragraph carries data-p, every slide data-slide, so a click can name its spot.
  paragraphs?: number;
  slides?: number;
}

/** A real Word comment on one paragraph (0-based) of a .docx in the session's folders. */
export async function commentArtifact(
  sessionId: string,
  path: string,
  paragraph: number,
  text: string,
  author = "",
): Promise<{ ok: boolean; error?: string; comments?: number }> {
  const res = await fetch(`${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}/artifacts/comment`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path, paragraph, text, author }),
  });
  return res.json();
}

export async function getArtifacts(sessionId: string): Promise<ArtifactInfo[]> {
  const res = await fetch(`${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}/artifacts`);
  return (await res.json()).artifacts ?? [];
}

export async function readArtifact(sessionId: string, path: string): Promise<ArtifactContent> {
  const q = new URLSearchParams({ path });
  const res = await fetch(`${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}/artifacts/read?${q.toString()}`);
  return res.json();
}

/** One step of a script, explained for a researcher who does not read code. */
export interface CodeStep {
  start: number;
  end: number;
  note: string; // "" for lines no step covered: shown, never hidden
  choice: string | null;
}

export interface CodeNotes {
  ok: boolean;
  error?: string;
  cached?: boolean;
  steps?: CodeStep[];
  lines_explained?: number;
  truncated?: boolean;
}

/** Notes for a script. `cachedOnly` never calls the model, so opening a file costs nothing. */
export async function explainArtifact(sessionId: string, path: string, cachedOnly = false): Promise<CodeNotes> {
  const res = await fetch(`${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}/artifacts/explain`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path, cached_only: cachedOnly }),
  });
  return res.json();
}

export interface RefCode {
  code: string;
  params: Record<string, unknown>;
}

export interface RefFix {
  id: string;
  kind: "replace_doi" | "add_doi" | "replace_surname";
  new: string; // the replacement value
  after: string; // the whole entry with this fix applied, for Copy
  writable: boolean;
  ticked: boolean;
}

export interface RefEntry {
  id: string;
  paragraph: number | null;
  text: string;
  title: string | null;
  group: "retracted" | "fix" | "not_found" | "couldnt" | "verified";
  codes: RefCode[];
  record: { doi: string | null; title: string; link: string } | null;
  fixes: RefFix[];
  suggestions: { text: string }[];
  layout: boolean; // fixes exist but the entry's layout is not safe to edit
  fixed_text?: string; // every fix applied, when two or more can only be copied
}

export interface RefCheck {
  ok: boolean;
  error?: string;
  cached?: boolean;
  hash?: string;
  checked_at?: number;
  kind?: "docx" | "pdf";
  managed?: string | null;
  cut?: boolean;
  unread?: number;
  not_checked?: number;
  counts?: { total: number; verified: number; fix: number; not_found: number; retracted: number; couldnt: number };
  entries?: RefEntry[];
}

/** The References tab's check. `cachedOnly` never calls the model, so opening a file costs nothing. */
export async function checkReferences(
  sessionId: string,
  path: string,
  opts: { cachedOnly?: boolean; fresh?: boolean } = {},
): Promise<RefCheck> {
  const res = await fetch(`${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}/artifacts/references`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path, cached_only: !!opts.cachedOnly, fresh: !!opts.fresh }),
  });
  return res.json();
}

/** Write the ticked fixes into the Word file as tracked changes. */
export async function applyReferenceFixes(
  sessionId: string,
  path: string,
  hash: string,
  ids: string[],
): Promise<{ ok: boolean; error?: string; applied?: number }> {
  const res = await fetch(`${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}/artifacts/references/apply`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path, hash, ids }),
  });
  return res.json();
}

export async function getScholarly(): Promise<{ has_key: boolean }> {
  const res = await fetch(`${httpBase()}/v1/scholarly`);
  return res.json();
}

/** Save the OpenAlex key; an empty key removes it. The key never comes back from the sidecar. */
export async function setScholarly(apiKey: string): Promise<{ ok: boolean; has_key: boolean }> {
  const res = await fetch(`${httpBase()}/v1/scholarly`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_key: apiKey }),
  });
  return res.json();
}

/** Keys saved for a person's own scripts. Only the names ever come back from the sidecar. */
export type ScriptKeys = { ok?: boolean; error?: string; names: string[] };

export async function getScriptKeys(): Promise<ScriptKeys> {
  const res = await fetch(`${httpBase()}/v1/script-keys`);
  return res.json();
}

export async function setScriptKey(name: string, value: string): Promise<ScriptKeys> {
  const res = await fetch(`${httpBase()}/v1/script-keys`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, value }),
  });
  return res.json();
}

/** Save every NAME=value line of a pasted .env file; what was refused comes back in `error`. */
export async function setScriptKeysFromEnv(env: string): Promise<ScriptKeys> {
  const res = await fetch(`${httpBase()}/v1/script-keys`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ env }),
  });
  return res.json();
}

export async function removeScriptKey(name: string): Promise<ScriptKeys> {
  const res = await fetch(`${httpBase()}/v1/script-keys/${encodeURIComponent(name)}`, { method: "DELETE" });
  return res.json();
}

/** Show the artifact in the OS file manager ("reveal") or open it with its default app ("open"). */
/** Open one of this conversation's granted folders in the OS file manager. */
export async function revealRoot(
  sessionId: string,
  path: string,
): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/sessions/${sessionId}/roots/reveal`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path }),
  });
  return res.json();
}

export async function revealArtifact(
  sessionId: string,
  path: string,
  mode: "reveal" | "open" = "reveal",
): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}/artifacts/reveal`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path, mode }),
  });
  return res.json();
}

export interface RecoveryPoint {
  id: string;
  created_at: number;
  restored_at?: number | null;
  files: { path: string; name: string; action: "created" | "modified" }[];
}

export async function getRecoveryPoints(sessionId: string): Promise<RecoveryPoint[]> {
  const res = await fetch(`${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}/recovery`);
  return (await res.json()).recovery_points ?? [];
}

export async function restoreRecoveryPoint(
  sessionId: string,
  transactionId: string,
): Promise<{ ok: boolean; error?: string; restored?: string[]; removed?: string[] }> {
  const res = await fetch(
    `${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}/recovery/${encodeURIComponent(transactionId)}/restore`,
    { method: "POST" },
  );
  return res.json();
}

// -- session roots (orphan Cowork: scratch + added folders) -------------------
export interface RootInfo {
  path: string;
  writable: boolean;
  label: string;
  primary: boolean;
  exists: boolean;
}

export async function getRoots(sessionId: string): Promise<RootInfo[]> {
  const res = await fetch(`${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}/roots`);
  return (await res.json()).roots ?? [];
}

export async function addRoot(
  sessionId: string,
  path: string,
  writable: boolean,
  options?: { starter: boolean },
): Promise<{ ok: boolean; error?: string; roots?: RootInfo[] }> {
  const res = await fetch(`${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}/roots`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path, writable, ...options }),
  });
  return res.json();
}

export async function removeRoot(
  sessionId: string,
  path: string,
): Promise<{ ok: boolean; error?: string; roots?: RootInfo[] }> {
  const q = new URLSearchParams({ path });
  const res = await fetch(
    `${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}/roots?${q.toString()}`,
    { method: "DELETE" },
  );
  return res.json();
}

// -- MCP servers --------------------------------------------------------------
export interface McpServer {
  name: string;
  enabled: boolean;
  transport: string;
  requires_approval: boolean;
  // A service MimiWork knows, such as Notion: reading runs, only changes ask.
  asks_before_changes?: boolean;
  // "connected" | "configured" | "disabled" | and for auth:"oauth" servers:
  // "needs_auth" (no tokens yet) | "authorizing" (browser sign-in in flight)
  status: string;
  auth?: "oauth" | null;
  last_error?: string | null;
  tool_count: number | null;
  config: Record<string, any>;
}

export async function getMcpServers(): Promise<McpServer[]> {
  const res = await fetch(`${httpBase()}/v1/mcp`);
  return (await res.json()).servers ?? [];
}

export async function addMcpServer(name: string, config: Record<string, any>) {
  const res = await fetch(`${httpBase()}/v1/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, config }),
  });
  return res.json();
}

export async function patchMcpServer(name: string, changes: Record<string, any>) {
  const res = await fetch(`${httpBase()}/v1/mcp/${encodeURIComponent(name)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(changes),
  });
  return res.json();
}

export async function deleteMcpServer(name: string) {
  const res = await fetch(`${httpBase()}/v1/mcp/${encodeURIComponent(name)}`, { method: "DELETE" });
  return res.json();
}

export async function getMcpTools(
  name: string,
): Promise<{ ok: boolean; error?: string; tools: { name: string; description: string }[] }> {
  const res = await fetch(`${httpBase()}/v1/mcp/${encodeURIComponent(name)}/tools`);
  return res.json();
}

export async function reloadMcp() {
  const res = await fetch(`${httpBase()}/v1/mcp/reload`, { method: "POST" });
  return res.json();
}

/** Connect one MCP server now. For OAuth servers this opens the system browser;
 * poll getMcpServers() for the status flip (authorizing → connected / needs_auth). */
export async function connectMcp(name: string): Promise<{ ok: boolean; started?: boolean; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/mcp/${encodeURIComponent(name)}/connect`, {
    method: "POST",
  });
  return res.json();
}

/** Drop the connection and forget the stored OAuth tokens. */
export async function signoutMcp(name: string): Promise<{ ok: boolean }> {
  const res = await fetch(`${httpBase()}/v1/mcp/${encodeURIComponent(name)}/signout`, {
    method: "POST",
  });
  return res.json();
}

// -- connectors ---------------------------------------------------------------
export interface ConnectorField {
  key: string;
  label: string;
  secret: boolean;
  required: boolean;
  help: string;
  placeholder: string;
}

// A message from a sender not (yet) on the allow-list — parked instead of dropped (§19).
export interface ParkedMessage {
  id: string;
  platform: string;
  chat_id: string;
  chat_name: string | null;
  user_id: string;
  user_name: string | null;
  chat_type: string;
  text: string;
  ts: number;
  team_id?: string | null; // workspace (managed Slack relay); null on manual Socket Mode
}

// One connected Slack workspace (managed relay is multi-workspace; ids are workspace-scoped,
// so each workspace carries its OWN allow-list).
export interface SlackWorkspace {
  team_id: string;
  account: string;
  domain?: string; // slack.com subdomain — unique even when display names collide
  allowed_users: string[];
  allow_all: boolean;
  allowed_user_names?: Record<string, string | null>;
  approval_owner_ids?: string[];
  approval_owner_names?: Record<string, string | null>;
  // Who installed this workspace (authed_user) — pre-added to the allow-list on
  // connect (UX-027); the GUI marks their chip "you" and keys the setup card copy.
  installer_user_id?: string;
  installer_name?: string;
}

// One connected GitHub App installation (managed relay is multi-installation;
// sender logins are global but each installation keeps its OWN allow-list).
export interface GithubInstallation {
  installation_id: string;
  account_login: string; // the org/user the App is installed on
  account_type: string; // "Organization" | "User"
  repo_selection: string; // "all" | "selected"
  github_login: string; // the connecting user's own login
  allowed_users: string[]; // sender logins allowed to trigger work
  allow_all: boolean;
}

// One connected HubSpot portal (multi-portal: `hubspot:portal:<hub_id>` profiles).
export interface HubSpotPortal {
  hub_id: string;
  name: string;
  sandbox: boolean;
  default: boolean;
  managed: boolean;
  access: "read" | "write" | ""; // consent tier granted ("" = manual token, unknown)
}

// One connected Google account (multi-account: `gmail:account:<email>` /
// `google_calendar:account:<email>` profiles — same shape for both).
export interface GmailAccount {
  email: string;
  default: boolean;
  managed: boolean;
  scopes: string;
  needs_reauth: boolean;
  vault_locked?: boolean;
}

// "Never show agents" — enforced locally in the tool layer; agents see silent
// omissions, the user sees counts on tool cards + Activity rows.
export interface GmailFilters {
  senders: string[];
  labels: string[];
}

// One account of a generic multi-account connector (`<name>:account:<id>`
// profiles — Notion workspaces, PostHog projects, …). Gmail/Calendar predate
// the generic layer and keep their email-keyed shape above.
export interface AccountRow {
  account_id: string;
  name: string; // display identity captured at connect (workspace name, email, …)
  default: boolean;
  managed: boolean;
  vault_locked?: boolean;
}

export interface Connector {
  name: string;
  title: string;
  icon: string;
  blurb: string;
  // Pre-connect detail page copy (UX-DECISIONS §38): optional About paragraph
  // (empty → group omitted) + honest Access bullets.
  about?: string;
  access?: string[];
  auth: string;
  two_way: boolean;
  // Chat-platform capability, narrower than two_way: sessions can subscribe to channels.
  channels: boolean;
  available: boolean;
  fields: ConnectorField[];
  instructions: string[];
  connected: boolean;
  vault_locked?: boolean; // Saved credentials exist but none can currently be opened.
  account: string | null;
  enabled: boolean;
  brand_color: string; // hex brand color, e.g. "#611f69" (fallback gray "#6b7280")
  logo: string; // stable logo id keyed into the frontend registry (empty → fallback glyph)
  aliases?: string[]; // extra typeahead terms ("calendar" surfaces Outlook)
  browser_auth?: boolean; // Native sign-in through the provider in the system browser
  browser_configured?: boolean;
  mcp?: boolean; // MCP-backed one-click (vendor-hosted MCP + local OAuth — no cloud sign-in)
  mcp_server?: string;
  mcp_status?: string;
  mcp_error?: string | null;
  allowed_users: string[]; // the allow-list (managed inline in the Connectors tab)
  allowed_user_names?: Record<string, string | null>; // id → display name (people directory)
  approval_owner_ids?: string[]; // Manual Slack: humans allowed to resolve approvals
  approval_owner_names?: Record<string, string | null>;
  recent?: RecentSender[]; // recently-seen senders on a connected two-way connector
  unauthorized?: ParkedMessage[]; // parked messages from unallowed senders (§19)
  tools: ConnectorTool[];
  managed: boolean; // one-click managed OAuth available (needs cloud sign-in)
  managed_paused?: boolean; // one-click temporarily off (e.g. Google CASA pending) — badge "Coming soon"
  managed_profile: boolean; // current profile came from managed OAuth (vs manual paste)
  mode?: string; // "browser" for native OAuth, "mcp" for MCP, "" for manual credentials
  workspaces?: SlackWorkspace[]; // Slack only: connected workspaces (managed relay)
  // Gmail/Calendar: email-keyed rows; generic account connectors (notion,
  // attio, posthog, …): AccountRow. The detail pages narrow by connector.
  accounts?: GmailAccount[] | AccountRow[];
  filters?: GmailFilters; // Gmail only: "Never show agents" senders/labels
  portals?: HubSpotPortal[]; // HubSpot only: connected portals (multi-portal)
  hidden_fields?: string[]; // HubSpot only: properties stripped from agent reads
  installations?: GithubInstallation[]; // GitHub only: App installations (managed relay)
}

function browserConnectUrl(name: string, flowId?: string): string {
  const base = `${httpBase()}/v1/connectors/${encodeURIComponent(name)}/browser-connect`;
  return flowId ? `${base}/${encodeURIComponent(flowId)}` : base;
}

export async function startBrowserConnect(name: string, history = false): Promise<{ ok: boolean; flow_id?: string; error?: string }> {
  const res = await fetch(browserConnectUrl(name) + (history ? "?history=true" : ""), { method: "POST" });
  return res.json();
}

// An existing connection says nothing about whether this particular account was added.
export async function getBrowserConnect(name: string, flowId: string): Promise<{
  ok: boolean;
  status: "authorizing" | "connected" | "failed";
  error?: string;
}> {
  const res = await fetch(browserConnectUrl(name, flowId), { cache: "no-store" });
  return res.json();
}

export async function cancelBrowserConnect(name: string, flowId: string): Promise<void> {
  await fetch(browserConnectUrl(name, flowId), { method: "DELETE" });
}

/** One-click connect for an MCP-backed connector (monday, asana, jira): the sidecar
 * opens the vendor's sign-in in the browser (local OAuth, no cloud account needed);
 * poll getConnectors until the card flips to connected. */
export async function connectMcpBacked(name: string): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(
    `${httpBase()}/v1/connectors/${encodeURIComponent(name)}/mcp-connect`,
    { method: "POST" },
  );
  return res.json();
}

export interface ConnectorTool {
  name: string;
  label: string;
  kind: "read" | "write" | string;
  description: string;
  enabled: boolean;
  requires_approval: boolean;
}

export async function getConnectors(): Promise<Connector[]> {
  const res = await fetch(`${httpBase()}/v1/connectors`);
  return (await res.json()).connectors ?? [];
}

// Coding agents (Connectors > Coding agents): Claude Code, Codex, opencode, Cursor and Gemini CLI
// as connectable tools.
export type CodingAgentKey = "claude_code" | "codex" | "opencode" | "cursor" | "gemini";

export interface CodingAgent {
  key: CodingAgentKey;
  label: string;
  billing: string;
  installed: boolean;
  path: string;
  version: string;
  signed_in: boolean;
  account: string;
  error: string;
  install_command: string;
  sign_in_command: string;
  efforts: string[];
  defaults: { model: string; effort: string };
  /** Codex and opencode: in priority and release order respectively. Cursor: the account's list, its default
   *  marked. Claude Code and Gemini CLI: their aliases. */
  models: {
    id: string;
    label: string;
    description?: string;
    resolved?: string;
    efforts?: string[];
    free?: boolean;
    default?: boolean;
  }[];
  /** True when the CLI listed its models itself (Codex, opencode, Cursor); false for aliases or a failed list. */
  models_listed: boolean;
  /** Offline Codex choices supplied with the installed CLI. Account access may differ. */
  bundled?: boolean;
  /** The model "Latest" runs as, when known ("" until Claude Code has run once; opencode's newest
   *  free model; Cursor's account default). */
  latest: string;
  model: string;
  effort: string;
  /** Claude Code only: run hand-offs with the user's own hooks (off by default, for speed). */
  keep_hooks: boolean;
}

export async function getCodingAgents(refresh = false): Promise<CodingAgent[]> {
  const res = await fetch(`${httpBase()}/v1/coding-agents${refresh ? "?refresh=true" : ""}`);
  if (!res.ok) throw new Error(`coding agents: ${res.status}`);
  return (await res.json()).agents ?? [];
}

/** A hand-off Mimi gave to a coding agent, with the command that reopens it in that agent. */
export interface CodingAgentRun {
  job: string;
  key: CodingAgentKey;
  agent: string;
  name: string;
  status: "running" | "finished" | "failed" | "stopped";
  branch: string;
  workdir: string;
  session_id: string;
  at: number;
  resume_command: string;
  folder_exists: boolean;
}

export async function getCodingAgentRuns(): Promise<CodingAgentRun[]> {
  const res = await fetch(`${httpBase()}/v1/coding-agents/runs`);
  if (!res.ok) throw new Error(`coding agent runs: ${res.status}`);
  return (await res.json()).runs ?? [];
}

export async function setCodingAgent(
  key: string,
  settings: { model: string; effort: string; keep_hooks?: boolean },
): Promise<{ ok: boolean; error?: string; model?: string; effort?: string }> {
  const res = await fetch(`${httpBase()}/v1/coding-agents/${encodeURIComponent(key)}/settings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(settings),
  });
  return res.json();
}

export async function testCodingAgent(
  key: string,
): Promise<{ ok: boolean; reply?: string; seconds?: number; error?: string; model?: string }> {
  const res = await fetch(`${httpBase()}/v1/coding-agents/${encodeURIComponent(key)}/test`, { method: "POST" });
  return res.json();
}

export async function signInCodingAgent(key: string): Promise<{ started: boolean; url?: string; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/coding-agents/${encodeURIComponent(key)}/sign-in`, { method: "POST" });
  return res.json();
}

export async function connectConnector(
  name: string,
  fields: Record<string, string>,
): Promise<{ ok: boolean; account?: string; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/connectors/${encodeURIComponent(name)}/connect`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
  });
  return res.json();
}

export async function disconnectConnector(name: string): Promise<{ ok: boolean }> {
  const res = await fetch(`${httpBase()}/v1/connectors/${encodeURIComponent(name)}/disconnect`, {
    method: "POST",
  });
  return res.json();
}

export async function updateConnectorTools(
  name: string,
  enabled: Record<string, boolean>,
): Promise<{ ok: boolean; error?: string; tools?: Record<string, boolean> }> {
  const res = await fetch(`${httpBase()}/v1/connectors/${encodeURIComponent(name)}/tools`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  return res.json();
}

export interface AuditEvent {
  id: number;
  timestamp: string;
  session_id: string;
  agent: string;
  workspace: string;
  connector: string;
  tool: string;
  stage: string;
  status: string;
  approval: string;
  args: Record<string, any>;
  result_preview: string;
  reason: string;
  resource: string;
}

export async function getAudit(params: {
  limit?: number;
  session_id?: string;
  connector?: string;
  tool?: string;
} = {}): Promise<AuditEvent[]> {
  const q = new URLSearchParams();
  if (params.limit) q.set("limit", String(params.limit));
  if (params.session_id) q.set("session_id", params.session_id);
  if (params.connector) q.set("connector", params.connector);
  if (params.tool) q.set("tool", params.tool);
  const res = await fetch(`${httpBase()}/v1/audit${q.toString() ? "?" + q.toString() : ""}`);
  return (await res.json()).events ?? [];
}

export interface BrowserState {
  available?: boolean;
  detail?: string;
  open: boolean;
  url: string;
  title: string;
  status: string;
  last_action: string;
  last_result: string;
  last_error: string;
  screenshot_data_url: string;
  updated_at: string | null;
  controls: any[];
}

const browserRoute = (action: string, sessionId: string) =>
  `${httpBase()}/v1/browser/${action}?session_id=${encodeURIComponent(sessionId)}`;

export async function getBrowserState(sessionId: string): Promise<BrowserState> {
  const res = await fetch(browserRoute("state", sessionId));
  if (!res.ok) throw new Error("Could not check the browser.");
  return res.json();
}

export async function takeBrowserScreenshot(sessionId: string): Promise<BrowserState & { ok?: boolean; error?: string }> {
  const res = await fetch(browserRoute("screenshot", sessionId), { method: "POST" });
  return res.json();
}

export async function closeBrowser(sessionId: string): Promise<{ ok?: boolean; error?: string }> {
  const res = await fetch(browserRoute("close", sessionId), { method: "POST" });
  return res.json();
}

export interface ComputerWindow {
  id: string;
  app: string;
  title: string;
}

export interface ComputerState {
  supported: boolean;
  enabled: boolean;
  window_id: string;
  app: string;
  title: string;
  detail: string;
}

const computerRoute = (sessionId: string) =>
  `${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}/computer`;

export async function getComputerState(sessionId: string): Promise<ComputerState> {
  const res = await fetch(computerRoute(sessionId));
  if (!res.ok) throw new Error("Could not check window sharing.");
  return res.json();
}

// Window titles can contain sensitive information. Only request the list when
// the person opens the picker. It stays out of chat and model messages.
export async function getComputerWindows(sessionId: string): Promise<{ windows: ComputerWindow[]; error?: string }> {
  const res = await fetch(computerRoute(sessionId) + "/windows", {
    headers: { "X-MimiWork-Window": "user" },
  });
  if (!res.ok) throw new Error("Could not list windows.");
  return res.json();
}

export async function setComputerWindow(sessionId: string, windowId: string): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(computerRoute(sessionId), {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-MimiWork-Window": "user" },
    body: JSON.stringify({ window_id: windowId }),
  });
  return res.json();
}

// -- settings (model API key, default model, onboarding) ----------------------
export interface SurfaceVisibility {
  cowork: boolean; // always true — the single-coworker app's only surface
  chat?: boolean; // legacy fields: old sidecars may still send them
  code?: boolean;
}

export interface ModelSettings {
  provider: string;
  model: string;
  models: string[];
  has_key: boolean;
  model_ready: boolean; // can the default model's provider actually run (any provider)?
  source: "env" | "store" | null;
  onboarded: boolean;
  tour_seen?: boolean;
  language?: string;
  /** All-time hours-saved estimate (see timesaved.ts). */
  time_saved?: import("./timesaved").TimeSaved;
  surfaces: SurfaceVisibility;
  scratch_base: string;
  /** The folder new conversations start with — null until the user hands one over.
   *  Folder access is otherwise per-conversation, so without this the folder picked at
   *  setup reached exactly one session (owner report 2026-09-02). */
  default_folder?: { path: string; writable: boolean } | null;
  secrets_path: string;  // OS-native on-disk location the server reports (not hardcoded)
  // Sidebar layout preference (§7): "flat" = the persona accordions / today's list; "grouped" =
  // bounded per-persona cards. Defaults to "flat" (absent → flat) so the GUI is robust to an older
  // backend that hasn't shipped the field yet.
  nav_layout?: "flat" | "grouped";
  // Sidebar: sessions shown per group before "Show more" (default 5, 1–50).
  sessions_peek?: number;
  // Composer: show the context-window fill bar (default FALSE; absent → the chip shows
  // the session total). The usage popover keeps both numbers regardless.
  context_bar?: boolean;
  // Curated-matrix display names ({full id → "GLM-5.2 · via Together"}); custom models absent.
  model_labels?: Record<string, string>;
  // Conversation-only routing choices and their eligible tiers, per account.
  auto_models?: Record<string, string[]>;
  chat_model?: string; // New conversations may use Auto while background work needs a concrete model.
  // {full id → context window in tokens}, verified matrix entries only — drives the
  // composer's context-fill meter (absent id → the meter hides). Optional for older backends.
  model_context_windows?: Record<string, number>;
  // Token savings (PDF attachments): fallback for models without native PDF support,
  // and attach-time thresholds. Optional so the GUI is robust to an older backend.
  pdf_fallback?: "text" | "images";
  pdf_max_pages?: number; // default 20, 1–100
  pdf_max_mb?: number; // default 10, 1–10
  // Auto-compaction of long histories (OPE-27): trigger = min(threshold% × context
  // window, cap tokens); model pins the summarizer ("" → the session's own model).
  // Optional so the GUI is robust to an older backend.
  compaction_threshold_pct?: number; // default 0.8, 0.10–0.95
  compaction_cap_tokens?: number; // default 250000
  compaction_model?: string;
}

export interface PdfSettings {
  pdf_fallback: "text" | "images";
  pdf_max_pages: number;
  pdf_max_mb: number;
}

/** Persist the Token-savings PDF settings (fallback mode + attach thresholds). */
export async function setPdfSettings(
  patch: Partial<PdfSettings>,
): Promise<{ ok: boolean; error?: string } & Partial<PdfSettings>> {
  const res = await fetch(`${httpBase()}/v1/settings/pdf`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  return res.json();
}

export interface CompactionSettings {
  compaction_threshold_pct: number;
  compaction_cap_tokens: number;
  compaction_model: string;
}

/** Persist the auto-compaction overrides (threshold %, token cap, summarizer model). */
export async function setCompactionSettings(
  patch: Partial<CompactionSettings>,
): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/settings/compaction`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  return res.json();
}

/** Local page/size probe for a PDF data URL — the composer's attach-time threshold check. */
export async function inspectPdf(
  dataUrl: string,
): Promise<{ ok: boolean; pages?: number; bytes?: number; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/attachments/inspect-pdf`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ data_url: dataUrl }),
  });
  return res.json();
}

/** Persist whether the composer shows the context-window fill bar. */
export async function setContextBar(
  shown: boolean,
): Promise<{ ok: boolean; context_bar?: boolean; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/settings/context-bar`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ context_bar: shown }),
  });
  return res.json();
}

/** Persist how many sessions a sidebar group shows before "Show more". */
export async function setSessionsPeek(
  n: number,
): Promise<{ ok: boolean; sessions_peek?: number; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/settings/sessions-peek`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessions_peek: n }),
  });
  return res.json();
}

export async function setDefaultFolder(
  path: string,
  writable = true,
): Promise<{ ok: boolean; error?: string; default_folder?: { path: string; writable: boolean } | null }> {
  const res = await fetch(`${httpBase()}/v1/settings/default-folder`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path, writable }),
  });
  return res.json();
}

export async function setScratchBase(
  path: string,
): Promise<{ ok: boolean; error?: string; scratch_base?: string }> {
  const res = await fetch(`${httpBase()}/v1/settings/scratch-base`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path }),
  });
  return res.json();
}

export async function setSurfaces(
  flags: { chat?: boolean; code?: boolean },
): Promise<{ ok: boolean; surfaces: SurfaceVisibility }> {
  const res = await fetch(`${httpBase()}/v1/settings/surfaces`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(flags),
  });
  return res.json();
}

/** Persist the sidebar layout preference (flat ↔ grouped-by-persona); read back from getSettings. */
export async function setNavLayout(
  layout: "flat" | "grouped",
): Promise<{ ok: boolean; nav_layout?: "flat" | "grouped"; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/settings/nav-layout`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ nav_layout: layout }),
  });
  return res.json();
}

// Fired after a cloud sign-in/out completes so the account row (§26) refreshes without
// waiting for the next window focus.

// Fired the first time Inbox machinery is engaged (an item parks, or a session goes
// Unattended) — the account row's inbox chip unlocks stickily on it (§26).
export const INBOX_UNLOCK = "coworker:inbox-unlock";
export function announceInboxUnlock() {
  window.dispatchEvent(new CustomEvent(INBOX_UNLOCK));
}

// -- Personas -----------------------------------------------------------------

// Fired after any persona mutation (enable/disable/install/delete) so always-mounted
// consumers (the sidebar's new-session picker) refetch instead of going stale.
export const PERSONAS_CHANGED = "coworker:personas-changed";
function announcePersonasChanged() {
  window.dispatchEvent(new CustomEvent(PERSONAS_CHANGED));
}

export interface Persona {
  id: string;
  name: string;
  icon: string;
  tagline: string;
  needs_workspace: boolean;
  builtin: boolean;
  family: string;
  workspace: string; // "git" | "project" | "deliverable" | "none" — drives project-scoping
  tools: string[];
  enabled: boolean;
  surfaced: boolean;
  default: boolean;
}

export interface PersonaConsent {
  id: string;
  name: string;
  description: string;
  tools: string[];
  risk: string[];
  connectors: boolean;
  mcp: string[];
  messaging: boolean;
  recommended_mode: string;
  recommended_models: string[];
  source: string | null;
  builtin: boolean;
}

export async function getPersonas(): Promise<Persona[]> {
  const res = await fetch(`${httpBase()}/v1/personas`);
  return (await res.json()).personas;
}

export async function updatePersona(
  id: string,
  body: { enabled?: boolean; surfaced?: boolean; default?: boolean },
): Promise<{ ok: boolean; personas?: Persona[]; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/personas/${encodeURIComponent(id)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const out = await res.json();
  if (out.ok !== false) announcePersonasChanged();
  return out;
}

/** Uninstall a non-builtin persona (its snapshot + state). Local; works signed out. */
export async function deletePersona(
  id: string,
): Promise<{ ok: boolean; personas?: Persona[]; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/personas/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  const out = await res.json();
  if (out.ok) announcePersonasChanged();
  return out;
}

export async function installPersona(
  body: { dir?: string; git_url?: string },
): Promise<{ ok: boolean; consent?: PersonaConsent[]; personas?: Persona[]; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/personas/install`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const out = await res.json();
  if (out.ok) announcePersonasChanged();
  return out;
}

// -- Persona detail + connection defaults (§5) --------------------------------
// A persona's declared recommendation (manifest `recommends`): a connector or MCP server it works
// best with, with a reason + tier (core/optional). `connected` is annotated server-side from the
// connector list so the detail page can show connect state without a second round-trip.
export interface PersonaRecommendation {
  kind: string; // "connector" | "mcp" | …
  ref: string; // connector id (e.g. "github") or mcp/server name
  reason: string;
  tier: string; // "core" | "optional"
  connected: boolean;
}

// A persona-default connection (the middle of the §4 hierarchy): for a connected connector, whether
// new sessions of this persona get it enabled by default.
export interface PersonaDefaultConnection {
  connector: string; // connector id
  enabled: boolean; // persona-default on/off
  connected: boolean; // is the account actually connected (else the toggle is disabled)
}

export interface PersonaDetail {
  id: string;
  name: string;
  icon: string;
  tagline: string;
  description: string;
  enabled: boolean; // persona on/off (shown in the picker)
  tools: string[];
  recommended_models: string[];
  default_permission_mode: string;
  workspace: string;
  recommends: PersonaRecommendation[];
  default_connections: PersonaDefaultConnection[];
}

export async function getPersonaDetail(id: string): Promise<PersonaDetail> {
  const res = await fetch(`${httpBase()}/v1/personas/${encodeURIComponent(id)}`);
  return res.json();
}

/** Set a persona-default connection (new sessions of this persona get it on/off by default). */
export async function setPersonaConnection(
  id: string,
  connector: string,
  enabled: boolean,
): Promise<{ ok: boolean; default_connections?: PersonaDefaultConnection[]; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/personas/${encodeURIComponent(id)}/connections`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ connector, enabled }),
  });
  return res.json();
}

/** Enable/disable the persona (whether it surfaces in the new-session picker). */
export async function setPersonaEnabled(
  id: string,
  enabled: boolean,
): Promise<{ ok: boolean; personas?: Persona[]; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/personas/${encodeURIComponent(id)}/enable`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  const out = await res.json();
  if (out.ok) announcePersonasChanged();
  return out;
}

// -- Per-session connections (Sources bar + drawer, §6) -----------------------
// An effective-enabled connector for a session, with a short human detail (e.g. "#ocw-test · DMs").
// `enabled` reflects the session override/persona default so the drawer toggle shows correct state.
export interface SessionConnectedConnector {
  connector: string;
  enabled: boolean;
  detail: string;
}

// A persona-recommended connector not yet connected (drives the `⚠ N` attention count).
export interface SessionRecommendedConnector {
  connector: string;
  reason: string;
  tier: string;
  connected: boolean;
}

export interface SessionConnections {
  connected: SessionConnectedConnector[];
  recommended: SessionRecommendedConnector[];
  attention: number; // ⚠ count = recommended connectors not yet connected
}

/** `persona` = the active persona hint — required for brand-new sessions (no server-side
 * record yet), otherwise the view resolves to the default persona's defaults/recommends. */
export async function getSessionConnections(
  sessionId: string,
  persona?: string,
): Promise<SessionConnections> {
  const q = persona ? `?persona=${encodeURIComponent(persona)}` : "";
  const res = await fetch(
    `${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}/connections${q}`,
  );
  return res.json();
}

/**
 * Set a per-session connection override (mute/unmute a connector for THIS session). Pass
 * `clear: true` to drop the override and inherit the persona default again.
 */
export async function setSessionConnection(
  sessionId: string,
  connector: string,
  enabled: boolean,
  clear = false,
): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}/connections`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ connector, enabled, ...(clear ? { clear: true } : {}) }),
  });
  return res.json();
}

// -- Skills (SKILLS-SPEC §4) ----------------------------------------------------
// Scope = folder location: "global" (every session) or "project" (one workspace).
// The session endpoints resolve the effective menu (Settings disables + session mutes).

export interface SkillRow {
  name: string;
  description: string;
  instructions: string;
  scope: "global" | "project";
  source: string; // "local" | "uploaded"
  enabled: boolean;
  path: string;
  files?: number; // bundled resources beyond SKILL.md (§6 — rich skills are visible)
}

export interface SessionSkillRow {
  name: string;
  description: string;
  scope: "global" | "project";
  enabled: boolean; // false = muted for this session only
}

export interface SkillUploadPreview {
  ok: boolean;
  error?: string;
  token?: string;
  name?: string;
  description?: string;
  instructions?: string;
  files?: string[];
}

const skillUrl = (path = "") => `${httpBase()}/v1/skills${path}`;
const jsonPost = (body: unknown, method = "POST") => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

export async function listSkills(workspace?: string): Promise<SkillRow[]> {
  const qs = workspace ? `?workspace=${encodeURIComponent(workspace)}` : "";
  const res = await fetch(skillUrl(qs));
  return (await res.json()).skills ?? [];
}

export async function createSkill(body: {
  name: string;
  description: string;
  instructions: string;
  scope?: "global" | "project";
  workspace?: string;
}): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(skillUrl(), jsonPost(body));
  return res.json();
}

export async function updateSkill(
  name: string,
  patch: { description?: string; instructions?: string; enabled?: boolean; workspace?: string },
): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(skillUrl(`/${encodeURIComponent(name)}`), jsonPost(patch, "PATCH"));
  return res.json();
}

export async function revealSkill(name: string): Promise<{ ok: boolean; error?: string }> {
  // §6 "Show folder": the backend opens the skill's folder in the OS file manager.
  const res = await fetch(skillUrl(`/${encodeURIComponent(name)}/reveal`), jsonPost({}));
  return res.json();
}

export async function deleteSkill(
  name: string,
  workspace?: string,
): Promise<{ ok: boolean; error?: string }> {
  const qs = workspace ? `?workspace=${encodeURIComponent(workspace)}` : "";
  const res = await fetch(skillUrl(`/${encodeURIComponent(name)}${qs}`), { method: "DELETE" });
  return res.json();
}

export async function moveSkill(
  name: string,
  scope: "global" | "project",
  workspace?: string,
): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(skillUrl(`/${encodeURIComponent(name)}/move`), jsonPost({ scope, workspace }));
  return res.json();
}

export async function stageSkillUpload(
  dataB64: string,
  filename = "",
): Promise<SkillUploadPreview> {
  const res = await fetch(skillUrl("/upload"), jsonPost({ data_b64: dataB64, filename }));
  return res.json();
}

export async function confirmSkillUpload(
  token: string,
  scope: "global" | "project" = "global",
  workspace?: string,
): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(skillUrl("/upload/confirm"), jsonPost({ token, scope, workspace }));
  return res.json();
}


export async function sessionSkills(
  sessionId: string,
  workspace?: string,
): Promise<SessionSkillRow[]> {
  const qs = workspace ? `?workspace=${encodeURIComponent(workspace)}` : "";
  const res = await fetch(
    `${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}/skills${qs}`,
  );
  return (await res.json()).skills ?? [];
}

export async function setSessionSkill(
  sessionId: string,
  skill: string,
  enabled: boolean,
  opts: { clear?: boolean; workspace?: string } = {},
): Promise<{ skills?: SessionSkillRow[]; ok?: boolean; error?: string }> {
  const res = await fetch(
    `${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}/skills`,
    jsonPost({
      skill,
      enabled,
      ...(opts.clear ? { clear: true } : {}),
      ...(opts.workspace ? { workspace: opts.workspace } : {}),
    }),
  );
  return res.json();
}

// -- Inbox + Unattended -------------------------------------------------------
export interface InboxItem {
  id: string;
  session_id: string;
  kind: "approval" | "question" | "notification" | "directory" | "plan";
  title: string;
  body: string;
  state: "pending" | "resolved";
  resolution: string | null;
  inbox: string;
  created_at: string;
  resolved_at: string | null;
  visibility?: "inline" | "inbox";
  // Question metadata (ask_user): quick-reply choices + a free-text escape. Options may be rich
  // {label, description, recommended, preview} objects (OPE-51); `questions` is the grouped form
  // (a stepper up to four, a page above that), whose resolution is a JSON object string by `key`.
  options?: QuestionOption[];
  allow_text?: boolean;
  multi?: boolean;
  header?: string;
  questions?: GroupedQuestion[];
  // Kind-specific payload (directory: {path, writable}; …).
  data?: Record<string, any>;
  // Originating-session context (server-joined) so the Inbox is self-contained.
  session_title?: string;
  session_agent?: string | null;
  session_workspace?: string | null;
  session_exists?: boolean;
}

export async function getInbox(sessionId?: string, state?: string): Promise<InboxItem[]> {
  const q = new URLSearchParams();
  if (sessionId) q.set("session_id", sessionId);
  if (state) q.set("state", state);
  const res = await fetch(`${httpBase()}/v1/inbox?${q.toString()}`);
  // `?? []` is load-bearing: an error body (a 401 from a sidecar whose token rotated)
  // has no `items`, and returning undefined put undefined into React state, where
  // `sessionInbox[0]` threw during render and white-screened the whole app. A helper
  // that promises an array must return one whatever the server said.
  const body = await res.json().catch(() => ({}));
  return Array.isArray(body?.items) ? body.items : [];
}

export async function resolveInboxItem(
  id: string,
  resolution: string,
): Promise<{ ok: boolean }> {
  const res = await fetch(`${httpBase()}/v1/inbox/${encodeURIComponent(id)}/resolve`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ resolution }),
  });
  return res.json();
}

// -- channel subscriptions (view-only) ----------------------------------------
export interface Subscription {
  session_id: string;
  session_title: string;
  agent: string;
  channel: string;
  channel_name?: string | null; // resolved display name ("ocw-test"); address stays the id
  routing_target: string | null;
  collision: boolean; // inbound subscription == outbound Inbox routing on the same channel
}

export interface RecentChannel {
  channel: string;
  name?: string | null; // resolved display name, e.g. "ocw-test" (falls back to the address)
  last_from: string | null;
  last_text: string | null;
}

export async function getSubscriptions(): Promise<Subscription[]> {
  const res = await fetch(`${httpBase()}/v1/subscriptions`);
  return (await res.json()).subscriptions ?? [];
}

// -- inbox routing (where Unattended approvals/questions get mirrored) ---------
export interface InboxBinding {
  name: string;
  channel: string | null; // platform, e.g. "slack" (null = in-app Inbox only)
  target: string; // chat_id, e.g. "C0BEJNCQQ8Y"
}

export async function getInboxRouting(): Promise<InboxBinding[]> {
  const res = await fetch(`${httpBase()}/v1/inbox/routing`);
  const body = await res.json().catch(() => ({}));
  return Array.isArray(body?.bindings) ? body.bindings : [];
}

export async function setInboxBinding(
  name: string,
  channel: string | null,
  target: string,
): Promise<{ ok: boolean; bindings?: InboxBinding[]; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/inbox/routing/binding`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, channel, target }),
  });
  return res.json();
}

export interface UnroutedItem {
  source: string;
  sender: string;
  text: string;
  reason: string;
  ts: number;
}

export async function getUnrouted(): Promise<UnroutedItem[]> {
  const res = await fetch(`${httpBase()}/v1/unrouted`);
  return (await res.json()).items ?? [];
}

export async function getRecentChannels(): Promise<RecentChannel[]> {
  const res = await fetch(`${httpBase()}/v1/channels/recent`);
  return (await res.json()).channels ?? [];
}

export async function subscribeChannel(
  sessionId: string,
  channel: string,
): Promise<{ ok: boolean; channel?: string; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/subscriptions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ session_id: sessionId, channel }),
  });
  return res.json();
}

export async function unsubscribeChannel(
  sessionId: string,
  channel: string,
): Promise<{ ok: boolean; removed?: boolean }> {
  const res = await fetch(`${httpBase()}/v1/subscriptions/remove`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ session_id: sessionId, channel }),
  });
  return res.json();
}

export async function getUnattended(sessionId: string): Promise<boolean> {
  const res = await fetch(
    `${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}/unattended`,
  );
  return (await res.json()).unattended;
}

export async function setUnattended(
  sessionId: string,
  unattended: boolean,
): Promise<{ ok: boolean; unattended: boolean }> {
  const res = await fetch(
    `${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}/unattended`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ unattended }),
    },
  );
  return res.json();
}

/** One tiny completion through a specific model — proves the model answers, which
 *  listing a provider's catalog does not. */
export async function testModel(
  model: string,
): Promise<{ ok: boolean; model?: string; reply?: string; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/models/test`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model }),
  });
  return res.json();
}

export async function getSettings(): Promise<ModelSettings> {
  const res = await fetch(`${httpBase()}/v1/settings`);
  // A 500 here used to become "Loading…" forever on the Models page (Windows report
  // 2026-09-07): say what the server said, so the page can show it.
  if (!res.ok) throw new Error(`settings: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

export async function setModelKey(
  apiKey: string,
): Promise<{ ok: boolean; error?: string; has_key?: boolean; source?: string }> {
  const res = await fetch(`${httpBase()}/v1/settings/model-key`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_key: apiKey }),
  });
  return res.json();
}

export async function setDefaultModel(
  model: string,
): Promise<{ ok: boolean; error?: string; model?: string }> {
  const res = await fetch(`${httpBase()}/v1/settings/default-model`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model }),
  });
  return res.json();
}

export async function addModel(model: string): Promise<ModelSettings & { ok: boolean; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/settings/models/add`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model }),
  });
  return res.json();
}

export async function removeModel(model: string): Promise<ModelSettings & { ok: boolean }> {
  const res = await fetch(`${httpBase()}/v1/settings/models/remove`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model }),
  });
  return res.json();
}

/** Evidence that this app is maintained and current — see manager.about(). */
export interface CreditItem {
  name: string;
  what?: string;
  url?: string;
  license?: string;
}
export interface CreditSection {
  title: string;
  blurb?: string;
  items: CreditItem[];
}

export interface AboutInfo {
  version: string;
  models: number;
  providers: number;
  releases: { tag: string; name: string; published_at: string }[];
  maintainer: string;
  contact?: { address?: string; phone?: string; email?: string };
  // Whose work this stands on — the same list as CREDITS.md (coworker/credits.py).
  credits?: CreditSection[];
  repo_url: string;
  tutorial_url: string;
}
export async function reportProblem(error: string, context: string): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/report`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ error, context }),
  });
  return res.json();
}

export async function getAbout(): Promise<AboutInfo> {
  const res = await fetch(`${httpBase()}/v1/about`);
  return res.json();
}

export async function setLanguage(value: string): Promise<{ ok: boolean; language: string }> {
  const res = await fetch(`${httpBase()}/v1/settings/language`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ value }),
  });
  return res.json();
}
export async function setTourSeen(value = true): Promise<{ ok: boolean; tour_seen: boolean }> {
  const res = await fetch(`${httpBase()}/v1/settings/tour-seen`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ value }),
  });
  return res.json();
}
export async function setOnboarded(value: boolean): Promise<{ ok: boolean; onboarded: boolean }> {
  const res = await fetch(`${httpBase()}/v1/settings/onboarded`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ value }),
  });
  return res.json();
}

// -- Memory (MEMORY-SPEC §5.3/§6: the memory screen, user rules, toast Undo) ----

export interface MemoryEntry {
  id: number;
  scope: string;
  workspace?: string | null;
  content: string;
  summary: string;
  created_at: string;
}

export interface MemorySettings {
  enabled: boolean;
  user_rules: string;
}

// Fired whenever memory changes from OUTSIDE the memory screen — today the agent
// saving or editing one mid-conversation. The screen only loads its list on mount, so
// without this it sits there stale and the user reads "Nothing yet" seconds after a
// save actually landed (owner-hit 2026-07-28).
export const MEMORY_CHANGED = "coworker:memory-changed";
export function announceMemoryChanged() {
  window.dispatchEvent(new CustomEvent(MEMORY_CHANGED));
}

export async function getMemory(workspace?: string): Promise<MemoryEntry[]> {
  const q = workspace ? `?workspace=${encodeURIComponent(workspace)}` : "";
  const res = await fetch(`${httpBase()}/v1/memory${q}`);
  return (await res.json()).memory ?? [];
}

/** Add a fact by hand. With `workspace`, it's a PROJECT memory (the scope the
 * `remember` tool writes to when a session runs in that folder). */
export async function addMemory(
  content: string,
  scope: "workspace" | "global" | "project" = "workspace",
  workspace?: string,
  projectId?: string,
): Promise<{ id?: number; ok?: boolean; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/memory`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      content,
      scope,
      ...(workspace ? { workspace } : {}),
      ...(projectId ? { project_id: projectId } : {}),
    }),
  });
  return res.json();
}

// ── Projects: a project GROUPS conversations (2026-08-31) ──
// No path, no folder, no bearing on where a session writes. It used to BE a workspace
// folder, so "file this under X" and "put its files in X" were one act; membership now
// rides on the session (`project_id`) and the folder went away entirely.

export interface Project {
  id: string;
  name: string;
  emoji: string;
  pinned: boolean;
  archived: boolean;
  /** Live members — archived conversations are not counted. */
  sessions: number;
  last_activity: string;
  has_instructions: boolean;
}

export interface ProjectDetail {
  ok: boolean;
  error?: string;
  project: Project;
  /** Standing instructions, stored ON the group — a group has no file to hold them. */
  instructions: string;
  /** What Mimi has learned about this project. Scoped to the GROUP now, not a folder. */
  memory: MemoryEntry[];
  sessions: SessionInfo[];
}

export async function getProjects(): Promise<Project[]> {
  const res = await fetch(`${httpBase()}/v1/projects`);
  const body = await res.json().catch(() => ({}));
  return Array.isArray(body?.projects) ? body.projects : [];
}

export async function createProject(
  name: string,
  emoji = "",
): Promise<{ ok: boolean; project?: Project; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/projects`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, emoji }),
  });
  return res.json();
}

export async function updateProject(
  id: string,
  fields: Partial<Pick<Project, "name" | "emoji" | "pinned" | "archived">>,
): Promise<{ ok: boolean; project?: Project; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/projects`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id, ...fields }),
  });
  return res.json();
}

/** Remove the group. Its conversations return to the flat list; they are deleted only
 *  when `deleteSessions` is explicitly asked for. */
export async function deleteProject(
  id: string,
  opts: { deleteSessions?: boolean } = {},
): Promise<{ ok: boolean; deleted_sessions?: number; ungrouped?: number; error?: string }> {
  const take = opts.deleteSessions === true ? "true" : "false";
  const res = await fetch(
    `${httpBase()}/v1/projects?id=${encodeURIComponent(id)}&delete_sessions=${take}`,
    { method: "DELETE" },
  );
  return res.json();
}

export async function getProjectDetail(id: string): Promise<ProjectDetail> {
  const res = await fetch(`${httpBase()}/v1/projects/detail?id=${encodeURIComponent(id)}`);
  return res.json();
}

export async function setProjectInstructions(
  id: string,
  text: string,
): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/projects/instructions`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id, text }),
  });
  return res.json();
}

/** File a conversation under a group, or pass null to return it to the flat list.
 *  Never moves files — grouping is about how you file things, not where they live. */
export async function moveSessionToProject(
  sessionId: string,
  projectId: string | null,
): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(
    `${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}/project`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ project_id: projectId }),
    },
  );
  return res.json();
}

export async function updateMemory(
  id: number,
  content: string,
): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/memory/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content }),
  });
  return res.json();
}

export async function deleteMemory(id: number): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/memory/${id}`, { method: "DELETE" });
  return res.json();
}

export async function deleteAllMemory(): Promise<{ ok: boolean; deleted: number }> {
  const res = await fetch(`${httpBase()}/v1/memory`, { method: "DELETE" });
  return res.json();
}

export async function getMemorySettings(): Promise<MemorySettings> {
  const res = await fetch(`${httpBase()}/v1/memory/settings`);
  return res.json();
}

export async function setMemorySettings(
  patch: Partial<MemorySettings>,
): Promise<MemorySettings> {
  const res = await fetch(`${httpBase()}/v1/memory/settings`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  return res.json();
}

// -- model providers (OpenAI, Ollama, …) --------------------------------------
export interface ProviderField {
  key: string;
  label: string;
  secret: boolean;
  required: boolean;
  help: string;
  placeholder: string;
  default?: string; // pre-filled editable value (e.g. an OpenAI-compatible vendor's endpoint)
  // Non-empty → segmented choice, not a text input. tag = tiny badge ("Easiest");
  // desc = one-liner atop the method panel; command = copyable terminal command.
  choices?: { value: string; label: string; tag?: string; desc?: string; command?: string }[];
  show_when?: Record<string, string> | null; // render only while these fields hold these values
}

export interface ProviderInfo {
  name: string;
  title: string;
  needs_key: boolean;
  fields: ProviderField[];
  configured: boolean;
  values: Record<string, string>; // non-secret stored values (e.g. base_url), for prefilling
  suggested_models: string[]; // bare model-name suggestions for the "add model" datalist
  model_refresh?: boolean; // The sidecar can fetch a live catalogue with the saved connection.
  recommended_model: string | null; // pre-filled default for this provider (e.g. qwen3-coder:30b)
  blurb?: string; // one-line note under the title ("Uses X's OpenAI-compatible API…")
  key_set_at?: string | null; // ISO date the key was last (re)saved — absent for env-only config
  last_used_at?: number | null; // epoch secs the provider last served a completion
}

export async function getProviders(): Promise<ProviderInfo[]> {
  const res = await fetch(`${httpBase()}/v1/providers`);
  return res.json();
}

export async function refreshProviderModels(name: string): Promise<{ ok: boolean; models: string[]; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/providers/${encodeURIComponent(name)}/models/refresh`, {
    method: "POST",
  });
  return res.json();
}

export async function setProvider(
  name: string,
  fields: Record<string, string>,
): Promise<{ ok: boolean; error?: string; provider?: string; recommended_model?: string | null }> {
  const res = await fetch(`${httpBase()}/v1/providers`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, fields }),
  });
  return res.json();
}

/** Forget a provider's stored config (Settings ▸ Models "Remove key…"). */
export async function removeProvider(name: string): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/providers/${encodeURIComponent(name)}`, {
    method: "DELETE",
  });
  return res.json();
}

/** Live read-only credential check (does NOT save the key). Triggered by the user's "Test" click. */
export async function verifyProvider(
  name: string,
  fields: Record<string, string>,
): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/providers/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, fields }),
  });
  return res.json();
}

/** Client-side provider guess from an API key's shape (mirrors the server's detect_provider). */
export function detectProvider(apiKey: string): string | null {
  const key = (apiKey || "").trim();
  if (!key) return null;
  if (key.startsWith("sk-ant-")) return "anthropic";
  if (key.startsWith("sk-or-")) return "openrouter";
  if (key.startsWith("AIza")) return "gemini";
  if (key.startsWith("sk-") || key.startsWith("sk_")) return "openai";
  return null;
}

// -- super-agent --------------------------------------------------------------
export interface RecentSender {
  user_id: string;
  user_name: string | null;
  chat_id: string;
  chat_type: string;
  target: string;
  authorized: boolean;
  team_id?: string | null; // workspace (managed relay); null on manual Socket Mode
}

// -- direct-message routing ---------------------------------------------------
export async function getDmRoute(): Promise<string | null> {
  const res = await fetch(`${httpBase()}/v1/messaging/dm-route`);
  return (await res.json()).dm_session ?? null;
}

export async function setDmRoute(sessionId: string): Promise<{ ok: boolean; dm_session: string | null }> {
  const res = await fetch(`${httpBase()}/v1/messaging/dm-route`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ session_id: sessionId }),
  });
  return res.json();
}

// -- automations (scheduled tasks) --------------------------------------------
export interface Automation {
  id: string;
  title: string;
  instructions: string;
  schedule: string;
  schedule_raw?: { kind: string; cron?: string | null; fire_at?: string | null; timezone?: string };
  workspace: string;
  agent: string;
  // Which model answers each run (null = follow the app default) and how much the
  // run may do without asking: "interactive" | "auto" | "plan".
  model?: string | null;
  mode?: string;
  enabled: boolean;
  next_run: number | null;
  last_run: number | null;
  last_status: string | null;
  run_count: number;
  notify_on_completion: boolean;
  // UX-023 sidebar badges: runs started since the user last opened this automation's
  // detail; `unseen_failed` = the newest unseen run errored (danger tint).
  unseen_runs?: number;
  unseen_failed?: boolean;
  seen_runs_at?: number;
  // Standing scoped approvals (§25): target-bound rules this automation may exercise
  // without asking. `entry` is the raw record entry — the revoke handle; `target` is
  // null for legacy name-only entries.
  always_allowed: { entry: string; tool: string; target: string | null }[];
}

export interface AutomationRun {
  run_id: string;
  task_id: string;
  session_id: string;
  started_at: number;
  finished_at: number | null;
  status: string;
  result_text: string | null;
  artifacts: string[];
  error: string | null;
  trigger: string;
}

export async function getAutomations(): Promise<Automation[]> {
  const res = await fetch(`${httpBase()}/v1/automations`);
  const data = await res.json();
  if (!res.ok || !Array.isArray(data?.tasks)) throw new Error("Could not load automations.");
  return data.tasks;
}

/** One listing in the community skill store (bundled index over three GitHub
 * repos; installs download the pinned files on demand). */
export interface SkillStoreEntry {
  example_prompt?: string;
  expected_output?: string;
  requirements?: string;
  install_checked_at?: string;
  name: string;
  description: string;
  repo: string;
  path: string;
  installed: boolean;
  /** How many other collections list the same skill (rows are collapsed by name). */
  also_in?: number;
}
export interface SkillStorePage {
  results: SkillStoreEntry[];
  total: number;
  offset: number;
  category?: string;
}
export interface SkillStoreCategory {
  key: string;
  label: string;
  count: number;
}
export interface SkillStorePreview {
  ok: boolean;
  name?: string;
  repo?: string;
  description?: string;
  allowed_tools?: string[];
  instructions?: string;
  truncated?: boolean;
  flagged?: boolean;
  flag_hit?: string;
  url?: string;
  error?: string;
}

/** One entry point for both ways in: a typed query, or a shelf when the box is empty. */
export async function browseSkillStore(
  opts: { q?: string; category?: string; limit?: number; offset?: number } = {},
): Promise<SkillStorePage> {
  const params = new URLSearchParams();
  if (opts.q) params.set("q", opts.q);
  if (opts.category) params.set("category", opts.category);
  params.set("limit", String(opts.limit ?? 24));
  params.set("offset", String(opts.offset ?? 0));
  const res = await fetch(`${httpBase()}/v1/skills/store?${params.toString()}`);
  if (!res.ok) throw new Error("Could not load skills");
  const page = await res.json();
  return { results: page.results ?? [], total: page.total ?? 0, offset: page.offset ?? 0 };
}
export async function searchSkillStore(q: string): Promise<SkillStoreEntry[]> {
  return (await browseSkillStore({ q })).results;
}
export async function skillStoreCategories(): Promise<SkillStoreCategory[]> {
  const res = await fetch(`${httpBase()}/v1/skills/store/categories`);
  return (await res.json()).categories ?? [];
}
/** Read a listed skill's SKILL.md before installing it. */
export async function previewStoreSkill(
  name: string,
  repo: string,
): Promise<SkillStorePreview> {
  const res = await fetch(
    `${httpBase()}/v1/skills/store/preview?name=${encodeURIComponent(name)}&repo=${encodeURIComponent(repo)}`,
  );
  return res.json();
}
export async function installStoreSkill(
  name: string,
  repo: string,
  force = false,
): Promise<{ ok: boolean; error?: string; flagged?: boolean; url?: string }> {
  const res = await fetch(`${httpBase()}/v1/skills/store/install`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, repo, force }),
  });
  return res.json();
}

/** The account's Mimi model region — where the models answering this app run.
 * "us" (default): DigitalOcean, cheaper credits. "eu": strict GDPR, Scaleway
 * Paris, pricier. Account-level: the gateway reads it per request. */
export interface QualitatiRegion {
  ok: boolean;
  error?: string;
  region?: "eu" | "us";
  configured?: boolean;
  choices?: Record<string, string>;
}
export async function qualitatiRegion(site: QualitatiSite = "global"): Promise<QualitatiRegion> {
  const res = await fetch(`${httpBase()}/v1/qualitati/region?site=${site}`);
  return res.json();
}
export async function qualitatiSetRegion(region: "eu" | "us", site: QualitatiSite = "global"): Promise<QualitatiRegion> {
  const res = await fetch(`${httpBase()}/v1/qualitati/region`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ region, site }),
  });
  return res.json();
}

/** Environmental impact: `you` is the account's OWN month-to-date share — a rough
 * per-token estimate over its ledger (footprint.py) — and the top-level fields are
 * the whole service as Scaleway measures it. Either may be absent. */
export interface QualitatiFootprint {
  ok: boolean;
  error?: string;
  period_start?: string;
  carbon_g?: number;
  water_l?: number;
  region?: string;
  scope?: string;
  measured_by?: string;
  you?: {
    carbon_g: number;
    water_l: number;
    energy_wh: number;
    tokens_in: number;
    tokens_out: number;
    calls: number;
    region: string;
    method: string;
  };
}
/** What MimiWork has spent from the signed-in QualiTaTi account — the server's
 * own ledger, not a local estimate. Shown on the Activity page. */
export interface QualitatiCreditRow {
  id?: number;
  at?: string;
  credits: number;
  free: boolean;
  model?: string;
  route?: string;
  tokens_in: number;
  tokens_out: number;
  team_points: number;
  monthly_points: number;
  lifelong_credits: number;
  estimated?: boolean;
}
export interface QualitatiCredits {
  ok: boolean;
  error?: string;
  entries?: QualitatiCreditRow[];
  spent?: number;
  calls?: number;
  free_calls?: number;
  balance?: {
    available: number;
    team_points: number;
    monthly_points: number;
    lifelong_credits: number;
  };
}
export async function qualitatiCredits(limit = 50, site: QualitatiSite = "global"): Promise<QualitatiCredits> {
  const res = await fetch(`${httpBase()}/v1/qualitati/credits?limit=${limit}&site=${site}`);
  return res.json();
}

export async function qualitatiFootprint(site: QualitatiSite = "global"): Promise<QualitatiFootprint> {
  const res = await fetch(`${httpBase()}/v1/qualitati/footprint?site=${site}`);
  return res.json();
}

/** App-wide busy snapshot — drives the floating Mimi companion. Live flips ride
 * /ws/events as {"type":"activity"} frames; this is the initial state. */
export interface Activity {
  busy: boolean;
  running_sessions: number;
  running_automations: number;
  // Parked items that need the USER (approvals, questions, folder requests, plans).
  pending_input?: number;
  // Name of the work when it has one (an automation title) — the companion's bubble.
  detail?: string | null;
  // Mission-control rows: everything live right now, one entry each.
  items?: ActivityRow[];
}
export interface ActivityRow {
  kind: "session" | "automation" | "approval";
  id: string;
  title: string;
  started_at?: number; // epoch seconds (sessions + automations)
  workspace?: string; // sessions
  agent?: string; // sessions
  session_id?: string; // approvals
  chat?: string; // approvals: the title of the conversation it waits in
}
export async function getActivity(): Promise<Activity> {
  const res = await fetch(`${httpBase()}/v1/activity`);
  return res.json();
}

/** Mission control's stop button: halt a running session's turn from outside its socket. */
export async function interruptSession(sessionId: string, force = false, runningSince?: number): Promise<{ ok: boolean; running?: boolean; error?: string }> {
  const query = new URLSearchParams({ force: String(force) });
  if (runningSince != null) query.set("running_since", String(runningSince));
  const res = await fetch(
    `${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}/interrupt?${query}`,
    { ...jsonPost({}), signal: AbortSignal.timeout(5000) },
  );
  if (!res.ok) throw new Error("The stop request could not be delivered. Try again.");
  return res.json();
}

/** Duplicate a conversation as a new thread (transcript + scope copied, fresh id). */
export async function forkSession(
  sessionId: string,
): Promise<{ ok: boolean; id?: string; workspace?: string; agent?: string; error?: string }> {
  const res = await fetch(
    `${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}/fork`,
    jsonPost({}),
  );
  return res.json();
}

// Fired after any automation mutation the sidebar should reflect immediately
// (mark-seen, create, delete) — its poll covers the rest.
export const AUTOMATIONS_CHANGED = "coworker:automations-changed";
export function announceAutomationsChanged() {
  window.dispatchEvent(new CustomEvent(AUTOMATIONS_CHANGED));
}

/** App-wide event stream (/ws/events): session-independent server pushes — today
 * automation_run_started (the UX-026 toast). Quietly reconnects while the app is
 * open; the returned cleanup stops it for good. */
export function connectEvents(
  onEvent: (msg: { type: string; data?: Record<string, unknown> }) => void
): () => void {
  let ws: WebSocket | null = null;
  let timer: number | null = null;
  let closed = false;
  const open = () => {
    if (closed) return;
    ws = openWebSocket(`${wsBase()}/ws/events`);
    ws.onmessage = (e) => {
      try {
        onEvent(JSON.parse(e.data));
      } catch {
        /* malformed frame — ignore */
      }
    };
    ws.onclose = () => {
      if (!closed) timer = window.setTimeout(open, 5000);
    };
  };
  open();
  return () => {
    closed = true;
    if (timer !== null) window.clearTimeout(timer);
    ws?.close();
  };
}

/** A shareable automation design: no workspace paths, ids, or history. Grants
 * travel as REQUESTS — the import form re-renders them and submit is the consent. */
export interface Blueprint {
  mimiwork_blueprint: number;
  title: string;
  instructions: string;
  schedule?: { kind?: string; cron?: string | null; fire_at?: string | null; timezone?: string };
  notify_on_completion?: boolean;
  permissions?: { tool: string; target: string; access: "read" | "write" }[];
}
/** Starter blueprints bundled with the app — imported exactly like a shared file. */
export async function listBuiltinBlueprints(): Promise<{ name: string; blueprint: Blueprint }[]> {
  const res = await fetch(`${httpBase()}/v1/blueprints/builtin`);
  return res.json();
}

export async function exportBlueprint(
  id: string,
): Promise<{ ok: boolean; path?: string; blueprint?: Blueprint; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/automations/${encodeURIComponent(id)}/blueprint`, {
    method: "POST",
  });
  return res.json();
}

/** Advance the automation's seen mark — clears its unseen-runs badge (UX-023). */
export async function markAutomationSeen(id: string): Promise<{ ok: boolean }> {
  const res = await fetch(`${httpBase()}/v1/automations/${id}/seen`, { method: "POST" });
  return res.json();
}

export async function createAutomation(payload: {
  title: string;
  instructions: string;
  cron?: string;
  fire_at?: string;
  timezone?: string;
  // §25 standing grants (the creating surface rendered them; submit IS the consent).
  // Only target-bound write entries survive server-side validation.
  permissions?: { tool: string; target: string; access: "read" | "write" }[];
  // Bind the automation to a real folder instead of a fresh scratch dir.
  workspace?: string;
  // Pin a model ("" = the app default), and the permission level every run gets.
  model?: string;
  mode?: string;
  // Reference files, written into <workspace>/attachments before the first run.
  files?: { name: string; data_b64: string }[];
}): Promise<{ ok: boolean; error?: string; task?: Automation }> {
  const res = await fetch(`${httpBase()}/v1/automations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return res.json();
}

export async function getAutomation(id: string): Promise<{ task: Automation; runs: AutomationRun[] }> {
  const res = await fetch(`${httpBase()}/v1/automations/${encodeURIComponent(id)}`);
  if (!res.ok && res.status !== 404) throw new Error("Could not load this automation.");
  return res.json();
}

export async function updateAutomation(id: string, changes: Record<string, any>) {
  const res = await fetch(`${httpBase()}/v1/automations/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(changes),
  });
  return res.json();
}

/** Feedback on one node of the flow diagram: Mimi rewrites the instructions to honour
 *  it, and the diagram redraws from the new text. */
export async function reviseAutomation(
  id: string,
  node: string,
  comment: string,
): Promise<{ ok: boolean; error?: string; task?: Automation }> {
  const res = await fetch(`${httpBase()}/v1/automations/${encodeURIComponent(id)}/revise`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ node, comment }),
  });
  return res.json();
}

export async function deleteAutomation(id: string) {
  const res = await fetch(`${httpBase()}/v1/automations/${encodeURIComponent(id)}`, { method: "DELETE" });
  return res.json();
}

export interface PreparedRun {
  ok: boolean;
  error?: string;
  run_id: string;
  session_id: string;
  workspace: string;
  agent: string;
  prompt: string;
}

/** Prepare a live manual run: returns the session to open + the opening prompt to send. */
export async function runAutomation(id: string): Promise<PreparedRun> {
  const res = await fetch(`${httpBase()}/v1/automations/${encodeURIComponent(id)}/run`, { method: "POST" });
  return res.json();
}

export async function allowUser(
  name: string,
  userId: string,
  teamId?: string | null,
  displayName?: string,
) {
  const res = await fetch(`${httpBase()}/v1/connectors/${encodeURIComponent(name)}/allow`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      user_id: userId,
      ...(teamId ? { team_id: teamId } : {}),
      // Directory picks carry the display name so the chip is readable at once.
      ...(displayName ? { name: displayName } : {}),
    }),
  });
  return res.json();
}

// One workspace member from the roster (people picker; users:read, cached locally).
export interface SlackMember {
  id: string;
  name: string;
  handle: string;
  guest: boolean;
}

// One channel from the workspace roster. Private channels appear only where the
// bot is a member (Slack API constraint); is_member=false → "invite @MimiWork" hint.
export interface SlackChannelEntry {
  id: string;
  name: string;
  is_private: boolean;
  is_member: boolean;
}

/** Workspace member roster for the people picker (teamId "default" = manual Socket Mode). */
export async function getSlackDirectory(
  teamId: string,
  q = "",
): Promise<{ ok: boolean; error?: string; members?: SlackMember[] }> {
  const res = await fetch(
    `${httpBase()}/v1/connectors/slack/workspaces/${encodeURIComponent(teamId)}/directory?q=${encodeURIComponent(q)}`,
  );
  return res.json();
}

/** Channel roster for the channel typeahead (name → id resolution). */
export async function getSlackChannels(
  teamId: string,
  q = "",
): Promise<{ ok: boolean; error?: string; channels?: SlackChannelEntry[] }> {
  const res = await fetch(
    `${httpBase()}/v1/connectors/slack/workspaces/${encodeURIComponent(teamId)}/channels?q=${encodeURIComponent(q)}`,
  );
  return res.json();
}

/** Resolve a parked unauthorized message (§19): dismiss / allow / allow_deliver. */
export async function resolveUnauthorized(
  name: string,
  itemId: string,
  action: "dismiss" | "allow" | "allow_deliver",
): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(
    `${httpBase()}/v1/connectors/${encodeURIComponent(name)}/unauthorized/${encodeURIComponent(itemId)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action }),
    },
  );
  return res.json();
}

export async function disallowUser(name: string, userId: string, teamId?: string | null) {
  const res = await fetch(`${httpBase()}/v1/connectors/${encodeURIComponent(name)}/disallow`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(teamId ? { user_id: userId, team_id: teamId } : { user_id: userId }),
  });
  return res.json();
}

export async function addSlackApprovalOwner(
  userId: string,
  displayName?: string,
): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/connectors/slack/approval-owners/add`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      user_id: userId,
      ...(displayName ? { name: displayName } : {}),
    }),
  });
  return res.json();
}

export async function removeSlackApprovalOwner(
  userId: string,
): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/connectors/slack/approval-owners/remove`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user_id: userId }),
  });
  return res.json();
}

/** Stop relaying one managed Slack workspace (the app stays installed in Slack). */
export async function disconnectSlackWorkspace(teamId: string): Promise<{ ok: boolean; error?: string; remaining_workspaces?: number }> {
  const res = await fetch(
    `${httpBase()}/v1/connectors/slack/workspaces/${encodeURIComponent(teamId)}/disconnect`,
    { method: "POST" },
  );
  return res.json();
}

/** Drop ONE Gmail mailbox; the default pointer moves to the next account. */
export async function disconnectGmailAccount(email: string): Promise<{ ok: boolean; error?: string; remaining_accounts?: number }> {
  const res = await fetch(
    `${httpBase()}/v1/connectors/gmail/accounts/${encodeURIComponent(email)}/disconnect`,
    { method: "POST" },
  );
  return res.json();
}

export async function setGmailDefaultAccount(email: string): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(
    `${httpBase()}/v1/connectors/gmail/accounts/${encodeURIComponent(email)}/default`,
    { method: "POST" },
  );
  return res.json();
}

/** Drop ONE Google Calendar account; the default pointer moves to the next one. */
export async function disconnectGcalAccount(email: string): Promise<{ ok: boolean; error?: string; remaining_accounts?: number }> {
  const res = await fetch(
    `${httpBase()}/v1/connectors/google_calendar/accounts/${encodeURIComponent(email)}/disconnect`,
    { method: "POST" },
  );
  return res.json();
}

export async function setGcalDefaultAccount(email: string): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(
    `${httpBase()}/v1/connectors/google_calendar/accounts/${encodeURIComponent(email)}/default`,
    { method: "POST" },
  );
  return res.json();
}

/** Drop ONE account of a generic multi-account connector (notion, attio,
 * posthog, …); the default pointer moves to the next account. */
export async function disconnectAccount(connector: string, accountId: string): Promise<{ ok: boolean; error?: string; remaining_accounts?: number }> {
  const res = await fetch(
    `${httpBase()}/v1/connectors/${encodeURIComponent(connector)}/accounts/${encodeURIComponent(accountId)}/disconnect`,
    { method: "POST" },
  );
  return res.json();
}

export async function setDefaultAccount(connector: string, accountId: string): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(
    `${httpBase()}/v1/connectors/${encodeURIComponent(connector)}/accounts/${encodeURIComponent(accountId)}/default`,
    { method: "POST" },
  );
  return res.json();
}

/** Replace the "Never show agents" lists (senders and/or labels; omit to keep). */
export async function setGmailFilters(filters: { senders?: string[]; labels?: string[] }): Promise<{ ok: boolean; filters?: GmailFilters; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/connectors/gmail/filters`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(filters),
  });
  return res.json();
}

// GitHub relay health, the Slack three-layer shape: shared relay socket /
// cloud sign-in / per-installation token health (+ missed-event counts).
export interface GithubStatus {
  ok: boolean;
  mode: string;
  relay: { state: string; reconnects: number; last_event_at: number | null; last_error: string };
  signed_in: boolean;
  installs: Record<string, { token_ok: boolean }>;
  missed: Record<string, number>;
}

export async function getGithubStatus(): Promise<GithubStatus> {
  const res = await fetch(`${httpBase()}/v1/connectors/github/status`);
  return res.json();
}

/** Stop relaying ONE GitHub App installation to this computer. */
export async function disconnectGithubInstallation(installationId: string): Promise<{ ok: boolean; error?: string; remaining_installs?: number }> {
  const res = await fetch(
    `${httpBase()}/v1/connectors/github/installations/${encodeURIComponent(installationId)}/disconnect`,
    { method: "POST" },
  );
  return res.json();
}

/** Drop ONE HubSpot portal; the default pointer moves to the next portal. */
export async function disconnectHubSpotPortal(hubId: string): Promise<{ ok: boolean; error?: string; remaining_portals?: number }> {
  const res = await fetch(
    `${httpBase()}/v1/connectors/hubspot/portals/${encodeURIComponent(hubId)}/disconnect`,
    { method: "POST" },
  );
  return res.json();
}

export async function setHubSpotDefaultPortal(hubId: string): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(
    `${httpBase()}/v1/connectors/hubspot/portals/${encodeURIComponent(hubId)}/default`,
    { method: "POST" },
  );
  return res.json();
}

/** Replace the hidden-fields denylist (properties stripped from agent reads). */
export async function setHubSpotHiddenFields(fields: string[]): Promise<{ ok: boolean; hidden_fields?: string[]; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/connectors/hubspot/hidden-fields`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ hidden_fields: fields }),
  });
  return res.json();
}

/** Slack health, three honest layers: relay socket / cloud sign-in / per-team tokens. */
export interface SlackStatus {
  mode: string; // "relay" | "" (manual/off)
  relay: {
    state: "live" | "reconnecting" | "offline";
    reconnects: number;
    last_event_at: number | null;
    last_error: string;
  };
  signed_in: boolean;
  teams: Record<string, { token_ok: boolean }>;
}

export async function getSlackStatus(): Promise<SlackStatus> {
  const res = await fetch(`${httpBase()}/v1/connectors/slack/status`);
  return res.json();
}

export type Handlers = {
  onEvent: (event: WsEvent) => void;
  onOpen?: () => void;
  onClose?: () => void;
};

export class Session {
  private ws!: WebSocket;
  private timer?: ReturnType<typeof setInterval>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private lastReceived = Date.now();
  private runningSince?: number;
  // Payloads sent before the socket finished opening, replayed on `onopen`. Belt-and-suspenders
  // against the first message being dropped if the user sends in the connect window.
  private outbox: object[] = [];

  constructor(private sessionId: string, private workspace: string, private agent: string, private handlers: Handlers) {
    this.connect();
  }

  private connect() {
    if (this.closed) return;
    const q = `?workspace=${encodeURIComponent(this.workspace)}&agent=${encodeURIComponent(this.agent)}`;
    this.ws = openWebSocket(`${wsBase()}/ws/session/${this.sessionId}${q}`);
    this.ws.onmessage = (e) => {
      this.lastReceived = Date.now();
      const event = JSON.parse(e.data) as WsEvent;
      if (typeof event.data?.running_since === "number") this.runningSince = event.data.running_since;
      if (event.type === "turn_start") this.runningSince = event.data?.running_since;
      this.handlers.onEvent(event);
    };
    this.ws.onopen = () => {
      this.lastReceived = Date.now();
      this.flush();
      this.handlers.onOpen?.();
      this.timer = setInterval(() => {
        if (Date.now() - this.lastReceived > 20_000) {
          this.reconnect();
          return;
        }
        this.send({ type: "ping" });
      }, 5000);
    };
    this.ws.onclose = () => this.reconnect();
  }

  private reconnect() {
    clearInterval(this.timer);
    // Do not wait for a dead connection's closing handshake or accept its late
    // frames after a replacement socket has already reported the current state.
    this.ws.onmessage = null;
    this.ws.onopen = null;
    this.ws.onclose = null;
    this.ws.close();
    this.handlers.onClose?.();
    if (!this.closed) this.reconnectTimer = setTimeout(() => this.connect(), 1500);
  }

  private flush() {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    const pending = this.outbox;
    this.outbox = [];
    for (const p of pending) this.ws.send(JSON.stringify(p));
  }

  private send(payload: object) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(payload));
    // Still connecting: queue and flush on open rather than silently dropping.
    else if (this.ws.readyState === WebSocket.CONNECTING) this.outbox.push(payload);
  }

  /** `model` = the composer's CURRENT selection, carried on every message so the turn uses
   * exactly what the user sees — immune to set_model races across reconnects (a new cowork
   * session always reconnects once to adopt its scratch dir, which could drop a queued
   * set_model and leave the engine on a stale/resumed model; found 2026-07-04). */
  userMessage(text: string, attachments?: unknown[], model?: string, skill?: string, autoCredits = false, offer?: AllowanceRequest, steerOnly = false, page: PageRequest = {}) {
    this.send({
      type: "user_message",
      text,
      ...(model ? { model } : {}),
      ...(/^qualitati(_cn)?:mimi-(auto|puppy|hound|wolf|werewolf)$/.test(model ?? "") ? { task_usage: true } : {}),
      ...(autoCredits && model?.endsWith(":mimi-auto") ? { auto_credits: true } : {}),
      ...(autoCredits && !steerOnly && !offer?.day && !offer?.week && /^qualitati(_cn)?:mimi-(wolf|werewolf)$/.test(model ?? "")
        ? { manual_credits: true } : {}),
      ...(offer?.sharedEmpty ? { shared_empty: true } : {}),
      ...(offer?.day ? { daily_day: offer.day, daily_models: offer.models } : {}),
      ...(offer?.week ? { weekly_week: offer.week, weekly_models: offer.models } : {}),
      ...(steerOnly ? { steer_only: true } : {}),
      ...(attachments?.length ? { attachments } : {}),
      // Force-run (SKILLS-SPEC §4.1): the composer's /skill pick rides as its own field;
      // the server validates it against the session's effective menu and frames the turn.
      ...(skill ? { skill } : {}),
      ...(page.display ? { display: page.display } : {}),
      ...(page.runSystem ? { run_system: page.runSystem } : {}),
    });
  }

  approve(decision: string, approvalId?: string) {
    this.send({ type: "approval", decision, approval_id: approvalId });
  }

  // Reply to a `request_directory` prompt: grant a folder (with access level) or decline.
  respondDirectory(granted: boolean, path?: string, writable?: boolean) {
    this.send({ type: "directory_response", granted, ...(path ? { path } : {}), writable: !!writable });
  }

  // Reply to a `propose_plan` prompt: approve (choosing the execution mode) or reject with feedback.
  respondPlan(approved: boolean, mode?: string, feedback?: string) {
    this.send({
      type: "plan_response",
      approved,
      ...(mode ? { mode } : {}),
      ...(feedback ? { feedback } : {}),
    });
  }

  // Answer a live `ask_user` prompt (attended sessions; unattended ones answer via the Inbox).
  respondQuestion(answer: string) {
    this.send({ type: "question_response", answer });
  }

  async interrupt(force = false) {
    // Force stop also works when this socket is stuck or reconnecting. A turn's
    // server timestamp prevents a delayed stop from hitting a newer task.
    if (force || this.ws.readyState !== WebSocket.OPEN) {
      const result = await interruptSession(this.sessionId, force, this.runningSince);
      if (!result.ok && result.running !== false) throw new Error(result.error || "Could not stop the task.");
      if (result.running === false) this.handlers.onEvent({ type: "session_status", data: { running: false, phase: "idle" } });
      return;
    }
    this.send({ type: "interrupt", force, running_since: this.runningSince });
  }

  // Re-run a turn that ended in a provider error — no new user message; the server
  // guards on the history tail so a stray frame is a no-op.
  retry(model?: string, offer?: AllowanceRequest, manualCredits = false) {
    this.send({
      type: "retry", model,
      ...(manualCredits ? { manual_credits: true } : {}),
      ...(offer?.day ? { daily_day: offer.day } : {}),
      ...(offer?.week ? { weekly_week: offer.week } : {}),
    });
  }

  setMode(mode: string) {
    this.send({ type: "set_mode", mode });
  }

  setModel(model: string) {
    this.send({ type: "set_model", model });
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    clearTimeout(this.reconnectTimer);
    // Detach before closing: this socket's async `close` event may land AFTER the
    // successor session's `open` (observed when switching into an automation-run
    // session), and a torn-down socket must not clobber the new one's connected state.
    this.ws.onopen = null;
    this.ws.onmessage = null;
    this.ws.onclose = null;
    this.ws.close();
  }
}

// ── QualiTaTi account (credit-metered gateway) ─────────────────────────────

/** The two QualiTaTi sites are isolated deployments (separate accounts, credits and
 * model lineups — China runs DeepSeek/Qwen domestically). A sign-in belongs to one. */
export type QualitatiSite = "global" | "cn";
export const QUALITATI_SITE_URL: Record<QualitatiSite, string> = {
  global: "https://qualitati.com",
  cn: "https://qualitati.cn",
};
export const QUALITATI_SITE_TITLE: Record<QualitatiSite, string> = { global: "QualiTaTi", cn: "质见中国" };
/** Each site is its own model provider, so a model id says which site a call spends on. */
export const QUALITATI_SITE_PROVIDER: Record<QualitatiSite, string> = { global: "qualitati", cn: "qualitati_cn" };
export function siteOfModel(model: string | null | undefined): QualitatiSite | null {
  const provider = String(model || "").split(":")[0];
  return provider === "qualitati" ? "global" : provider === "qualitati_cn" ? "cn" : null;
}

export type AllowanceRequest = { sharedEmpty?: boolean; day?: string; week?: string; models?: string[] };
export type WeeklyAllowance = {
  week: string; remaining: number; resets_at: string;
  limit?: number; // The first Werewolf-only catalogue omitted the limit (one task).
  max_calls: number; max_minutes: number; budget_usd: number;
};

export type DailyAllowance = Omit<WeeklyAllowance, "week"> & { day: string; limit: number };

export type QualitatiStatus = {
  ok: boolean;
  signed_in: boolean;
  site?: QualitatiSite;
  mfa_required?: boolean;
  provider_configured?: boolean;
  username?: string;
  error?: string;
  profile?: { username?: string; email?: string; credits?: number; plan?: string };
  // Puppy and Hound share daily requests. Higher tiers have separate task counts.
  free_tier?: {
    model?: string; cap: number; remaining: number; resets_at: string;
    wolf_daily?: DailyAllowance;
    werewolf_daily?: DailyAllowance;
    wolf_weekly?: WeeklyAllowance;
    werewolf_weekly?: WeeklyAllowance;
  } | null;
};

/** Signed in, signed out or reconnected: everything that shows or needs the account looks again. */
export const ACCOUNT_CHANGED = "coworker:account-changed";
export async function qualitatiStatus(site: QualitatiSite = "global"): Promise<QualitatiStatus> {
  const res = await fetch(`${httpBase()}/v1/qualitati/status?site=${site}`);
  return res.json();
}

export async function qualitatiLogin(
  username: string,
  password: string,
  site: QualitatiSite = "global",
): Promise<QualitatiStatus> {
  const res = await fetch(`${httpBase()}/v1/qualitati/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password, site }),
  });
  return res.json();
}

export type QualitatiRegisterResult = {
  ok: boolean;
  username?: string;
  email_sent?: boolean;
  message?: string;
  error?: string;
};

/** Create a QualiTaTi account from inside the app. The password goes loopback → sidecar →
 * QualiTaTi's /api/register and is never stored; QualiTaTi then emails a verification link. */
export async function qualitatiRegister(body: {
  username: string;
  email: string;
  password: string;
  referrer_code?: string;
  site?: QualitatiSite;
}): Promise<QualitatiRegisterResult> {
  const res = await fetch(`${httpBase()}/v1/qualitati/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

export async function qualitatiVerifyMfa(code: string, site: QualitatiSite = "global"): Promise<QualitatiStatus> {
  const res = await fetch(`${httpBase()}/v1/qualitati/verify-mfa`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, site }),
  });
  return res.json();
}

export type QualitatiSocialProvider = "google" | "microsoft";

/** Google/Microsoft sign-in this site can finish inside the app (empty on 质见中国). */
export async function qualitatiSocialProviders(site: QualitatiSite = "global"): Promise<QualitatiSocialProvider[]> {
  const res = await fetch(`${httpBase()}/v1/qualitati/social?site=${site}`);
  return (await res.json()).providers ?? [];
}

/** Starts the browser sign-in; open the returned url, then poll until it lands. */
export async function qualitatiSocialStart(
  provider: QualitatiSocialProvider,
  site: QualitatiSite = "global",
): Promise<{ ok: boolean; url?: string; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/qualitati/social/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider, site }),
  });
  return res.json();
}

export async function qualitatiSocialPoll(): Promise<QualitatiStatus & { pending: boolean }> {
  const res = await fetch(`${httpBase()}/v1/qualitati/social/poll`);
  return res.json();
}

/** Signed in but the Mimi models aren't offered — mint the gateway key again. */
export async function qualitatiReconnect(site: QualitatiSite = "global"): Promise<{
  ok: boolean;
  provider_configured?: boolean;
  error?: string;
  status?: QualitatiStatus;
}> {
  const res = await fetch(`${httpBase()}/v1/qualitati/reconnect?site=${site}`, { method: "POST" });
  return res.json();
}

export async function qualitatiLogout(site: QualitatiSite = "global"): Promise<QualitatiStatus> {
  const res = await fetch(`${httpBase()}/v1/qualitati/logout?site=${site}`, { method: "POST" });
  return res.json();
}

// ── Memory graph (Obsidian-style: [[links]], #tags, workspace hubs) ─────────

export interface MemoryGraphData {
  nodes: {
    id: string;
    kind: "memory" | "tag" | "workspace" | "project";
    label: string;
    scope?: string;
    memory_id?: number;
    degree: number;
  }[];
  edges: { source: string; target: string; kind: string }[];
}

export async function getMemoryGraph(): Promise<MemoryGraphData> {
  const res = await fetch(`${httpBase()}/v1/memory/graph`);
  return res.json();
}

/** The markdown mirror of memory (~/MimiWork/Memory): its folder and MEMORY.md. */
export async function getMemoryVault(): Promise<{ path: string; index: string }> {
  const res = await fetch(`${httpBase()}/v1/memory/vault`);
  return res.json();
}

export async function revealMemoryVault(): Promise<{ ok: boolean; path?: string; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/memory/vault/reveal`, { method: "POST" });
  return res.json();
}

// -- transfer pack: the vocabulary shared with Claude Code / Cowork / Codex -----------

export interface SavedCommand {
  name: string;
  description: string;
  scope: "project" | "global";
  path: string;
}

/** Markdown `/commands` from `.coworker/commands` and the state dir. */
export async function listCommands(workspace?: string): Promise<SavedCommand[]> {
  const qs = workspace ? `?workspace=${encodeURIComponent(workspace)}` : "";
  const res = await fetch(`${httpBase()}/v1/commands${qs}`);
  return (await res.json()).commands ?? [];
}

/** Substitute `$ARGUMENTS` server-side: a saved command always expands the same way. */
export async function expandCommand(
  name: string,
  args: string,
  workspace?: string,
): Promise<{ ok: boolean; text?: string; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/commands/expand`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, arguments: args, workspace: workspace || "" }),
  });
  return await res.json();
}

/** Cowork's "Global instructions" — one AGENTS.md that applies to every session. */
export async function getGlobalInstructions(): Promise<{ instructions: string; path: string }> {
  const res = await fetch(`${httpBase()}/v1/instructions`);
  return await res.json();
}

export async function setGlobalInstructions(
  instructions: string,
): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/instructions`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ instructions }),
  });
  return await res.json();
}

export interface FileHit {
  path: string;
  full_path: string;
  root: string;
  root_label: string;
  size?: number;
  modified_at?: number;
}

/** Paths inside the session's granted folders, for "@" mentions. */
export async function searchFiles(
  query: string,
  opts: { workspace?: string; sessionId?: string; limit?: number } = {},
): Promise<FileHit[]> {
  const qs = new URLSearchParams({ q: query });
  if (opts.workspace) qs.set("workspace", opts.workspace);
  if (opts.sessionId) qs.set("session_id", opts.sessionId);
  if (opts.limit) qs.set("limit", String(opts.limit));
  const res = await fetch(`${httpBase()}/v1/files/search?${qs.toString()}`);
  return (await res.json()).files ?? [];
}

/** Save a dropped file into the conversation's own folder; resolves to the name it was
 *  saved under, or null. For files a message cannot carry (too big, or a type that is
 *  not sent inline). */
export async function saveDroppedFile(sessionId: string, file: File): Promise<string | null> {
  try {
    const res = await fetch(
      `${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}/files?name=${encodeURIComponent(file.name)}`,
      { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file },
    );
    return res.ok ? ((await res.json()).name ?? null) : null;
  } catch {
    return null;
  }
}

export interface ImportableSkill {
  name: string;
  description: string;
  source: string; // "Claude Code" · "plugin: <name>" · "this folder"
  path: string;
  installed: boolean;
}

/** Skills this machine already has for Claude Code / Cowork (including plugin bundles). */
export async function importableSkills(workspace?: string): Promise<ImportableSkill[]> {
  const qs = workspace ? `?workspace=${encodeURIComponent(workspace)}` : "";
  const res = await fetch(`${httpBase()}/v1/skills/importable${qs}`);
  return (await res.json()).skills ?? [];
}

export async function importSkill(
  path: string,
  scope: "global" | "project" = "global",
  workspace?: string,
): Promise<{ ok: boolean; name?: string; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/skills/import`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path, scope, workspace: workspace || "" }),
  });
  return await res.json();
}

/** "/compact" — condense the conversation now (same policy as auto-compaction). */
export async function compactSession(
  sessionId: string,
): Promise<{ ok: boolean; compacted?: boolean; notice?: string; error?: string }> {
  const res = await fetch(
    `${httpBase()}/v1/sessions/${encodeURIComponent(sessionId)}/compact`,
    { method: "POST" },
  );
  return await res.json();
}

// -- apps (Mimi-written HTML tools; spec 2026-09-03) ---------------------------
export interface MimiApp {
  id: string;
  title: string;
  icon: string;
  description: string;
  model?: string | null;
  builder_session: string;
  asks: number;
  // What the app says when opened and up to six chips to try (Coze-style opening line).
  intro?: string;
  suggestions?: string[];
  // An update kept the previous index.html beside it — "Undo last change" is possible.
  has_previous?: boolean;
  created_at: number;
  updated_at: number;
}

export interface AppStarter {
  name: string;
  title: string;
  icon: string;
  category: string;
  description: string;
  intro?: string;
  suggestions?: string[];
  html: string;
}

export const APPS_CHANGED = "coworker:apps-changed";
export function announceAppsChanged() {
  window.dispatchEvent(new CustomEvent(APPS_CHANGED));
}

export async function getApps(): Promise<MimiApp[]> {
  const res = await fetch(`${httpBase()}/v1/apps`);
  const data = await res.json();
  if (!res.ok || !Array.isArray(data?.apps)) throw new Error("Could not load apps.");
  return data.apps;
}

export async function getApp(id: string): Promise<{ ok: boolean; app?: MimiApp; html?: string }> {
  const res = await fetch(`${httpBase()}/v1/apps/${encodeURIComponent(id)}`);
  if (!res.ok && res.status !== 404) throw new Error("Could not open this app.");
  return res.json();
}

export async function listAppStarters(): Promise<AppStarter[]> {
  const res = await fetch(`${httpBase()}/v1/apps/builtin`);
  const data = await res.json();
  if (!res.ok || !Array.isArray(data)) throw new Error("Could not load templates.");
  return data;
}

export async function importApp(payload: {
  title: string;
  model?: string | null;
  icon?: string;
  description?: string;
  intro?: string;
  suggestions?: string[];
  html: string;
}): Promise<{ ok: boolean; error?: string; app?: MimiApp }> {
  const res = await fetch(`${httpBase()}/v1/apps`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return res.json();
}

export async function updateApp(id: string, changes: Record<string, unknown>) {
  const res = await fetch(`${httpBase()}/v1/apps/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(changes),
  });
  return res.json() as Promise<{ ok: boolean; error?: string; app?: MimiApp }>;
}

export async function deleteApp(id: string) {
  const res = await fetch(`${httpBase()}/v1/apps/${encodeURIComponent(id)}`, { method: "DELETE" });
  return res.json();
}

/** The bridge's model call — what `Mimi.ask` inside an app turns into. */
export async function askApp(
  id: string,
  prompt: string,
  system = "",
): Promise<{ ok: boolean; text?: string; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/apps/${encodeURIComponent(id)}/ask`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt, system }),
  });
  return res.json();
}

export async function getAppState(id: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${httpBase()}/v1/apps/${encodeURIComponent(id)}/state`);
  return (await res.json()).state ?? {};
}

export async function setAppState(id: string, state: Record<string, unknown>) {
  const res = await fetch(`${httpBase()}/v1/apps/${encodeURIComponent(id)}/state`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ state }),
  });
  return res.json() as Promise<{ ok: boolean; error?: string }>;
}

/** Undo the last change — and, called again, undo the undo (the two files swap). */
export async function revertApp(id: string): Promise<{ ok: boolean; app?: MimiApp; html?: string; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/apps/${encodeURIComponent(id)}/revert`, { method: "POST" });
  return res.json();
}

/** The bridge's `Mimi.saveFile` — the frame cannot download, so the sidecar writes the
 *  file into ~/Downloads and answers with its path. */
export async function saveAppFile(id: string, name: string, text: string): Promise<{ ok: boolean; path?: string; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/apps/${encodeURIComponent(id)}/file`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, text }),
  });
  return res.json();
}

export async function exportApp(id: string): Promise<{ ok: boolean; path?: string; error?: string }> {
  const res = await fetch(`${httpBase()}/v1/apps/${encodeURIComponent(id)}/export`, { method: "POST" });
  return res.json();
}

// -- agent systems (the Agents section; backend coworker/agent_systems) ---------
// Called "agent systems" here because "agent" already means a persona in this codebase.
export type AgentNodeKind = "agent" | "coding" | "router" | "orchestrator" | "review";
/** Mimi agents use low, medium and high. Coding agents list their own levels per model. */
export type AgentEffort = string;

export interface AgentNode {
  id: string;
  kind: AgentNodeKind;
  name: string;
  instructions: string;
  /** "" = the model the chat that runs the system uses. */
  model: string;
  effort: AgentEffort;
  /** Tool catalog ids (see AGENT_TOOLS). */
  tools: string[];
  /** Coding nodes: which coding agent does the work. */
  agent: string;
  /** Coding nodes: the project folder it works in. */
  folder: string;
  position: { x: number; y: number };
}

export interface AgentEdge {
  from: string;
  to: string;
  /** "flow" = what runs next; "assign" = a lead agent hands work to a worker. */
  kind: "flow" | "assign";
  label: string;
  /** Set on a connection that loops back: how many times it may repeat (1-5). */
  max_rounds: number | null;
}

export interface AgentSystem {
  mimiwork_agent_system?: number;
  id: string;
  title: string;
  description: string;
  pattern: string;
  card?: { name: string; description: string; skills: { id: string; name: string }[] };
  nodes: AgentNode[];
  edges: AgentEdge[];
  entry: string;
  builder_session: string;
  created_at: number;
  updated_at: number;
}

/** Why a design cannot run yet. `node` is "" when the problem is the whole graph. */
export interface AgentSystemProblem {
  node: string;
  message: string;
}

export interface AgentSystemReply {
  ok: boolean;
  error?: string;
  system?: AgentSystem;
  problems?: AgentSystemProblem[];
  mermaid?: string;
}

export interface AgentSystemPattern {
  pattern: string;
  group: string;
  title: string;
  summary: string;
  when: string;
  /** Ready to POST as a new system. */
  system: Pick<AgentSystem, "title" | "description" | "pattern" | "nodes" | "edges" | "entry">;
}

export type AgentNodeState = "queued" | "working" | "done" | "failed" | "stopped" | "waiting_for_person" | "skipped";

export interface AgentSystemRun {
  run_id: string;
  system_id: string;
  status: string;
  node_states: Record<string, AgentNodeState>;
  node_names?: Record<string, string>;
  input?: string;
  result?: string;
  notes?: string[];
  outputs?: Record<string, string>;
  started_at?: number;
  /** The chat it ran in, while that chat still exists. */
  session_id?: string;
  [key: string]: unknown;
}

/** The tool catalog ids an agent node can carry, with the names coworker/catalog.py gives them. */
export const AGENT_TOOLS: { id: string; label: string }[] = [
  { id: "files", label: "Files" },
  { id: "search", label: "Search" },
  { id: "documents", label: "Word documents" },
  { id: "spreadsheets", label: "Excel workbooks" },
  { id: "slides", label: "PowerPoint decks" },
  { id: "pdf", label: "PDF documents" },
  { id: "images", label: "Images" },
  { id: "data_inspect", label: "Dataset inspection" },
  { id: "python_analysis", label: "Python analysis" },
  { id: "r_analysis", label: "R analysis" },
  { id: "knowledge_base", label: "Research-methods knowledge base" },
  { id: "qualitati", label: "QualiTaTi projects" },
  { id: "todo", label: "Task list" },
  { id: "code_files", label: "Code files" },
  { id: "git", label: "Git" },
  { id: "shell", label: "Shell" },
];

export const AGENT_SYSTEMS_CHANGED = "coworker:agent-systems-changed";
export function announceAgentSystemsChanged() {
  window.dispatchEvent(new CustomEvent(AGENT_SYSTEMS_CHANGED));
}

const agentSystemUrl = (id: string) => `${httpBase()}/v1/agent-systems/${encodeURIComponent(id)}`;

export async function getAgentSystems(): Promise<AgentSystem[]> {
  const res = await fetch(`${httpBase()}/v1/agent-systems`);
  const data = await res.json();
  if (!res.ok || !Array.isArray(data?.systems)) throw new Error("Could not load teams.");
  return data.systems;
}

export async function getAgentSystemPatterns(): Promise<AgentSystemPattern[]> {
  const res = await fetch(`${httpBase()}/v1/agent-systems/patterns`);
  const data = await res.json();
  if (!res.ok || !Array.isArray(data)) throw new Error("Could not load patterns.");
  return data;
}

export async function createAgentSystem(system: Partial<AgentSystem>): Promise<AgentSystemReply> {
  const res = await fetch(`${httpBase()}/v1/agent-systems`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(system),
  });
  return res.json();
}

export async function getAgentSystem(id: string): Promise<AgentSystemReply> {
  return (await fetch(agentSystemUrl(id))).json();
}

export async function updateAgentSystem(id: string, changes: Partial<AgentSystem>): Promise<AgentSystemReply> {
  const res = await fetch(agentSystemUrl(id), {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(changes),
  });
  return res.json();
}

export async function deleteAgentSystem(id: string): Promise<{ ok: boolean; id: string }> {
  return (await fetch(agentSystemUrl(id), { method: "DELETE" })).json();
}

/** A system's runs, newest first (at most 20), each the full saved run. Runs start from a
 *  chat, so this is how the Agents page finds the one to show; an older backend without the
 *  listing answers 404 and the canvas simply shows no run. */
export async function getAgentSystemRuns(id: string): Promise<AgentSystemRun[]> {
  const res = await fetch(`${agentSystemUrl(id)}/runs`);
  if (!res.ok) return [];
  const data = await res.json().catch(() => ({}));
  return Array.isArray(data?.runs) ? data.runs : [];
}

/** Ask the sidecar to write system.json into Downloads. null when the backend has no such
 *  route yet, so the caller can fall back to a browser download. */
export async function exportAgentSystem(id: string): Promise<{ ok: boolean; path?: string } | null> {
  const res = await fetch(`${agentSystemUrl(id)}/export`, { method: "POST" });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  return data?.ok && data.path ? data : null;
}

// -- Mail (the Mail section) ---------------------------------------------------------------
// Every Mail call answers `{ ok: false, error }` in plain language when it cannot do what
// was asked, so the screen shows the reason as it is.

export interface MailStatus {
  /** Stable addresses used to bind each request to the selected mailbox. */
  account_id?: string;
  accounts?: string[];
  ok: boolean;
  connected: boolean;
  address: string;
  syncing: boolean;
  /** Moves whenever the list may have changed; the screen reloads when it differs. */
  revision: number;
  draft_revision?: number;
  last_sync: number;
  last_error: string;
  can_archive: boolean;
  can_bin: boolean;
  /** Whether the mailbox has a bin folder; false until a sync has found one. */
  has_bin?: boolean;
  /** Whether the mailbox has a Sent folder; null until a sync has looked for one. */
  has_sent?: boolean | null;
  /** Mimi sorts new mail and writes a one-line summary of each conversation. */
  sorting: boolean;
  /** The user has been asked once whether to turn sorting on, and has answered. */
  sorting_asked: boolean;
}

/** Where sorting put a conversation; "" when it has not been sorted. */
export type MailCategory = "" | "needs_reply" | "fyi" | "newsletters";

export interface MailThreadRow {
  /** Locally recognized promotions and automated notices stay out of automatic drafting. */
  reply_suppressed?: boolean;
  key: string;
  subject: string;
  sender: string;
  date: number;
  unread: boolean;
  count: number;
  has_attachments: boolean;
  category: MailCategory;
  /** One line on what the conversation is about, written by Mimi; "" when there is none. */
  summary: string;
  /** How the newest message begins; "" until its text has been downloaded. */
  preview?: string;
  /** Under Sent: who the message went to, by name where the mail gives one. */
  to?: string;
  /** A message to another person with no newer reply in the synced conversation. */
  awaiting_reply?: boolean;
}

export interface MailEnvelope {
  folder: string;
  /** A search result only: the folder as a person knows it, "Inbox" for "INBOX". */
  folder_name?: string;
  /** A search result only: its conversation, when that is in the inbox, or "". */
  thread_key?: string;
  uid: number;
  message_id: string;
  from: string;
  to: string;
  cc: string;
  subject: string;
  date: number;
  unread: boolean;
  has_attachments: boolean;
}

export interface MailThread {
  ok: boolean;
  error?: string;
  key: string;
  subject: string;
  in_inbox: boolean;
  messages: MailEnvelope[];
  /** The message a reply answers: the newest one that came in. */
  answer: { folder: string; uid: number; message_id: string };
  /** The id of the conversation's unsent reply, or "". */
  draft: string;
}

export interface MailAttachment {
  filename: string;
  content_type: string;
  size: number;
}

export interface MailMessage extends MailEnvelope {
  ok: boolean;
  error?: string;
  thread_key: string;
  /** The id of the unsent reply to this message's conversation, or "". */
  draft: string;
  html: string;
  text: string;
  attachments: MailAttachment[];
}

export interface MailReply {
  ok: boolean;
  error?: string;
}

/** A file from the computer, or from the message being forwarded, kept with a draft. */
export type MailFile = { id: string; name: string; mime: string; size: number };

/** A passage of an email the user wants answered, and what the reply should say about it. */
export interface MailComment {
  /** The Message-ID of the message the passage is in. */
  message_id: string;
  quote: string;
  note: string;
}

/** A conversation's comments, and its one free note for anything not tied to a passage. */
export interface MailComments extends MailReply {
  comments: MailComment[];
  note: string;
}

export type DriveFile = { account: string; id: string; name: string; version: string; modified: string };
export type SourceList = MailReply & {
  drives?: string[]; slack?: boolean; team?: string;
  channels?: { id: string; name: string }[];
  messages?: { text: string; date: string; ts: string }[];
  files?: (DriveFile & { folder: boolean })[]; excerpt?: string;
};

export interface MailDraft {
  drive_file?: DriveFile | null;
  files?: MailFile[];
  /** It passes another message on, which is in `quote`, and answers no conversation. */
  forward?: boolean;
  /** Private local state. Never include it in outgoing mail. */
  question?: MailQuestion;
  id: string;
  /** The conversation a reply belongs to; "" for a new message. */
  thread_key: string;
  to: string;
  cc: string;
  subject: string;
  body: string;
  /** Who a reply answers; "" for a new message. */
  answers: string;
  /** The Message-ID of the message a reply answers. A conversation can have moved on
   *  since the draft was started. */
  answers_id: string;
  /** Quoted original appended on send, included only when a draft is opened. */
  quote?: string;
  reply: boolean;
  /** A send of this draft was cut short, so it may or may not have gone. */
  interrupted: boolean;
  updated_at: number;
}

export type MailDraftFields = Partial<Pick<MailDraft, "to" | "cc" | "subject" | "body" | "drive_file">>;
type MailDraftReply = MailReply & { draft?: MailDraft };

export type MailAudience = "default" | "colleagues" | "students" | "clients";
export interface MailTraits {
  tone: string;
  length: string;
  greeting: string;
  signoff: string;
}
export interface MailStyle extends MailTraits {
  learn: boolean;
  learned?: Partial<MailTraits>;
}
type MailStylesReply = MailReply & { styles?: Partial<Record<MailAudience, MailStyle>> };
export interface MailQuestion {
  id: string;
  prompt: string;
  choices: string[];
  audience?: MailAudience;
  guidance?: string;
  answers?: MailWritingOptions["answers"];
  had_sources?: boolean;
}
export interface MailWritingOptions {
  audience?: MailAudience;
  answers?: { question: string; answer: string }[];
  context?: string;
}

export interface MailSettings extends MailReply {
  sorting: boolean;
  /** Addresses (`ana@example.com`) and domains (`@example.com`) whose mail is never sent to be sorted. */
  excluded: string[];
  /** Why the last attempt to sort did not work, or "". */
  sort_error: string;
  /** Mimi writes a first draft for mail that needs a reply. Works only while sorting is on. */
  drafting?: boolean;
  /** Why the last attempt to draft a reply did not work, or "". */
  draft_error?: string;
}

/** Capture the mailbox once. A slow reply or pending autosave still targets the
 *  original address after the user switches accounts, even in a second window. */
export function mailFor(account: string) {
  const mailUrl = (path: string) => {
    const url = `${httpBase()}/v1/mail${path}`;
    if (!account) return url;
    return `${url}${path.includes("?") ? "&" : "?"}account=${encodeURIComponent(account)}`;
  };
  const mailThreadUrl = (key: string, action = "") =>
    mailUrl(`/threads/${encodeURIComponent(key)}${action}`);

  async function mailPost<T = MailReply>(url: string, body: unknown = {}, method = "POST"): Promise<T> {
    const res = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return res.json();
  }

  async function getMailStatus(): Promise<MailStatus> {
    return (await fetch(mailUrl("/status"))).json();
  }

  /** Start a sync pass. Returns at once; `getMailStatus().syncing` says when it has ended. */
  function syncMail(): Promise<MailReply> {
    return mailPost(mailUrl("/sync"));
  }

  /** The inbox, or with "sent" the conversations the user wrote in. */
  async function getMailThreads(tab?: "sent"): Promise<MailThreadRow[]> {
    return (await (await fetch(mailUrl(tab ? `/threads?tab=${tab}` : "/threads"))).json()).threads ?? [];
  }

  /** What is in the mailbox's bin, newest first, one row for each message. */
  async function getMailBin(): Promise<MailEnvelope[]> {
    return (await (await fetch(mailUrl("/bin"))).json()).messages ?? [];
  }

  /** Put one message from the bin back in the inbox. */
  function restoreMailMessage(folder: string, uid: number): Promise<MailReply> {
    return mailPost(mailUrl("/message/restore"), { folder, uid });
  }

  async function getMailThread(key: string): Promise<MailThread> {
    return (await fetch(mailThreadUrl(key))).json();
  }

  /** One message with its body. Also how a search result is opened. */
  async function getMailMessage(folder: string, uid: number): Promise<MailMessage> {
    const query = `folder=${encodeURIComponent(folder)}&uid=${uid}`;
    return (await fetch(mailUrl(`/message?${query}`))).json();
  }

  function markMailThread(key: string, read: boolean): Promise<MailReply> {
    return mailPost(mailThreadUrl(key, "/read"), { read });
  }

  function markMailMessageRead(folder: string, uid: number): Promise<MailReply> {
    return mailPost(mailUrl("/message/read"), { folder, uid });
  }

  /** `undo` says whether `undoMailMove` can bring the conversation back. */
  function archiveMailThread(key: string): Promise<MailReply & { undo?: boolean }> {
    return mailPost(mailThreadUrl(key, "/archive"));
  }

  function binMailThread(key: string): Promise<MailReply & { undo?: boolean }> {
    return mailPost(mailThreadUrl(key, "/bin"));
  }

  /** Put a conversation archived or binned a moment ago back in the inbox. */
  function undoMailMove(key: string): Promise<MailReply> {
    return mailPost(mailThreadUrl(key, "/undo"));
  }

  /** People to suggest for To and Cc, those written to most first. */
  async function getMailPeople(): Promise<string[]> {
    return (await (await fetch(mailUrl("/people"))).json()).people ?? [];
  }

  async function searchMail(q: string): Promise<MailReply & { results?: MailEnvelope[] }> {
    return (await fetch(mailUrl(`/search?q=${encodeURIComponent(q)}`))).json();
  }

  /** Save the attachment at `index` in the message's list into Downloads. By place, not by
   *  name, because two attachments can share a name. The reply carries the saved path. */
  function saveMailAttachment(
    folder: string,
    uid: number,
    index: number,
  ): Promise<MailReply & { path?: string }> {
    return mailPost(mailUrl("/attachments/save"), { folder, uid, index });
  }

  /** Show a saved attachment in Finder or its equivalent. */
  function revealMailAttachment(path: string): Promise<MailReply> {
    return mailPost(mailUrl("/attachments/reveal"), { path });
  }

  const mailDraftUrl = (id: string, action = "") => mailUrl(`/drafts/${encodeURIComponent(id)}${action}`);

  async function getMailComments(key: string): Promise<MailComments> {
    return (await fetch(mailThreadUrl(key, "/comments"))).json();
  }

  /** Save the whole list. Comments are saved as they are typed, so this is called often. */
  function putMailComments(key: string, comments: MailComment[], note: string): Promise<MailReply> {
    return mailPost(mailThreadUrl(key, "/comments"), { comments, note }, "PUT");
  }

  async function getMailDrafts(): Promise<MailDraft[]> {
    return (await (await fetch(mailUrl("/drafts"))).json()).drafts ?? [];
  }

  /** Start a draft: a reply to the message named, or with `forward` a new message that
   *  passes it on, or with nothing named an empty one. A conversation has one reply draft,
   *  so asking again gives the same one back. */
  function createMailDraft(
    from?: { folder: string; uid: number; reply_all?: boolean; forward?: boolean },
  ): Promise<MailDraftReply> {
    return mailPost(mailUrl("/drafts"), from ?? {});
  }

  /** Keep a file with a draft. Answers the files it now has. */
  function attachMailFile(id: string, name: string, data_url: string): Promise<MailReply & { files?: MailFile[] }> {
    return mailPost(mailDraftUrl(id, "/files"), { name, data_url });
  }

  function detachMailFile(id: string, file: string): Promise<MailReply & { files?: MailFile[] }> {
    return mailPost(mailDraftUrl(id, `/files/${encodeURIComponent(file)}`), {}, "DELETE");
  }

  async function getMailDraft(id: string): Promise<MailDraftReply> {
    return (await fetch(mailDraftUrl(id))).json();
  }

  function updateMailDraft(id: string, fields: MailDraftFields & { resolve_question?: string }): Promise<MailReply> {
    return mailPost(mailDraftUrl(id), fields, "PUT");
  }

  function deleteMailDraft(id: string): Promise<MailReply> {
    return mailPost(mailDraftUrl(id), {}, "DELETE");
  }

  /** Ask Mimi for the text of a reply, from the conversation's comments, or of a new
   *  message, from the guidance, with a subject for it. Sends nothing. */
  function writeMailReply(id: string, guidance = "", options: MailWritingOptions = {}):
    Promise<MailReply & { text?: string; subject?: string; question?: MailQuestion }> {
    return mailPost(mailUrl("/reply"), { id, guidance, ...options });
  }

  async function getMailStyles(): Promise<MailStylesReply> {
    return (await fetch(mailUrl("/writing"))).json();
  }

  function putMailStyle(audience: MailAudience, style: MailStyle): Promise<MailStylesReply> {
    return mailPost(mailUrl("/writing"), { audience, style }, "PUT");
  }

  function suggestMailStyle(keys: string[]): Promise<MailReply & { suggestion?: MailTraits }> {
    return mailPost(mailUrl("/writing/examples"), { keys });
  }

  /** Send the draft. `note` says so when it went but no copy could be filed in Sent. */
  function sendMailDraft(id: string, reviewed: Omit<Required<MailDraftFields>, "drive_file"> & { drive_file?: DriveFile; files?: MailFile[] }): Promise<MailReply & { note?: string }> {
    return mailPost(mailDraftUrl(id, "/send"), reviewed);
  }

  function mailSources(body: Record<string, unknown>): Promise<SourceList> {
    return mailPost(mailUrl("/sources"), body);
  }

  async function getMailSettings(): Promise<MailSettings> {
    return (await fetch(mailUrl("/settings"))).json();
  }

  /** Turn sorting on or off, or change whose mail is never sorted. Answers the settings as they now are. */
  function putMailSettings(changes: { sorting?: boolean; drafting?: boolean; excluded?: string[] }): Promise<MailSettings> {
    return mailPost(mailUrl("/settings"), changes, "PUT");
  }

  return {
    getMailStatus, syncMail, getMailThreads, getMailBin,
    restoreMailMessage, getMailThread, getMailMessage, markMailThread,
    markMailMessageRead, archiveMailThread, binMailThread, searchMail,
    undoMailMove, getMailPeople, saveMailAttachment, revealMailAttachment, attachMailFile, detachMailFile,
    getMailComments, putMailComments, getMailDrafts,
    createMailDraft, getMailDraft, updateMailDraft, deleteMailDraft,
    writeMailReply, sendMailDraft, mailSources, getMailSettings, putMailSettings, getMailStyles, putMailStyle, suggestMailStyle,
  };
}

export const {
  getMailStatus, syncMail, getMailThreads, getMailBin,
  restoreMailMessage, getMailThread, getMailMessage, markMailThread,
  markMailMessageRead, archiveMailThread, binMailThread, searchMail,
  undoMailMove, getMailPeople, saveMailAttachment, revealMailAttachment, attachMailFile, detachMailFile,
  getMailComments, putMailComments, getMailDrafts,
  createMailDraft, getMailDraft, updateMailDraft, deleteMailDraft,
  writeMailReply, sendMailDraft, mailSources, getMailSettings, putMailSettings, getMailStyles, putMailStyle, suggestMailStyle,
} = mailFor("");
