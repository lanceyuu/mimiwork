"""Durable local audit log for connector/tool actions."""

from __future__ import annotations

import json
import re
import sqlite3
import threading
from pathlib import Path
from typing import Any, Optional

from .connectors import connector_for_tool
from .google_privacy import is_google_tool

_SECRET_KEYS = (
    "token",
    "secret",
    "password",
    "api_key",
    "access_token",
    "bot_token",
    "app_token",
    "raw",
)
_BODY_KEYS = ("body", "content", "html")


def _google_action(tool: str, connector: str) -> bool:
    return connector in ("gmail", "google_drive") or is_google_tool(tool or "")


def _protected_preview(tool: str, event: dict[str, Any]) -> str:
    # Build counts from structured results. Even a short excerpt may contain
    # a full email address, search query, file name or message identifier.
    result = event.get("result")
    data = result.get("data") if isinstance(result, dict) else None
    if not isinstance(data, dict):
        return ""
    if tool == "gmail_search_messages":
        hits = data.get("messages")
    elif tool in ("drive_search_files", "drive_list_folder"):
        hits = data.get("files")
    else:
        return ""
    if isinstance(hits, list):
        return "1 result" if len(hits) == 1 else f"{len(hits)} results"
    return ""


class AuditStore:
    def __init__(self, db_path: str | Path) -> None:
        self.db_path = Path(db_path).expanduser()
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(self.db_path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        # Wipe old previews from freed SQLite space during the upgrade.
        self._conn.execute("PRAGMA secure_delete = ON")
        self._conn.execute("""
            CREATE TABLE IF NOT EXISTS audit_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp TEXT DEFAULT CURRENT_TIMESTAMP,
                session_id TEXT,
                agent TEXT,
                workspace TEXT,
                connector TEXT,
                tool TEXT,
                stage TEXT,
                status TEXT,
                approval TEXT,
                args TEXT,
                result_preview TEXT,
                reason TEXT,
                resource TEXT,
                google_protected INTEGER
            )
            """)
        self._protect_legacy_events()
        # Keys that Mimi was asked to keep were written here in full until 2026-12-24.
        with self._conn:
            self._conn.execute(
                "UPDATE audit_events SET args = '{}' "
                "WHERE tool = 'save_script_key' AND args NOT LIKE '%\"value\": \"[redacted]\"%'"
            )

    def _protect_legacy_events(self) -> None:
        # Older clients omit the flag on insert. Treat NULL as an unchecked
        # record, including after a downgrade and a return to this version.
        with self._conn:
            if "google_protected" not in {
                row["name"] for row in self._conn.execute("PRAGMA table_info(audit_events)")
            }:
                self._conn.execute("ALTER TABLE audit_events ADD COLUMN google_protected INTEGER")
            self._conn.execute("""
                CREATE INDEX IF NOT EXISTS audit_google_sessions ON audit_events(session_id)
                WHERE google_protected = 1
            """)
            if not self._conn.execute(
                "SELECT 1 FROM audit_events WHERE google_protected IS NULL LIMIT 1"
            ).fetchone():
                return
            self._conn.create_function("google_action", 2, _google_action)
            redact = """
                UPDATE audit_events SET google_protected = 1, workspace = '', args = '{}',
                    result_preview = '', reason = '', resource = ''
                WHERE google_protected IS NULL AND
            """
            self._conn.execute(redact + "google_action(tool, connector)")
            # A later action in the same conversation can reuse a previous
            # result. Keep details of unrelated sessions and earlier actions.
            self._conn.execute(redact + """
                session_id <> '' AND EXISTS (
                    SELECT 1 FROM audit_events AS prior
                    WHERE prior.google_protected = 1
                      AND prior.session_id = audit_events.session_id
                      AND prior.id < audit_events.id
                )
            """)
            self._conn.execute("UPDATE audit_events SET google_protected = 0 WHERE google_protected IS NULL")

    def append(self, event: dict[str, Any]) -> None:
        tool = str(event.get("tool") or event.get("tool_name") or "")
        connector = str(event.get("connector") or connector_for_tool(tool) or "")
        session_id = event.get("session_id") or ""
        protected = bool(event.get("google_protected")) or _google_action(tool, connector)
        with self._lock, self._conn:
            # Standing approvals and other events can arrive outside the engine.
            if session_id and not protected:
                protected = self._conn.execute(
                    "SELECT 1 FROM audit_events WHERE google_protected = 1 AND session_id = ? LIMIT 1",
                    (session_id,),
                ).fetchone() is not None
            reason = str(event.get("reason") or "")
            if protected:
                args = {}
                resource = ""
                preview = _protected_preview(tool, event)
                if event.get("stage") != "filtered" or not re.fullmatch(
                    r"[0-9]+ (?:result\(s\) hidden|field value\(s\) stripped)"
                    r"(?: · [0-9]+ field value\(s\) stripped)? by privacy filters",
                    reason,
                ):
                    reason = ""
            else:
                arguments = event.get("arguments") or {}
                args = _sanitize_args(tool, arguments)
                resource = _resource(tool, arguments, event.get("result") or {})
                preview = str(event.get("result_preview") or "")
            self._conn.execute(
                """
                INSERT INTO audit_events
                    (session_id, agent, workspace, connector, tool, stage, status, approval,
                     args, result_preview, reason, resource, google_protected)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    session_id,
                    event.get("agent") or "",
                    "" if protected else event.get("workspace") or "",
                    connector,
                    tool,
                    event.get("stage") or "",
                    event.get("status") or "",
                    event.get("approval") or "",
                    json.dumps(args, default=str),
                    _truncate(preview),
                    _truncate(reason),
                    _truncate(str(resource or "")),
                    int(protected),
                ),
            )

    def list(
        self,
        *,
        limit: int = 100,
        session_id: Optional[str] = None,
        connector: Optional[str] = None,
        tool: Optional[str] = None,
    ) -> list[dict[str, Any]]:
        where = []
        params: list[Any] = []
        if session_id:
            where.append("session_id = ?")
            params.append(session_id)
        if connector:
            where.append("connector = ?")
            params.append(connector)
        if tool:
            where.append("tool = ?")
            params.append(tool)
        sql = "SELECT * FROM audit_events"
        if where:
            sql += " WHERE " + " AND ".join(where)
        sql += " ORDER BY id DESC LIMIT ?"
        params.append(max(1, min(int(limit or 100), 500)))
        with self._lock:
            rows = self._conn.execute(sql, params).fetchall()
        out = []
        for row in rows:
            item = dict(row)
            item.pop("google_protected")
            try:
                item["args"] = json.loads(item.get("args") or "{}")
            except json.JSONDecodeError:
                item["args"] = {}
            out.append(item)
        return out

    def close(self) -> None:
        self._conn.close()


def _sanitize_args(tool: str, args: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(args, dict):
        return {}
    out: dict[str, Any] = {}
    for key, value in args.items():
        lk = str(key).lower()
        if any(s in lk for s in _SECRET_KEYS) or (tool == "save_script_key" and lk == "value"):
            out[key] = "[redacted]"
        elif tool == "browser_type" and lk == "text":
            out[key] = "[redacted input]"
        elif any(b == lk or lk.endswith("_" + b) for b in _BODY_KEYS):
            out[key] = "[redacted body]"
        else:
            out[key] = _summarize(value)
    return out


def _summarize(value: Any) -> Any:
    if isinstance(value, str):
        return _truncate(value)
    if isinstance(value, (int, float, bool)) or value is None:
        return value
    if isinstance(value, list):
        return [_summarize(v) for v in value[:10]]
    if isinstance(value, dict):
        return {str(k): _summarize(v) for k, v in list(value.items())[:20]}
    return _truncate(str(value))


def _resource(tool: str, args: dict[str, Any], result: Any) -> str:
    for key in (
        "url",
        "owner",
        "repo",
        "issue_key",
        "page_id",
        "ticket_id",
        "calendar_id",
        "message_id",
        "survey_id",
    ):
        if isinstance(args, dict) and args.get(key):
            return str(args[key])
    if isinstance(args, dict) and args.get("subdomain"):
        return f"{args['subdomain']}.zendesk.com"
    if isinstance(result, dict) and result.get("url"):
        return str(result["url"])
    return ""


def _truncate(text: str, limit: int = 500) -> str:
    text = text.replace("\n", "\\n")
    return text if len(text) <= limit else text[: limit - 3] + "..."
