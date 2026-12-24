"""ConversationStore — global, file-backed session storage shared by all surfaces.

Layout under a base dir (default `~/.config/coworker/`):
  coworker.db                  SQLite index: sessions(id → project, title, n_msgs), workspaces, memory
  conversations/<id>.jsonl     append-only message log, one file per conversation

After a Drive or Gmail call, each appended batch and the conversation's associated
text are sealed with the user's OS vault. Existing conversations are upgraded in place.
"""

from __future__ import annotations

import json
import os
import re
import sqlite3
import tempfile
import threading
from pathlib import Path
from typing import Optional

from . import google_privacy as privacy
from .google_grants import VaultUnavailable
from .sessions import SessionRecord

_PRIVATE_FIELDS = ("title", "auto_title", "origin_label", "extra_roots", "grants", "compaction")
_BATCH = "_google_messages_v1"


def _context(sid: str, field: str, *position: int) -> str:
    # Bind ciphertext to its purpose and exact place in the conversation.
    return json.dumps(["history", sid, field, *position])


def _unseal(sid: str, field: str, text: str, *position: int) -> str:
    if not privacy.is_sealed(text):
        raise VaultUnavailable()
    return privacy.open_text(_context(sid, field, *position), text)


def _seal_fields(sid: str, fields: dict) -> None:
    for name in _PRIVATE_FIELDS:
        if fields.get(name):
            fields[name] = privacy.seal_text(_context(sid, name), fields[name])


def _load_roots(raw: Optional[str]) -> list[dict]:
    if not raw:
        return []
    try:
        value = json.loads(raw)
    except json.JSONDecodeError:
        return []
    return value if isinstance(value, list) else []


def _load_grants(raw: Optional[str]) -> dict:
    if not raw:
        return {}
    try:
        value = json.loads(raw)
    except json.JSONDecodeError:
        return {}
    return value if isinstance(value, dict) else {}


def _display_title(row: dict) -> Optional[str]:
    """Title precedence for every read path: a manual rename (renamed=1) always wins,
    then the generated auto_title, then the first-line snapshot `save()` wrote."""
    if row["renamed"]:
        return row["title"]
    return row["auto_title"] or row["title"]


def typed_text(message: dict) -> str:
    """What the person wrote in this message. A `/skill` pick, or a request made from the Apps
    or Agents page, puts instructions for the model in `content`; a title taken from those
    called every such conversation 'Use the skill "mimi-agents" for this request'."""
    from .attachments import content_to_text

    shown = message.get("_display")
    content = shown if isinstance(shown, str) else message.get("content")
    if isinstance(content, list):
        content = [_named(part) for part in content if isinstance(part, dict)]
    return re.sub(r"^/[\w-]+\s+", "", content_to_text(content, image_placeholder="").strip())


def _named(part: dict) -> dict:
    """An attached file is a part of its own. Its name says what the chat is about; its text,
    which can be the whole of a book, does not belong in a title or in the request for one."""
    marker = re.match(r"\[Attached file: (.+?)(?: — saved to .*)?\]\n", str(part.get("text") or ""))
    name = marker[1] if marker else (part.get("file") or {}).get("filename")
    return {"type": "text", "text": name} if name else part


def title_from(messages: list[dict]) -> str:
    for m in messages:
        if m.get("role") == "user" and (text := typed_text(m)):
            return text.splitlines()[0][:60]
    # Nothing to name it after YET. Empty, never the placeholder: the placeholder is the
    # GUI's to show, and a stored one is sticky (the upsert keeps the first title it sees),
    # so a row created before the first turn — a folder grant does that — was called "New
    # session" for good however the conversation went on (owner report 2026-09-04).
    return ""


class ConversationStore:
    def __init__(self, base_dir: str | Path) -> None:
        self.base = Path(base_dir).expanduser()
        self.base.mkdir(parents=True, exist_ok=True)
        self.conv_dir = self.base / "conversations"
        self.conv_dir.mkdir(exist_ok=True)
        self.db_path = self.base / "coworker.db"

        self._lock = threading.RLock()
        self._conn = sqlite3.connect(self.db_path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._conn.executescript("""
            PRAGMA secure_delete = ON;
            CREATE TABLE IF NOT EXISTS google_sessions (
                session_id TEXT PRIMARY KEY, key_check TEXT
            );
            CREATE TABLE IF NOT EXISTS sessions (
                session_id TEXT PRIMARY KEY, workspace TEXT, model TEXT, mode TEXT,
                title TEXT, agent TEXT DEFAULT 'cowork', n_msgs INTEGER DEFAULT 0, messages TEXT,
                extra_roots TEXT, pinned INTEGER DEFAULT 0, archived INTEGER DEFAULT 0,
                origin TEXT, origin_label TEXT,
                auto_title TEXT, renamed INTEGER DEFAULT 0,
                updated_at TEXT DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS workspaces (
                path TEXT PRIMARY KEY, last_used TEXT DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS store_meta (
                key TEXT PRIMARY KEY, value TEXT
            );
            CREATE TABLE IF NOT EXISTS projects (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                emoji TEXT,
                pinned INTEGER DEFAULT 0,
                archived INTEGER DEFAULT 0,
                sort_order INTEGER DEFAULT 0,
                instructions TEXT,
                source_workspace TEXT,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS tool_runs (
                session_id TEXT NOT NULL,
                message_index INTEGER NOT NULL,
                call_ordinal INTEGER NOT NULL,
                call_id TEXT,
                tool_name TEXT NOT NULL,
                arguments_hash TEXT NOT NULL,
                recovery_policy TEXT NOT NULL,
                state TEXT NOT NULL,
                result TEXT,
                result_status TEXT,
                updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (session_id, message_index, call_ordinal)
            );
            """)
        for ddl in (
            "ALTER TABLE sessions ADD COLUMN title TEXT",
            "ALTER TABLE sessions ADD COLUMN n_msgs INTEGER DEFAULT 0",
            "ALTER TABLE sessions ADD COLUMN agent TEXT DEFAULT 'cowork'",
            "ALTER TABLE sessions ADD COLUMN extra_roots TEXT",
            "ALTER TABLE sessions ADD COLUMN pinned INTEGER DEFAULT 0",
            "ALTER TABLE sessions ADD COLUMN archived INTEGER DEFAULT 0",
            "ALTER TABLE sessions ADD COLUMN origin TEXT",
            # Project metadata (PROJECTS, 2026-08-21): a project IS a workspace row.
            "ALTER TABLE workspaces ADD COLUMN name TEXT",
            "ALTER TABLE workspaces ADD COLUMN emoji TEXT",
            "ALTER TABLE workspaces ADD COLUMN pinned INTEGER DEFAULT 0",
            "ALTER TABLE workspaces ADD COLUMN archived INTEGER DEFAULT 0",
            "ALTER TABLE sessions ADD COLUMN origin_label TEXT",
            "ALTER TABLE sessions ADD COLUMN auto_title TEXT",
            "ALTER TABLE sessions ADD COLUMN renamed INTEGER DEFAULT 0",
            "ALTER TABLE sessions ADD COLUMN grants TEXT",
            "ALTER TABLE sessions ADD COLUMN compaction TEXT",
            # A project is a GROUP, not a folder (2026-08-31). It used to be the
            # workspace path itself, which meant "which project is this in" and
            # "where do its files go" were the same answer and you could not have
            # one without the other. project_id carries membership on its own;
            # `workspace` keeps doing only its real job.
            "ALTER TABLE sessions ADD COLUMN project_id TEXT",
            # A group's standing instructions. They live HERE rather than in a file,
            # because a group has no folder to put a file in — and a temp directory
            # would have been worse than none: the OS empties it, and instructions
            # someone typed must not evaporate.
            "ALTER TABLE projects ADD COLUMN instructions TEXT",
            # The folder this group was migrated FROM. Provenance only — nothing reads
            # it as a working directory — but it is what lets memory the user saved
            # against that folder be re-scoped to the group that replaced it.
            "ALTER TABLE projects ADD COLUMN source_workspace TEXT",
        ):
            try:
                self._conn.execute(ddl)
            except sqlite3.OperationalError:
                pass
        self._conn.commit()
        self._upgrade_google_history()
        self._backfill_counts()
        self._migrate_folder_projects_to_groups()

    def _google_row(self, sid: str) -> Optional[sqlite3.Row]:
        return self._conn.execute(
            "SELECT key_check FROM google_sessions WHERE session_id=?", (sid,)
        ).fetchone()

    def is_google_protected(self, session_id: str) -> bool:
        # The marker survives compaction, truncation and the gap between a tool
        # intent being journaled and its first successful transcript checkpoint.
        with self._lock:
            return self._google_row(session_id) is not None

    @staticmethod
    def _ready(sid: str, marker: Optional[sqlite3.Row]) -> bool:
        if marker is None or not marker["key_check"]:
            return False
        if _unseal(sid, "key", marker["key_check"]) != "ready":
            raise VaultUnavailable()
        return True

    def protect_google(self, session_id: str) -> None:
        """Check the vault before execution. Never mix keys after a vault reset."""
        sid = session_id
        with self._lock:
            marker = self._google_row(sid)
            if self._ready(sid, marker):
                return
            if marker is None:
                # Commit first. A crash or locked vault leaves a retryable marker,
                # so no subsequent writer can fall back to plaintext.
                self._conn.execute(
                    "INSERT OR IGNORE INTO google_sessions(session_id) VALUES (?)", (sid,)
                )
                self._conn.commit()
            with self._conn:
                self._conn.execute("BEGIN IMMEDIATE")
                # Another app instance could have finished the upgrade meanwhile.
                if not self._ready(sid, self._google_row(sid)):
                    self._seal_existing(sid)

    def _seal_existing(self, sid: str) -> None:
        check = privacy.seal_text(_context(sid, "key"), "ready")
        row = self._conn.execute("SELECT * FROM sessions WHERE session_id=?", (sid,)).fetchone()
        messages = self._read_jsonl(sid)
        if row:
            if messages is None:
                messages = json.loads(row["messages"] or "[]")
            fields = dict(row)
            fields["title"] = fields["title"] or title_from(messages) or None
            _seal_fields(sid, fields)
            self._conn.execute(
                "UPDATE sessions SET title=:title, auto_title=:auto_title, origin_label=:origin_label, "
                "extra_roots=:extra_roots, grants=:grants, compaction=:compaction, messages=NULL, "
                "n_msgs=:count WHERE session_id=:session_id",
                {**fields, "count": len(messages)},
            )
        if messages:
            self._write_all(sid, messages)
        runs = self._conn.execute(
            "SELECT message_index, call_ordinal, result FROM tool_runs "
            "WHERE session_id=? AND result IS NOT NULL",
            (sid,),
        ).fetchall()
        for index, ordinal, result in runs:
            protected = privacy.seal_text(_context(sid, "result", index, ordinal), result)
            self._conn.execute(
                "UPDATE tool_runs SET result=? WHERE session_id=? AND message_index=? AND call_ordinal=?",
                (protected, sid, index, ordinal),
            )
        self._conn.execute(
            "UPDATE google_sessions SET key_check=? WHERE session_id=?", (check, sid)
        )

    def _upgrade_google_history(self) -> None:
        # Older transcripts may predate the execution journal, and a compacted
        # transcript may contain no Google call even though its journal does.
        if not self._conn.execute(
            "SELECT 1 FROM store_meta WHERE key='google_history_v1'"
        ).fetchone():
            pending = {
                sid
                for sid, tool in self._conn.execute(
                    "SELECT DISTINCT session_id, tool_name FROM tool_runs"
                )
                if privacy.is_google_tool(tool)
            }
            for sid, inline in self._conn.execute("SELECT session_id, messages FROM sessions"):
                if sid in pending or self.is_google_protected(sid):
                    continue
                try:
                    messages = self._read_jsonl(sid)
                    if privacy.google_history(
                        messages if messages is not None else json.loads(inline or "[]")
                    ):
                        pending.add(sid)
                except (OSError, ValueError, VaultUnavailable):
                    # Preserve damaged records for the normal recovery path.
                    continue
            with self._conn:
                self._conn.executemany(
                    "INSERT OR IGNORE INTO google_sessions(session_id) VALUES (?)",
                    ((sid,) for sid in pending),
                )
                self._conn.execute(
                    "INSERT OR IGNORE INTO store_meta VALUES ('google_history_v1','1')"
                )
        for (sid,) in self._conn.execute(
            "SELECT session_id FROM google_sessions WHERE key_check IS NULL"
        ).fetchall():
            try:
                self.protect_google(sid)
            except (OSError, ValueError, VaultUnavailable):
                # An unavailable vault must not prevent unrelated chats opening.
                continue

    def _private(self, sid: str) -> bool:
        marker = self._google_row(sid)
        if marker is None:
            return False
        if not marker["key_check"]:
            self.protect_google(sid)
        return True

    def _read_fields(self, row: sqlite3.Row, *, preview: bool = False) -> dict:
        fields = dict(row)
        sid = fields["session_id"]
        try:
            marker = self._google_row(sid)
            if marker is not None:
                if not marker["key_check"]:
                    self.protect_google(sid)
                    fields = dict(
                        self._conn.execute(
                            "SELECT * FROM sessions WHERE session_id=?", (sid,)
                        ).fetchone()
                    )
                for name in _PRIVATE_FIELDS:
                    if fields.get(name) and (
                        not preview or name in ("title", "auto_title", "origin_label")
                    ):
                        fields[name] = _unseal(sid, name, fields[name])
        except (OSError, ValueError, VaultUnavailable):
            if not preview:
                raise
            fields.update(title="Locked conversation", auto_title=None, origin_label=None)
        return fields

    def _stored(self, sid: str, field: str, text: str, *position: int) -> str:
        if self.is_google_protected(sid):
            self.protect_google(sid)
            return privacy.seal_text(_context(sid, field, *position), text)
        return text

    # -- file helpers -----------------------------------------------------------
    def _file(self, sid: str) -> Path:
        return self.conv_dir / f"{sid}.jsonl"

    def _read_jsonl(self, sid: str) -> Optional[list[dict]]:
        path = self._file(sid)
        if not path.exists():
            return None
        raw_bytes = path.read_bytes()
        raw_lines = [line for line in raw_bytes.splitlines() if line.strip()]
        messages: list[dict] = []
        marker = self._google_row(sid)
        for index, raw in enumerate(raw_lines):
            try:
                entry = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                # A process can die between write(2) and fsync(2), leaving only the
                # final JSON object torn.  Preserve the valid prefix; corruption in
                # the middle is not a crash tail and must remain visible.
                if index == len(raw_lines) - 1 and not raw_bytes.endswith(b"\n"):
                    break
                raise
            if isinstance(entry, dict) and _BATCH in entry:
                # One vault operation per checkpoint, even for long tool turns.
                if marker is None:
                    raise VaultUnavailable()
                data = _unseal(sid, "messages", entry[_BATCH], len(messages))
                messages.extend(json.loads(data))
            elif marker is not None and marker["key_check"]:
                raise VaultUnavailable()
            else:
                messages.append(entry)
        return messages

    def _lines(self, sid: str, messages: list[dict], offset: int) -> str:
        if self.is_google_protected(sid):
            batch = privacy.seal_text(_context(sid, "messages", offset), json.dumps(messages))
            return json.dumps({_BATCH: batch}) + "\n"
        return "".join(json.dumps(m) + "\n" for m in messages)

    def _append(self, sid: str, messages: list[dict], offset: int = 0) -> None:
        path = self._file(sid)
        needs_separator = False
        if path.exists():
            raw_bytes = path.read_bytes()
            raw_lines = [line for line in raw_bytes.splitlines() if line.strip()]
            if raw_lines:
                try:
                    json.loads(raw_lines[-1].decode("utf-8"))
                    needs_separator = not raw_bytes.endswith(b"\n")
                except (UnicodeDecodeError, json.JSONDecodeError):
                    # Repair a previously tolerated torn tail before appending; otherwise
                    # the new valid object would be glued to corrupt bytes and lost too.
                    self._write_all(sid, self._read_jsonl(sid) or [])
        payload = self._lines(sid, messages, offset)
        with open(path, "a", encoding="utf-8") as f:
            if needs_separator:
                f.write("\n")
            f.write(payload)
            f.flush()
            os.fsync(f.fileno())

    def _write_all(self, sid: str, messages: list[dict]) -> None:
        target = self._file(sid)
        fd, temporary = tempfile.mkstemp(
            prefix=f".{sid}.", suffix=".tmp", dir=self.conv_dir
        )
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                stream.write(self._lines(sid, messages, 0))
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, target)
            # Persist the directory entry where the platform supports directory fsync.
            try:
                directory_fd = os.open(
                    self.conv_dir,
                    os.O_RDONLY | getattr(os, "O_DIRECTORY", 0),
                )
            except OSError:
                directory_fd = None
            if directory_fd is not None:
                try:
                    os.fsync(directory_fd)
                finally:
                    os.close(directory_fd)
        finally:
            try:
                os.unlink(temporary)
            except FileNotFoundError:
                pass

    def _migrate_folder_projects_to_groups(self) -> None:
        """Turn each folder-backed project into a group, once.

        A project used to BE a workspace folder, so membership was "your workspace
        equals the project's path". Groups replace that, and this carries the
        existing ones over: every workspace that has real sessions becomes a project
        row, and those sessions get its project_id.

        `sessions.workspace` is deliberately NOT touched. It still says where the
        session's files live, which must not change because the way they are
        ORGANISED did. Nothing moves on disk.

        Idempotent: it only considers sessions whose project_id is still NULL, so a
        session later dragged out of its group is not silently dragged back in on the
        next start.
        """
        import uuid as _uuid

        with self._lock:
            # Exactly once, ever — recorded by a flag rather than inferred from the
            # data. Inferring it ("no groups yet?") re-ran the migration on every
            # start, so a session the user deliberately dragged OUT of its group was
            # silently filed straight back in on the next launch.
            done = self._conn.execute(
                "SELECT value FROM store_meta WHERE key='folder_projects_migrated'"
            ).fetchone()
            if done is not None:
                return
            rows = self._conn.execute(
                # A per-conversation scratch directory is named after the session that
                # owns it (`<scratch base>/<session id>`), so it is that session's
                # private working area and never a project. Excluded by that exact
                # shape rather than by guessing at path prefixes — the store must not
                # need to know where the manager puts scratch.
                "SELECT s.workspace AS path, COUNT(*) AS n FROM sessions s "
                "WHERE s.project_id IS NULL AND s.workspace IS NOT NULL "
                "  AND s.workspace != '' AND s.session_id NOT LIKE '\\_\\_%' ESCAPE '\\' "
                "  AND s.workspace NOT LIKE '%/' || s.session_id "
                "  AND s.workspace NOT LIKE '%\\' || s.session_id "
                "GROUP BY s.workspace",
                (),
            ).fetchall()
            meta = {
                r["path"]: r
                for r in self._conn.execute(
                    "SELECT path, name, emoji, pinned, archived FROM workspaces"
                ).fetchall()
            }
            for row in rows:
                path = row["path"]
                if self._is_scratch_like(path):
                    continue  # a per-conversation scratch dir was never a project
                m = meta.get(path)
                name = (m["name"] if m and m["name"] else "") or Path(path).name or path
                pid = f"grp_{_uuid.uuid4().hex[:12]}"
                self._conn.execute(
                    "INSERT INTO projects (id, name, emoji, pinned, archived, source_workspace) "
                    "VALUES (?,?,?,?,?,?)",
                    (
                        pid,
                        name[:80],
                        (m["emoji"] if m else "") or "",
                        int(bool(m["pinned"])) if m else 0,
                        int(bool(m["archived"])) if m else 0,
                        path,
                    ),
                )
                self._conn.execute(
                    "UPDATE sessions SET project_id=? WHERE workspace=? AND project_id IS NULL",
                    (pid, path),
                )
            self._conn.execute(
                "INSERT OR REPLACE INTO store_meta (key, value) VALUES ('folder_projects_migrated','1')"
            )
            self._conn.commit()

    @staticmethod
    def _is_scratch_like(path: str) -> bool:
        """Machinery folders that were never projects.

        `__`-prefixed names are MimiWork's own (an automation's `__task__…` working
        directory, for instance). Per-session scratch dirs are excluded by the query
        above instead, which matches them exactly rather than by naming convention.
        """
        name = Path(str(path or "")).name
        return name.startswith("__") or name.startswith("session-")

    def _backfill_counts(self) -> None:
        """One-time per session: move any inline blob into a .jsonl and persist
        title + n_msgs in the index. Skips already-migrated rows on later startups."""
        with self._lock:
            # Rows a pre-turn save stamped with the placeholder (see title_from): clear it
            # so the loop below names them from their transcript, once.
            self._conn.execute(
                "UPDATE sessions SET title = NULL WHERE title = 'New session' AND renamed = 0"
            )
            rows = self._conn.execute(
                "SELECT session_id, messages, n_msgs, title FROM sessions"
            ).fetchall()
            for row in rows:
                sid = row["session_id"]
                if self.is_google_protected(sid):
                    continue  # count and title are handled during the vault upgrade
                jsonl = self._file(sid)
                if jsonl.exists() and row["title"] and row["n_msgs"]:
                    continue  # already migrated
                if jsonl.exists():
                    messages = self._read_jsonl(sid) or []
                elif row["messages"]:
                    try:
                        messages = json.loads(row["messages"])
                    except json.JSONDecodeError:
                        messages = []
                    if messages:
                        self._append(sid, messages)
                    self._conn.execute(
                        "UPDATE sessions SET messages = NULL WHERE session_id = ?",
                        (sid,),
                    )
                else:
                    messages = []
                self._conn.execute(
                    "UPDATE sessions SET n_msgs = ?, title = ? WHERE session_id = ?",
                    (len(messages), row["title"] or title_from(messages) or None, sid),
                )
            self._conn.commit()

    # -- API --------------------------------------------------------------------
    def save(self, record: SessionRecord) -> None:
        sid = record.session_id
        with self._lock:
            if self.is_google_protected(sid) or privacy.google_history(record.messages):
                self.protect_google(sid)
            # lazily migrate a legacy inline blob into the .jsonl
            if not self._file(sid).exists():
                row = self._conn.execute(
                    "SELECT messages FROM sessions WHERE session_id = ?", (sid,)
                ).fetchone()
                if row and row["messages"]:
                    try:
                        legacy = json.loads(row["messages"])
                    except json.JSONDecodeError:
                        legacy = []
                    if privacy.google_history(legacy):
                        self.protect_google(sid)
                    elif legacy:
                        self._append(sid, legacy)

            previous = self._read_jsonl(sid) or []
            if not self.is_google_protected(sid) and privacy.google_history(previous):
                self.protect_google(sid)
            existing = len(previous)
            if len(record.messages) > existing:
                self._append(sid, record.messages[existing:], existing)
            elif len(record.messages) < existing:  # rare; not append-only
                self._write_all(sid, record.messages)

            fields = {
                "title": record.title or title_from(record.messages) or None,
                "extra_roots": json.dumps(record.extra_roots or []),
                "grants": json.dumps(record.grants or {}),
                "compaction": json.dumps(record.compaction or {}),
            }
            if self.is_google_protected(sid):
                _seal_fields(sid, fields)
            self._conn.execute(
                """
                INSERT INTO sessions (session_id, workspace, model, mode, title, agent, n_msgs, messages, extra_roots, grants, compaction, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, CURRENT_TIMESTAMP)
                ON CONFLICT(session_id) DO UPDATE SET
                    workspace = excluded.workspace, model = excluded.model, mode = excluded.mode,
                    title = COALESCE(NULLIF(sessions.title, ''), excluded.title), agent = excluded.agent,
                    n_msgs = excluded.n_msgs, messages = NULL, extra_roots = excluded.extra_roots,
                    grants = excluded.grants, compaction = excluded.compaction,
                    updated_at = CURRENT_TIMESTAMP
                """,
                (
                    sid,
                    record.workspace,
                    record.model,
                    record.mode,
                    fields["title"],
                    record.agent,
                    len(record.messages),
                    fields["extra_roots"],
                    fields["grants"],
                    fields["compaction"],
                ),
            )
            self._conn.commit()
        self.touch_workspace(record.workspace)

    def load(self, session_id: str) -> Optional[SessionRecord]:
        with self._lock:
            protected = self._private(session_id)
            stored = self._conn.execute(
                "SELECT * FROM sessions WHERE session_id = ?", (session_id,)
            ).fetchone()
            if not stored:
                return None
            row = self._read_fields(stored)
            messages = self._read_jsonl(session_id)
            if messages is None:
                try:
                    messages = json.loads(row["messages"] or "[]")
                except json.JSONDecodeError:
                    messages = []
            if not protected and privacy.google_history(messages):
                self.protect_google(session_id)
        return SessionRecord(
            session_id=session_id,
            workspace=row["workspace"],
            model=row["model"],
            mode=row["mode"],
            messages=messages,
            title=_display_title(row),
            agent=row["agent"] or "cowork",
            message_count=len(messages),
            updated_at=row["updated_at"],
            extra_roots=_load_roots(
                row["extra_roots"] if "extra_roots" in row.keys() else None
            ),
            grants=_load_grants(row["grants"] if "grants" in row.keys() else None),
            # Auto-compaction state (OPE-27) — same defensive parse as grants.
            compaction=_load_grants(
                row["compaction"] if "compaction" in row.keys() else None
            ),
            pinned=bool(row["pinned"]),
            archived=bool(row["archived"]),
            origin=row["origin"],
            origin_label=row["origin_label"],
            project_id=row["project_id"] if "project_id" in row.keys() else None,
        )

    def search(self, query: str, limit: int = 20) -> list[dict]:
        """Conversations with a message containing every word of the query, newest first, each
        with the passage that matched. Only what people and Mimi wrote counts, never tool output.

        ponytail: reads the files on every search (about 0.2 s per 100 MB); move to an SQLite
        FTS table if histories grow past a gigabyte. A conversation that used Google data is
        sealed on disk and is found by its title only."""
        from .attachments import content_to_text

        words = query.lower().split()
        if not words:
            return []
        # Checking the raw bytes first skips parsing most files. They are ASCII JSON, where é
        # and É are two different escapes, so each word is looked for in its usual spellings.
        needles = [{json.dumps(v)[1:-1].lower().encode() for v in (w, w.upper(), w.capitalize())} for w in words]

        def may_match(raw: bytes) -> bool:
            low = raw.lower()
            return all(any(spelling in low for spelling in word) for word in needles)

        with self._lock:
            rows = self._conn.execute(
                "SELECT session_id FROM sessions WHERE session_id NOT IN (SELECT session_id FROM google_sessions) "
                "AND session_id NOT LIKE '\\_\\_%' ESCAPE '\\' ORDER BY updated_at DESC").fetchall()
        hits: list[dict] = []
        for (sid,) in rows:
            try:
                raw = self._file(sid).read_bytes()
            except OSError:
                continue
            if not may_match(raw):
                continue
            for line in filter(may_match, raw.splitlines()):
                try:
                    message = json.loads(line)
                except ValueError:
                    continue
                role = message.get("role") if isinstance(message, dict) else None
                if role == "user" and isinstance(message.get("_display"), str):
                    text = typed_text(message)
                elif role in ("user", "assistant"):  # with the text of the files attached to it
                    text = content_to_text(message.get("content"), image_placeholder="")
                else:
                    continue
                flat = " ".join(text.split())
                found = flat.lower()
                if all(w in found for w in words):
                    at = max(0, found.index(words[0]) - 40)
                    hits.append({"session_id": sid, "snippet": ("…" if at else "") + flat[at:at + 140]})
                    break
            if len(hits) >= limit:
                break
        return hits

    def fork(self, session_id: str) -> Optional[str]:
        """Branch a conversation: copy the transcript + scope (workspace, extra
        roots, grants, compaction) under a fresh id so the user can try another
        direction without losing the original. Returns the new id, or None when
        the source doesn't exist."""
        src = self.load(session_id)
        if src is None:
            return None
        import uuid

        new_id = uuid.uuid4().hex
        if self.is_google_protected(session_id):
            self.protect_google(new_id)
        self.save(
            SessionRecord(
                session_id=new_id,
                workspace=src.workspace,
                model=src.model,
                mode=src.mode,
                messages=src.messages,
                title=f"Fork of {src.title or 'session'}",
                agent=src.agent,
                extra_roots=src.extra_roots,
                grants=src.grants,
                compaction=src.compaction,
            )
        )
        # Provenance rides the origin fields (save() doesn't touch them).
        self.set_origin(new_id, "fork", src.title or "")
        return new_id

    def set_extra_roots(self, session_id: str, extra_roots: list[dict]) -> None:
        """Persist just the session's added folders, independent of its message log — used when
        the user adds/removes a folder (which may happen with no active engine)."""
        with self._lock:
            self._conn.execute(
                "UPDATE sessions SET extra_roots = ?, updated_at = CURRENT_TIMESTAMP WHERE session_id = ?",
                (self._stored(session_id, "extra_roots", json.dumps(extra_roots or [])), session_id),
            )
            self._conn.commit()

    def list(self, *, workspace: Optional[str] = None) -> list[SessionRecord]:
        with self._lock:
            if workspace is None:
                rows = self._conn.execute(
                    "SELECT * FROM sessions ORDER BY pinned DESC, updated_at DESC"
                ).fetchall()
            else:
                rows = self._conn.execute(
                    "SELECT * FROM sessions WHERE workspace = ? ORDER BY pinned DESC, updated_at DESC",
                    (workspace,),
                ).fetchall()
            records = [self._read_fields(row, preview=True) for row in rows]
        return [
            SessionRecord(
                session_id=r["session_id"],
                workspace=r["workspace"],
                model=r["model"],
                mode=r["mode"],
                messages=[],
                title=_display_title(r),
                agent=r["agent"] or "cowork",
                message_count=r["n_msgs"] or 0,
                updated_at=r["updated_at"],
                pinned=bool(r["pinned"]),
                archived=bool(r["archived"]),
                origin=r["origin"],
                origin_label=r["origin_label"],
                project_id=r["project_id"],
            )
            for r in records
        ]

    def touch_workspace(self, path: str) -> None:
        with self._lock:
            self._conn.execute(
                "INSERT INTO workspaces (path, last_used) VALUES (?, CURRENT_TIMESTAMP) "
                "ON CONFLICT(path) DO UPDATE SET last_used = CURRENT_TIMESTAMP",
                (path,),
            )
            self._conn.commit()

    def recent_workspaces(self, limit: int = 20) -> list[str]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT path FROM workspaces ORDER BY last_used DESC LIMIT ?", (limit,)
            ).fetchall()
        return [r["path"] for r in rows]

    def canonicalize_workspaces(self) -> None:
        with self._lock:
            for (ws,) in self._conn.execute(
                "SELECT DISTINCT workspace FROM sessions WHERE workspace IS NOT NULL"
            ).fetchall():
                real = os.path.realpath(ws)
                if real != ws:
                    self._conn.execute(
                        "UPDATE sessions SET workspace = ? WHERE workspace = ?",
                        (real, ws),
                    )
            latest: dict[str, sqlite3.Row] = {}
            for row in self._conn.execute("SELECT * FROM workspaces").fetchall():
                real = os.path.realpath(row["path"])
                if real not in latest or (row["last_used"] or "") > (
                    latest[real]["last_used"] or ""
                ):
                    latest[real] = row
            self._conn.execute("DELETE FROM workspaces")
            for path, row in latest.items():
                # Project metadata rides along — collapsing /tmp vs /private/tmp must
                # never drop a name, emoji, pin or archive flag.
                self._conn.execute(
                    "INSERT OR REPLACE INTO workspaces "
                    "(path, last_used, name, emoji, pinned, archived) VALUES (?, ?, ?, ?, ?, ?)",
                    (
                        path,
                        row["last_used"],
                        row["name"],
                        row["emoji"],
                        row["pinned"] or 0,
                        row["archived"] or 0,
                    ),
                )
            self._conn.commit()

    # -- projects (a project is a workspace row + display metadata) --------------
    _PROJECT_FIELDS = ("name", "emoji", "pinned", "archived")

    # -- projects as groups (2026-08-31) ---------------------------------------
    # A project groups sessions and nothing else: no path, no folder, no bearing on
    # where a session writes. Membership is `sessions.project_id`.

    def create_project(self, name: str, emoji: str = "") -> dict:
        import uuid as _uuid

        pid = f"grp_{_uuid.uuid4().hex[:12]}"
        with self._lock:
            self._conn.execute(
                "INSERT INTO projects (id, name, emoji) VALUES (?,?,?)",
                (pid, (name or "New project")[:80], emoji or ""),
            )
            self._conn.commit()
        return {"id": pid, "name": (name or "New project")[:80], "emoji": emoji or ""}

    def list_projects(self) -> list[dict]:
        """Every group with its live session count, most recently active first.

        The count and last_activity come from the member sessions, so a group that
        has been emptied sorts to the bottom rather than pretending to be current.
        Archived sessions do not count toward the badge — the group would look busy
        while showing nothing when opened.
        """
        with self._lock:
            rows = self._conn.execute(
                "SELECT p.id, p.name, p.emoji, p.pinned, p.archived, p.sort_order, p.instructions, "
                "       COUNT(s.session_id) AS sessions, MAX(s.updated_at) AS last_activity "
                "FROM projects p "
                "LEFT JOIN sessions s ON s.project_id = p.id AND s.archived = 0 "
                "     AND s.session_id NOT LIKE '\\_\\_%' ESCAPE '\\' "
                "GROUP BY p.id "
                "ORDER BY p.pinned DESC, p.sort_order ASC, last_activity DESC, p.created_at DESC",
                (),
            ).fetchall()
        return [
            {
                "id": r["id"],
                "name": r["name"],
                "emoji": r["emoji"] or "",
                "pinned": bool(r["pinned"]),
                "archived": bool(r["archived"]),
                "sessions": int(r["sessions"] or 0),
                "last_activity": r["last_activity"] or "",
                "has_instructions": bool((r["instructions"] or "").strip()),
            }
            for r in rows
        ]

    def project_origins(self) -> dict[str, str]:
        """`{project_id: the folder it was migrated from}` for groups that came from one.

        Provenance from the folder-to-group migration. The manager uses it once, to move
        memory the user saved against a folder onto the group that replaced it.
        """
        with self._lock:
            rows = self._conn.execute(
                "SELECT id, source_workspace FROM projects WHERE source_workspace IS NOT NULL "
                "AND source_workspace != ''"
            ).fetchall()
        return {r["id"]: r["source_workspace"] for r in rows}

    def project_instructions(self, project_id: str) -> str:
        """The group's standing instructions, or "" — read per session build."""
        if not project_id:
            return ""
        with self._lock:
            row = self._conn.execute(
                "SELECT instructions FROM projects WHERE id=?", (project_id,)
            ).fetchone()
        return (row["instructions"] or "") if row else ""

    def update_project(self, project_id: str, **fields) -> bool:
        allowed = {"name", "emoji", "pinned", "archived", "sort_order", "instructions"}
        sets, values = [], []
        for key, value in fields.items():
            if key not in allowed or value is None:
                continue
            sets.append(f"{key}=?")
            values.append(
                int(bool(value)) if key in ("pinned", "archived") else value
            )
        if not sets:
            return False
        values.append(project_id)
        with self._lock:
            cur = self._conn.execute(
                f"UPDATE projects SET {', '.join(sets)} WHERE id=?", values
            )
            self._conn.commit()
        return cur.rowcount > 0

    def delete_project(self, project_id: str) -> bool:
        """Remove the group. Its sessions are UNGROUPED, never deleted — a group is
        an organising idea, and deleting one must not take conversations with it."""
        with self._lock:
            self._conn.execute(
                "UPDATE sessions SET project_id=NULL WHERE project_id=?", (project_id,)
            )
            cur = self._conn.execute("DELETE FROM projects WHERE id=?", (project_id,))
            self._conn.commit()
        return cur.rowcount > 0

    def set_session_project(self, session_id: str, project_id: Optional[str]) -> bool:
        """Move a session into a group, or out of one with None."""
        with self._lock:
            if project_id is not None:
                exists = self._conn.execute(
                    "SELECT 1 FROM projects WHERE id=?", (project_id,)
                ).fetchone()
                if exists is None:
                    return False
            cur = self._conn.execute(
                "UPDATE sessions SET project_id=? WHERE session_id=?",
                (project_id, session_id),
            )
            self._conn.commit()
        return cur.rowcount > 0

    def workspaces_with_meta(self, limit: int = 200) -> list[dict]:
        """Recent workspaces with their project metadata, most recently used first."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT path, last_used, name, emoji, pinned, archived FROM workspaces "
                "ORDER BY last_used DESC LIMIT ?",
                (limit,),
            ).fetchall()
        return [
            {
                "path": r["path"],
                "last_used": r["last_used"],
                "name": r["name"],
                "emoji": r["emoji"],
                "pinned": bool(r["pinned"]),
                "archived": bool(r["archived"]),
            }
            for r in rows
        ]

    def workspace_meta(self, path: str) -> Optional[dict]:
        with self._lock:
            r = self._conn.execute(
                "SELECT path, last_used, name, emoji, pinned, archived FROM workspaces "
                "WHERE path = ?",
                (path,),
            ).fetchone()
        if r is None:
            return None
        return {
            "path": r["path"],
            "last_used": r["last_used"],
            "name": r["name"],
            "emoji": r["emoji"],
            "pinned": bool(r["pinned"]),
            "archived": bool(r["archived"]),
        }

    def delete_workspace(self, path: str) -> bool:
        """Forget a workspace row (project identity + recents entry). Sessions are deleted
        separately and the folder itself is never touched — this is bookkeeping only."""
        with self._lock:
            cur = self._conn.execute("DELETE FROM workspaces WHERE path = ?", (path,))
            self._conn.commit()
        return cur.rowcount > 0

    def set_workspace_meta(self, path: str, **fields) -> bool:
        """Update project display metadata; unknown fields are ignored. Creates the
        workspace row if needed so a project can be named before its first session."""
        updates = {k: v for k, v in fields.items() if k in self._PROJECT_FIELDS}
        if not updates:
            return False
        self.touch_workspace(path)
        sets = ", ".join(f"{k} = ?" for k in updates)
        vals = [
            (int(bool(v)) if k in ("pinned", "archived") else (v or None))
            for k, v in updates.items()
        ]
        with self._lock:
            self._conn.execute(
                f"UPDATE workspaces SET {sets} WHERE path = ?", (*vals, path)
            )
            self._conn.commit()
        return True

    def session_stats_by_workspace(self) -> dict[str, dict]:
        """{workspace: {"sessions": n, "last_activity": iso}} over non-archived sessions."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT workspace, COUNT(*) AS n, MAX(updated_at) AS last "
                "FROM sessions WHERE workspace IS NOT NULL AND archived = 0 "
                "GROUP BY workspace"
            ).fetchall()
        return {
            r["workspace"]: {"sessions": r["n"], "last_activity": r["last"]} for r in rows
        }

    def delete(self, session_id: str) -> bool:
        with self._lock:
            self._conn.execute(
                "DELETE FROM google_sessions WHERE session_id = ?", (session_id,)
            )
            self._conn.execute(
                "DELETE FROM tool_runs WHERE session_id = ?", (session_id,)
            )
            cur = self._conn.execute(
                "DELETE FROM sessions WHERE session_id = ?", (session_id,)
            )
            self._conn.commit()
        path = self._file(session_id)
        if path.exists():
            path.unlink()
        return cur.rowcount > 0

    # -- crash-safe tool execution journal --------------------------------------
    def prepare_tool_run(
        self,
        session_id: str,
        message_index: int,
        call_ordinal: int,
        *,
        call_id: str,
        tool_name: str,
        arguments_hash: str,
        recovery_policy: str,
    ) -> dict:
        """Create the durable intent record before authorization/execution.

        INSERT OR IGNORE makes reconstruction idempotent.  The caller validates
        identity fields on the returned row so a rewritten transcript cannot be
        mistaken for an older operation occupying the same position.
        """
        with self._lock:
            if privacy.is_google_tool(tool_name) or self.is_google_protected(session_id):
                self.protect_google(session_id)
            self._conn.execute(
                """
                INSERT OR IGNORE INTO tool_runs
                    (session_id, message_index, call_ordinal, call_id, tool_name,
                     arguments_hash, recovery_policy, state)
                VALUES (?, ?, ?, ?, ?, ?, ?, 'prepared')
                """,
                (
                    session_id,
                    message_index,
                    call_ordinal,
                    call_id,
                    tool_name,
                    arguments_hash,
                    recovery_policy,
                ),
            )
            self._conn.commit()
            return self.get_tool_run(session_id, message_index, call_ordinal) or {}

    def get_tool_run(
        self, session_id: str, message_index: int, call_ordinal: int
    ) -> Optional[dict]:
        with self._lock:
            protected = self._private(session_id)
            row = self._conn.execute(
                """
                SELECT * FROM tool_runs
                WHERE session_id = ? AND message_index = ? AND call_ordinal = ?
                """,
                (session_id, message_index, call_ordinal),
            ).fetchone()
            if row is None:
                return None
            run = dict(row)
            if protected and run["result"] is not None:
                run["result"] = _unseal(
                    session_id, "result", run["result"], message_index, call_ordinal
                )
            return run

    def start_tool_run(
        self, session_id: str, message_index: int, call_ordinal: int
    ) -> None:
        with self._lock:
            cur = self._conn.execute(
                """
                UPDATE tool_runs SET state = 'running', updated_at = CURRENT_TIMESTAMP
                WHERE session_id = ? AND message_index = ? AND call_ordinal = ?
                  AND state = 'prepared'
                """,
                (session_id, message_index, call_ordinal),
            )
            if cur.rowcount != 1:
                self._conn.rollback()
                raise RuntimeError("tool run is not executable")
            self._conn.commit()

    def reset_replay_safe_tool_run(
        self, session_id: str, message_index: int, call_ordinal: int
    ) -> None:
        """Claim recovery of a running read by moving it back to executable state."""
        with self._lock:
            cur = self._conn.execute(
                """
                UPDATE tool_runs SET state = 'prepared', updated_at = CURRENT_TIMESTAMP
                WHERE session_id = ? AND message_index = ? AND call_ordinal = ?
                  AND state = 'running' AND recovery_policy = 'replay_safe'
                """,
                (session_id, message_index, call_ordinal),
            )
            if cur.rowcount != 1:
                self._conn.rollback()
                raise RuntimeError("replay-safe tool run could not be claimed")
            self._conn.commit()

    def finish_tool_run(
        self,
        session_id: str,
        message_index: int,
        call_ordinal: int,
        *,
        result: str,
        result_status: str,
    ) -> None:
        state = "succeeded" if result_status == "ok" else "failed"
        with self._lock:
            cur = self._conn.execute(
                """
                UPDATE tool_runs
                SET state = ?, result = ?, result_status = ?, updated_at = CURRENT_TIMESTAMP
                WHERE session_id = ? AND message_index = ? AND call_ordinal = ?
                  AND state = 'running'
                """,
                (
                    state,
                    self._stored(session_id, "result", result, message_index, call_ordinal),
                    result_status,
                    session_id,
                    message_index,
                    call_ordinal,
                ),
            )
            if cur.rowcount != 1:
                self._conn.rollback()
                raise RuntimeError("tool run result could not be committed")
            self._conn.commit()

    def cancel_tool_run(
        self,
        session_id: str,
        message_index: int,
        call_ordinal: int,
        *,
        reason: str,
        result_status: str,
    ) -> None:
        """Commit a prepared call that was denied/stopped before execution."""
        result = json.dumps({"error": "tool call not executed", "reason": reason})
        with self._lock:
            self._conn.execute(
                """
                UPDATE tool_runs
                SET state = 'failed', result = ?, result_status = ?,
                    updated_at = CURRENT_TIMESTAMP
                WHERE session_id = ? AND message_index = ? AND call_ordinal = ?
                  AND state = 'prepared'
                """,
                (
                    self._stored(session_id, "result", result, message_index, call_ordinal),
                    result_status,
                    session_id,
                    message_index,
                    call_ordinal,
                ),
            )
            self._conn.commit()

    def mark_tool_indeterminate(
        self, session_id: str, message_index: int, call_ordinal: int
    ) -> None:
        with self._lock:
            self._conn.execute(
                """
                UPDATE tool_runs SET state = 'indeterminate', updated_at = CURRENT_TIMESTAMP
                WHERE session_id = ? AND message_index = ? AND call_ordinal = ?
                  AND state NOT IN ('succeeded', 'failed')
                """,
                (session_id, message_index, call_ordinal),
            )
            self._conn.commit()

    def set_workspace(self, session_id: str, workspace: str) -> bool:
        """Re-bind a session to another project folder (drag-to-project in the sidebar)."""
        with self._lock:
            cur = self._conn.execute(
                "UPDATE sessions SET workspace = ?, updated_at = CURRENT_TIMESTAMP WHERE session_id = ?",
                (workspace, session_id),
            )
            self._conn.commit()
        return cur.rowcount > 0

    def set_mode(self, session_id: str, mode: str) -> bool:
        """Remember a permission level chosen between turns. Updates an existing row only —
        choosing a mode on a chat never used must not create an empty conversation."""
        with self._lock:
            cur = self._conn.execute(
                "UPDATE sessions SET mode = ? WHERE session_id = ?", (mode, session_id)
            )
            self._conn.commit()
        return cur.rowcount > 0

    def rename(self, session_id: str, title: str) -> bool:
        clean = " ".join((title or "").split())[:120]
        if not clean:
            return False
        with self._lock:
            # renamed=1 makes the manual title final: auto-titling skips the session and
            # `_display_title` ignores any auto_title already there.
            cur = self._conn.execute(
                "UPDATE sessions SET title = ?, renamed = 1, updated_at = CURRENT_TIMESTAMP WHERE session_id = ?",
                (self._stored(session_id, "title", clean), session_id),
            )
            self._conn.commit()
        return cur.rowcount > 0

    def set_auto_title(
        self, session_id: str, title: str, *, overwrite: bool = False
    ) -> bool:
        """Store a generated title. Its own column — never `title` — so a manual rename
        (past or future) always wins; doesn't touch updated_at (a title landing after the
        turn must not reorder the session list).

        Without ``overwrite`` an existing generated title stands, which keeps the ordinary
        first-turn pass from racing itself. The content re-title passes ``overwrite=True``:
        replacing the opening-derived title with one drawn from what the session actually
        produced is the entire point of that pass.
        """
        clean = " ".join((title or "").split())[:60]
        if not clean:
            return False
        sql = "UPDATE sessions SET auto_title = ? WHERE session_id = ? AND renamed = 0"
        if not overwrite:
            sql += " AND (auto_title IS NULL OR auto_title = '')"
        with self._lock:
            cur = self._conn.execute(sql, (self._stored(session_id, "auto_title", clean), session_id))
            self._conn.commit()
        return cur.rowcount > 0

    def display_title(self, session_id: str) -> Optional[str]:
        """The user-facing title only — one indexed row read, no transcript load
        (mission control names running sessions on every activity snapshot)."""
        s = self.summary(session_id)
        return s["title"] if s else None

    def summary(self, session_id: str) -> Optional[dict]:
        """Row facts without the transcript: {title, workspace, agent} — what
        mission control needs to name a running session and jump to it."""
        with self._lock:
            stored = self._conn.execute(
                "SELECT session_id, title, auto_title, renamed, workspace, agent "
                "FROM sessions WHERE session_id = ?",
                (session_id,),
            ).fetchone()
            if stored is None:
                return None
            row = self._read_fields(stored, preview=True)
        return {
            "title": _display_title(row),
            "workspace": row["workspace"] or "",
            "agent": row["agent"] or "cowork",
        }

    def title_state(self, session_id: str) -> Optional[dict]:
        """The auto-title guard inputs: whether the user renamed and whether a generated
        title already exists. None when the session has no row yet."""
        with self._lock:
            stored = self._conn.execute(
                "SELECT session_id, renamed, auto_title FROM sessions WHERE session_id = ?",
                (session_id,),
            ).fetchone()
            if stored is None:
                return None
            row = self._read_fields(stored)
        return {"renamed": bool(row["renamed"]), "auto_title": row["auto_title"]}

    def set_flags(
        self,
        session_id: str,
        *,
        pinned: Optional[bool] = None,
        archived: Optional[bool] = None,
    ) -> bool:
        """Update pin/archive flags without touching updated_at (so pinning doesn't reorder)."""
        sets, params = [], []
        if pinned is not None:
            sets.append("pinned = ?")
            params.append(1 if pinned else 0)
        if archived is not None:
            sets.append("archived = ?")
            params.append(1 if archived else 0)
        if not sets:
            return False
        with self._lock:
            cur = self._conn.execute(
                f"UPDATE sessions SET {', '.join(sets)} WHERE session_id = ?",
                (*params, session_id),
            )
            self._conn.commit()
        return cur.rowcount > 0

    def set_origin(self, session_id: str, origin: str, origin_label: str = "") -> bool:
        """Mark where a spawned session came from (§31). Set once at spawn; `save()` never
        names these columns, so per-turn saves can't clobber them (the pinned mechanism).
        """
        with self._lock:
            cur = self._conn.execute(
                "UPDATE sessions SET origin = ?, origin_label = ? WHERE session_id = ?",
                (
                    origin,
                    self._stored(session_id, "origin_label", origin_label)
                    if origin_label
                    else None,
                    session_id,
                ),
            )
            self._conn.commit()
        return cur.rowcount > 0

    def close(self) -> None:
        self._conn.close()
