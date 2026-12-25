"""The Inbox — the canonical, cross-session human-attention queue.

While a user works in one session (or is away with a session running Unattended), the Inbox
holds what other agents need from them: an **approval**, a **question**, or a **notification**.
It is the store of record; messaging connectors / mobile (Phase 3) are transports of the same
items.

Item state machine (the anti-race contract): each item is ``pending → resolved``, resolved
**once**, idempotent + first-responder-wins — so answering from any surface (in-app, Slack, the
composer after resuming) is safe. ``inbox_approver`` turns a permission request into an item and
suspends the agent until that item is resolved.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import threading
import uuid
from dataclasses import asdict, dataclass, field, replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

from .google_grants import VaultUnavailable
from .google_privacy import is_google_tool, is_sealed, open_text, seal_text

KIND_APPROVAL = "approval"
KIND_QUESTION = "question"
KIND_NOTIFICATION = "notification"
KIND_DIRECTORY = "directory"  # agent asks to be granted a folder
KIND_PLAN = "plan"  # agent presents a plan for approval

STATE_PENDING = "pending"
STATE_RESOLVED = "resolved"

# Where a pending prompt surfaces. INLINE = an attended session answers it in the composer (parked
# server-side, redelivered on reconnect, never in the cross-session list). INBOX = the user set the
# session Unattended, so it joins the cross-session Inbox queue. Either way it's the same parked,
# awaitable, resolve-from-anywhere record — only the visibility differs.
VIS_INLINE = "inline"
VIS_INBOX = "inbox"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def args_preview(arguments: Optional[dict], *, limit: int = 240) -> str:
    """A compact one-line summary of a tool call's arguments, for an approval card body (so a
    mirrored 'Run `write_file`?' shows *what* — path/content — not just the tool name).
    """
    parts: list[str] = []
    for k, v in (arguments or {}).items():
        s = v if isinstance(v, str) else json.dumps(v, default=str, ensure_ascii=False)
        s = " ".join(str(s).split())  # collapse whitespace/newlines
        if len(s) > 80:
            s = s[:79] + "…"
        parts.append(f"{k}: {s}")
    out = " · ".join(parts)
    return out[: limit - 1] + "…" if len(out) > limit else out


@dataclass
class InboxItem:
    id: str
    session_id: str
    kind: str
    title: str
    body: str = ""
    state: str = STATE_PENDING
    resolution: Optional[str] = (
        None  # approval: "allow"/"deny"/"always"; question: answer text
    )
    inbox: str = "default"  # named inbox / delivery binding (Phase 3 routing)
    created_at: str = field(default_factory=_now)
    resolved_at: Optional[str] = None
    visibility: str = VIS_INBOX  # inline (attended) vs inbox (unattended)
    # The tool call this prompt is blocking (durable resume: persisted so a restart can rebuild the
    # suspension and continue the turn). Makes an item idempotent by (session_id, tool_call_id).
    tool_call_id: Optional[str] = None
    # Question metadata (ask_user): optional quick-reply choices + a free-text escape, mirroring
    # the structured-but-always-answerable shape of Claude Code's AskUserQuestion.
    # An option is a plain string OR a rich {label, description, recommended, preview} object
    # (OPE-51); old persisted items hold strings and stay valid.
    options: list = field(default_factory=list)
    allow_text: bool = (
        True  # accept a typed answer even when options exist (the "Other" escape)
    )
    multi: bool = False  # allow choosing more than one option
    header: str = ""  # short chip label for the card ("Region")
    # Grouped form (OPE-51): {key, question, header, section, options, allow_text, multi}
    # entries, a small card up to four and a page above that (see tools/ask.py). On a small card
    # the singular title/options fields above still hold the FIRST question (so old surfaces and
    # channel mirrors degrade to something sensible); a page has a title and a body of its own.
    # The resolution is a JSON object string, one entry per question's key.
    questions: list[dict] = field(default_factory=list)
    # Kind-specific payload (directory: suggested path/writable; plan: the plan text; …).
    data: dict[str, Any] = field(default_factory=dict)


def is_google_approval(item: InboxItem) -> bool:
    if item.kind != KIND_APPROVAL:
        return False
    # Older approvals only carried the tool name in the standard title.
    return (
        bool(item.data.get("google_protected"))
        or is_google_tool(item.data.get("tool"))
        or item.title.startswith(("Run `gmail_", "Run `drive_"))
    )


def _call_key(session_id: str, tool_call_id: Optional[str]) -> str:
    # Identify a parked call even with its vault locked, without exposing the
    # session name or any user-supplied fields in the on-disk index.
    return hashlib.sha256(json.dumps([session_id, tool_call_id]).encode()).hexdigest()


def _record(item: InboxItem) -> dict:
    raw = asdict(item)
    if not is_google_approval(item):
        return raw
    key = _call_key(item.session_id, item.tool_call_id)
    # A previous app version can still open the rest of the queue. It must
    # never offer an Allow button for a card whose contents it cannot show.
    return {
        "id": item.id,
        "session_id": "",
        "kind": KIND_NOTIFICATION,
        "state": STATE_RESOLVED,
        "title": "Protected Google approval",
        "data": {
            "call_key": key,
            "google_approval": seal_text(f"inbox:{item.id}:{key}", json.dumps(raw)),
        },
    }


class InboxStore:
    def __init__(self, path: Optional[str | Path] = None) -> None:
        self.path = Path(path) if path else None
        self._lock = threading.RLock()
        self._items: dict[str, InboxItem] = {}
        # Preserve unreadable ciphertext across unrelated inbox changes. Only
        # the changed item needs fresh access to the operating system vault.
        self._records: dict[str, dict] = {}
        self._waiters: dict[str, asyncio.Event] = {}
        # Fired (best-effort) after any add/resolve — the server manager hangs
        # its activity broadcast here so the floating companion learns "MimiWork
        # needs the user" the moment an approval/question parks, not on a poll.
        self.on_change: Optional[Any] = None
        self._load()

    def _notify_change(self) -> None:
        cb = self.on_change
        if cb is None:
            return
        try:
            cb()
        except Exception:
            pass  # a UI signal must never break the state machine

    # -- persistence ------------------------------------------------------------
    def _load(self) -> None:
        if self.path and self.path.is_file():
            data = json.loads(self.path.read_text(encoding="utf-8"))
            self._records = {raw["id"]: raw for raw in data.get("items", [])}
            self._restore()

    def _restore(self) -> None:
        """Only authenticated, readable approvals can be displayed or answered."""
        if not self.path or len(self._records) == len(self._items):
            return
        migrated = {}
        for item_id, raw in self._records.items():
            if item_id in self._items:
                continue
            try:
                data = raw.get("data") or {}
                if "google_approval" in data:
                    value = data["google_approval"]
                    if not is_sealed(value):
                        continue
                    context = f"inbox:{item_id}:{data.get('call_key')}"
                    item = InboxItem(**json.loads(open_text(context, value)))
                else:
                    item = InboxItem(**raw)
                    if is_google_approval(item):
                        migrated[item_id] = _record(item)
            except VaultUnavailable:
                continue
            self._items[item_id] = item
        if migrated:
            self._save(migrated)

    def _save(self, changes: dict[str, dict]) -> None:
        if not self.path:
            return
        from .recovery import _atomic_json

        updated = {**self._records, **changes}
        _atomic_json(self.path, {"items": list(updated.values())})
        self._records = updated

    # -- adding -----------------------------------------------------------------
    def add(
        self,
        session_id: str,
        kind: str,
        title: str,
        *,
        body: str = "",
        inbox: str = "default",
        visibility: str = VIS_INBOX,
        data: Optional[dict[str, Any]] = None,
        options=None,
        allow_text: bool = True,
        multi: bool = False,
        header: str = "",
        questions=None,
        tool_call_id: Optional[str] = None,
    ) -> InboxItem:
        item = InboxItem(
            id=uuid.uuid4().hex,
            session_id=session_id,
            kind=kind,
            title=title,
            body=body,
            inbox=inbox,
            visibility=visibility,
            data=dict(data or {}),
            options=list(options or []),
            allow_text=bool(allow_text),
            multi=bool(multi),
            header=str(header or ""),
            questions=list(questions or []),
            tool_call_id=tool_call_id,
        )
        with self._lock:
            # A resumed call must reuse the same approval, even when two
            # clients race or the first prompt was already answered.
            if tool_call_id:
                existing = self.for_tool_call(session_id, tool_call_id)
                if existing is not None:
                    return existing
            elif self.path:
                self._restore()
            if self.path:
                self._save({item.id: _record(item)})
            self._items[item.id] = item
        self._notify_change()
        return item

    def for_tool_call(self, session_id: str, tool_call_id: str) -> Optional[InboxItem]:
        with self._lock:
            self._restore()
            for i in self._items.values():
                if i.session_id == session_id and i.tool_call_id == tool_call_id:
                    return i
            # A locked prompt must not be reissued as a fresh approval on resume.
            if len(self._records) > len(self._items):
                key = _call_key(session_id, tool_call_id)
                for item_id, raw in self._records.items():
                    data = raw.get("data") or {}
                    if item_id not in self._items and (
                        data.get("call_key") == key
                        or (raw.get("session_id"), raw.get("tool_call_id"))
                        == (session_id, tool_call_id)
                    ):
                        raise VaultUnavailable()
        return None

    def add_approval(
        self,
        session_id,
        title,
        *,
        body="",
        inbox="default",
        visibility=VIS_INBOX,
        data=None,
        tool_call_id=None,
    ) -> InboxItem:
        # `data` carries the automation-run context for standing scoped approvals (§25):
        # {task_id, task_title, standing_target?} — the in-app card's "Allow every time" gate.
        return self.add(
            session_id,
            KIND_APPROVAL,
            title,
            body=body,
            inbox=inbox,
            visibility=visibility,
            data=data,
            tool_call_id=tool_call_id,
        )

    def add_question(
        self,
        session_id,
        title,
        *,
        body="",
        inbox="default",
        visibility=VIS_INBOX,
        options=None,
        allow_text=True,
        multi=False,
        header="",
        questions=None,
        tool_call_id=None,
    ) -> InboxItem:
        return self.add(
            session_id,
            KIND_QUESTION,
            title,
            body=body,
            inbox=inbox,
            visibility=visibility,
            options=options,
            allow_text=allow_text,
            multi=multi,
            header=header,
            questions=questions,
            tool_call_id=tool_call_id,
        )

    def add_directory(
        self,
        session_id,
        title,
        *,
        body="",
        inbox="default",
        visibility=VIS_INBOX,
        data=None,
        tool_call_id=None,
    ) -> InboxItem:
        return self.add(
            session_id,
            KIND_DIRECTORY,
            title,
            body=body,
            inbox=inbox,
            visibility=visibility,
            data=data,
            tool_call_id=tool_call_id,
        )

    def add_plan(
        self,
        session_id,
        title,
        *,
        body="",
        inbox="default",
        visibility=VIS_INBOX,
        data=None,
        tool_call_id=None,
    ) -> InboxItem:
        return self.add(
            session_id,
            KIND_PLAN,
            title,
            body=body,
            inbox=inbox,
            visibility=visibility,
            data=data,
            tool_call_id=tool_call_id,
        )

    def add_notification(
        self, session_id, title, *, body="", inbox="default", visibility=VIS_INBOX
    ) -> InboxItem:
        return self.add(
            session_id,
            KIND_NOTIFICATION,
            title,
            body=body,
            inbox=inbox,
            visibility=visibility,
        )

    # -- queries ----------------------------------------------------------------
    def get(self, item_id: str) -> Optional[InboxItem]:
        with self._lock:
            self._restore()
            return self._items.get(item_id)

    def list(
        self,
        *,
        session_id: Optional[str] = None,
        state: Optional[str] = None,
        inbox: Optional[str] = None,
        visibility: Optional[str] = None,
    ) -> list[InboxItem]:
        with self._lock:
            self._restore()
            out = list(self._items.values())
        if session_id is not None:
            out = [i for i in out if i.session_id == session_id]
        if state is not None:
            out = [i for i in out if i.state == state]
        if inbox is not None:
            out = [i for i in out if i.inbox == inbox]
        if visibility is not None:
            out = [i for i in out if i.visibility == visibility]
        return sorted(out, key=lambda i: i.created_at)

    def pending(self, session_id: Optional[str] = None) -> list[InboxItem]:
        return self.list(session_id=session_id, state=STATE_PENDING)

    # -- the state machine ------------------------------------------------------
    def resolve(self, item_id: str, resolution: str) -> bool:
        """Resolve an item exactly once. First responder wins; later attempts are no-ops
        (return False). Fires any awaiting agent (the suspended inbox_approver)."""
        with self._lock:
            self._restore()
            item = self._items.get(item_id)
            if item is None or item.state == STATE_RESOLVED:
                return False
            resolved_at = _now()
            if self.path:
                updated = replace(
                    item, state=STATE_RESOLVED, resolution=resolution, resolved_at=resolved_at
                )
                self._save({item_id: _record(updated)})
            item.state = STATE_RESOLVED
            item.resolution = resolution
            item.resolved_at = resolved_at
        waiter = self._waiters.get(item_id)
        if waiter is not None:
            waiter.set()
        self._notify_change()
        return True

    def resolve_session(
        self, session_id: str, resolution: str = "session deleted"
    ) -> int:
        """Resolve every still-pending item of a session (called when the session is deleted —
        an orphaned approval/question can never be meaningfully answered). Releases any waiter
        the usual way; returns how many items were closed."""
        closed = 0
        for item in self.pending(session_id):
            if self.resolve(item.id, resolution):
                closed += 1
        return closed

    async def wait(self, item_id: str) -> str:
        """Await an item's resolution; returns the resolution string. Used by the approver to
        suspend the agent until a human answers (from any surface)."""
        item = self._items.get(item_id)
        if item is not None and item.state == STATE_RESOLVED:
            return item.resolution or ""
        ev = self._waiters.setdefault(item_id, asyncio.Event())
        await ev.wait()
        resolved = self._items.get(item_id)
        return (resolved.resolution if resolved else "") or ""

    # -- resume reconciliation --------------------------------------------------
    def reconcile_on_resume(self, session_id: str) -> dict:
        """When a user resumes attended control, surface this session's still-pending items
        inline (one place to answer from now on) plus a recap of what was answered while away.
        Single source of truth: every item already has one authoritative resolution."""
        pending = self.pending(session_id)
        recap = [i for i in self.list(session_id=session_id, state=STATE_RESOLVED)]
        return {
            "pending": [asdict(i) for i in pending],
            "recap": [asdict(i) for i in recap],
        }


# -- approver routing -----------------------------------------------------------
_ASKS = {
    "write_file": "Write a file", "replace_in_file": "Edit a file", "apply_patch": "Edit files",
    "apply_unified_diff": "Edit files", "delete_file": "Move a file to the Trash",
    "write_document": "Write a document", "write_presentation": "Write a presentation",
    "write_workbook": "Write a spreadsheet", "edit_document": "Edit a document",
    "edit_presentation": "Edit a presentation", "edit_workbook": "Edit a spreadsheet",
    "revise_document": "Suggest changes in a document", "export_references": "Save a reference list",
    "annotate_image": "Edit a picture", "edit_image": "Edit a picture", "combine_images": "Combine pictures",
    "save_slide_photo": "Save a photo", "save_pdf_pages": "Save pages as pictures",
    "run_shell": "Run a command", "run_python": "Run Python code", "run_r": "Run an R script",
    "send_message": "Send a message", "send_file": "Send a file",
    "email_send": "Send an email", "gmail_send_email": "Send an email",
    "email_save_draft": "Save an email draft", "gmail_create_draft": "Save an email draft",
    "generate_image": "Draw a picture", "save_skill": "Add a skill",
    "create_scheduled_task": "Create an automation", "update_scheduled_task": "Change an automation",
    "delete_scheduled_task": "Delete an automation", "save_script_key": "Keep a key for your scripts",
    "qualitati_proofread": "Proofread on QualiTaTi", "qualitati_annotate": "Annotate on QualiTaTi",
    "start_agent": "Start a coding agent", "run_agent_system": "Run your agents",
    "web_fetch": "Open a web page", "browser_read_url": "Read a web page",
    "read_app": "Read what you saved in an app",
}


def approval_title(tool: str) -> str:
    """What a waiting approval is called in the sidebar, the Inbox and a Slack mirror. It used
    to read "Run `run_agent_system`?", a name only a developer can place."""
    return (_ASKS.get(tool) or " ".join(tool.removeprefix("mcp__").replace("_", " ").split()).capitalize()) + "?"


def inbox_approver(store: InboxStore, session_id: str, *, inbox: str = "default"):
    """An Approver that routes a permission request to the Inbox and suspends until resolved.
    Maps the resolution to an ApprovalOutcome (allow → ONCE, always → ALWAYS_TOOL, else DENY).
    """
    from .engine import ApprovalOutcome, PermissionRequest

    async def approve(request: "PermissionRequest") -> "ApprovalOutcome":
        item = store.add_approval(
            session_id,
            title=approval_title(request.tool_name),
            body=request.reason or "",
            inbox=inbox,
            data={"tool": request.tool_name},
        )
        resolution = await store.wait(item.id)
        if resolution == "always":
            return ApprovalOutcome.ALWAYS_TOOL
        if resolution == "allow":
            return ApprovalOutcome.ONCE
        return ApprovalOutcome.DENY

    return approve
