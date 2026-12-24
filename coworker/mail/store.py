"""Mail's local cache: what the list and the reader show without asking the server.

The mailbox is the truth for mail: `folder`, `message` and `body` can be deleted and
rebuilt from it. Their rows are keyed by where the server keeps a message (folder and
uid), which changes when the message moves. `comment` and `draft` exist only here, so
they are keyed by `thread_key` instead and outlive an archive, a move made by another
mail app, and a folder that had to be read again from scratch. Thread-safe (check_same_thread=False and a lock),
because the sync thread and the request handlers both use it.
"""

from __future__ import annotations

import json
import sqlite3
import threading
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Optional

from ..google_grants import VaultUnavailable
from ..google_privacy import is_sealed, open_text, seal_text
from . import triage

_SCHEMA = """
CREATE TABLE IF NOT EXISTS folder (
  account TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT '',
  uidvalidity INTEGER NOT NULL DEFAULT 0, synced_at REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (account, name));
CREATE TABLE IF NOT EXISTS message (
  account TEXT NOT NULL, folder TEXT NOT NULL, uid INTEGER NOT NULL,
  message_id TEXT NOT NULL DEFAULT '', thread_key TEXT NOT NULL,
  sender TEXT NOT NULL DEFAULT '', recipients TEXT NOT NULL DEFAULT '',
  cc TEXT NOT NULL DEFAULT '', subject TEXT NOT NULL DEFAULT '',
  date REAL NOT NULL DEFAULT 0, flags TEXT NOT NULL DEFAULT '',
  size INTEGER NOT NULL DEFAULT 0, has_attachments INTEGER NOT NULL DEFAULT 0,
  bulk INTEGER NOT NULL DEFAULT 0, reply_veto TEXT,
  PRIMARY KEY (account, folder, uid));
CREATE INDEX IF NOT EXISTS message_thread ON message (account, thread_key);
CREATE TABLE IF NOT EXISTS body (
  account TEXT NOT NULL, folder TEXT NOT NULL, uid INTEGER NOT NULL,
  html TEXT NOT NULL, text TEXT NOT NULL, attachments TEXT NOT NULL,
  opened_at REAL NOT NULL,
  PRIMARY KEY (account, folder, uid));
CREATE TABLE IF NOT EXISTS setting (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS comment (
  account TEXT NOT NULL, thread_key TEXT NOT NULL, position INTEGER NOT NULL,
  message_id TEXT NOT NULL DEFAULT '', quote TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '', orphaned_at REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (account, thread_key, position));
CREATE TABLE IF NOT EXISTS draft (
  id TEXT PRIMARY KEY, account TEXT NOT NULL, thread_key TEXT NOT NULL DEFAULT '',
  recipients TEXT NOT NULL DEFAULT '', cc TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '',
  orig_message_id TEXT NOT NULL DEFAULT '', orig_references TEXT NOT NULL DEFAULT '',
  orig_subject TEXT NOT NULL DEFAULT '', orig_sender TEXT NOT NULL DEFAULT '',
  orig_date TEXT NOT NULL DEFAULT '', orig_text TEXT NOT NULL DEFAULT '',
  send_started_at REAL NOT NULL DEFAULT 0, updated_at REAL NOT NULL DEFAULT 0,
  orphaned_at REAL NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS thread_ai (
  account TEXT NOT NULL, thread_key TEXT NOT NULL, category TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '', for_message TEXT NOT NULL DEFAULT '',
  tries INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account, thread_key));
CREATE TABLE IF NOT EXISTS drafted (
  account TEXT NOT NULL, thread_key TEXT NOT NULL, for_message TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (account, thread_key));
CREATE TABLE IF NOT EXISTS draft_file (
  id TEXT PRIMARY KEY, account TEXT NOT NULL, draft_id TEXT NOT NULL, name TEXT NOT NULL,
  mime TEXT NOT NULL, size INTEGER NOT NULL, data BLOB NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS draft_reply ON draft (account, thread_key) WHERE thread_key != '';
"""
_COLUMNS = (
    "account", "folder", "uid", "message_id", "thread_key", "sender", "recipients", "cc",
    "subject", "date", "flags", "size", "has_attachments", "bulk", "reply_veto",
)
_INSERT = (
    f"INSERT OR REPLACE INTO message ({', '.join(_COLUMNS)}) "
    f"VALUES ({', '.join(':' + column for column in _COLUMNS)})"
)
_BODY_SECONDS = 30 * 86400
_DRAFT_COLUMNS = (
    "id", "account", "thread_key", "recipients", "cc", "subject", "body", "orig_message_id",
    "orig_references", "orig_subject", "orig_sender", "orig_date", "orig_text", "updated_at",
)
# What the user may change in a draft. The rest is the snapshot of the original, taken once.
DRAFT_FIELDS = ("recipients", "cc", "subject", "body")
# A comment goes this long after its conversation left the cache.
_ORPHAN_SECONDS = 30 * 86400


def _attachment_key(account: str, draft_id: str) -> str:
    return "mail-drive:" + json.dumps([account, draft_id])


class MailStore:
    def __init__(self, path: str | Path) -> None:
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(str(path), check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        # Deleting a row only marks its space free; the text stays in the file until
        # something else is written there. Mail that was archived, binned or disconnected
        # must not linger on disk, so freed space is overwritten as it is freed.
        self._conn.execute("PRAGMA secure_delete = ON")
        # Goes up whenever what the screen shows may have changed, so the screen can ask
        # "anything new?" without fetching the list. In memory only: a restarted sidecar
        # starts again from 0 and the screen, seeing a different number, reloads.
        self.revision = 0
        # Autosaves should refresh the review queue without reloading both thread lists.
        self.draft_revision = 0
        # Moves when the user starts a change (a mark, an archive) and again when the mail
        # server has answered it. A sync pass notes it before asking the server anything and
        # hands it back with what it writes. If it has moved, or a change is still under
        # way, the pass may have read the mailbox from before the change, and its write is
        # refused: a pass can never put back what the user has just changed.
        self.touched = 0
        self._changing = 0
        # Moves when the cache is emptied. A request that began before the mailbox was
        # disconnected hands back what it noted, and what it would write is dropped.
        self.epoch = 0
        with self._lock, self._conn:
            self._conn.executescript(_SCHEMA)
            self._check_cached_mail()
            columns = {r[1] for r in self._conn.execute("PRAGMA table_info(draft)")}
            for name in ("drive_file", "question"):
                if name not in columns:
                    self._conn.execute(f"ALTER TABLE draft ADD COLUMN {name} TEXT NOT NULL DEFAULT ''")
            for row in self._conn.execute(
                "SELECT account, id, drive_file FROM draft WHERE drive_file <> ''"
            ).fetchall():
                if is_sealed(row["drive_file"]):
                    continue
                try:
                    self._protect_attachment(row)
                except VaultUnavailable:
                    # The next read retries. A locked vault must not prevent
                    # access to other messages or overwrite an existing draft.
                    break

    def _check_cached_mail(self) -> None:
        if not self._conn.execute("PRAGMA user_version").fetchone()[0]:
            # Mail read before plain 8-bit characters were understood shows "\ufffd" in their
            # place. It is taken out once, with what sorting made of it, and the next sync
            # reads it again.
            garbled = self._conn.execute("""
                SELECT m.account, m.thread_key
                FROM message m LEFT JOIN body b USING (account, folder, uid)
                WHERE instr(m.subject || m.sender || m.recipients || m.cc || ifnull(b.html || b.text, ''), ?)
            """, ("\ufffd",)).fetchall()
            self._conn.executemany("DELETE FROM thread_ai WHERE account = ? AND thread_key = ?", garbled)
            self._conn.execute(
                "DELETE FROM message WHERE instr(subject || sender || recipients || cc, ?)", ("\ufffd",)
            )
            self._conn.execute(
                "DELETE FROM body WHERE instr(html || text, ?) OR instr(attachments, ?)", ("\ufffd", r"\ufffd")
            )
            self._conn.execute("PRAGMA user_version = 1")
        # A previous model may have marked an automatic notice as needing a
        # reply. Check existing headers and cached bodies once, without fetching
        # any more mail or renewing the retention window on a message.
        if "reply_veto" not in {r[1] for r in self._conn.execute("PRAGMA table_info(message)")}:
            self._conn.execute("ALTER TABLE message ADD COLUMN reply_veto TEXT")
        rows = self._conn.execute("""
            SELECT m.rowid, m.subject, m.sender, m.bulk, b.text
            FROM message m LEFT JOIN body b USING (account, folder, uid)
            WHERE m.reply_veto IS NULL
        """)
        decisions = [
            (triage.auto_reply_veto(dict(row), row["text"] or "") or "", row["rowid"])
            for row in rows
        ]
        self._conn.executemany("UPDATE message SET reply_veto = ? WHERE rowid = ?", decisions)

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    def changed(self) -> None:
        """Say that the list has something new to show."""
        with self._lock:
            self.revision += 1

    def _all(self, sql: str, params: tuple = ()) -> list[dict[str, Any]]:
        with self._lock:
            return [dict(row) for row in self._conn.execute(sql, params)]

    @contextmanager
    def changing(self):
        """Wrap a change the user makes, from before the cache is written until the mail
        server has answered. While it is open, and for any pass that began before it
        closed, writes from a sync pass are refused."""
        with self._lock:
            self._changing += 1
            self.touched += 1
        try:
            yield
        finally:
            with self._lock:
                self._changing -= 1
                self.touched += 1

    def _write(
        self, statements: list[tuple[str, list]], expect: Optional[int], epoch: Optional[int] = None
    ) -> bool:
        """Run each statement for each of its rows, as one change. With `expect` (a sync
        pass), nothing is written and False comes back if the user has changed something
        since the pass noted `touched`, or is changing something now. The revision moves
        only if a row changed."""
        with self._lock, self._conn:
            if expect is not None and (self._changing or expect != self.touched):
                return False
            if epoch is not None and epoch != self.epoch:
                return False
            changed = sum(
                self._conn.executemany(sql, rows).rowcount for sql, rows in statements if rows
            )
            self.revision += 1 if changed > 0 else 0
            return True

    # -- folders ---------------------------------------------------------------------
    def folder_validity(self, account: str, folder: str) -> Optional[int]:
        rows = self._all(
            "SELECT uidvalidity FROM folder WHERE account = ? AND name = ?", (account, folder)
        )
        return rows[0]["uidvalidity"] if rows else None

    def reset_folder(self, account: str, folder: str, role: str, uidvalidity: int) -> None:
        """Start a folder again. A new uidvalidity means every uid the cache holds for the
        folder may now name a different message, so they all go."""
        with self._lock, self._conn:
            for table in ("message", "body"):
                self._conn.execute(
                    f"DELETE FROM {table} WHERE account = ? AND folder = ?", (account, folder)
                )
            self._conn.execute(
                "INSERT OR REPLACE INTO folder (account, name, role, uidvalidity) VALUES (?, ?, ?, ?)",
                (account, folder, role, uidvalidity),
            )
            self.revision += 1

    def folder_for(self, account: str, role: str) -> str:
        """The synced folder playing `role` ("sent"), or "" when the mailbox has none."""
        rows = self._all("SELECT name FROM folder WHERE account = ? AND role = ?", (account, role))
        return rows[0]["name"] if rows else ""

    def mark_synced(self, account: str, folder: str, now: float) -> None:
        with self._lock, self._conn:
            self._conn.execute(
                "UPDATE folder SET synced_at = ? WHERE account = ? AND name = ?",
                (now, account, folder),
            )

    # -- messages --------------------------------------------------------------------
    def uids(self, account: str, folder: str) -> set[int]:
        rows = self._all(
            "SELECT uid FROM message WHERE account = ? AND folder = ?", (account, folder)
        )
        return {row["uid"] for row in rows}

    def add(
        self, rows: list[dict[str, Any]], expect: Optional[int] = None, epoch: Optional[int] = None
    ) -> bool:
        checked = [{**row, "reply_veto": triage.auto_reply_veto(row) or ""} for row in rows]
        return self._write([(_INSERT, checked)], expect, epoch)

    def remove(
        self, account: str, folder: str, uids: list[int], expect: Optional[int] = None
    ) -> bool:
        keys = [(account, folder, uid) for uid in uids]
        where = "WHERE account = ? AND folder = ? AND uid = ?"
        return self._write(
            [(f"DELETE FROM body {where}", keys), (f"DELETE FROM message {where}", keys)], expect
        )

    def row(self, account: str, folder: str, uid: int) -> Optional[dict[str, Any]]:
        rows = self._all(
            "SELECT * FROM message WHERE account = ? AND folder = ? AND uid = ?",
            (account, folder, uid),
        )
        return rows[0] if rows else None

    def set_flags(
        self, account: str, folder: str, flags: dict[int, str], expect: Optional[int] = None
    ) -> bool:
        sql = "UPDATE message SET flags = ? WHERE account = ? AND folder = ? AND uid = ? AND flags != ?"
        rows = [(value, account, folder, uid, value) for uid, value in flags.items()]
        return self._write([(sql, rows)], expect)

    def set_seen(self, account: str, folder: str, uids: list[int], seen: bool) -> None:
        changes = {}
        for uid in uids:
            row = self.row(account, folder, uid)
            if row is None:
                continue
            kept = [flag for flag in row["flags"].split() if flag != "\\Seen"]
            changes[uid] = " ".join(kept + (["\\Seen"] if seen else []))
        self.set_flags(account, folder, changes)

    # -- threads ---------------------------------------------------------------------
    def _conversations(self, account: str, inbox: str) -> list[tuple[str, list[dict], list[dict]]]:
        """(key, every row oldest first, the rows in the inbox) for each conversation with
        at least one message in the inbox."""
        groups: dict[str, list[dict[str, Any]]] = {}
        for row in self._kept(account):
            groups.setdefault(row["thread_key"], []).append(row)
        out = []
        for key, rows in groups.items():
            received = [row for row in rows if row["folder"] == inbox]
            if received:
                out.append((key, rows, received))
        return out

    def _kept(self, account: str, key: str = "") -> list[dict[str, Any]]:
        """Every message that is not in the bin, oldest first; with `key`, one conversation's.
        The bin is synced so it can be looked through, and that is all: a message the user
        deleted must not come back into its conversation, or be what sorting reads."""
        where, params = "account = ? AND folder != ?", [account, self.folder_for(account, "bin")]
        if key:
            where, params = where + " AND thread_key = ?", [*params, key]
        return self._all(f"SELECT * FROM message WHERE {where} ORDER BY date", tuple(params))

    def binned(self, account: str) -> list[dict[str, Any]]:
        """What is in the bin, newest first, one row for each message."""
        folder = self.folder_for(account, "bin")
        if not folder:
            return []
        return self._all(
            "SELECT * FROM message WHERE account = ? AND folder = ? ORDER BY date DESC, uid DESC",
            (account, folder),
        )

    def threads(self, account: str, inbox: str) -> list[dict[str, Any]]:
        """Conversations with at least one message in the inbox, newest first. `category`
        and `summary` are what sorting said about the conversation as it stands now; both
        are "" when it has not been sorted, or has had a newer message since."""
        sorted_as = {
            row["thread_key"]: row
            for row in self._all("SELECT * FROM thread_ai WHERE account = ?", (account,))
        }
        starts = {
            (row["folder"], row["uid"]): row["start"]
            for row in self._all(
                "SELECT folder, uid, substr(text, 1, 400) AS start FROM body WHERE account = ?", (account,)
            )
        }
        out = []
        for key, rows, received in self._conversations(account, inbox):
            said = sorted_as.get(key)
            current = said is not None and said["for_message"] == _identity(rows[-1])
            veto = rows[-1]["reply_veto"]
            out.append(
                {
                    "key": key,
                    "subject": rows[-1]["subject"],
                    # The other person, even when the newest message is your own reply.
                    "sender": received[-1]["sender"],
                    "date": rows[-1]["date"],
                    "unread": any("\\Seen" not in row["flags"] for row in received),
                    "count": len(_distinct(rows, inbox)),
                    "has_attachments": any(row["has_attachments"] for row in rows),
                    # The local decision always takes priority, including over
                    # a stale model answer and the unread fallback in Mail.
                    **({"reply_suppressed": True} if veto else {}),
                    "category": veto or (said["category"] if current else ""),
                    "summary": said["summary"] if current and not veto else "",
                    # The mail's own first words, for a conversation with no summary. Only
                    # while its text is in the cache: nothing is fetched for this.
                    "preview": " ".join(starts.get((rows[-1]["folder"], rows[-1]["uid"]), "").split())[:160],
                }
            )
        return sorted(out, key=lambda thread: thread["date"], reverse=True)

    def sent(self, account: str, sent: str, inbox: str) -> list[dict[str, Any]]:
        """Conversations the user wrote in, newest first by when they last wrote. Each is
        dated and titled by that message and carries who it went to: an answer that came
        later does not move it, as it would not in any Sent folder."""
        out = []
        for key, rows, mine in self._conversations(account, sent):
            out.append(
                {
                    "key": key,
                    "subject": mine[-1]["subject"],
                    "sender": mine[-1]["sender"],
                    "recipients": mine[-1]["recipients"],
                    # Consider only the synced, non-deleted conversation. If timestamps
                    # tie, a possible reply is enough to keep it out of Waiting.
                    "sent_last": all(r["folder"] == sent or r["date"] < mine[-1]["date"] for r in rows),
                    "date": mine[-1]["date"],
                    "unread": False,
                    "count": len(_distinct(rows, inbox)),
                    "has_attachments": any(row["has_attachments"] for row in rows),
                    "category": "",
                    "summary": "",
                }
            )
        return sorted(out, key=lambda thread: thread["date"], reverse=True)

    # -- sorting ---------------------------------------------------------------------
    def to_sort(self, account: str, inbox: str, max_tries: int) -> list[dict[str, Any]]:
        """Inbox conversations whose newest message has not been sorted, newest first. One
        that was tried `max_tries` times for that message and never answered is left alone,
        so a model that is down, or an email it cannot handle, is not asked about for ever."""
        tried = {
            row["thread_key"]: row
            for row in self._all("SELECT * FROM thread_ai WHERE account = ?", (account,))
        }
        out = []
        for key, rows, _ in self._conversations(account, inbox):
            newest, said = rows[-1], tried.get(key)
            if newest["reply_veto"]:
                continue
            if said is not None and said["for_message"] == _identity(newest):
                if said["category"] or said["tries"] >= max_tries:
                    continue
            # Whether the newest message is one this mailbox sent: it is in a folder other
            # than the inbox, or a copy of it is (a note to yourself is in both).
            mid = newest["message_id"]
            sent = any(
                row["folder"] != inbox and (row is newest or (mid and row["message_id"] == mid)) for row in rows
            )
            out.append({"key": key, "newest": newest, "for_message": _identity(newest), "sent": sent})
        return sorted(out, key=lambda item: item["newest"]["date"], reverse=True)

    def put_sorted(self, account: str, rows: list[dict[str, str]], epoch: int) -> bool:
        """Keep what sorting said: `key`, `category`, `summary`, `for_message` each. Refused
        when the cache was emptied since `epoch` was noted: a summary is made from mail
        text, and must not be written back after its mailbox was disconnected."""
        with self._lock, self._conn:
            if epoch != self.epoch:
                return False
            self._conn.executemany(
                "INSERT OR REPLACE INTO thread_ai (account, thread_key, category, summary, for_message, tries) "
                "VALUES (?, ?, ?, ?, ?, 0)",
                [(account, r["key"], r["category"], r["summary"], r["for_message"]) for r in rows],
            )
            self.revision += 1 if rows else 0
            return True

    def note_unsorted(self, account: str, items: list[dict[str, Any]], epoch: int) -> None:
        """Count one more try for conversations sorting was asked about and did not answer."""
        with self._lock, self._conn:
            if epoch != self.epoch:
                return
            for item in items:
                self._conn.execute(
                    "INSERT INTO thread_ai (account, thread_key, for_message, tries) VALUES (?, ?, ?, 1) "
                    "ON CONFLICT (account, thread_key) DO UPDATE SET "
                    "tries = CASE WHEN for_message = excluded.for_message THEN tries + 1 ELSE 1 END, "
                    "category = '', summary = '', for_message = excluded.for_message",
                    (account, item["key"], item["for_message"]),
                )

    def forget_sorting(self, account: str, keys: Optional[list[str]] = None) -> None:
        """Sorting was turned off, or with `keys` those conversations' sender was excluded:
        what it said goes too. A summary is the mail's own words, shortened, and has no
        business staying once the user has said no."""
        with self._lock, self._conn:
            if keys is None:
                gone = self._conn.execute("DELETE FROM thread_ai WHERE account = ?", (account,)).rowcount
            else:
                gone = self._conn.executemany(
                    "DELETE FROM thread_ai WHERE account = ? AND thread_key = ?",
                    [(account, key) for key in keys],
                ).rowcount
            self.revision += 1 if gone else 0

    def headers(self, account: str) -> list[dict[str, Any]]:
        """Who wrote to whom in the synced mail, the bin left out, newest first."""
        return self._all(
            "SELECT folder, message_id, thread_key, sender, recipients, cc, bulk FROM message "
            "WHERE account = ? AND folder != ? "
            "ORDER BY date DESC",
            (account, self.folder_for(account, "bin")),
        )

    def thread(self, account: str, key: str, inbox: str) -> list[dict[str, Any]]:
        """A conversation's messages from every synced folder but the bin, oldest first."""
        return _distinct(self._kept(account, key), inbox)

    def thread_rows(self, account: str, key: str, folder: str) -> list[dict[str, Any]]:
        """Every row of a conversation in one folder, duplicates included. This is what a
        change acts on; `thread` is what the reader shows."""
        return self._all(
            "SELECT * FROM message WHERE account = ? AND thread_key = ? AND folder = ?",
            (account, key, folder),
        )

    # -- bodies ----------------------------------------------------------------------
    def body(self, account: str, folder: str, uid: int, now: float) -> Optional[dict[str, Any]]:
        key = (account, folder, uid)
        where = "WHERE account = ? AND folder = ? AND uid = ?"
        rows = self._all(f"SELECT html, text, attachments FROM body {where}", key)
        if not rows:
            return None
        with self._lock, self._conn:
            self._conn.execute(f"UPDATE body SET opened_at = ? {where}", (now, *key))
        return {**rows[0], "attachments": json.loads(rows[0]["attachments"])}

    def without_body(self, account: str, folder: str, newest: int) -> list[dict[str, Any]]:
        """Those of a folder's `newest` newest messages whose text is not in the cache,
        newest first."""
        return self._all(
            "SELECT folder, uid, size FROM (SELECT folder, uid, size, date FROM message "
            "WHERE account = ? AND folder = ? ORDER BY date DESC, uid DESC LIMIT ?) AS recent "
            "WHERE NOT EXISTS (SELECT 1 FROM body WHERE body.account = ? "
            "AND body.folder = recent.folder AND body.uid = recent.uid) "
            "ORDER BY date DESC, uid DESC",
            (account, folder, newest, account),
        )

    def put_body(
        self, account: str, folder: str, uid: int, rendered: dict[str, Any], now: float,
        epoch: Optional[int] = None, listed: bool = False, signals: Optional[dict] = None,
    ) -> None:
        """Keep a message's text. With `listed`, only while the message is still in the
        cache: text fetched ahead of time for a message the user archived meanwhile would
        otherwise be left on disk with nothing to remove it."""
        with self._lock, self._conn:
            if epoch is not None and epoch != self.epoch:
                return
            still = (
                " WHERE EXISTS (SELECT 1 FROM message WHERE account = ? AND folder = ? AND uid = ?)"
                if listed
                else ""
            )
            self._conn.execute(
                "INSERT OR REPLACE INTO body (account, folder, uid, html, text, attachments, opened_at) "
                f"SELECT ?, ?, ?, ?, ?, ?, ?{still}",
                (account, folder, uid, rendered["html"], rendered["text"],
                 json.dumps(rendered["attachments"]), now, *((account, folder, uid) if listed else ())),
            )
            header = self.row(account, folder, uid)
            if header:
                veto = triage.auto_reply_veto({**header, **(signals or {})}, rendered["text"])
                # The actual body can disambiguate a person's request about
                # an invoice or a newsletter. Refresh provisional header rules.
                if veto or signals is not None:
                    self._set_veto(account, folder, uid, veto or "")

    def _set_veto(self, account: str, folder: str, uid: int, category: str) -> None:
        changed = self._conn.execute(
            "UPDATE message SET reply_veto = ? WHERE account = ? AND folder = ? AND uid = ? "
            "AND reply_veto IS NOT ?",
            (category, account, folder, uid, category),
        )
        self.revision += int(changed.rowcount > 0)

    def suppress_reply(self, account: str, folder: str, uid: int, category: str, epoch: int) -> None:
        """Retain the decision for a body read just for sorting or drafting."""
        with self._lock, self._conn:
            if self.epoch == epoch:
                self._set_veto(account, folder, uid, category)

    def prune(self, now: float) -> None:
        """Forget message text nobody has opened for 30 days (or, for text downloaded
        ahead of time and never opened, 30 days after the download), and comments whose
        conversation has been out of the cache for 30 days. The cache must not only grow.

        A draft is never forgotten here (the owner's decision, 2026-11-11): it is what the
        user wrote, and it goes only when it is sent or discarded. Comments on a
        conversation that still has an unsent reply are kept with it, because the reply
        can still be rewritten from them."""
        with self._lock, self._conn:
            self._conn.execute("DELETE FROM body WHERE opened_at < ?", (now - _BODY_SECONDS,))
            # What sorting said about a conversation goes with the conversation's mail, and
            # so does the note that a reply was drafted for it.
            for table in ("thread_ai", "drafted"):
                self._conn.execute(
                    f"DELETE FROM {table} WHERE NOT EXISTS (SELECT 1 FROM message WHERE "
                    f"message.account = {table}.account AND message.thread_key = {table}.thread_key)"
                )
            has_mail = (
                "EXISTS (SELECT 1 FROM message WHERE message.account = comment.account "
                "AND message.thread_key = comment.thread_key)"
            )
            has_reply = (
                "EXISTS (SELECT 1 FROM draft WHERE draft.account = comment.account "
                "AND draft.thread_key = comment.thread_key)"
            )
            # The clock starts when the conversation is first found missing, and stops if
            # its mail comes back.
            self._conn.execute(f"UPDATE comment SET orphaned_at = 0 WHERE orphaned_at > 0 AND {has_mail}")
            self._conn.execute(
                f"UPDATE comment SET orphaned_at = ? WHERE orphaned_at = 0 AND NOT {has_mail}",
                (now,),
            )
            self._conn.execute(
                f"DELETE FROM comment WHERE orphaned_at > 0 AND orphaned_at < ? AND NOT {has_reply}",
                (now - _ORPHAN_SECONDS,),
            )

    # -- comments --------------------------------------------------------------------
    def comments(self, account: str, key: str) -> dict[str, Any]:
        """A conversation's comments in the order they were made, and its free note. The
        free note is kept as the one row with no quote."""
        rows = self._all(
            "SELECT message_id, quote, note FROM comment "
            "WHERE account = ? AND thread_key = ? ORDER BY position",
            (account, key),
        )
        return {
            "comments": [row for row in rows if row["quote"]],
            "note": next((row["note"] for row in rows if not row["quote"]), ""),
        }

    def put_comments(self, account: str, key: str, comments: list[dict[str, str]], note: str) -> None:
        """Replace a conversation's comments. The screen always saves the whole list, so
        a comment needs no id of its own."""
        rows = [(account, key, n, c["message_id"], c["quote"], c["note"]) for n, c in enumerate(comments)]
        if note:
            rows.append((account, key, len(rows), "", "", note))
        with self._lock, self._conn:
            self._conn.execute("DELETE FROM comment WHERE account = ? AND thread_key = ?", (account, key))
            self._conn.executemany(
                "INSERT INTO comment (account, thread_key, position, message_id, quote, note) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                rows,
            )

    # -- drafts ----------------------------------------------------------------------
    def _protect_attachment(self, row: sqlite3.Row | dict[str, Any]) -> None:
        # Older versions stored a JSON object. A damaged envelope must not
        # be reclassified as a legacy attachment and encrypted again.
        if not row["drive_file"].lstrip().startswith("{"):
            raise VaultUnavailable()
        context = _attachment_key(row["account"], row["id"])
        protected = seal_text(context, row["drive_file"])
        # A newer version might have been chosen since the draft was read.
        self._conn.execute(
            "UPDATE draft SET drive_file = ? WHERE account = ? AND id = ? AND drive_file = ?",
            (protected, row["account"], row["id"], row["drive_file"]),
        )

    def drive_attachment(self, row: dict[str, Any]) -> Optional[dict]:
        value = row.get("drive_file")
        if not value:
            return None
        if not is_sealed(value):
            with self._lock, self._conn:
                self._protect_attachment(row)
        try:
            return json.loads(open_text(_attachment_key(row["account"], row["id"]), value))
        except json.JSONDecodeError:
            raise VaultUnavailable() from None

    def drafts(self, account: str) -> list[dict[str, Any]]:
        return self._all("SELECT * FROM draft WHERE account = ? ORDER BY updated_at DESC", (account,))

    def draft(self, account: str, draft_id: str) -> Optional[dict[str, Any]]:
        rows = self._all("SELECT * FROM draft WHERE account = ? AND id = ?", (account, draft_id))
        return rows[0] if rows else None

    def reply_draft(self, account: str, key: str) -> Optional[dict[str, Any]]:
        """The conversation's unsent reply. There is at most one."""
        rows = self._all(
            "SELECT * FROM draft WHERE account = ? AND thread_key = ? AND thread_key != ''",
            (account, key),
        )
        return rows[0] if rows else None

    def add_draft(self, row: dict[str, Any], epoch: Optional[int] = None) -> bool:
        """Keep a new draft. False, and nothing kept, when the cache was emptied since
        `epoch` was noted: a reply draft holds the original's text, and mail text must not
        be written back after its mailbox was disconnected. A second reply draft for one
        conversation is refused by the table itself (`sqlite3.IntegrityError`)."""
        marks = ", ".join(":" + column for column in _DRAFT_COLUMNS)
        with self._lock, self._conn:
            if epoch is not None and epoch != self.epoch:
                return False
            self._conn.execute(f"INSERT INTO draft ({', '.join(_DRAFT_COLUMNS)}) VALUES ({marks})", row)
            self.draft_revision += 1
            return True

    def update_draft(self, account: str, draft_id: str, fields: dict[str, str], now: float) -> bool:
        """Change what the user may change. False when the draft is no longer there."""
        names = [name for name in (*DRAFT_FIELDS, "drive_file", "question") if name in fields]
        sets = ", ".join(f"{name} = ?" for name in [*names, "updated_at"])
        with self._lock, self._conn:
            if "drive_file" in fields:
                context = _attachment_key(account, draft_id)
                existing = self._conn.execute(
                    "SELECT account, id, drive_file FROM draft WHERE account = ? AND id = ?", (account, draft_id)
                ).fetchone()
                if not existing:
                    return False
                # Autosaves repeat the entire draft, including the attachment.
                # Never replace a locked or unreadable attachment with an empty value.
                if existing["drive_file"] and not is_sealed(existing["drive_file"]):
                    self._protect_attachment(existing)
                current = open_text(context, existing["drive_file"])
                attachment = fields["drive_file"]
                if attachment and attachment == current and is_sealed(existing["drive_file"]):
                    attachment = existing["drive_file"]
                elif attachment:
                    attachment = seal_text(context, attachment)
                fields = {**fields, "drive_file": attachment}
            done = self._conn.execute(
                f"UPDATE draft SET {sets} WHERE account = ? AND id = ?",
                (*(fields[name] for name in names), now, account, draft_id),
            )
            self.draft_revision += int(done.rowcount > 0)
            return done.rowcount > 0

    def files(self, account: str, draft_id: str, *, data: bool = False) -> list[dict[str, Any]]:
        """The files attached to a draft, in the order they were added; with `data`, their
        content too."""
        return self._all(
            f"SELECT id, name, mime, size{', data' if data else ''} FROM draft_file "
            "WHERE account = ? AND draft_id = ? ORDER BY rowid",
            (account, draft_id),
        )

    def add_files(self, account: str, draft_id: str, files: list[dict[str, Any]]) -> bool:
        """Keep files (`id`, `name`, `mime`, `data`) with a draft. False when it is gone."""
        with self._lock, self._conn:
            if not self.draft(account, draft_id):
                return False
            self._conn.executemany(
                "INSERT INTO draft_file (id, account, draft_id, name, mime, size, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
                [(f["id"], account, draft_id, f["name"], f["mime"], len(f["data"]), f["data"]) for f in files],
            )
            self.draft_revision += 1
            return True

    def delete_file(self, account: str, draft_id: str, file_id: str) -> None:
        with self._lock, self._conn:
            self._conn.execute(
                "DELETE FROM draft_file WHERE account = ? AND draft_id = ? AND id = ?", (account, draft_id, file_id)
            )
            self.draft_revision += 1

    def delete_draft(self, account: str, draft_id: str) -> bool:
        with self._lock, self._conn:
            self._conn.execute("DELETE FROM draft_file WHERE account = ? AND draft_id = ?", (account, draft_id))
            done = self._conn.execute("DELETE FROM draft WHERE account = ? AND id = ?", (account, draft_id))
            self.draft_revision += int(done.rowcount > 0)
            return done.rowcount > 0

    def mark_sending(self, draft_id: str, started_at: float) -> None:
        """Written before a send and cleared (0) when it returns. A draft found with it
        still set was being sent when the app stopped."""
        with self._lock, self._conn:
            self._conn.execute("UPDATE draft SET send_started_at = ? WHERE id = ?", (started_at, draft_id))
            self.draft_revision += 1

    # -- replies drafted ahead -------------------------------------------------------
    def drafted_for(self, account: str) -> dict[str, str]:
        """thread_key -> the message a reply was last drafted ahead for, or tried for."""
        rows = self._all("SELECT thread_key, for_message FROM drafted WHERE account = ?", (account,))
        return {row["thread_key"]: row["for_message"] for row in rows}

    def note_drafted(self, account: str, key: str, for_message: str, epoch: int) -> None:
        """Remember that this message has had its one draft, so a draft the user discarded
        is not written again on the next pass, nor one the model could not write."""
        with self._lock, self._conn:
            if epoch != self.epoch:
                return
            self._conn.execute(
                "INSERT OR REPLACE INTO drafted (account, thread_key, for_message) VALUES (?, ?, ?)",
                (account, key, for_message),
            )

    # -- settings --------------------------------------------------------------------
    def get(self, key: str) -> str:
        rows = self._all("SELECT value FROM setting WHERE key = ?", (key,))
        return rows[0]["value"] if rows else ""

    def put(self, key: str, value: str) -> None:
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT OR REPLACE INTO setting (key, value) VALUES (?, ?)", (key, value)
            )

    # -- forgetting ------------------------------------------------------------------
    def forget_others(self, account: str) -> None:
        """One cache belongs to one mailbox. Clear stale legacy rows on a change of identity."""
        with self._lock, self._conn:
            changed = sum(
                self._conn.execute(f"DELETE FROM {table} WHERE account != ?", (account,)).rowcount
                for table in ("folder", "message", "body", "comment", "draft", "draft_file", "thread_ai", "drafted")
            )
            if changed:
                # Another mailbox was here. What its owner agreed to, and whose mail they
                # kept from sorting, were answers about that mailbox: this one is asked afresh.
                self._conn.execute(
                    "DELETE FROM setting WHERE key IN "
                    "('sorting', 'excluded', 'sort_error', 'drafting', 'draft_error')"
                )
            self.revision += 1 if changed else 0

    def keep_folders(self, account: str, folders: list[str]) -> None:
        """Drop mail cached under a folder that is no longer one of the synced ones."""
        marks = ", ".join("?" for _ in folders)
        with self._lock, self._conn:
            changed = sum(
                self._conn.execute(
                    f"DELETE FROM {table} WHERE account = ? AND {column} NOT IN ({marks})",
                    (account, *folders),
                ).rowcount
                for table, column in (("folder", "name"), ("message", "folder"), ("body", "folder"))
            )
            self.revision += 1 if changed else 0

    def clear(self) -> None:
        """Empty the cache, for when the mailbox is disconnected."""
        with self._lock, self._conn:
            for table in ("folder", "message", "body", "setting", "comment", "draft", "draft_file", "thread_ai", "drafted"):
                self._conn.execute(f"DELETE FROM {table}")
            self.revision += 1
            self.draft_revision += 1
            # A pass, or a request, still running when the mailbox was disconnected must
            # not write its mail back, so everything they noted is made out of date.
            self.touched += 1
            self.epoch += 1
        with self._lock:
            # Give the space back as well; this cannot run inside the transaction above.
            self._conn.execute("VACUUM")


def _identity(row: dict[str, Any]) -> str:
    """What names one message for good: its Message-ID, or where it sits when it has none."""
    return row["message_id"] or f"{row['folder']}/{row['uid']}"


def _distinct(rows: list[dict[str, Any]], inbox: str) -> list[dict[str, Any]]:
    """One row for each message. Mail you send to yourself sits in Sent and in the inbox;
    the inbox copy is the one kept, because that is the one archive and bin act on."""
    seen: set[str] = set()
    out = []
    for row in sorted(rows, key=lambda row: (row["date"], row["folder"] != inbox)):
        identity = row["message_id"] or f"{row['folder']}/{row['uid']}"
        if identity not in seen:
            seen.add(identity)
            out.append(row)
    return out
