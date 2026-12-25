"""FastAPI app — OpenAI-compatible endpoint + WS session API + REST.

The control plane every surface (GUI/IDE/messaging) rides on. The WS carries the engine
event stream and the approval channel; `/v1/chat/completions` is the OpenAI-compatible
proxy so any OpenAI-format client can use the runtime as a backend.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import json
import logging
import os
import re
import secrets
import uuid
from collections import deque
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Optional

from fastapi import Depends, FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from ..google_grants import VaultUnavailable

# Origins allowed to talk to the local sidecar. It binds to 127.0.0.1, but a page in the
# user's own browser can still reach loopback — so without an origin gate, any website they
# visit could read `GET /v1/sessions` (CORS was `*`) and drive a session over the WS (which
# CORS never covers) into shell/file tools. We pin to the desktop webview's own origins
# (`tauri://localhost`, Windows' `http(s)://tauri.localhost`) and localhost dev/browser
# builds. Requests with NO Origin header (curl, native clients, tests, server-to-server) are
# allowed — the gate targets browsers, which always attach an unforgeable Origin.
_ALLOWED_ORIGIN_RE = re.compile(
    r"^(tauri://localhost"
    r"|https?://localhost(:\d+)?"
    r"|https?://127\.0\.0\.1(:\d+)?"
    r"|https?://tauri\.localhost)$"
)


def _origin_allowed(origin: str | None) -> bool:
    """True if a browser Origin may use the API. Missing Origin (non-browser) passes."""
    return origin is None or bool(_ALLOWED_ORIGIN_RE.match(origin))


# Caps on inbound WebSocket traffic. The loopback socket is unauthenticated (any local
# process can reach it), so bound frames, messages, and per-connection request rate before
# building model content or starting a turn.
_WS_MAX_FRAME_BYTES = 16 * 1024 * 1024
_WS_RATE_LIMIT_COUNT = 30
_WS_RATE_LIMIT_WINDOW_SECONDS = 10.0
_MAX_MESSAGE_TEXT_CHARS = 200_000
# A dropped file too big for a message frame is streamed to the chat's folder instead.
# The cap only stops a runaway upload from filling the disk.
_MAX_DROPPED_FILE_BYTES = 500 * 1024 * 1024
_MAX_ATTACHMENTS_BYTES = 15_000_000  # leaves JSON overhead below the 16 MiB frame cap


def _json_value_size(value: Any) -> int:
    """Conservative UTF-8 size of parsed JSON without allocating another giant string."""
    if isinstance(value, str):
        return len(value.encode("utf-8"))
    if isinstance(value, dict):
        return sum(_json_value_size(k) + _json_value_size(v) for k, v in value.items())
    if isinstance(value, list):
        return sum(_json_value_size(v) for v in value)
    return 8  # numbers, booleans, null, separators


# Brand colors for the connector badge riding the ✓ (UX-DECISIONS §30). The GUI owns the
# real logos; this page must render offline with zero assets, so a colored initial stands in.
_BRAND_COLORS = {
    "slack": "#4A154B",
    "github": "#24292f",
    "hubspot": "#ff7a59",
    "gmail": "#ea4335",
    "google_calendar": "#4285f4",
}


def _browser_page(
    title: str, detail: str, *, ok: bool = True, error: str = "", connector: str = ""
) -> str:
    """The page shown in the user's browser at the end of a loopback flow (sign-in or
    connector callback) — one branded card (UX-DECISIONS §30): OCW mark, ok/fail icon
    (the connector's initial rides the ✓), the friendly detail, and the raw error
    preserved on failures (it's the debugging breadcrumb). Inline CSS, light/dark via
    prefers-color-scheme, no external assets — it must render offline."""
    import html as _html

    badge = ""
    if ok and connector:
        color = _BRAND_COLORS.get(connector, "#3670b2")
        initial = _html.escape((connector[:1] or "?").upper())
        badge = f'<span class="mini" style="background:{color}">{initial}</span>'
    icon = (
        f'<div class="ico ok">✓{badge}</div>' if ok else '<div class="ico bad">✕</div>'
    )
    err = f'<div class="err">{_html.escape(error)}</div>' if error else ""
    return (
        "<!doctype html><html><head><meta charset='utf-8'>"
        "<meta name='viewport' content='width=device-width, initial-scale=1'>"
        f"<title>{_html.escape(title)} — MimiWork</title><style>"
        ":root{--paper:#f6f5f2;--panel:#fff;--line:#e4e2dc;--ink:#2c2c2a;--muted:#6f6e68;"
        "--faint:#a3a19a;--accent:#3670b2;--ok:#2e7d4f;--ok-soft:#e3f2e9;--bad:#b3423a;"
        "--bad-soft:#f8e7e5}"
        "@media(prefers-color-scheme:dark){:root{--paper:#191918;--panel:#232322;"
        "--line:#373633;--ink:#e8e6e1;--muted:#9d9b94;--faint:#6b6a64;--accent:#6ba3dd;"
        "--ok:#5cb884;--ok-soft:#20362a;--bad:#d97b74;--bad-soft:#3a2422}}"
        "body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;"
        "justify-content:center;gap:18px;background:var(--paper);color:var(--ink);"
        'font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:24px}'
        ".card{background:var(--panel);border:1px solid var(--line);border-radius:16px;"
        "padding:34px 32px 28px;max-width:320px;width:100%;text-align:center;"
        "box-shadow:0 10px 30px rgba(0,0,0,.06);box-sizing:border-box}"
        ".mark{display:flex;align-items:center;justify-content:center;gap:7px;margin-bottom:22px;"
        "font-size:13px;font-weight:650}"
        ".mark i{width:20px;height:20px;border-radius:6px;background:var(--accent);"
        "display:inline-block;position:relative}"
        ".mark i::after{content:'';position:absolute;inset:5px;border-radius:2px;"
        "background:conic-gradient(from 0deg,#fff 0 25%,transparent 0 50%,#fff 0 75%,transparent 0)}"
        ".ico{width:52px;height:52px;border-radius:50%;margin:0 auto 14px;display:flex;"
        "align-items:center;justify-content:center;font-size:24px;position:relative}"
        ".ico.ok{background:var(--ok-soft);color:var(--ok)}"
        ".ico.bad{background:var(--bad-soft);color:var(--bad)}"
        ".mini{position:absolute;right:-3px;bottom:-3px;width:22px;height:22px;border-radius:7px;"
        "display:flex;align-items:center;justify-content:center;color:#fff;font-size:10px;"
        "font-weight:700;border:2px solid var(--panel)}"
        "h1{font-size:17px;font-weight:650;margin:0 0 6px;letter-spacing:-.01em}"
        "p{font-size:12.5px;color:var(--muted);margin:0}"
        ".err{font-size:11.5px;color:var(--bad);background:var(--bad-soft);border-radius:8px;"
        "padding:7px 10px;margin-top:12px;text-align:left;word-break:break-word}"
        ".foot{font-size:10.5px;color:var(--faint)}"
        "</style></head><body>"
        '<div class="card"><div class="mark"><i></i>MimiWork</div>'
        f"{icon}<h1>{_html.escape(title)}</h1><p>{_html.escape(detail)}</p>{err}</div>"
        '<div class="foot">Served locally by MimiWork on this computer</div>'
        "</body></html>"
    )


def _connector_title(name: str) -> str:
    """Display name for the loopback page — 'Slack connected', never 'slack connected'."""
    from ..connectors.descriptors import get_descriptor

    d = get_descriptor(name)
    return d.title if d else (name[:1].upper() + name[1:])


_CONNECT_FAILED_DETAIL = (
    "Something went wrong finishing this connection. "
    "Close this tab and try again from MimiWork."
)

from ..attachments import (
    MAX_ATTACHMENTS as _MAX_ATTACHMENTS,
)
from ..attachments import (
    MAX_FILE_CHARS,
    MAX_IMAGE_CHARS,
    MAX_PDF_CHARS,
    MAX_TEXT_CHARS,
    build_user_content,
    fresh_target,
)
from ..auto_model import AUTO_LABELS, TASK_MODELS, FreeTask
from ..engine import ApprovalOutcome
from ..events import TurnOutcome
from ..inbox import VIS_INBOX, VIS_INLINE, approval_title, args_preview
from ..permissions import Mode
from ..providers import AssistantTurn
from ..qualitati import fresh_task_allowance, site_for_model, task_receipt
from .connector_oauth import ConnectorSignIns
from .manager import SessionManager, _os_reveal


def create_app(manager: SessionManager) -> FastAPI:
    sign_ins = ConnectorSignIns(manager.secrets, _browser_page)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        try:
            live = (
                await manager.start_gateway()
            )  # start messaging listeners (if configured)
            if live:
                print(f"[coworker] messaging gateway live: {', '.join(live)}")
        except Exception:  # never let a bad connector stop the server
            import traceback

            traceback.print_exc()
        # Mail is kept up to date from launch on, so it is current when it is opened.
        manager.mail.keep_synced()
        yield
        await sign_ins.close()
        await manager.aclose()  # stop gateway + close MCP connections on shutdown

    app = FastAPI(title="coworker", version="0.0.0", lifespan=lifespan)
    @app.exception_handler(VaultUnavailable)
    async def vault_locked(request: Request, error: VaultUnavailable):
        return JSONResponse({"ok": False, "error": str(error)}, status_code=423)

    # Taken out of the environment, not just read: every process the sidecar starts
    # (the agent's shell, coding-agent hand-offs, the analysis kernel, Rscript)
    # inherits os.environ, and a command that could read this token could call any
    # route here, including the ones meant only for the user's own clicks, which
    # would make the approval gate on everything else meaningless.
    api_token = os.environ.pop("COWORKER_API_TOKEN", "")
    tokenless_paths = {
        "/v1/health",
        "/auth/callback",
        "/mcp/oauth/callback",
        "/oauth/callback",
        # The browser lands here after Google/Microsoft; it carries no sidecar token.
        # Harmless without one: the code is useless without this process's PKCE verifier.
        "/qualitati/social/callback",
    }

    def _request_authenticated(request: Request) -> bool:
        provided = request.headers.get("x-openworker-token", "")
        return bool(
            api_token
            and provided
            and secrets.compare_digest(provided, api_token)
        )

    def _websocket_authenticated(ws: WebSocket) -> bool:
        if not api_token:
            return True
        protocols = {
            part.strip()
            for part in ws.headers.get("sec-websocket-protocol", "").split(",")
            if part.strip()
        }
        return any(secrets.compare_digest(part, api_token) for part in protocols)

    @app.middleware("http")
    async def require_sidecar_token(request: Request, call_next):
        # Preflights carry the requested header name, not its value. CORS checks the
        # Origin; the actual state-changing request still must authenticate.
        if (
            not api_token
            or request.method == "OPTIONS"
            or request.url.path in tokenless_paths
            or _request_authenticated(request)
        ):
            return await call_next(request)
        return JSONResponse(
            {"error": "missing or invalid MimiWork sidecar token"},
            status_code=401,
        )

    app.add_middleware(
        CORSMiddleware,
        # Pinned to the desktop webview + localhost (see _ALLOWED_ORIGIN_RE): stops a random
        # website the user visits from reading local API responses cross-origin.
        allow_origin_regex=_ALLOWED_ORIGIN_RE.pattern,
        allow_methods=["*"],
        allow_headers=["*"],
    )
    app.state.manager = manager

    @app.get("/v1/health")
    def health(request: Request) -> dict[str, Any]:
        if api_token and not _request_authenticated(request):
            return {"status": "ok"}
        return {
            "status": "ok",
            "default_workspace": manager.default_workspace,
            "model": manager.chat_default_model(),
        }

    @app.get("/v1/activity")
    def activity() -> dict[str, Any]:
        """App-wide busy snapshot for the floating Mimi companion. Live flips
        also ride /ws/events as {"type": "activity"} frames."""
        return manager.activity()

    @app.post("/v1/sessions/{session_id}/fork")
    def fork_session(session_id: str) -> dict[str, Any]:
        """Duplicate a conversation as a new thread (transcript + scope copied,
        fresh id) so the user can try a different direction."""
        return manager.fork_session(session_id)

    @app.post("/v1/sessions/{session_id}/interrupt")
    async def interrupt_session(
        session_id: str, force: bool = False, running_since: Optional[float] = None
    ) -> dict[str, Any]:
        """Mission control's stop button — halt a running session's turn from
        outside its own WebSocket."""
        result = manager.interrupt_session(session_id, force=force, running_since=running_since)
        if result["ok"]:
            await manager.broadcast_session(session_id, {"type": "interrupt_requested", "data": {"force": force}})
        return result

    @app.get("/v1/sessions/{session_id}/status")
    async def session_status(session_id: str) -> dict[str, Any]:
        return manager.session_status(session_id)

    # -- transfer pack (Cowork / Claude Code parity) --------------------------------

    @app.post("/v1/sessions/{session_id}/compact")
    async def compact_session(session_id: str) -> dict[str, Any]:
        """"/compact" — condense this conversation's history now, same policy the
        automatic compaction uses."""
        return await manager.compact_session(session_id)

    @app.get("/v1/commands")
    def list_commands(workspace: str = "") -> dict[str, Any]:
        """Saved markdown commands (`.coworker/commands`, `<state>/commands`) — the
        composer's "/" palette lists these next to skills."""
        return {"commands": manager.list_commands(workspace or None)}

    @app.post("/v1/commands/expand")
    def expand_command(body: dict) -> dict[str, Any]:
        body = body or {}
        return manager.expand_command(
            str(body.get("name", "")),
            str(body.get("arguments", "")),
            str(body.get("workspace", "")) or None,
        )

    @app.get("/v1/instructions")
    def global_instructions() -> dict[str, Any]:
        """Cowork's "Global instructions": the AGENTS.md every session starts with."""
        return manager.global_instructions()

    @app.put("/v1/instructions")
    def set_global_instructions(body: dict) -> dict[str, Any]:
        return manager.set_global_instructions(str((body or {}).get("instructions", "")))

    @app.get("/v1/files/search")
    def search_files(
        q: str = "", workspace: str = "", session_id: str = "", limit: int = 20
    ) -> dict[str, Any]:
        """Path search inside the session's granted folders, for "@" mentions."""
        return {
            "files": manager.search_files(
                q, workspace or None, session_id or None, limit
            )
        }

    @app.get("/v1/workspace/tree")
    def workspace_tree(
        workspace: str = "", session_id: str = "", path: str = "."
    ) -> dict[str, Any]:
        """File browser: one level of `path` under the granted roots."""
        return manager.workspace_tree(workspace or None, session_id or None, path)

    @app.get("/v1/workspace/read")
    def workspace_read(
        path: str,
        workspace: str = "",
        session_id: str = "",
        start_line: int = 1,
        max_lines: int = 500,
    ) -> dict[str, Any]:
        """Read a text file (line-numbered, windowed) for the browser pane."""
        return manager.workspace_read(
            path, workspace or None, session_id or None, start_line, max_lines
        )

    # -- manuscript workbench (Files pane editor) ---------------------------------

    @app.post("/v1/manuscript/proofread")
    def manuscript_proofread(body: dict) -> dict[str, Any]:
        body = body or {}
        return manager.manuscript_proofread(
            str(body.get("path", "")),
            str(body.get("workspace", "")) or None,
            str(body.get("session_id", "")) or None,
            str(body.get("model", "")) or None,
        )

    @app.get("/v1/manuscript/versions")
    def manuscript_versions(
        path: str, workspace: str = "", session_id: str = ""
    ) -> dict[str, Any]:
        return manager.manuscript_versions(
            path, workspace or None, session_id or None
        )

    @app.post("/v1/manuscript/save")
    def manuscript_save(body: dict) -> dict[str, Any]:
        body = body or {}
        return manager.manuscript_save(
            str(body.get("path", "")),
            str(body.get("content", "")),
            str(body.get("label", "") or "manual"),
            str(body.get("workspace", "")) or None,
            str(body.get("session_id", "")) or None,
        )

    @app.post("/v1/manuscript/restore")
    def manuscript_restore(body: dict) -> dict[str, Any]:
        body = body or {}
        return manager.manuscript_restore(
            str(body.get("path", "")),
            str(body.get("ts", "")),
            str(body.get("workspace", "")) or None,
            str(body.get("session_id", "")) or None,
        )

    @app.get("/v1/skills/importable")
    def importable_skills(workspace: str = "") -> dict[str, Any]:
        """Skills this machine already has for Claude Code / Cowork plugins."""
        return {"skills": manager.importable_skills(workspace or None)}

    @app.post("/v1/skills/import")
    def import_skill(body: dict) -> dict[str, Any]:
        body = body or {}
        return manager.import_skill(
            str(body.get("path", "")),
            str(body.get("scope", "global")),
            str(body.get("workspace", "")) or None,
        )

    @app.get("/v1/agents")
    def agents() -> dict[str, Any]:
        return {"agents": manager.list_agents()}

    @app.get("/v1/personas")
    def personas() -> dict[str, Any]:
        return {"personas": manager.personas.list_all()}

    @app.get("/v1/inbox")
    def inbox(session_id: str = "", state: str = "") -> dict[str, Any]:
        from dataclasses import asdict

        # Everything that waits for the user, wherever it was asked. What was asked in an open chat
        # used to be left out here, so "1 item needs you" could lead to an empty Inbox.
        items = manager.inbox.list(session_id=session_id or None, state=state or None)
        # Enrich with the originating session's context so the Inbox is self-contained — the
        # "go to session" chip needs title/agent/workspace without depending on a (possibly stale)
        # client-side session list, and can link straight to it.
        out: list[dict[str, Any]] = []
        for i in items:
            d = asdict(i)
            rec = manager.session_store.load(i.session_id)
            if (
                rec is None
                and not session_id
                and i.state == "pending"
                and i.session_id not in manager._engines
            ):
                # Lazy cleanup for legacy orphans (sessions deleted before delete_session
                # started closing their items): an orphaned prompt can never be answered.
                # A LIVE engine without a record yet (brand-new session, first turn still
                # running) is NOT an orphan — hence the engine guard.
                manager.inbox.resolve_session(i.session_id)
                continue
            d["session_title"] = (rec.title if rec else None) or i.session_id
            d["session_agent"] = rec.agent if rec else None
            d["session_workspace"] = rec.workspace if rec else None
            d["session_exists"] = rec is not None
            out.append(d)
        return {"items": out}

    @app.post("/v1/inbox/{item_id}/resolve")
    async def resolve_inbox_item(item_id: str, body: dict) -> dict[str, Any]:
        # Idempotent + first-responder-wins: ok=False means it was already resolved elsewhere.
        # Routes through resolve_inbox so a restart-orphaned prompt durably resumes its turn.
        ok = await manager.resolve_inbox(item_id, str(body.get("resolution", "deny")))
        return {"ok": ok}

    @app.get("/v1/subscriptions")
    def subscriptions() -> dict[str, Any]:
        # Global view-only list: each (session → channel) subscription, enriched with the session's
        # title/agent and the channel its Inbox routes OUT to (so an inbound/outbound collision on
        # the same channel is visible).
        out: list[dict[str, Any]] = []
        for sub in manager.subscriptions.all():
            rec = manager.session_store.load(sub.session_id)
            agent = rec.agent if rec else ""
            routing = manager._routing_targets(sub.session_id, agent or "cowork")
            out.append(
                {
                    "session_id": sub.session_id,
                    "session_title": (rec.title if rec else None) or sub.session_id,
                    "agent": agent,
                    "channel": sub.channel,
                    # Display name from the channel buffer ("#ocw-test"), when any inbound
                    # message has carried one — the address stays the identifier.
                    "channel_name": manager.channel_buffer.name_for(sub.channel),
                    "routing_target": routing[0] if routing else None,
                    "collision": bool(routing and sub.channel in routing),
                }
            )
        return {"subscriptions": out}

    @app.get("/v1/channels/recent")
    def recent_channels() -> dict[str, Any]:
        # The picker's "recently-seen" source: channels the bot has received messages from.
        return {"channels": manager.channel_buffer.channels()}

    @app.get("/v1/unrouted")
    def unrouted() -> dict[str, Any]:
        # Dead-letter view: inbound messages with no destination + background-turn failures.
        return {"items": manager.unrouted.list()}

    @app.post("/v1/subscriptions")
    def subscribe(body: dict) -> dict[str, Any]:
        from ..subscriptions import resolve_channel

        session_id = str(body.get("session_id", "")).strip()
        raw = str(body.get("channel", ""))
        addr = resolve_channel(raw)
        if not session_id or not addr or ":" not in addr:
            if raw.strip().startswith("#"):
                # A bare #name can't be looked up locally — storing it literally would create a
                # subscription that never matches real traffic (resolve_channel returns "").
                return {
                    "ok": False,
                    "error": "Channel names can't be looked up — paste the channel ID "
                    "(channel name ▸ About) or the channel's Copy-link URL.",
                }
            return {"ok": False, "error": "need a session_id and a channel"}
        manager.subscriptions.subscribe(session_id, addr)
        return {"ok": True, "channel": addr}

    @app.post("/v1/subscriptions/remove")
    def unsubscribe(body: dict) -> dict[str, Any]:
        from ..subscriptions import resolve_channel

        session_id = str(body.get("session_id", "")).strip()
        addr = resolve_channel(str(body.get("channel", "")))
        removed = manager.subscriptions.unsubscribe(session_id, addr)
        return {"ok": True, "removed": removed}

    @app.get("/v1/inbox/reconcile")
    def reconcile_inbox(session_id: str) -> dict[str, Any]:
        # Called when a session resumes attended control (surface pending + recap inline).
        return manager.inbox.reconcile_on_resume(session_id)

    @app.get("/v1/inbox/routing")
    def inbox_routing() -> dict[str, Any]:
        return {"bindings": manager.inbox_routing.bindings()}

    @app.post("/v1/inbox/routing/binding")
    def set_inbox_binding(body: dict) -> dict[str, Any]:
        name = str(body.get("name", "")).strip()
        if not name:
            return {"ok": False, "error": "binding needs a `name`"}
        return manager.set_inbox_binding(
            name,
            channel=body.get("channel") or None,
            target=str(body.get("target", "")),
        )

    @app.get("/v1/sessions/{session_id}/unattended")
    def get_unattended(session_id: str) -> dict[str, Any]:
        return {"unattended": manager.unattended.is_unattended(session_id)}

    @app.post("/v1/sessions/{session_id}/unattended")
    async def set_unattended(session_id: str, body: dict) -> dict[str, Any]:
        # The GUI gates the on-transition behind a one-tap confirm.
        on = bool(body.get("unattended"))
        if on:
            manager.stop_sharing_window(session_id)
        manager.unattended.set(session_id, on)
        return {"ok": True, "session_id": session_id, "unattended": on}

    @app.get("/v1/sessions/{session_id}/skills")
    def session_skills(session_id: str, workspace: str = "") -> dict[str, Any]:
        # The rail's Skills group + the composer popup both read this (SKILLS-SPEC §4.1).
        return manager.session_skills_view(session_id, workspace or None)

    @app.post("/v1/sessions/{session_id}/skills")
    def set_session_skill(session_id: str, body: dict) -> dict[str, Any]:
        # A session mute. `clear` drops the override (inherit again); otherwise explicit
        # on/off. Nothing on disk changes — Settings owns permanent state.
        body = body or {}
        skill = str(body.get("skill", "")).strip()
        if not skill:
            return {"ok": False, "error": "skill required"}
        if body.get("clear"):
            manager.session_skills.clear(session_id, skill)
        else:
            manager.session_skills.set(
                session_id, skill, bool(body.get("enabled", False))
            )
        return manager.session_skills_view(
            session_id, str(body.get("workspace", "")) or None
        )

    @app.get("/v1/sessions/{session_id}/connections")
    def session_connections(session_id: str, persona: str = "") -> dict[str, Any]:
        # `persona` is the GUI's hint for brand-new sessions (no record yet) — without it the
        # view resolves to the default persona and shows the wrong defaults/recommends.
        # §6: the Sources drawer payload — connected connectors w/ state + recommended + ⚠ count.
        return manager.session_connections_view(session_id, persona or None)

    @app.post("/v1/sessions/{session_id}/connections")
    def set_session_connection(session_id: str, body: dict) -> dict[str, Any]:
        # §6: a session override. `clear` drops the override (inherit the persona default again);
        # otherwise set an explicit on/off. Return the refreshed view so the drawer can re-render.
        body = body or {}
        connector = str(body.get("connector", "")).strip()
        if not connector:
            return {"ok": False, "error": "connector required"}
        if body.get("clear"):
            manager.session_connections.clear(session_id, connector)
        else:
            manager.session_connections.set(
                session_id, connector, bool(body.get("enabled", False))
            )
        if connector == "browser":
            manager.refresh_browser_tools(session_id)
        persona = str(body.get("persona", "")) or None
        return {
            "ok": True,
            "connections": manager.session_connections_view(session_id, persona),
        }

    @app.post("/v1/personas/install")
    def install_persona(body: dict) -> dict[str, Any]:
        # Returns a consent summary per persona; they land disabled pending the user's approval
        # (then POST /v1/personas/{id} {enabled:true, surfaced:true}).
        reg = manager.personas
        try:
            if body.get("git_url"):
                summaries = reg.install_from_git(str(body["git_url"]))
            elif body.get("dir"):
                summaries = reg.install_from_dir(str(body["dir"]))
            else:
                return {"ok": False, "error": "provide a `dir` or `git_url`"}
        except Exception as e:  # surface manifest/clone errors to the caller
            return {"ok": False, "error": str(e)}
        return {"ok": True, "consent": summaries, "personas": reg.list_all()}



    @app.post("/v1/personas/{persona_id}")
    def update_persona(persona_id: str, body: dict) -> dict[str, Any]:
        reg = manager.personas
        archived = 0
        try:
            if "enabled" in body:
                # Disable archives the persona's sessions atomically (server-side, one
                # request) so any client gets the same semantic. See set_persona_enabled.
                archived = manager.set_persona_enabled(
                    persona_id, bool(body["enabled"])
                )["archived_sessions"]
            if "surfaced" in body:
                reg.set_surfaced(persona_id, bool(body["surfaced"]))
            if body.get("default"):
                reg.set_default(persona_id)
        except KeyError:
            return {"ok": False, "error": f"unknown persona: {persona_id}"}
        return {"ok": True, "personas": reg.list_all(), "archived_sessions": archived}

    @app.delete("/v1/personas/{persona_id}")
    def persona_delete(persona_id: str) -> dict[str, Any]:
        # Uninstall a non-builtin persona (snapshot dir + lifecycle state). Local
        # operation — works signed out, regardless of where the persona came from.
        try:
            manager.personas.uninstall(persona_id)
        except KeyError:
            return {"ok": False, "error": f"unknown persona: {persona_id}"}
        except ValueError as e:
            return {"ok": False, "error": str(e)}
        return {"ok": True, "personas": manager.personas.list_all()}

    @app.get("/v1/personas/{persona_id}")
    def persona_detail(persona_id: str) -> dict[str, Any]:
        # §5 detail page: identity + capabilities + recommends(+connected) + default connections.
        detail = manager.persona_detail(persona_id)
        if detail is None:
            return {"ok": False, "error": f"unknown persona: {persona_id}"}
        return detail

    @app.post("/v1/personas/{persona_id}/enable")
    def persona_enable(persona_id: str, body: dict) -> dict[str, Any]:
        # Dedicated §5/§8 route; delegates to the same manager toggle as POST /v1/personas/{id}
        # (so disable archives the persona's sessions here too).
        try:
            manager.set_persona_enabled(
                persona_id, bool((body or {}).get("enabled", True))
            )
        except KeyError:
            return {"ok": False, "error": f"unknown persona: {persona_id}"}
        return {"ok": True, "personas": manager.personas.list_all()}

    @app.post("/v1/personas/{persona_id}/connections")
    def persona_set_connection(persona_id: str, body: dict) -> dict[str, Any]:
        # §5: flip a persona-default connector on/off; re-reads so the client can refresh.
        body = body or {}
        connector = str(body.get("connector", "")).strip()
        if not connector:
            return {"ok": False, "error": "connector required"}
        return manager.set_persona_connection(
            persona_id, connector, bool(body.get("enabled", False))
        )

    @app.get("/v1/skills")
    def skills(workspace: str = "") -> dict[str, Any]:
        return {"skills": manager.list_skills(workspace or None)}

    @app.post("/v1/skills")
    def create_skill(body: dict) -> dict[str, Any]:
        return manager.create_skill(body or {})

    @app.patch("/v1/skills/{name}")
    def update_skill(name: str, body: dict) -> dict[str, Any]:
        return manager.update_skill(name, body or {})

    @app.delete("/v1/skills/{name}")
    def delete_skill(name: str, workspace: str = "") -> dict[str, Any]:
        return manager.delete_skill(name, workspace or None)

    @app.post("/v1/skills/{name}/move")
    def move_skill(name: str, body: dict) -> dict[str, Any]:
        return manager.move_skill(name, body or {})

    @app.post("/v1/skills/{name}/reveal")
    def reveal_skill(name: str, body: dict) -> dict[str, Any]:
        # §6 "Show folder": open the skill's folder in the OS file manager (local machine).
        return manager.reveal_skill(name, str((body or {}).get("workspace", "")) or None)

    @app.get("/v1/skills/store")
    def skill_store(
        q: str = "", category: str = "", limit: int = 24, offset: int = 0
    ) -> dict[str, Any]:
        """Search the community skill store, or browse one shelf when `q` is empty
        (bundled index; installs download from GitHub pinned to the indexed commit)."""
        return manager.skill_store_search(q, category=category, limit=limit, offset=offset)

    @app.get("/v1/skills/store/categories")
    def skill_store_categories() -> dict[str, Any]:
        """The browsing shelves, with how many skills each holds."""
        return manager.skill_store_categories()

    @app.get("/v1/skills/store/preview")
    def skill_store_preview(name: str, repo: str = "") -> dict[str, Any]:
        """Read a listed skill's SKILL.md before installing it."""
        return manager.skill_store_preview(name, repo or None)

    @app.post("/v1/skills/store/install")
    def skill_store_install(body: dict) -> dict[str, Any]:
        return manager.skill_store_install(
            str((body or {}).get("name", "")),
            repo=str((body or {}).get("repo", "")) or None,
            force=bool((body or {}).get("force")),
        )

    @app.post("/v1/skills/upload")
    def stage_skill_upload(body: dict) -> dict[str, Any]:
        # Stage → preview; nothing is installed until /upload/confirm (SKILLS-SPEC §4.2).
        data_b64 = str((body or {}).get("data_b64", ""))
        if not data_b64:
            return {"ok": False, "error": "No archive supplied."}
        try:
            data = base64.b64decode(data_b64, validate=True)
        except (ValueError, binascii.Error):
            return {"ok": False, "error": "Invalid archive encoding."}
        return manager.stage_skill_upload(data, str((body or {}).get("filename", "")))

    @app.post("/v1/skills/upload/confirm")
    def confirm_skill_upload(body: dict) -> dict[str, Any]:
        return manager.confirm_skill_upload(body or {})

    @app.get("/v1/workspaces/recent")
    def recent_workspaces() -> dict[str, Any]:
        return {"workspaces": manager.recent_workspaces()}

    @app.post("/v1/workspaces/open")
    def open_workspace(body: dict) -> dict[str, Any]:
        return manager.open_workspace(
            body.get("path", ""), create=bool(body.get("create"))
        )

    @app.get("/v1/workspaces/trusted")
    def trusted_workspaces() -> dict[str, Any]:
        return {"workspaces": manager.trusted_workspaces()}

    @app.post("/v1/workspaces/trust")
    def set_workspace_trust(body: dict) -> dict[str, Any]:
        return manager.set_workspace_trust(
            str((body or {}).get("path", "")),
            trusted=bool((body or {}).get("trusted", False)),
            fingerprint=str((body or {}).get("fingerprint") or ""),
        )

    @app.post("/v1/workspaces/pick")
    async def pick_workspace() -> dict[str, Any]:
        # Native folder picker opened by the LOCAL sidecar (browser GUIs can't get absolute
        # paths from web file dialogs). Off the event loop: blocks until pick/cancel.
        return await asyncio.to_thread(manager.pick_native_folder)

    # -- projects: a project GROUPS sessions (2026-08-31) -----------------------------
    # It has no folder and no bearing on where a session writes; membership is a column
    # on the session. The old shape — a project IS a workspace folder — made "file this
    # conversation under X" and "put its files in X" the same act, so you could not do
    # one without the other.
    @app.get("/v1/projects")
    def projects() -> dict[str, Any]:
        return {"projects": manager.list_projects()}

    @app.post("/v1/projects")
    def create_project(body: dict) -> dict[str, Any]:
        b = body or {}
        return manager.create_project(str(b.get("name", "")), str(b.get("emoji", "")))

    @app.patch("/v1/projects")
    def update_project(body: dict) -> dict[str, Any]:
        b = body or {}
        fields = {k: b[k] for k in ("name", "emoji", "pinned", "archived", "sort_order") if k in b}
        return manager.update_project(str(b.get("id", "")), **fields)

    @app.delete("/v1/projects")
    def delete_project(id: str, delete_sessions: bool = False) -> dict[str, Any]:
        """Remove the group. Its conversations are returned to the flat list, NOT
        deleted, unless delete_sessions is explicitly asked for."""
        return manager.delete_project(id, delete_sessions=delete_sessions)

    @app.get("/v1/projects/detail")
    def project_detail(id: str) -> dict[str, Any]:
        return manager.project_detail(id)

    @app.put("/v1/projects/instructions")
    def project_instructions(body: dict) -> dict[str, Any]:
        """Standing instructions for a group. Stored on the group, not in a file —
        a group has no folder."""
        b = body or {}
        return manager.set_project_instructions(str(b.get("id", "")), str(b.get("text", "")))

    @app.post("/v1/sessions/{session_id}/project")
    def move_session_to_project(session_id: str, body: dict) -> dict[str, Any]:
        """File a session under a group (or none). Never moves files."""
        pid = (body or {}).get("project_id")
        return manager.move_session_to_project(session_id, str(pid) if pid else None)

    @app.get("/v1/sessions")
    def sessions(workspace: str | None = None) -> dict[str, Any]:
        return {"sessions": manager.list_sessions(workspace)}

    @app.get("/v1/sessions/search")
    def sessions_search(q: str = "") -> dict[str, Any]:
        return {"hits": manager.session_store.search(q[:200])}

    @app.get("/v1/sessions/{session_id}/messages")
    def session_messages(session_id: str) -> dict[str, Any]:
        return {"messages": manager.session_messages(session_id)}

    @app.patch("/v1/sessions/{session_id}")
    def session_patch(session_id: str, body: dict) -> dict[str, Any]:
        body = body or {}
        if "workspace" in body:
            return manager.move_session(session_id, str(body.get("workspace") or ""))
        if "pinned" in body or "archived" in body:
            return manager.set_session_flags(
                session_id,
                pinned=bool(body["pinned"]) if "pinned" in body else None,
                archived=bool(body["archived"]) if "archived" in body else None,
            )
        return manager.rename_session(session_id, str(body.get("title", "")))

    @app.delete("/v1/sessions/{session_id}")
    def session_delete(session_id: str) -> dict[str, Any]:
        return manager.delete_session(session_id)

    @app.post("/v1/sessions/{session_id}/roots/reveal")
    def reveal_session_root(session_id: str, body: dict) -> dict[str, Any]:
        """Open one of this conversation's granted folders in the OS file manager."""
        return manager.reveal_root(session_id, str((body or {}).get("path", "")))

    @app.get("/v1/sessions/{session_id}/roots")
    def session_roots(session_id: str) -> dict[str, Any]:
        return {"roots": manager.get_roots(session_id)}

    @app.post("/v1/sessions/{session_id}/roots")
    def session_add_root(session_id: str, body: dict) -> dict[str, Any]:
        body = body or {}
        if body.get("starter") is True:
            return manager.prepare_starter_folder(
                session_id, str(body.get("path", "")), writable=body.get("writable") is True
            )
        return manager.add_root(
            session_id, str(body.get("path", "")), bool(body.get("writable", False))
        )

    @app.post("/v1/sessions/{session_id}/files")
    async def session_save_file(session_id: str, name: str, request: Request) -> dict[str, Any]:
        """Save a file the user dropped into this conversation's own folder.

        A message frame cannot carry more than about 10 MB, so a larger drop used to be
        refused. The bytes arrive as the request body and go straight to disk. This
        widens nothing: the user chose the file, and it lands in the one folder the
        conversation already owns."""
        # A new conversation's folder is named after its id, so the id must be a plain name.
        primary = (
            next((r for r in manager.get_roots(session_id) if r.get("primary")), None)
            if re.fullmatch(r"[\w-]+", session_id)
            else None
        )
        if primary is None:
            raise HTTPException(status_code=404, detail="This conversation has no folder yet.")
        target = fresh_target(name, Path(primary["path"]))
        size = 0
        try:
            with target.open("xb") as out:
                async for chunk in request.stream():
                    size += len(chunk)
                    if size > _MAX_DROPPED_FILE_BYTES:
                        raise HTTPException(status_code=413, detail="That file is too large.")
                    out.write(chunk)
            if not size:
                raise HTTPException(status_code=400, detail="That file is empty.")
        except BaseException:
            target.unlink(missing_ok=True)
            raise
        return {"name": target.name, "path": str(target)}

    @app.delete("/v1/sessions/{session_id}/roots")
    def session_remove_root(session_id: str, path: str) -> dict[str, Any]:
        return manager.remove_root(session_id, path)

    @app.get("/v1/sessions/{session_id}/artifacts")
    def session_artifacts(session_id: str) -> dict[str, Any]:
        return {"artifacts": manager.list_artifacts(session_id)}

    @app.get("/v1/sessions/{session_id}/artifacts/read")
    def session_artifact_read(session_id: str, path: str) -> dict[str, Any]:
        return manager.read_artifact(session_id, path)

    @app.post("/v1/sessions/{session_id}/artifacts/comment")
    def session_artifact_comment(session_id: str, body: dict) -> dict[str, Any]:
        """Write a Word comment into a .docx, anchored to one paragraph of the preview."""
        body = body or {}
        try:
            paragraph = int(body.get("paragraph", -1))
        except (TypeError, ValueError):
            paragraph = -1
        return manager.comment_artifact(
            session_id, str(body.get("path", "")), paragraph, str(body.get("text", "")), str(body.get("author", ""))
        )

    @app.post("/v1/sessions/{session_id}/artifacts/explain")
    def session_artifact_explain(session_id: str, body: dict) -> dict[str, Any]:
        """Plain-language notes for a script. A plain `def` on purpose: FastAPI runs it in
        its thread pool, so the blocking model call never stalls the event loop."""
        body = body or {}
        return manager.explain_artifact(
            session_id, str(body.get("path", "")), cached_only=bool(body.get("cached_only"))
        )

    @app.post("/v1/sessions/{session_id}/artifacts/references")
    def session_artifact_references(session_id: str, body: dict) -> dict[str, Any]:
        """The References tab's check. A plain `def` like explain: a check makes model calls
        and about a minute of lookups, which FastAPI's thread pool keeps off the event loop."""
        body = body or {}
        return manager.check_references(
            session_id,
            str(body.get("path", "")),
            cached_only=bool(body.get("cached_only")),
            fresh=bool(body.get("fresh")),
        )

    @app.post("/v1/sessions/{session_id}/artifacts/references/apply")
    async def session_artifact_references_apply(session_id: str, body: dict) -> dict[str, Any]:
        body = body or {}
        ids = body.get("ids") or []
        # Coercing anything else would turn "abc" into the ids a, b and c.
        if not isinstance(ids, list) or not all(isinstance(i, str) for i in ids):
            return {"ok": False, "error": "bad_ids"}
        # The claim is taken on the event loop, where every turn takes it, so a chat turn
        # cannot start between the file-hash check and the write.
        if not manager.try_mark_running(session_id):
            return {"ok": False, "error": "busy"}
        try:
            return await asyncio.to_thread(
                manager.apply_reference_fixes,
                session_id,
                str(body.get("path", "")),
                ids,
                str(body.get("hash", "")),
            )
        finally:
            manager.release_run_claim(session_id)

    @app.get("/v1/scholarly")
    def scholarly_settings() -> dict[str, Any]:
        return manager.get_scholarly()

    @app.post("/v1/scholarly")
    def scholarly_save(body: dict) -> dict[str, Any]:
        return manager.set_scholarly(str((body or {}).get("api_key") or ""))

    @app.get("/v1/script-keys")
    def script_keys_list() -> dict[str, Any]:
        return manager.get_script_keys()

    @app.post("/v1/script-keys")
    def script_keys_save(body: dict) -> dict[str, Any]:
        body = body or {}
        if body.get("env"):
            return manager.set_script_keys_from_env(str(body["env"]))
        return manager.set_script_key(str(body.get("name") or ""), str(body.get("value") or ""))

    @app.delete("/v1/script-keys/{name}")
    def script_keys_remove(name: str) -> dict[str, Any]:
        return manager.remove_script_key(name)

    @app.post("/v1/sessions/{session_id}/artifacts/reveal")
    def session_artifact_reveal(session_id: str, body: dict) -> dict[str, Any]:
        body = body or {}
        return manager.reveal_artifact(
            session_id, str(body.get("path", "")), str(body.get("mode", "reveal"))
        )

    @app.get("/v1/sessions/{session_id}/recovery")
    def session_recovery(session_id: str) -> dict[str, Any]:
        return {"recovery_points": manager.list_recovery_points(session_id)}

    @app.post("/v1/sessions/{session_id}/recovery/{transaction_id}/restore")
    def session_recovery_restore(session_id: str, transaction_id: str) -> dict[str, Any]:
        return manager.restore_recovery_point(session_id, transaction_id)

    @app.get("/v1/memory/graph")
    def memory_graph() -> dict[str, Any]:
        """Nodes + edges for the Memory graph view (declared before /{item_id})."""
        return manager.memory_graph()

    @app.get("/v1/memory/vault")
    def memory_vault() -> dict[str, Any]:
        """The markdown mirror's folder and its MEMORY.md (declared before /{item_id})."""
        return manager.memory_vault()

    @app.post("/v1/memory/vault/reveal")
    def memory_vault_reveal() -> dict[str, Any]:
        return manager.reveal_memory_vault()

    @app.get("/v1/memory")
    def memory(workspace: str | None = None, project_id: str | None = None) -> dict[str, Any]:
        return {"memory": manager.list_memory(workspace or None, project_id or None)}

    @app.post("/v1/memory")
    def add_memory(body: dict) -> dict[str, Any]:
        body = body or {}
        return manager.add_memory(
            str(body.get("content", "")),
            str(body.get("scope", "workspace")),
            workspace=(str(body["workspace"]) if body.get("workspace") else None),
            project_id=(str(body["project_id"]) if body.get("project_id") else None),
        )

    # Declared before the /{item_id} routes so "settings" can never be parsed as an id.
    @app.get("/v1/memory/settings")
    def memory_settings() -> dict[str, Any]:
        return manager.get_memory_settings()

    @app.put("/v1/memory/settings")
    def memory_settings_put(body: dict) -> dict[str, Any]:
        body = body or {}
        return manager.set_memory_settings(
            enabled=bool(body["enabled"]) if "enabled" in body else None,
            user_rules=str(body["user_rules"]) if "user_rules" in body else None,
        )

    @app.patch("/v1/memory/{item_id}")
    def memory_patch(item_id: int, body: dict) -> dict[str, Any]:
        return manager.update_memory(item_id, str((body or {}).get("content", "")))

    @app.delete("/v1/memory/{item_id}")
    def memory_delete(item_id: int) -> dict[str, Any]:
        return manager.delete_memory(item_id)

    @app.delete("/v1/memory")
    def memory_delete_all() -> dict[str, Any]:
        return manager.delete_all_memory()

    @app.post("/v1/chat/completions")
    def chat_completions(body: dict) -> dict[str, Any]:
        model = body.get("model", manager.model)
        turn = manager.provider_complete(
            model, body.get("messages", []), body.get("tools")
        )
        return _openai_response(model, turn)

    # -- MCP servers ------------------------------------------------------------
    @app.get("/v1/mcp")
    def mcp_list() -> dict[str, Any]:
        return {"servers": manager.list_mcp()}

    @app.post("/v1/mcp")
    def mcp_add(body: dict) -> dict[str, Any]:
        name = body.get("name")
        config = body.get("config")
        if not name or not isinstance(config, dict):
            return {"ok": False, "error": "name and config required"}
        return manager.add_mcp(name, config)

    @app.patch("/v1/mcp/{name}")
    def mcp_patch(name: str, body: dict) -> dict[str, Any]:
        return manager.patch_mcp(name, body or {})

    @app.delete("/v1/mcp/{name}")
    def mcp_delete(name: str) -> dict[str, Any]:
        return manager.delete_mcp(name)

    @app.get("/v1/mcp/{name}/tools")
    async def mcp_tools(name: str) -> dict[str, Any]:
        return await manager.mcp_tools(name)

    @app.post("/v1/mcp/{name}/connect")
    async def mcp_connect(name: str) -> dict[str, Any]:
        # Connect now. For `auth: oauth` servers the first connect opens the system
        # browser and waits on the loopback callback — that can take minutes, so it
        # runs as a background task; the GUI polls /v1/mcp for the status flip
        # (authorizing → connected | needs_auth + last_error).
        asyncio.create_task(manager.connect_mcp(name))
        return {"ok": True, "started": True}

    @app.post("/v1/mcp/{name}/signout")
    async def mcp_signout(name: str) -> dict[str, Any]:
        return await manager.signout_mcp(name)

    @app.get("/mcp/oauth/callback")
    async def mcp_oauth_callback(
        code: str = "", state: str = "", error: str = ""
    ) -> Any:
        # Loopback landing for the MCP OAuth browser flow (mcp/oauth.py). Browser-facing:
        # returns the same styled page as the managed-connector callbacks.
        from fastapi.responses import HTMLResponse

        from ..mcp import oauth as mcp_oauth

        if error:
            mcp_oauth.deliver_error(state or None)
            return HTMLResponse(
                _browser_page(
                    "Sign-in failed",
                    "The service reported an error. Return to MimiWork and try again.",
                    ok=False,
                    error=error,
                ),
                status_code=400,
            )
        if not code or not mcp_oauth.deliver_callback(code, state or None):
            return HTMLResponse(
                _browser_page(
                    "Nothing waiting for this sign-in",
                    "The sign-in may have timed out. Return to MimiWork and start it again.",
                    ok=False,
                ),
                status_code=400,
            )
        return HTMLResponse(
            _browser_page(
                "Connected",
                "Sign-in complete. You can close this tab and return to MimiWork.",
                ok=True,
            )
        )

    @app.post("/v1/mcp/reload")
    async def mcp_reload() -> dict[str, Any]:
        return await manager.reload_mcp()

    # -- connectors (Slack / Telegram / …) --------------------------------------
    @app.get("/v1/connectors")
    def connectors_list() -> dict[str, Any]:
        return {"connectors": manager.list_connectors()}

    async def _refresh_listeners_if_two_way(name: str) -> None:
        # New/removed creds only take effect when the platform socket reconnects (Socket Mode
        # authenticates at connect time) — hot-reload the listeners in-process so pasting
        # tokens works immediately, no sidecar restart (§19).
        from ..connectors.config import PLATFORMS

        if name in PLATFORMS:
            try:
                await manager.refresh_gateway()
            except Exception:
                pass  # a listener that fails to come up must not fail the save

    @app.post("/v1/connectors/{name}/connect")
    async def connector_connect(name: str, body: dict) -> dict[str, Any]:
        await sign_ins.cancel(name)
        fields = body.get("fields") if isinstance(body, dict) else None
        # experimental connectors require the caller to explicitly acknowledge the risk notice
        acknowledged = bool(isinstance(body, dict) and body.get("acknowledge_risk"))
        # token validation does a blocking HTTP call → keep it off the event loop
        result = await asyncio.to_thread(
            lambda: manager.connect_connector(
                name, fields or {}, acknowledged=acknowledged
            )
        )
        if result.get("ok"):
            await _refresh_listeners_if_two_way(name)
        return result

    @app.post("/v1/connectors/{name}/browser-connect")
    async def start_sign_in(name: str, history: bool = False) -> dict[str, Any]:
        return sign_ins.start(name, history=history)

    @app.get("/v1/connectors/{name}/browser-connect/{flow_id}")
    async def sign_in_status(name: str, flow_id: str) -> dict[str, Any]:
        return sign_ins.status(name, flow_id)

    @app.delete("/v1/connectors/{name}/browser-connect/{flow_id}")
    async def cancel_sign_in(name: str, flow_id: str) -> dict[str, Any]:
        await sign_ins.cancel(name, flow_id)
        return {"ok": True}

    @app.post("/v1/connectors/{name}/mcp-connect")
    async def connector_mcp_connect(name: str) -> dict[str, Any]:
        # One-click connect for an MCP-backed connector: the browser OAuth flow can
        # take minutes, so it runs in the background; the GUI polls /v1/connectors
        # until the card flips to connected (mode "mcp").
        from ..connectors.descriptors import get_descriptor

        d = get_descriptor(name)
        if d is None or not d.mcp_url:
            return {"ok": False, "error": f"{name} has no MCP connect path"}
        asyncio.create_task(manager.mcp_connect_connector(name))
        return {"ok": True, "started": True}

    @app.post("/v1/connectors/{name}/disconnect")
    async def connector_disconnect(name: str) -> dict[str, Any]:
        await sign_ins.cancel(name)
        result = manager.disconnect_connector(name)
        if name == "email":
            # Mail must not keep a logged-in connection, or anyone's mail on disk, for a
            # mailbox the user has disconnected. Done after the stored login is gone, so the
            # sync pass it stops cannot log in again, and off the event loop: it waits for
            # that pass and logs out politely, and neither may hold up every other request.
            await asyncio.to_thread(manager.mail.forget)
        await _refresh_listeners_if_two_way(name)
        return result


    @app.get("/v1/connectors/slack/status")
    async def slack_status() -> dict[str, Any]:
        """Connection status for Slack browser sign-in or Socket Mode."""
        return manager.slack_status()


    @app.get("/v1/connectors/github/status")
    async def github_status() -> dict[str, Any]:
        """GitHub PAT connection health (manual credentials)."""
        return manager.github_status()

    @app.post("/v1/connectors/gmail/accounts/{email}/disconnect")
    async def gmail_account_disconnect(email: str) -> dict[str, Any]:
        """Drop ONE mailbox; the default pointer moves to the next account."""
        from ..connectors import gmail_accounts

        return gmail_accounts.disconnect_account(manager.secrets, email)

    @app.post("/v1/connectors/gmail/accounts/{email}/default")
    def gmail_account_default(email: str) -> dict[str, Any]:
        from ..connectors import gmail_accounts

        return gmail_accounts.set_default(manager.secrets, email)

    @app.patch("/v1/connectors/gmail/filters")
    def gmail_filters(body: dict) -> dict[str, Any]:
        """Replace the "Never show agents" lists. Enforced in the local tool
        layer; agents see silent omissions, the user sees counts + audit."""
        from ..connectors import gmail_accounts

        senders = body.get("senders") if isinstance(body, dict) else None
        labels = body.get("labels") if isinstance(body, dict) else None
        if senders is not None and not isinstance(senders, list):
            return {"ok": False, "error": "senders must be a list"}
        if labels is not None and not isinstance(labels, list):
            return {"ok": False, "error": "labels must be a list"}
        return gmail_accounts.set_filters(manager.secrets, senders, labels)

    @app.post("/v1/connectors/google_calendar/accounts/{email}/disconnect")
    async def gcal_account_disconnect(email: str) -> dict[str, Any]:
        """Drop ONE Google Calendar account; the default pointer moves on."""
        from ..connectors import gcal_accounts

        return gcal_accounts.disconnect_account(manager.secrets, email)

    @app.post("/v1/connectors/google_calendar/accounts/{email}/default")
    def gcal_account_default(email: str) -> dict[str, Any]:
        from ..connectors import gcal_accounts

        return gcal_accounts.set_default(manager.secrets, email)

    @app.post("/v1/connectors/hubspot/portals/{hub_id}/disconnect")
    async def hubspot_portal_disconnect(hub_id: str) -> dict[str, Any]:
        from ..connectors import hubspot_portals

        return hubspot_portals.disconnect_portal(manager.secrets, hub_id)

    @app.post("/v1/connectors/hubspot/portals/{hub_id}/default")
    def hubspot_portal_default(hub_id: str) -> dict[str, Any]:
        from ..connectors import hubspot_portals

        return hubspot_portals.set_default(manager.secrets, hub_id)

    @app.post("/v1/connectors/{name}/accounts/{account_id}/disconnect")
    async def account_disconnect(name: str, account_id: str) -> dict[str, Any]:
        """Generic per-account disconnect for account-patterned connectors
        (batch 2+). Gmail/Calendar keep their specific email routes."""
        from ..connectors import accounts

        if not accounts.is_account_connector(name):
            return {"ok": False, "error": "not a multi-account connector"}
        await sign_ins.cancel(name)
        result = accounts.disconnect_account(manager.secrets, name, account_id)
        if name == "email" and result.get("ok"):
            await asyncio.to_thread(manager.mail.forget, account_id)
        return result

    @app.post("/v1/connectors/{name}/accounts/{account_id}/default")
    def account_default(name: str, account_id: str) -> dict[str, Any]:
        from ..connectors import accounts

        if not accounts.is_account_connector(name):
            return {"ok": False, "error": "not a multi-account connector"}
        return accounts.set_default(manager.secrets, name, account_id)

    @app.patch("/v1/connectors/hubspot/hidden-fields")
    def hubspot_hidden_fields(body: dict) -> dict[str, Any]:
        """Replace the hidden-fields denylist (property names stripped from every
        record agents read — model-facing policy, not a human ACL)."""
        from ..connectors import hubspot_portals

        fields = body.get("hidden_fields") if isinstance(body, dict) else None
        if not isinstance(fields, list):
            return {"ok": False, "error": "hidden_fields must be a list"}
        return hubspot_portals.set_hidden_fields(manager.secrets, fields)

    @app.post("/v1/connectors/{name}/unauthorized/{item_id}")
    async def connector_unauthorized_resolve(
        name: str, item_id: str, body: dict
    ) -> dict[str, Any]:
        # Resolve a parked unauthorized message: dismiss / allow / allow_deliver (§19).
        action = str((body or {}).get("action", "")).strip()
        return await manager.resolve_unauthorized(name, item_id, action)

    # -- QualiTaTi account: sign-in + credits -----------------------------
    # All optional: the app is fully functional signed out (manual token paste
    # stays available for every connector, before and after sign-in).








    @app.patch("/v1/connectors/{name}/tools")
    def connector_tools_patch(name: str, body: dict) -> dict[str, Any]:
        enabled = (body or {}).get("enabled")
        if not isinstance(enabled, dict):
            return {"ok": False, "error": "enabled map required"}
        return manager.update_connector_tools(name, enabled)

    @app.post("/v1/connectors/{name}/allow")
    def connector_allow(name: str, body: dict) -> dict[str, Any]:
        # `team_id` scopes the edit to one workspace (managed relay); absent → flat list.
        # `name` (optional) seeds the people directory so a directory-picked user's
        # chip shows their display name before they've ever sent a message.
        return manager.allow_user(
            name,
            str(body.get("user_id", "")),
            str(body.get("team_id", "")) or None,
            display_name=str(body.get("name", "")),
        )

    @app.get("/v1/connectors/slack/workspaces/{team_id}/directory")
    async def slack_directory(
        team_id: str, q: str = "", limit: int = 25
    ) -> dict[str, Any]:
        """Workspace member roster for the people picker (team_id "default" =
        the manual Socket-Mode workspace). Cached locally; never leaves this machine."""
        from ..connectors import slack_directory as roster

        return await asyncio.to_thread(
            lambda: roster.list_members(manager.secrets, team_id, q, limit)
        )

    @app.get("/v1/connectors/slack/workspaces/{team_id}/channels")
    async def slack_channels(
        team_id: str, q: str = "", limit: int = 25
    ) -> dict[str, Any]:
        """Channel roster for the channel typeahead: all public channels, private
        ones only where the bot is a member (Slack API constraint)."""
        from ..connectors import slack_directory as roster

        return await asyncio.to_thread(
            lambda: roster.list_channels(manager.secrets, team_id, q, limit)
        )

    @app.post("/v1/connectors/{name}/disallow")
    def connector_disallow(name: str, body: dict) -> dict[str, Any]:
        return manager.disallow_user(
            name, str(body.get("user_id", "")), str(body.get("team_id", "")) or None
        )

    @app.post("/v1/connectors/slack/approval-owners/add")
    def slack_approval_owner_add(body: dict) -> dict[str, Any]:
        return manager.set_slack_approval_owner(
            str(body.get("user_id", "")),
            add=True,
            display_name=str(body.get("name", "")),
        )

    @app.post("/v1/connectors/slack/approval-owners/remove")
    def slack_approval_owner_remove(body: dict) -> dict[str, Any]:
        return manager.set_slack_approval_owner(
            str(body.get("user_id", "")), add=False
        )

    # -- audit / browser observability ------------------------------------------
    @app.get("/v1/audit")
    def audit_list(
        limit: int = 100,
        session_id: str | None = None,
        connector: str | None = None,
        tool: str | None = None,
    ) -> dict[str, Any]:
        return {
            "events": manager.list_audit(
                limit=limit, session_id=session_id, connector=connector, tool=tool
            )
        }

    @app.get("/v1/browser/state")
    def browser_state_get(session_id: str = "") -> dict[str, Any]:
        return manager.browser_state(session_id)

    @app.post("/v1/browser/screenshot")
    def browser_screenshot_post(session_id: str) -> dict[str, Any]:
        return manager.browser_screenshot(session_id)

    @app.post("/v1/browser/close")
    def browser_close_post(session_id: str) -> dict[str, Any]:
        return manager.browser_close(session_id)

    def _window_picker_request(request: Request) -> None:
        # A window list can expose private titles. Only the authenticated GUI
        # picker needs it. Never offer enumeration or selection as model tools.
        if (
            not _request_authenticated(request)
            or request.headers.get("x-mimiwork-window") != "user"
            or not _origin_allowed(request.headers.get("origin"))
        ):
            raise HTTPException(403, "Use the window picker in MimiWork.")

    @app.get("/v1/sessions/{session_id}/computer")
    def computer_state_get(session_id: str) -> dict[str, Any]:
        return manager.computer_state(session_id)

    @app.get("/v1/sessions/{session_id}/computer/windows")
    def computer_windows_get(session_id: str, request: Request) -> dict[str, Any]:
        _window_picker_request(request)
        return manager.computer_windows(session_id)

    @app.post("/v1/sessions/{session_id}/computer")
    async def computer_share_post(session_id: str, request: Request, body: dict) -> dict[str, Any]:
        _window_picker_request(request)
        window_id = body.get("window_id")
        if not isinstance(window_id, str):
            raise HTTPException(400, "Choose a window or stop sharing.")
        return await manager.share_window(session_id, window_id)

    # -- web search -------------------------------------------------------------
    @app.get("/v1/web-search")
    def web_search_get() -> dict[str, Any]:
        return manager.get_web_search()

    @app.post("/v1/web-search")
    def web_search_set(body: dict) -> dict[str, Any]:
        provider = (body or {}).get("provider", "")
        if not provider:
            return {"ok": False, "error": "provider required"}
        return manager.set_web_search(provider, (body or {}).get("api_key"))

    # -- QualiTaTi account ------------------------------------------------------
    # Sign in once per SITE (QualiTaTi global, 质见中国); a personal API key is minted
    # and that site's model provider is configured to spend the account's credits.
    # All calls run off the event loop — they do blocking network I/O.
    def _qt_site(value: Any) -> str:
        from ..qualitati import SITES

        site = str(value or "global").strip().lower()
        if site not in SITES:
            raise HTTPException(status_code=400, detail="unknown QualiTaTi site")
        return site

    @app.get("/v1/qualitati/status")
    async def qualitati_status(site: str = "global") -> dict[str, Any]:
        return await asyncio.to_thread(manager.qualitati_status, _qt_site(site))

    @app.get("/v1/qualitati/footprint")
    async def qualitati_footprint(site: str = "global") -> dict[str, Any]:
        """Measured carbon/water footprint of the Mimi service (Scaleway data)."""
        return await asyncio.to_thread(manager.qualitati_footprint, _qt_site(site))

    @app.get("/v1/qualitati/credits")
    async def qualitati_credits(limit: int = 50, site: str = "global") -> dict[str, Any]:
        """What MimiWork has spent from the signed-in QualiTaTi account."""
        return await asyncio.to_thread(manager.qualitati_credits, limit, 0, _qt_site(site))

    @app.get("/v1/qualitati/region")
    async def qualitati_region(site: str = "global") -> dict[str, Any]:
        """The account's Mimi model region (GDPR Paris vs default US)."""
        return await asyncio.to_thread(manager.qualitati_region, _qt_site(site))

    @app.put("/v1/qualitati/region")
    async def qualitati_set_region(body: dict) -> dict[str, Any]:
        b = body or {}
        return await asyncio.to_thread(
            manager.qualitati_set_region, b.get("region", ""), _qt_site(b.get("site"))
        )

    @app.post("/v1/qualitati/login")
    async def qualitati_login(body: dict) -> dict[str, Any]:
        b = body or {}
        return await asyncio.to_thread(
            manager.qualitati_login, b.get("username", ""), b.get("password", ""), _qt_site(b.get("site"))
        )

    @app.post("/v1/qualitati/register")
    async def qualitati_register(body: dict) -> dict[str, Any]:
        b = body or {}
        return await asyncio.to_thread(
            manager.qualitati_register,
            b.get("username", ""),
            b.get("email", ""),
            b.get("password", ""),
            b.get("referrer_code", "") or "",
            _qt_site(b.get("site")),
        )

    @app.post("/v1/qualitati/verify-mfa")
    async def qualitati_verify_mfa(body: dict) -> dict[str, Any]:
        b = body or {}
        return await asyncio.to_thread(manager.qualitati_verify_mfa, b.get("code", ""), _qt_site(b.get("site")))

    @app.get("/v1/qualitati/social")
    async def qualitati_social_providers(site: str = "global") -> dict[str, Any]:
        return await asyncio.to_thread(manager.qualitati_social_providers, _qt_site(site))

    @app.post("/v1/qualitati/social/start")
    async def qualitati_social_start(body: dict) -> dict[str, Any]:
        b = body or {}
        return await asyncio.to_thread(
            manager.qualitati_social_start, str(b.get("provider") or ""), _qt_site(b.get("site"))
        )

    @app.get("/v1/qualitati/social/poll")
    def qualitati_social_poll() -> dict[str, Any]:
        return manager.qualitati_social_poll()

    @app.get("/qualitati/social/callback")
    async def qualitati_social_callback(code: str = "", error: str = "") -> Any:
        from fastapi.responses import HTMLResponse

        out = await asyncio.to_thread(manager.qualitati_social_callback, code, error)
        if out.get("ok"):
            return HTMLResponse(
                _browser_page("Signed in", "You are signed in to QualiTaTi. You can close this tab and return to MimiWork.")
            )
        return HTMLResponse(
            _browser_page("Sign-in did not finish", str(out.get("error") or ""), ok=False), status_code=400
        )

    @app.post("/v1/qualitati/reconnect")
    def qualitati_reconnect(site: str = "global") -> dict[str, Any]:
        """Signed in but the Mimi models aren't offered: mint the gateway key again."""
        return manager.qualitati_reconnect(_qt_site(site))

    @app.post("/v1/qualitati/logout")
    async def qualitati_logout(site: str = "global") -> dict[str, Any]:
        return await asyncio.to_thread(manager.qualitati_logout, _qt_site(site))

    # -- model providers (OpenAI, Ollama, …) ------------------------------------
    @app.get("/v1/providers")
    def providers_get() -> list[dict[str, Any]]:
        return manager.get_providers()

    @app.post("/v1/providers")
    def providers_set(body: dict) -> dict[str, Any]:
        name = (body or {}).get("name", "")
        if not name:
            return {"ok": False, "error": "name required"}
        return manager.set_provider(name, (body or {}).get("fields"))

    @app.delete("/v1/providers/{name}")
    def providers_remove(name: str) -> dict[str, Any]:
        return manager.remove_provider(name)

    @app.post("/v1/providers/{name}/models/refresh")
    def refresh_provider_models(name: str) -> dict[str, Any]:
        return manager.refresh_provider_models(name)

    @app.post("/v1/providers/verify")
    async def providers_verify(body: dict) -> dict[str, Any]:
        # Live read-only credential check (sync httpx) — run off the event loop.
        name = (body or {}).get("name", "") or "openai"
        return await asyncio.to_thread(
            manager.verify_provider, name, (body or {}).get("fields")
        )

    @app.post("/v1/models/test")
    async def models_test(body: dict) -> dict[str, Any]:
        """One tiny completion through a specific model — the Test button next to the
        QualiTaTi tiers. Off the event loop: providers are sync httpx."""
        return await asyncio.to_thread(
            manager.test_model, str((body or {}).get("model", ""))
        )

    # -- settings (model API key) -----------------------------------------------
    @app.get("/v1/settings")
    def settings_get() -> dict[str, Any]:
        return manager.get_settings()

    @app.post("/v1/settings/model-key")
    def settings_set_model_key(body: dict) -> dict[str, Any]:
        return manager.set_model_key((body or {}).get("api_key", ""))

    @app.post("/v1/settings/default-model")
    def settings_set_default_model(body: dict) -> dict[str, Any]:
        return manager.set_default_model((body or {}).get("model", ""))

    @app.post("/v1/settings/models/add")
    def settings_models_add(body: dict) -> dict[str, Any]:
        return manager.add_model((body or {}).get("model", ""))

    @app.post("/v1/settings/models/remove")
    def settings_models_remove(body: dict) -> dict[str, Any]:
        return manager.remove_model((body or {}).get("model", ""))

    @app.post("/v1/report")
    def report_problem(body: dict) -> dict[str, Any]:
        """"Report this problem": mail the error + log tail to the QualiTaTi team."""
        from ..qualitati import report_problem as _report
        from ..qualitati import tool_site

        body = body or {}
        error = str(body.get("error", "")).strip()
        if not error:
            return {"ok": False, "error": "nothing to report"}
        return _report(
            manager.secrets, error, str(body.get("context", "")), tool_site(manager.secrets)
        )

    @app.get("/v1/about")
    async def about() -> dict[str, Any]:
        """Version, model catalogue size, recent releases, maintainer — the
        evidence behind "this is maintained and current"."""
        return await asyncio.to_thread(manager.about)

    @app.post("/v1/settings/language")
    def settings_set_language(body: dict) -> dict[str, Any]:
        return manager.set_language(str((body or {}).get("value", "en")))

    @app.post("/v1/settings/tour-seen")
    def settings_set_tour_seen(body: dict) -> dict[str, Any]:
        return manager.set_tour_seen(bool((body or {}).get("value", True)))

    @app.post("/v1/settings/onboarded")
    def settings_set_onboarded(body: dict) -> dict[str, Any]:
        return manager.set_onboarded(bool((body or {}).get("value", True)))

    @app.post("/v1/settings/default-folder")
    def settings_set_default_folder(body: dict) -> dict[str, Any]:
        """The folder new conversations start with. Empty path clears it."""
        body = body or {}
        return manager.set_default_folder(
            str(body.get("path", "")), bool(body.get("writable", True))
        )

    @app.post("/v1/settings/experimental-connectors")
    def settings_set_experimental(body: dict) -> dict[str, Any]:
        return manager.set_experimental_connectors(bool((body or {}).get("value")))

    @app.post("/v1/settings/surfaces")
    def settings_set_surfaces(body: dict) -> dict[str, Any]:
        b = body or {}
        return manager.set_surfaces(chat=b.get("chat"), code=b.get("code"))

    @app.post("/v1/settings/scratch-base")
    def settings_set_scratch_base(body: dict) -> dict[str, Any]:
        return manager.set_scratch_base(str((body or {}).get("path", "")))

    @app.post("/v1/settings/nav-layout")
    def settings_set_nav_layout(body: dict) -> dict[str, Any]:
        return manager.set_nav_layout(str((body or {}).get("nav_layout", "")))

    @app.post("/v1/settings/sessions-peek")
    def settings_set_sessions_peek(body: dict) -> dict[str, Any]:
        # Sidebar: sessions shown per group before "Show more" (owner ask, 2026-07-03).
        return manager.set_sessions_peek((body or {}).get("sessions_peek", 5))

    @app.post("/v1/settings/context-bar")
    def settings_set_context_bar(body: dict) -> dict[str, Any]:
        # Composer: show the context-window fill bar, or just the popover (owner ask).
        return manager.set_context_bar((body or {}).get("context_bar", True))

    # Coding agents (Connectors > Coding agents): Claude Code, Codex and opencode connect like any
    # other tool — installed, signed in, tested, with the model and effort they will use.
    def _coding_agent(key: str) -> str:
        from ..tools.delegate import AGENTS

        if key not in AGENTS:
            raise HTTPException(status_code=404, detail="unknown coding agent")
        return key

    @app.get("/v1/coding-agents")
    async def coding_agents_list(refresh: bool = False) -> dict[str, Any]:
        from ..tools.delegate import AGENTS, agent_status

        # A slow provider should not postpone every other CLI's model check.
        agents = await asyncio.gather(*(asyncio.to_thread(agent_status, k, refresh=refresh) for k in AGENTS))
        return {"agents": agents}

    @app.get("/v1/coding-agents/runs")
    def coding_agent_runs() -> dict[str, Any]:
        from ..tools.delegate import recent_runs

        return {"runs": recent_runs()}

    @app.post("/v1/coding-agents/{key}/settings")
    def coding_agent_settings(key: str, body: dict) -> dict[str, Any]:
        from ..tools.delegate import save_settings

        b = body or {}
        keep = b.get("keep_hooks")
        return save_settings(
            _coding_agent(key), str(b.get("model") or ""), str(b.get("effort") or ""),
            keep_hooks=None if keep is None else bool(keep),
        )

    @app.post("/v1/coding-agents/{key}/test")
    def coding_agent_test(key: str) -> dict[str, Any]:
        from ..tools.delegate import try_agent

        return try_agent(_coding_agent(key))

    @app.post("/v1/coding-agents/{key}/sign-in")
    def coding_agent_sign_in(key: str) -> dict[str, Any]:
        from ..tools.delegate import sign_in

        return sign_in(_coding_agent(key))

    @app.post("/v1/settings/pdf")
    def settings_set_pdf(body: dict) -> dict[str, Any]:
        # Token savings (owner ask, 2026-07-17): fallback mode for models without native
        # PDF support + attach-time page/size thresholds.
        b = body or {}
        return manager.set_pdf_settings(
            fallback=b.get("pdf_fallback"),
            max_pages=b.get("pdf_max_pages"),
            max_mb=b.get("pdf_max_mb"),
        )

    @app.post("/v1/settings/compaction")
    def settings_set_compaction(body: dict) -> dict[str, Any]:
        # Auto-compaction overrides (OPE-27): threshold % of the context window, the
        # absolute token cap, and the summarizer-model pin ("" → session's own model).
        b = body or {}
        return manager.set_compaction_settings(
            threshold_pct=b.get("compaction_threshold_pct"),
            cap_tokens=b.get("compaction_cap_tokens"),
            model=b.get("compaction_model"),
        )

    @app.post("/v1/attachments/inspect-pdf")
    def attachments_inspect_pdf(body: dict) -> dict[str, Any]:
        # Attach-time page/size probe for the composer's threshold check. Local only.
        from ..pdf_support import inspect

        return inspect(str((body or {}).get("data_url", "")))

    # -- direct-message routing -------------------------------------------------
    @app.get("/v1/messaging/dm-route")
    def dm_route_get() -> dict[str, Any]:
        return {"dm_session": manager.dm_session()}

    @app.post("/v1/messaging/dm-route")
    def dm_route_set(body: dict) -> dict[str, Any]:
        # A falsy session_id clears the designation (DMs then park as unrouted).
        return manager.set_dm_session((body or {}).get("session_id", ""))

    if os.environ.get("COWORKER_DEBUG_INJECT") == "1":
        # Dev-only (env-gated, localhost): feed a message through the real inbound path so the
        # messaging stack can be exercised without a live bot connection. Not registered otherwise.
        @app.post("/v1/_debug/inject_inbound")
        async def debug_inject_inbound(body: dict) -> dict[str, Any]:
            from ..connectors.base import MessageEvent, SessionSource

            event = MessageEvent(
                text=str((body or {}).get("text", "")),
                source=SessionSource(
                    platform=str(body.get("platform", "slack")),
                    chat_id=str(body.get("chat_id", "C0BD7KZ1AH5")),
                    user_id=str(body.get("user_id", "U07JK68S4BH")),
                    user_name=str(body.get("user_name", "tester")),
                    chat_type=str(body.get("chat_type", "channel")),
                    chat_name=str(body.get("chat_name", "")) or None,
                    thread_id=str(body.get("thread_ts", "")) or None,
                    team_id=str(body.get("team_id", "")) or None,
                ),
                message_id=str(body.get("ts", "")) or None,
                # §31 mention router: the flag is normally computed from the raw Slack text
                # at mapping time; the injector sets it directly.
                mentions_me=bool(body.get("mentions_me")),
            )
            await manager._dispatch_inbound(event)
            return {"ok": True}

    # -- automations (scheduled tasks) ------------------------------------------
    @app.get("/v1/automations")
    def automations_list() -> dict[str, Any]:
        return manager.list_automations()

    @app.post("/v1/automations")
    def automations_create(body: dict) -> dict[str, Any]:
        return manager.create_automation(body or {})

    @app.get("/v1/automations/{task_id}")
    def automation_get(task_id: str) -> dict[str, Any]:
        return manager.get_automation(task_id)

    @app.patch("/v1/automations/{task_id}")
    def automation_update(task_id: str, body: dict) -> dict[str, Any]:
        return manager.update_automation(task_id, body or {})

    @app.delete("/v1/automations/{task_id}")
    def automation_delete(task_id: str) -> dict[str, Any]:
        return manager.delete_automation(task_id)

    # -- agent systems (Agents section) ------------------------------------------
    @app.get("/v1/agent-systems")
    def agent_systems_list() -> dict[str, Any]:
        return manager.list_agent_systems()

    @app.get("/v1/agent-systems/patterns")
    def agent_systems_patterns() -> list[dict[str, Any]]:
        return manager.agent_system_patterns()

    @app.post("/v1/agent-systems")
    def agent_system_create(body: dict) -> dict[str, Any]:
        return manager.create_agent_system(body or {})

    @app.get("/v1/agent-systems/{system_id}")
    def agent_system_get(system_id: str) -> dict[str, Any]:
        return manager.get_agent_system(system_id)

    @app.patch("/v1/agent-systems/{system_id}")
    def agent_system_update(system_id: str, body: dict) -> dict[str, Any]:
        return manager.update_agent_system(system_id, body or {})

    @app.delete("/v1/agent-systems/{system_id}")
    def agent_system_delete(system_id: str) -> dict[str, Any]:
        return manager.delete_agent_system(system_id)

    @app.post("/v1/agent-systems/{system_id}/export")
    def agent_system_export(system_id: str) -> dict[str, Any]:
        return manager.export_agent_system(system_id)

    @app.get("/v1/agent-systems/{system_id}/runs")
    def agent_system_runs(system_id: str) -> dict[str, Any]:
        return manager.list_agent_system_runs(system_id)

    @app.get("/v1/agent-systems/{system_id}/runs/{run_id}")
    def agent_system_run(system_id: str, run_id: str) -> dict[str, Any]:
        return manager.get_agent_system_run(system_id, run_id)

    # -- mail (the Mail section) -----------------------------------------------------
    class MailboxDisconnected(Exception):
        pass

    def mailbox(account: str = ""):
        with manager.mail.request(account) as box:
            if box is None:
                raise MailboxDisconnected
            yield box

    @app.exception_handler(MailboxDisconnected)
    async def mail_not_connected(request: Request, error: Exception):
        return JSONResponse({"ok": False, "error": "Email is not connected.", "threads": []})

    @app.post("/v1/mail/sources")
    def mail_sources(body: dict, box=Depends(mailbox)) -> dict[str, Any]:
        from ..mail.sources import lookup
        return lookup(manager.secrets, body)

    @app.get("/v1/mail/status")
    def mail_status(account: str = "") -> dict[str, Any]:
        return manager.mail.status(account)

    @app.post("/v1/mail/sync")
    def mail_sync(box=Depends(mailbox)) -> dict[str, Any]:
        return box.sync()

    @app.get("/v1/mail/threads")
    def mail_threads(tab: str = "all", box=Depends(mailbox)) -> dict[str, Any]:
        return box.threads(tab)

    @app.get("/v1/mail/writing")
    def mail_writing_styles(box=Depends(mailbox)) -> dict[str, Any]:
        return box.writing_styles()

    @app.put("/v1/mail/writing")
    def mail_save_writing_style(body: dict, box=Depends(mailbox)) -> dict[str, Any]:
        return box.put_writing_style(body.get("audience"), body.get("style"))

    @app.post("/v1/mail/writing/examples")
    def mail_writing_examples(body: dict, box=Depends(mailbox)) -> dict[str, Any]:
        return box.suggest_writing_style(body.get("keys"))

    @app.get("/v1/mail/settings")
    def mail_settings(box=Depends(mailbox)) -> dict[str, Any]:
        return box.settings()

    @app.put("/v1/mail/settings")
    def mail_settings_put(body: dict, box=Depends(mailbox)) -> dict[str, Any]:
        return box.put_settings(body)

    @app.get("/v1/mail/threads/{key}")
    def mail_thread(key: str, box=Depends(mailbox)) -> dict[str, Any]:
        return box.thread(key)

    @app.post("/v1/mail/threads/{key}/read")
    def mail_thread_read(key: str, body: dict, box=Depends(mailbox)) -> dict[str, Any]:
        return box.mark_thread(key, bool((body or {}).get("read", True)))

    @app.post("/v1/mail/threads/{key}/archive")
    def mail_thread_archive(key: str, box=Depends(mailbox)) -> dict[str, Any]:
        return box.archive(key)

    @app.post("/v1/mail/threads/{key}/bin")
    def mail_thread_bin(key: str, box=Depends(mailbox)) -> dict[str, Any]:
        return box.bin(key)

    @app.post("/v1/mail/threads/{key}/undo")
    def mail_thread_put_back(key: str, box=Depends(mailbox)) -> dict[str, Any]:
        return box.put_back(key)

    @app.get("/v1/mail/people")
    def mail_people(box=Depends(mailbox)) -> dict[str, Any]:
        return box.people()

    @app.get("/v1/mail/bin")
    def mail_binned(box=Depends(mailbox)) -> dict[str, Any]:
        return box.binned()

    @app.post("/v1/mail/message/restore")
    def mail_message_restore(body: dict, box=Depends(mailbox)) -> dict[str, Any]:
        body = body if isinstance(body, dict) else {}
        return box.restore(str(body.get("folder") or ""), body.get("uid") or 0)

    @app.get("/v1/mail/message")
    def mail_message(folder: str = "", uid: int = 0, box=Depends(mailbox)) -> dict[str, Any]:
        return box.message(folder, uid)

    @app.post("/v1/mail/message/read")
    def mail_message_read(body: dict, box=Depends(mailbox)) -> dict[str, Any]:
        body = body or {}
        return box.mark_message_read(str(body.get("folder") or ""), body.get("uid") or 0)

    @app.get("/v1/mail/search")
    def mail_search(q: str = "", box=Depends(mailbox)) -> dict[str, Any]:
        return box.search(q)

    @app.post("/v1/mail/attachments/save")
    def mail_attachment_save(body: dict, box=Depends(mailbox)) -> dict[str, Any]:
        body = body or {}
        return box.save_attachment(
            str(body.get("folder") or ""), body.get("uid") or 0, body.get("index", -1)
        )

    @app.post("/v1/mail/attachments/reveal")
    def mail_attachment_reveal(body: dict, box=Depends(mailbox)) -> dict[str, Any]:
        """Show a file saved from an email in the file manager. Never opened from here: it
        came from someone else, and opening it is the user's to do."""
        target = box.saved(str((body or {}).get("path") or ""))
        return _os_reveal(target) if target else {"ok": False, "error": "This file is no longer there."}

    @app.get("/v1/mail/threads/{key}/comments")
    def mail_comments(key: str, box=Depends(mailbox)) -> dict[str, Any]:
        return box.comments(key)

    @app.put("/v1/mail/threads/{key}/comments")
    def mail_comments_put(key: str, body: dict, box=Depends(mailbox)) -> dict[str, Any]:
        body = body or {}
        return box.put_comments(key, body.get("comments"), body.get("note"))

    @app.post("/v1/mail/reply")
    def mail_reply(body: dict, box=Depends(mailbox)) -> dict[str, Any]:
        body = body or {}
        return box.write_reply(
            str(body.get("id") or ""), str(body.get("guidance") or ""),
            audience=body.get("audience", "default"), answers=body.get("answers"), context=body.get("context", ""),
        )

    @app.get("/v1/mail/drafts")
    def mail_drafts(box=Depends(mailbox)) -> dict[str, Any]:
        return box.drafts()

    @app.post("/v1/mail/drafts")
    def mail_draft_create(body: dict, box=Depends(mailbox)) -> dict[str, Any]:
        body = body or {}
        folder, uid = str(body.get("folder") or ""), body.get("uid") or 0
        if body.get("forward"):
            return box.forward(folder, uid)
        return box.create_draft(folder, uid, bool(body.get("reply_all")))

    @app.post("/v1/mail/drafts/{draft_id}/files")
    def mail_draft_attach(draft_id: str, body: dict, box=Depends(mailbox)) -> dict[str, Any]:
        return box.attach(draft_id, body.get("name"), body.get("data_url"))

    @app.delete("/v1/mail/drafts/{draft_id}/files/{file_id}")
    def mail_draft_detach(draft_id: str, file_id: str, box=Depends(mailbox)) -> dict[str, Any]:
        return box.detach(draft_id, file_id)

    @app.get("/v1/mail/drafts/{draft_id}")
    def mail_draft(draft_id: str, box=Depends(mailbox)) -> dict[str, Any]:
        return box.draft(draft_id)

    @app.put("/v1/mail/drafts/{draft_id}")
    def mail_draft_put(draft_id: str, body: dict, box=Depends(mailbox)) -> dict[str, Any]:
        return box.update_draft(draft_id, body)

    @app.delete("/v1/mail/drafts/{draft_id}")
    def mail_draft_delete(draft_id: str, box=Depends(mailbox)) -> dict[str, Any]:
        return box.delete_draft(draft_id)

    @app.post("/v1/mail/drafts/{draft_id}/send")
    def mail_draft_send(draft_id: str, body: dict, box=Depends(mailbox)) -> dict[str, Any]:
        return box.send_draft(draft_id, reviewed=body)

    # -- apps (Mimi-written HTML tools) -------------------------------------------
    @app.get("/v1/apps")
    def apps_list() -> dict[str, Any]:
        return manager.list_apps()

    @app.get("/v1/apps/builtin")
    def apps_builtin() -> list[dict[str, Any]]:
        from ..apps.store import builtin_starters

        return builtin_starters()

    @app.post("/v1/apps")
    def apps_import(body: dict) -> dict[str, Any]:
        return manager.import_app(body or {})

    @app.get("/v1/apps/{app_id}")
    def app_get(app_id: str) -> dict[str, Any]:
        return manager.get_app(app_id)

    @app.patch("/v1/apps/{app_id}")
    def app_update(app_id: str, body: dict) -> dict[str, Any]:
        return manager.update_app(app_id, body or {})

    @app.delete("/v1/apps/{app_id}")
    def app_delete(app_id: str) -> dict[str, Any]:
        return manager.delete_app(app_id)

    @app.post("/v1/apps/{app_id}/ask")
    def app_ask(app_id: str, body: dict) -> dict[str, Any]:
        body = body or {}
        return manager.app_ask(app_id, str(body.get("prompt") or ""), str(body.get("system") or ""))

    @app.get("/v1/apps/{app_id}/state")
    def app_state(app_id: str) -> dict[str, Any]:
        return manager.app_state(app_id)

    @app.put("/v1/apps/{app_id}/state")
    def app_state_put(app_id: str, body: dict) -> dict[str, Any]:
        return manager.set_app_state(app_id, (body or {}).get("state"))

    @app.post("/v1/apps/{app_id}/revert")
    def app_revert(app_id: str) -> dict[str, Any]:
        return manager.revert_app(app_id)

    @app.post("/v1/apps/{app_id}/export")
    def app_export(app_id: str) -> dict[str, Any]:
        return manager.export_app(app_id)

    @app.post("/v1/apps/{app_id}/file")
    def app_save_file(app_id: str, body: dict) -> dict[str, Any]:
        body = body or {}
        return manager.save_app_file(app_id, str(body.get("name") or ""), str(body.get("text") or ""))

    @app.post("/v1/automations/{task_id}/revise")
    def automation_revise(task_id: str, body: dict) -> dict[str, Any]:
        """Feedback on one node of the flow diagram, folded into the instructions."""
        body = body or {}
        return manager.revise_automation(
            task_id, str(body.get("node") or ""), str(body.get("comment") or "")
        )

    @app.get("/v1/blueprints/builtin")
    def builtin_blueprint_list() -> list[dict[str, Any]]:
        """Starter blueprints bundled with the app (importable like a shared file)."""
        from ..blueprints import builtin_blueprints

        return builtin_blueprints()

    @app.post("/v1/automations/{task_id}/blueprint")
    def automation_blueprint(task_id: str) -> dict[str, Any]:
        """Export the automation as a shareable blueprint file (~/Downloads)."""
        return manager.export_automation_blueprint(task_id)

    @app.post("/v1/automations/{task_id}/seen")
    def automations_seen(task_id: str) -> dict[str, Any]:
        return manager.mark_automation_seen(task_id)

    @app.post("/v1/automations/{task_id}/run")
    def automation_run(task_id: str) -> dict[str, Any]:
        # Prepare a live manual run; the GUI opens the returned session and drives it.
        return manager.prepare_manual_run(task_id)

    @app.post("/v1/automations/{task_id}/runs/{run_id}/finalize")
    def automation_run_finalize(task_id: str, run_id: str) -> dict[str, Any]:
        return manager.finalize_manual_run(task_id, run_id)

    @app.websocket("/ws/session/{session_id}")
    async def ws_session(ws: WebSocket, session_id: str) -> None:
        if not _websocket_authenticated(ws):
            await ws.close(code=1008)
            return
        # CORS never gates WebSockets, so a cross-site page could otherwise open this socket
        # and drive the session into tool calls. Reject a disallowed browser Origin before
        # accepting the handshake (1008 = policy violation).
        if not _origin_allowed(ws.headers.get("origin")):
            await ws.close(code=1008)
            return
        await ws.accept(subprotocol="openworker" if api_token else None)
        agent = ws.query_params.get("agent") or "cowork"

        # All four interactive prompts (approval / question / directory / plan) are parked as Inbox
        # items and awaited via inbox.wait — so they survive a dropped socket (redelivered on
        # reconnect) and can be resolved from any surface. `visibility` decides where they SHOW:
        # Unattended → the cross-session Inbox; attended → inline in this session only. The agent
        # stays blocked until the item is resolved (live WS response, REST, or a bound channel).
        def _visibility() -> str:
            return (
                VIS_INBOX
                if manager.unattended.is_unattended(session_id)
                else VIS_INLINE
            )

        async def _mirror(item) -> None:
            # Unattended items mirror to a bound channel as buttons (see mirror_inbox_item).
            await manager.mirror_inbox_item(item)

        def _route() -> str:
            return manager.inbox_routing.route_for(session_id, agent)

        async def approver(_request) -> ApprovalOutcome:
            # The engine has already emitted PERMISSION_REQUIRED (the live inline card). Park the
            # item so the answer can also come from the Inbox / a reconnect / after a restart.
            item = manager.inbox.add_approval(
                session_id,
                approval_title(_request.tool_name),
                body="\n".join(
                    p
                    for p in (
                        (getattr(_request, "reason", "") or "").strip(),
                        args_preview(getattr(_request, "arguments", None)),
                    )
                    if p
                ),
                inbox=_route(),
                visibility=_visibility(),
                # Automation-run context (manual "Run now" rides this socket): lets the
                # card offer the task-persistent "Allow every time" (§25). {} elsewhere.
                data=manager.approval_prompt_data(session_id, _request),
                tool_call_id=getattr(_request, "tool_call_id", None),
            )
            if (
                item.state == "pending"
            ):  # freshly raised (not a durable-resume re-raise)
                manager.persist_session(
                    session_id
                )  # the pending tool call is now on disk
                if item.visibility == VIS_INBOX:
                    await _mirror(item)
            resolution = await manager.inbox.wait(item.id)
            # Accept every vocabulary: the live card sends once/always_tool/always_command/
            # always_task/deny; the Inbox / a channel send allow/always/deny.
            return manager.approval_outcome(resolution, _request, session_id)

        async def question_asker(args: dict, tool_call_id=None) -> dict:
            # ask_user (engine does NOT emit the event — we do, only when attended).
            from ..tools.ask import answer_result, question_item_fields

            fields = question_item_fields(args)
            if fields is None:  # engine guards too; belt-and-braces
                return {"answer": "", "error": "no question"}
            item = manager.inbox.add_question(
                session_id,
                inbox=_route(),
                visibility=_visibility(),
                tool_call_id=tool_call_id,
                **fields,
            )
            if item.state == "pending":
                manager.persist_session(session_id)
                if item.visibility == VIS_INBOX:
                    await _mirror(item)
                else:
                    await ws.send_json(
                        {
                            "type": "question_requested",
                            "data": {
                                # The window keeps half-finished answers under the id and
                                # sends them to it.
                                "id": item.id,
                                "question": item.title,
                                "body": item.body,
                                "options": item.options,
                                "allow_text": item.allow_text,
                                "multi": item.multi,
                                "header": item.header,
                                "questions": item.questions,
                            },
                        }
                    )
            return answer_result(item.questions, await manager.inbox.wait(item.id))

        async def directory_requester(args: dict, tool_call_id=None) -> dict:
            # The engine has already emitted DIRECTORY_REQUESTED. Park, await, then apply the grant.
            item = manager.inbox.add_directory(
                session_id,
                "Grant access to a folder?",
                body=str(args.get("reason", "")),
                inbox=_route(),
                visibility=_visibility(),
                data={
                    "path": str(args.get("path", "")),
                    "writable": bool(args.get("writable", False)),
                },
                tool_call_id=tool_call_id,
            )
            if item.state == "pending":
                manager.persist_session(session_id)
                if item.visibility == VIS_INBOX:
                    await _mirror(item)
            resp = _parse_json(
                await manager.inbox.wait(item.id)
            )  # {granted, path, writable}
            if not resp.get("granted"):
                return {"granted": False, "reason": "the user declined the request"}
            path = (resp.get("path") or args.get("path") or "").strip()
            if not path:
                return {"granted": False, "error": "no directory was provided"}
            writable = bool(resp.get("writable", args.get("writable", False)))
            res = manager.add_root(session_id, path, writable)
            if not res.get("ok"):
                return {
                    "granted": False,
                    "error": res.get("error", "could not grant access"),
                }
            primary = next(
                (
                    r
                    for r in res.get("roots", [])
                    if r.get("path")
                    and Path(r["path"]).expanduser().resolve()
                    == Path(path).expanduser().resolve()
                ),
                None,
            )
            return {
                "granted": True,
                "path": (primary or {}).get("path", path),
                "writable": writable,
            }

        async def plan_approver(_args: dict, tool_call_id=None) -> dict:
            # The engine has already emitted PLAN_PROPOSED. Park, await the verdict.
            item = manager.inbox.add_plan(
                session_id,
                "Approve the plan?",
                body=str(_args.get("plan", "")),
                inbox=_route(),
                visibility=_visibility(),
                tool_call_id=tool_call_id,
            )
            if item.state == "pending":
                manager.persist_session(session_id)
                if item.visibility == VIS_INBOX:
                    await _mirror(item)
            resp = _parse_json(
                await manager.inbox.wait(item.id)
            )  # {approved, mode, feedback}
            if not resp.get("approved"):
                return {
                    "approved": False,
                    "feedback": resp.get("feedback") or "the user rejected the plan",
                }
            return {"approved": True, "mode": resp.get("mode") or "interactive"}

        async def _apply_model(model: Optional[str]) -> None:
            # Mid-session rebind is allowed (roadmap item 3, supersedes the 2026-07-04
            # lock): history is canonical and providers convert per call. A real switch
            # appends a persisted notice; broadcast it so live views render the marker
            # and update their header. Never rebind mid-turn — the running loop reads
            # `engine.model` per iteration and a mixed turn is exactly the breakage the
            # old lock existed to prevent.
            if not model or manager.is_running(session_id):
                return
            notice = engine.switch_model(model)
            if notice is None:  # same model, or first bind on a fresh session
                return
            manager.persist_session(session_id)
            await manager.broadcast_session(
                session_id,
                {"type": "model_changed", "data": {"model": model, "text": notice}},
            )

        def _resolve_pending(resolution: str) -> None:
            # Live WS responses resolve THE session's single pending prompt (one at a time, since the
            # agent blocks). Reconnect / Inbox resolve by id via REST instead.
            pend = manager.inbox.pending(session_id)
            if pend:
                manager.inbox.resolve(pend[0].id, resolution)

        workspace = ws.query_params.get("workspace")
        try:
            engine = manager.get_engine(
                session_id,
                workspace=workspace,
                agent=agent,
                approver=approver,
                directory_requester=directory_requester,
                plan_approver=plan_approver,
                question_asker=question_asker,
            )
        except Exception as exc:  # noqa: BLE001 — any failure here must reach the user
            # A handshake that raised used to drop the socket with nothing said, and the GUI
            # showed "Connection lost. Reconnecting…" forever (Windows report 2026-09-20, right
            # after a folder was adopted). Say why, then close.
            logging.getLogger(__name__).exception("session %s: could not open", session_id)
            await ws.send_json(
                {"type": "error", "data": {"error": f"could not open the conversation: {exc}"}}
            )
            await ws.close(code=1011)
            return
        if engine is None:
            await ws.send_json(
                {
                    "type": "error",
                    "data": {
                        "error": "no valid workspace — choose a project folder first"
                    },
                }
            )
            await ws.close()
            return
        # Auto-compaction failure prompt (OPE-27): only an ATTENDED session may be asked
        # Retry/Trim — unattended runs auto-trim (the policy in engine._compact_now).
        engine.is_attended = lambda: _visibility() == VIS_INLINE
        await ws.send_json(
            {
                "type": "ready",
                "data": {
                    "session_id": session_id,
                    "agent": getattr(engine, "agent_name", "cowork"),
                    "model": engine.selected_model,
                    "mode": engine.permissions.mode.value,
                    "workspace": (
                        str(engine.executor.cwd)
                        if getattr(engine, "executor", None)
                        else None
                    ),
                    "command_trust": manager.workspace_command_trust(
                        str(getattr(engine, "audit_context", {}).get("workspace", ""))
                    ),
                    # A socket that attaches MID-TURN (the user came back to the
                    # conversation, or relaunched the app while a turn ran on) must
                    # not show a Send button over a busy engine: the GUI only ever
                    # learnt "running" from turn_start, which it had missed.
                    "running": manager.is_running(session_id),
                    "running_since": manager.running_since(session_id),
                    **manager.session_status(session_id),
                },
            }
        )

        # Checkpoint events: persist mid-turn so a crash/quit can't eat the conversation.
        # turn_start = the user message just landed (a brand-new session gets its row here,
        # not at connect — empty never-used sessions shouldn't appear in Recents);
        # permission_required/directory_requested = parked indefinitely on the user;
        # iteration_end = a model response + its tool results completed.
        _CHECKPOINTS = {
            "turn_start",
            "permission_required",
            "directory_requested",
            "plan_proposed",
            "iteration_end",
        }

        async def manual_choice(frame, offer, *, retry=False):
            """Paid consent belongs to one named model, never a later turn or queued steer."""
            model = frame.get("model") or engine.selected_model
            consent = frame.get("manual_credits", False)
            if type(consent) is not bool or (consent and (
                model not in TASK_MODELS or not frame.get("model") or offer or frame.get("steer_only")
            )):
                raise ValueError("Invalid credit choice")
            if model not in TASK_MODELS or offer or session_id.startswith("__run__"):
                return offer
            if (retry and engine._saved_task()) or frame.get("steer_only") is True:
                return None
            if not consent or manager.is_running(session_id):
                raise ValueError("Choose how to pay for this task")
            # A picker left open overnight might have the previous day's zero.
            tier = await asyncio.to_thread(fresh_task_allowance, manager.secrets, model)
            if not tier:
                raise ValueError("Could not check the free allowance")
            name = model.partition(":mimi-")[2]
            for period, key in (("daily", "day"), ("weekly", "week")):
                pool = tier.get(f"{name}_{period}")
                if pool:
                    if pool["remaining"] > 0:
                        return FreeTask.from_frame({"model": model, f"{period}_{key}": pool[key]}, retry=retry)
                    break
            return None

        async def run_turn(
            content, *, retry: bool = False, display=None, auto_credits=False, free_task=None,
            paid_model="", track_usage=False,
        ) -> None:
            # The receive loop atomically claims this session before scheduling the task.
            # Keeping the claim outside prevents two back-to-back frames from both starting.
            outcome = TurnOutcome()
            try:
                events = (
                    engine.retry(free_task=free_task, paid_model=paid_model)
                    if retry
                    else engine.run(
                        content, display=display, auto_credits=auto_credits,
                        free_task=free_task, track_usage=track_usage,
                    )
                )
                async for event in events:
                    outcome.observe(event)
                    # Broadcast to every socket viewing this session (this socket included — it's a
                    # registered client), so a second view of the same session stays in sync too.
                    await manager.broadcast_session(
                        session_id, {"type": event.type.value, "data": event.data}
                    )
                    if event.type.value == "turn_end":
                        # Bank this turn's estimate into the install's all-time total
                        # (the badge by the logo). The per-session figure rides the
                        # event itself and needs no storage.
                        manager.record_time_saved(
                            session_id, (event.data or {}).get("time_saved") or {}
                        )
                        usage = getattr(engine, "chat_usage", None)
                        if (event.data or {}).get("status") == "completed" and usage and usage["calls"]:
                            # A receipt is optional. Failed accounting lookups must not turn
                            # a completed answer into a retriable error.
                            try:
                                text = await asyncio.wait_for(
                                    asyncio.to_thread(task_receipt, manager.secrets, dict(usage)), timeout=2,
                                )
                            except Exception:
                                text = "Task cost is still unconfirmed."
                            site = site_for_model(usage["selection"])
                            engine._append_notice("task_usage", text)
                            engine.messages[-1]["site"] = site
                            await manager.broadcast_session(session_id, {
                                "type": "notice", "data": {"kind": "task_usage", "text": text, "site": site},
                            })
                    if event.type.value in _CHECKPOINTS:
                        manager.save(session_id, engine)
            except Exception as exc:
                # This task is fire-and-forget: an exception escaping here would vanish
                # into the event loop and leave the user watching a turn that never ends.
                logging.getLogger(__name__).exception("session %s: turn failed", session_id)
                text = "Something went wrong inside Mimi and this task stopped. Try again."
                outcome.failure = text
                engine._append_notice("error", text)
                await manager.broadcast_session(
                    session_id,
                    {
                        "type": "error",
                        "data": {"error": text, "error_type": type(exc).__name__, "raw": str(exc)},
                    },
                )
            finally:
                try:
                    manager.save(session_id, engine)
                except VaultUnavailable as exc:
                    outcome.failure = str(exc)
                    await manager.broadcast_session(
                        session_id, {"type": "error", "data": {"error": outcome.failure}}
                    )
                except Exception:
                    logging.getLogger(__name__).exception("Could not save turn for %s", session_id)
                    outcome.failure = "Mimi could not save the result of this task."
                    await manager.broadcast_session(
                        session_id, {"type": "error", "data": {"error": outcome.failure}}
                    )
                if session_id.startswith("__run__"):
                    # The history database can still record a failed transcript save.
                    # Scanning the workspace for deliverables can take a while.
                    try:
                        await asyncio.to_thread(
                            manager.finalize_manual_run,
                            None, session_id.removeprefix("__run__"), outcome=outcome,
                        )
                    except Exception:
                        logging.getLogger(__name__).exception("Could not finalize run %s", session_id)
                        outcome.failure = "Mimi could not update the run history."
                        await manager.broadcast_session(
                            session_id, {"type": "error", "data": {"error": outcome.failure}}
                        )
                manager.mark_idle(session_id, completed=outcome.failure is None)
                await manager.broadcast_session(
                    session_id, {"type": "turn_done", "data": {"completed": outcome.failure is None}}
                )
                # A steer that arrived in the closing instants of this turn was queued
                # but never injected — without this it would silently ride into some
                # future turn (or nowhere). Run it now as its own follow-up turn.
                leftover = engine.drain_pending_steering()
                if leftover and engine.selected_model in TASK_MODELS:
                    # The composer submitted a continuation without a new allowance
                    # or billing decision. Never promote it to a paid message.
                    await manager.broadcast_session(session_id, {
                        "type": "input_rejected",
                        "data": {"error": "The task ended before your follow-up arrived. Check the model and send it again."},
                    })
                elif leftover:
                    await claim_turn(content="\n\n".join(leftover))

        # This socket is now a live view of the session; background turns (channel delivery,
        # self-wake, durable resume) broadcast here too, not just locally driven run_turns.
        manager.register_session_client(session_id, ws.send_json)
        inbound_times: deque[float] = deque()

        async def reject_input(reason: str) -> None:
            # Input validation failures are not provider failures and must not offer "Retry"
            # or flush an in-progress assistant stream in the GUI.
            await ws.send_json({"type": "input_rejected", "data": {"error": reason}})

        async def claim_turn(
            *, retry: bool = False, content=None, display=None, steer_text: str = "",
            auto_credits: bool = False, free_task: FreeTask | None = None,
            paid_model: str = "", track_usage: bool = False,
        ) -> None:
            if not manager.try_mark_running(session_id):
                # Busy is not a dead end any more: a plain typed message steers the
                # RUNNING turn — queued here, injected by the loop at its next safe
                # boundary (between tool iterations). The pattern is FrontierAgent's
                # "asynchronous intervention"; the queue already existed for Slack
                # follow-ups, the desktop socket just never used it.
                if steer_text:
                    if engine._cancel.is_set():
                        await reject_input("This task is stopping. Send your message again once it has stopped.")
                        return
                    engine.queue_steering(steer_text, priority=True)
                    await manager.broadcast_session(session_id,
                        {"type": "steer_queued", "data": {"text": steer_text}}
                    )
                    return
                await reject_input(
                    "This session is already running a turn. Wait for it to finish or stop it."
                )
                return
            asyncio.create_task(run_turn(
                content, retry=retry, display=display, auto_credits=auto_credits,
                free_task=free_task, paid_model=paid_model, track_usage=track_usage,
            ))
            # Start the engine's fresh cancellation scope before accepting another
            # frame, so an immediate Stop cannot be erased by run() initialization.
            await asyncio.sleep(0)

        try:
            # Someone who comes back to a chat while Mimi writes saw nothing until the answer was
            # finished. Read here, with nothing awaited since this window joined the live events,
            # so that the next piece to arrive goes on exactly where this text ends.
            if reply := manager.unfinished_reply(session_id):
                await ws.send_json({"type": "session_status", "data": {**manager.session_status(session_id), "reply": reply}})
            while True:
                try:
                    message = await ws.receive_json()
                except (json.JSONDecodeError, UnicodeDecodeError):
                    await reject_input("Invalid WebSocket message: expected JSON.")
                    continue

                now = asyncio.get_running_loop().time()
                while (
                    inbound_times
                    and now - inbound_times[0] > _WS_RATE_LIMIT_WINDOW_SECONDS
                ):
                    inbound_times.popleft()
                if len(inbound_times) >= _WS_RATE_LIMIT_COUNT:
                    await reject_input("Too many WebSocket messages; reconnect and try again.")
                    await ws.close(code=1008)
                    return
                inbound_times.append(now)

                if not isinstance(message, dict):
                    await reject_input("Invalid WebSocket message: expected an object.")
                    continue
                kind = message.get("type")
                if not isinstance(kind, str):
                    await reject_input("Invalid WebSocket message: missing string type.")
                    continue
                if kind == "approval":
                    decision = message.get("decision", "deny")
                    if not engine.answer_computer_approval(decision, message.get("approval_id")):
                        _resolve_pending(decision)
                elif kind == "directory_response":
                    _resolve_pending(
                        json.dumps(
                            {
                                "granted": bool(message.get("granted")),
                                "path": message.get("path", ""),
                                "writable": bool(message.get("writable", False)),
                            }
                        )
                    )
                elif kind == "plan_response":
                    _resolve_pending(
                        json.dumps(
                            {
                                "approved": bool(message.get("approved")),
                                "mode": message.get("mode", "interactive"),
                                "feedback": message.get("feedback", ""),
                            }
                        )
                    )
                elif kind == "question_response":
                    _resolve_pending(str(message.get("answer", "")))
                elif kind == "interrupt":
                    force = message.get("force", False)
                    since = message.get("running_since")
                    if not isinstance(force, bool) or (since is not None and (isinstance(since, bool) or not isinstance(since, (int, float)))):
                        await reject_input("Invalid stop request.")
                        continue
                    result = manager.interrupt_session(session_id, force=force, running_since=since)
                    if result["ok"]:
                        await manager.broadcast_session(session_id, {"type": "interrupt_requested", "data": {"force": force}})
                    await ws.send_json({"type": "session_status", "data": manager.session_status(session_id)})
                elif kind == "ping":
                    await ws.send_json({"type": "session_status", "data": manager.session_status(session_id)})
                elif kind == "retry":
                    # Re-run after a provider error (engine guards on the error-notice
                    # tail, so a stray frame is a no-op that still ends with turn_done).
                    model = message.get("model", "")
                    try:
                        free_task = FreeTask.from_frame(message, retry=True)
                        free_task = await manual_choice(message, free_task, retry=True)
                        if not isinstance(model, str) or (model and model != engine.selected_model):
                            raise ValueError("Invalid retry selection")
                    except ValueError:
                        await reject_input("Check the selected model and retry.")
                        await ws.send_json({"type": "session_status", "data": manager.session_status(session_id)})
                        continue
                    await claim_turn(retry=True, free_task=free_task,
                                     paid_model=model if message.get("manual_credits") and not free_task else "")
                elif kind == "set_mode":
                    try:
                        engine.permissions.mode = Mode(message.get("mode"))
                    except (TypeError, ValueError):
                        pass
                    else:
                        # Saved now, not at the next turn's end: Full access picked and
                        # then an app relaunch came back asking (owner-hit 2026-09-15).
                        manager.session_store.set_mode(session_id, engine.permissions.mode.value)
                elif kind == "set_model":
                    model = message.get("model")
                    if model is not None and not isinstance(model, str):
                        await reject_input("Invalid model: expected a string.")
                    elif model in AUTO_LABELS and not manager.auto_models(model):
                        await reject_input("Mimi Auto needs Puppy and Hound on this account.")
                    else:
                        await _apply_model(model)
                elif kind == "user_message":
                    raw_text = message.get("text")
                    if raw_text is None:
                        raw_text = ""
                    if not isinstance(raw_text, str):
                        await reject_input("Invalid message text: expected a string.")
                        continue
                    text = raw_text.strip()
                    raw_attachments = message.get("attachments")
                    attachments = [] if raw_attachments is None else raw_attachments
                    # Reject an oversized frame instead of buffering it into a turn. Send a
                    # visible error so the surface can tell the user, and drop the message.
                    if not isinstance(attachments, list):
                        await reject_input("Invalid attachments: expected a list.")
                        continue
                    reject = None
                    if len(text) > _MAX_MESSAGE_TEXT_CHARS:
                        reject = (
                            f"Message too long ({len(text)} chars; "
                            f"limit {_MAX_MESSAGE_TEXT_CHARS})."
                        )
                    elif len(attachments) > _MAX_ATTACHMENTS:
                        reject = (
                            f"Too many attachments ({len(attachments)}; "
                            f"limit {_MAX_ATTACHMENTS})."
                        )
                    elif any(not isinstance(a, dict) for a in attachments):
                        reject = "Invalid attachment: expected an object."
                    elif _json_value_size(attachments) > _MAX_ATTACHMENTS_BYTES:
                        reject = "Attachments too large (limit 15 MB per message)."
                    else:
                        for attachment in attachments:
                            attachment_kind = attachment.get("kind")
                            name = attachment.get("name")
                            mime = attachment.get("mime")
                            # "file" is Office & friends (owner ask 2026-08-20): saved
                            # into the workspace and opened with the reading tools. The
                            # GUI has sent it since then — this gate rejecting it is what
                            # made every dropped .xlsx say "Invalid attachment kind."
                            if attachment_kind not in {"image", "pdf", "text", "file"}:
                                reject = "Invalid attachment kind."
                            elif name is not None and (
                                not isinstance(name, str) or len(name) > 1024
                            ):
                                reject = "Invalid attachment name."
                            elif mime is not None and (
                                not isinstance(mime, str) or len(mime) > 255
                            ):
                                reject = "Invalid attachment MIME type."
                            elif attachment_kind == "image":
                                data = attachment.get("data_url")
                                if (
                                    not isinstance(data, str)
                                    or not data.startswith("data:image/")
                                    or ";base64," not in data
                                    or len(data) > MAX_IMAGE_CHARS
                                ):
                                    reject = "Invalid or oversized image attachment."
                            elif attachment_kind == "file":
                                data = attachment.get("data_url")
                                if (
                                    not isinstance(data, str)
                                    or not data.startswith("data:")
                                    or ";base64," not in data
                                    or len(data) > MAX_FILE_CHARS
                                ):
                                    reject = "Invalid or oversized file attachment."
                            elif attachment_kind == "pdf":
                                data = attachment.get("data_url")
                                if (
                                    not isinstance(data, str)
                                    or not data.startswith(
                                        "data:application/pdf;base64,"
                                    )
                                    or len(data) > MAX_PDF_CHARS
                                ):
                                    reject = "Invalid or oversized PDF attachment."
                            else:
                                body = attachment.get("text")
                                if (
                                    not isinstance(body, str)
                                    or len(body) > MAX_TEXT_CHARS
                                ):
                                    reject = "Invalid or oversized text attachment."
                            if reject is not None:
                                break
                    if reject is not None:
                        await reject_input(reject)
                        continue
                    # The composer sends its visible model with every message — the FIRST
                    # one binds the session (race-proof across reconnects; see api.ts
                    # Session.userMessage), later ones may switch it (notice persisted).
                    model = message.get("model")
                    if model is not None and not isinstance(model, str):
                        await reject_input("Invalid model: expected a string.")
                        continue
                    # Credit consent is bound to this explicit picker ID and this
                    # message. A queued steer cannot change a running task's budget.
                    try:
                        free_task = FreeTask.from_frame(message)
                        free_task = await manual_choice(message, free_task)
                        if any(type(message.get(k, False)) is not bool for k in ("task_usage", "shared_empty")):
                            raise ValueError("Invalid task flags")
                        if message.get("shared_empty") and (not free_task or model not in AUTO_LABELS):
                            raise ValueError("Invalid allowance selection")
                    except ValueError:
                        await reject_input("Check the free allowance for the selected model and try again.")
                        continue
                    auto_credits = message.get("auto_credits", False)
                    if not isinstance(auto_credits, bool) or (auto_credits and model not in AUTO_LABELS):
                        await reject_input("Only a Mimi Auto message can allow credits.")
                        continue
                    if model in AUTO_LABELS and not manager.auto_models(model):
                        await reject_input("Mimi Auto needs Puppy and Hound on this account.")
                        continue
                    # Force-run (SKILLS-SPEC §4.1 #3): the composer's `/skill` pick rides as a
                    # separate field. Validated against the session's effective menu — a muted
                    # or unknown skill is a visible error, never a silent no-op (§4.6 #15).
                    # The model-facing framing goes into `content`; the transcript shows the
                    # user's literal "/name …" line via the `_display` sidecar (one bubble).
                    skill = message.get("skill")
                    # The Apps and Agents pages word their request for the model and send the
                    # line the person should see beside it.
                    display = message.get("display")
                    if display is not None and (
                        not isinstance(display, str) or len(display) > _MAX_MESSAGE_TEXT_CHARS
                    ):
                        await reject_input("Invalid display text.")
                        continue
                    run_system = message.get("run_system")
                    if run_system is not None and (
                        not isinstance(run_system, str) or manager.agent_system_store.get(run_system) is None
                    ):
                        await reject_input("That agent system no longer exists.")
                        continue
                    if skill is not None:
                        if not isinstance(skill, str) or not skill.strip():
                            await reject_input("Invalid skill: expected a name.")
                            continue
                        skill = skill.strip()
                        menu = manager.effective_skill_names(session_id, workspace)
                        if skill not in menu:
                            await reject_input(
                                f"Skill '{skill}' is not available in this session."
                            )
                            continue
                        display = display or f"/{skill}" + (f" {text}" if text else "")
                        text = (
                            f'Use the skill "{skill}" for this request: first call '
                            f'load_skill("{skill}") and follow its instructions.'
                            + (f"\n\n{text}" if text else "")
                        )
                    elif text.startswith(("Feedback on `", 'Please revise the file "')):
                        from ..office_preview import revision_instructions

                        instructions = revision_instructions(text)
                        if instructions:
                            display = text
                            text += "\n\n" + instructions
                    await _apply_model(model)
                    # A second window can switch accounts while the first
                    # window's model change is being broadcast.
                    if "steer_only" in message and (
                        message["steer_only"] is not True or not manager.is_running(session_id)
                        or model != engine.selected_model
                    ):
                        await reject_input("The task ended before your follow-up arrived. Check the model and send it again.")
                        continue
                    if (model in AUTO_LABELS or free_task or message.get("manual_credits")) and (
                        model != engine.selected_model
                        or ((free_task or auto_credits or message.get("manual_credits")) and manager.is_running(session_id))
                    ):
                        await reject_input("The active model or task changed. Review the model and send again.")
                        continue
                    if text or attachments:
                        # Office/binary attachments (kind="file") are saved into the
                        # session's folder itself — visible in Finder next to the user's
                        # other files, where the reworked copy is worth keeping (owner ask
                        # 2026-08-26: a hidden .coworker/attachments dir read as a temp
                        # folder that swallowed the file). An existing file with the same
                        # name is never overwritten — the saver suffixes instead.
                        # The engine's cwd, not the raw query param: a session that
                        # fell back to the manager's default folder has workspace=None
                        # here, and its dropped files would be silently skipped.
                        session_dir = (
                            str(engine.executor.cwd)
                            if getattr(engine, "executor", None)
                            else workspace
                        )
                        content = build_user_content(
                            text,
                            attachments,
                            save_dir=Path(session_dir) if session_dir else None,
                        )
                        # Good for the turn this press starts. Any later message clears an
                        # approval the turn never used.
                        engine.permissions.run_pressed = run_system or ""
                        await claim_turn(
                            content=content,
                            display=display,
                            auto_credits=auto_credits,
                            track_usage=message.get("task_usage", False) and not session_id.startswith("__run__"),
                            free_task=free_task,
                            # Only a plain typed message may steer a running turn:
                            # attachments and /skill runs need a fresh turn's framing.
                            steer_text=(
                                text if (text and not attachments and not skill) else ""
                            ),
                        )
                else:
                    await reject_input(f"Unknown WebSocket message type: {kind}.")
        except WebSocketDisconnect:
            pass
        finally:
            manager.unregister_session_client(session_id, ws.send_json)

    @app.websocket("/ws/events")
    async def ws_events(ws: WebSocket) -> None:
        """App-wide event stream (session-independent): the GUI keeps one open for
        pushes like automation_run_started (the UX-026 toast). Read-only — inbound
        frames are ignored; the receive loop just detects disconnect."""
        if not _websocket_authenticated(ws):
            await ws.close(code=1008)
            return
        if not _origin_allowed(ws.headers.get("origin")):
            await ws.close(code=1008)
            return
        await ws.accept(subprotocol="openworker" if api_token else None)
        manager.register_event_client(ws.send_json)
        try:
            while True:
                await ws.receive_text()
        except WebSocketDisconnect:
            pass
        finally:
            manager.unregister_event_client(ws.send_json)

    return app


def _parse_json(s: str) -> dict[str, Any]:
    """Parse a structured Inbox resolution (directory/plan carry their reply as a JSON string)."""
    try:
        v = json.loads(s) if s else {}
        return v if isinstance(v, dict) else {}
    except Exception:
        return {}


def _openai_response(model: str, turn: AssistantTurn) -> dict[str, Any]:
    message: dict[str, Any] = {"role": "assistant", "content": turn.text or ""}
    if turn.tool_calls:
        message["tool_calls"] = [
            {
                "id": tc.id,
                "type": "function",
                "function": {"name": tc.name, "arguments": json.dumps(tc.arguments)},
            }
            for tc in turn.tool_calls
        ]
    return {
        "id": "chatcmpl-" + uuid.uuid4().hex[:12],
        "object": "chat.completion",
        "model": model,
        "choices": [
            {
                "index": 0,
                "message": message,
                "finish_reason": turn.finish_reason or "stop",
            }
        ],
    }
