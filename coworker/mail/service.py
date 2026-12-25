"""What the Mail screen can ask for. Every route under /v1/mail is one call into this.

Nothing here passes through the approval engine. These are the user's own button presses
on their own mailbox, each naming what it does, Send included; the agent gains no tool
from this file, and its `email_send` and `email_save_draft` still stop for approval.
"""

from __future__ import annotations

import base64
import functools
import hashlib
import imaplib
import json
import mimetypes
import re
import smtplib
import sqlite3
import threading
import time
import uuid
from email.message import EmailMessage
from email.utils import format_datetime, formatdate, getaddresses, parsedate_to_datetime
from pathlib import Path
from typing import Any, Callable, Optional

from ..connectors.email_tools import (
    _default_imap_factory,
    _default_smtp_factory,
    _one_line,
    _safe_filename,
    compose_message,
    decode_mime_header,
    email_profile,
    header_text,
    load_profile,
    send_message,
)
from ..google_grants import VaultUnavailable
from ..secrets import SecretStore
from . import reply as reply_writer
from . import sources, triage, writing
from .imap import MailConnection, MailError, folder_label
from .render import attachment_bytes, attachments, render_message, text_with_links
from .store import DRAFT_FIELDS, MailStore
from .sync import MailSync, _Stopped, message_row, reply_headers
from .threads import thread_key

INBOX = "INBOX"
_GONE = "This message is no longer in the mailbox."
# Characters that reorder the text around them, so that a program can pass for a document.
_BIDI = re.compile("[\u200e\u200f\u202a-\u202e\u2066-\u2069]")
_NO_DRAFT = "This draft no longer exists."
# Sorting, per pass: how many conversations at most, how many in one request to the
# model, how often one is tried, and the largest message fetched just to be sorted.
_SORT_PER_PASS, _SORT_BATCH, _SORT_TRIES, _SORT_MAX_BYTES = 60, 20, 3, 2_000_000
# Mail kept ready to open (the owner's decision, 2026-11-27): each pass downloads the text
# of this many of the newest inbox messages, so opening one does not wait for the mail
# server. A message larger than the second number is downloaded when it is opened.
_AHEAD, _AHEAD_MAX_BYTES = 100, 2_000_000
# How many sent messages are looked through for people to offer, and how many are offered.
_LOOK_BACK, _PEOPLE = 5_000, 3_000
# Keeping the mailbox up to date while the app is open: how often, how soon after launch,
# and the longest wait between tries at a mailbox that keeps failing.
_KEEP_EVERY, _KEEP_FIRST, _KEEP_SLOWEST = 120.0, 5.0, 1800.0
# Replies drafted ahead (the owner's ask, 2026-12-10): how many in one pass at most, and how
# old the newest message of a conversation may be. Each one is a request to the model, so
# turning this on must not set Mimi writing to everything that ever needed a reply.
_AHEAD_DRAFTS, _AHEAD_DRAFT_SECONDS = 5, 3 * 86400
_MAX_EXCLUDED = 200
# An address, or @ and a domain. Anything else would be saved and never match anyone,
# leaving the user to believe a sender is excluded when their mail is still being sent.
_EXCLUDE_RULE = re.compile(r"[^@\s<>*,;]*@[^@\s<>*,;]+\.[^@\s<>*,;]+")
_KEY = re.compile(r"[0-9a-f]{16}")
# What the screen may hand over, at most. It is the only caller, but a limit here means a
# mistake there cannot fill the cache.
_QUOTE_LIMIT, _NOTE_LIMIT, _MAX_COMMENTS = 1000, 4000, 100
# A draft field over its limit is refused, never cut: a list of recipients cut short would
# be sent to the wrong people, and nobody would be told.
_DRAFT_LIMITS = {
    "recipients": (20_000, "That is too many recipients for one message."),
    "cc": (20_000, "That is too many recipients for one message."),
    "subject": (998, "The subject is too long."),
    "body": (200_000, "The message is too long to save."),
}
# The files on one message, together. Mail servers stop at 20 to 25 MB, and files grow by a
# third on their way.
_FILES_LIMIT = 20 * 1024 * 1024
_FILES_TOO_LARGE = "The files on one message can be 20 MB in all."
_FORWARDED = ("fwd:", "fw:")
# The screen's name for each thing a user may change in a draft, and the cache's.
_DRAFT_NAMES = dict(zip(("to", "cc", "subject", "body"), DRAFT_FIELDS))
_NEEDS_QUOTES = re.compile(r'[,;:<>@()\[\]."\\]')
# An address is one word. One with a space, a control character or an encoded word in it
# is not what it looks like on screen.
_ODD_ADDRESS = re.compile(r"[\s\x00-\x1f\x7f]|=\?")
# How Python prints a mail server's answer: (554, b'5.7.1 Relay denied').
_SERVER_SAID = re.compile(r"\((\d{3}), b?(['\"])(.*?)\2\)", re.S)


def _keep_wait(last: float, every: float, failing: bool) -> float:
    """How long the background sync waits before its next pass. A mailbox that keeps
    failing is asked less and less often: sign-ins refused every two minutes all day can
    get an account locked. One good pass and it is back to `every`."""
    return min(max(last, every) * 2, _KEEP_SLOWEST) if failing else every


def _named(folder: Any, uid: Any) -> bool:
    """A request must say which message it means. A uid without its folder would be
    looked up in whichever folder happened to be open."""
    return bool(folder) and isinstance(uid, int) and uid > 0


def _answers(method):
    """Give a failure back as the plain `{ok: False, error}` every Mail route returns."""

    @functools.wraps(method)
    def wrapper(self, *args, **kwargs):
        try:
            return method(self, *args, **kwargs)
        except (MailError, VaultUnavailable) as exc:
            return {"ok": False, "error": str(exc)}

    return wrapper


def _not_connected() -> dict[str, Any]:
    return {"ok": False, "error": "Email is not connected."}


def _people(*headers: Any) -> list[tuple[str, str]]:
    return [
        pair
        for pair in getaddresses([header_text(h) for h in headers if h])
        if "@" in pair[1] and not _ODD_ADDRESS.search(pair[1])
    ]


def _address(name: str, address: str) -> str:
    """One recipient as a person reads and types it: `Ana Lopez <ana@example.com>`. The
    name comes from an incoming email, so marks that reorder or hide text are left out."""
    name = " ".join(decode_mime_header(name).replace('"', "").replace("\\", "").split())
    name = "".join(ch for ch in name if ch.isprintable())[:200]
    if not name:
        return address
    return f'"{name}" <{address}>' if _NEEDS_QUOTES.search(name) else f"{name} <{address}>"


def reply_recipients(msg: Any, own: str, reply_all: bool) -> tuple[str, str]:
    """(to, cc) for a reply to `msg`. Reply answers whoever the message asks to be
    answered; Reply all adds everyone else it went to, never the user's own address."""
    sender = _people(msg.get("From"))
    to = _people(msg.get("Reply-To")) or sender
    others = _people(*msg.get_all("To", []), *msg.get_all("Cc", []))
    if sender and all(address.lower() == own.lower() for _, address in sender):
        # The user's own message: a follow-up goes to the people that message went to.
        # Judged by who sent it, not by where it asks replies to go.
        to, others = _people(*msg.get_all("To", [])) or to, _people(*msg.get_all("Cc", []))
    seen = {own.lower()} | {address.lower() for _, address in to}
    cc = []
    for name, address in others if reply_all else []:
        if address.lower() not in seen:
            seen.add(address.lower())
            cc.append((name, address))
    return ", ".join(_address(*pair) for pair in to), ", ".join(_address(*pair) for pair in cc)


def _sent_on(msg: Any) -> str:
    """When a message was sent, for the line above the quote in a reply. Built again from
    the date as parsed, never copied: the header is the sender's text, and that line is
    sent as the user's own words."""
    try:
        return format_datetime(parsedate_to_datetime(str(msg.get("Date", ""))))
    except Exception:
        return ""


def _entries(text: str) -> list[str]:
    """A line of recipients as typed, one entry each. People separate addresses with
    commas or semicolons and leave one at the end; a comma inside a quoted name is part
    of the name."""
    entries, current, quoted = [], [], False
    for ch in text:
        if ch == '"':
            quoted = not quoted
        if ch in ",;" and not quoted:
            entries.append("".join(current))
            current = []
        else:
            current.append(ch)
    entries.append("".join(current))
    return [entry.strip() for entry in entries if entry.strip()]


def _is_address(entry: str) -> bool:
    """Judged by the parser that will send it, so what passes here is what is sent to."""
    try:
        header = EmailMessage()
        header["To"] = entry
        parsed = header["To"]
    except Exception:
        return False
    if parsed.defects or len(parsed.addresses) != 1:
        return False
    found = parsed.addresses[0]
    return bool(found.username and found.domain) and not _ODD_ADDRESS.search(found.addr_spec)


def check_recipients(to: str, cc: str) -> tuple[str, str, str]:
    """(to, cc, problem): the two lines as they will be sent, or why they cannot be."""
    lines = []
    for text in (to, cc):
        entries = _entries(text)
        for entry in entries:
            if not _is_address(entry):
                return "", "", f'"{entry}" is not an email address.'
        lines.append(", ".join(entries))
    if not lines[0]:
        return "", "", "Add at least one recipient."
    return lines[0], lines[1], ""


def _is_forward(draft: dict[str, Any]) -> bool:
    """A draft that carries another message and answers no conversation."""
    return bool(draft["orig_text"]) and not draft["thread_key"]


def _file(name: Any, data: bytes, mime: str = "") -> dict[str, Any]:
    """A file as it is kept with a draft. An attached email goes out as an ordinary file:
    as a message it would have to be sent unencoded, which not every server passes on."""
    name = _safe_filename(_BIDI.sub("", str(name or "")))
    mime = mime or mimetypes.guess_type(name)[0] or ""
    if not mime or mime.startswith(("message/", "multipart/")):
        mime = "application/octet-stream"
    return {"id": uuid.uuid4().hex, "name": name, "mime": mime, "data": data}


def _with_original(draft: dict[str, Any]) -> str:
    """The text that is sent: the reply, then the message it answers, quoted the usual way.
    A forward ends with the message it passes on, as `forward` put it together."""
    body = draft["body"].rstrip() + "\n"
    if not draft["orig_text"]:
        return body
    if _is_forward(draft):
        return f"{body}\n{draft['orig_text']}\n".lstrip("\n")
    who = draft["orig_sender"] or "the sender"
    lead = f"On {draft['orig_date']}, {who} wrote:" if draft["orig_date"] else f"{who} wrote:"
    quoted = "\n".join(f"> {line}" if line else ">" for line in draft["orig_text"].splitlines())
    return f"{body}\n{lead}\n{quoted}\n"


def _readable(reason: str) -> str:
    """A mail server's answer without Python's brackets and quotes around it."""
    reason = _SERVER_SAID.sub(lambda said: f"{said.group(1)} {said.group(3)}", reason)
    return re.sub(r"'([^'\s]+@[^'\s]+)'", r"\1", reason).strip("{}")


def _plain_send_error(error: str) -> str:
    """The shared send path words a failure for the agent ("SMTP login failed: …", "send
    failed: …"). This words it for a person, and keeps apart the two cases that look alike
    and are not: the server said no (nothing went), and nothing came back (it may have gone)."""
    for stage in ("SMTP login failed: ", "send failed: "):
        if not error.startswith(stage):
            continue
        reason, signing_in = error[len(stage) :], stage.startswith("SMTP")
        if _SERVER_SAID.search(reason):
            lead = "Could not sign in to send mail: " if signing_in else "The mail server did not accept the message: "
            return lead + _readable(reason)
        if signing_in:
            return "Could not reach the mail server, so nothing was sent. Check your connection and try again."
        return (
            "The connection was lost while sending, so the message may or may not have gone. "
            "Check Sent before sending again."
        )
    return error


def _public(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "folder": row["folder"],
        "uid": row["uid"],
        "message_id": row["message_id"],
        "from": row["sender"],
        "to": row["recipients"],
        "cc": row["cc"],
        "subject": row["subject"],
        "date": row["date"],
        "unread": "\\Seen" not in row["flags"],
        "has_attachments": bool(row["has_attachments"]),
    }


class MailService:
    def __init__(
        self,
        secrets: SecretStore,
        path: str | Path,
        *,
        imap_factory: Callable[[str, int], imaplib.IMAP4] = _default_imap_factory,
        smtp_factory: Callable[[str, int], smtplib.SMTP] = _default_smtp_factory,
        complete: Optional[Callable[[str, str], str]] = None,
        sort_complete: Optional[Callable[[str, str], str]] = None,
        language: Callable[[], str] = lambda: "en",
        downloads: Optional[Path] = None,
        account: str = "",
    ) -> None:
        self._secrets = secrets
        self._account_id = account
        self._imap_factory = imap_factory
        self._smtp_factory = smtp_factory
        # The model, as `complete(system, user) -> str`. It raises with a plain reason.
        self._complete = complete
        # The model that sorts, in the same shape: the cheapest one that fits, since it is
        # asked about every new conversation. `language` is the app's, for the summaries.
        self._sort_complete = sort_complete
        self._language = language
        self._conn = MailConnection(secrets, account=account, imap_factory=imap_factory)
        self._store = MailStore(path)
        self._sync = MailSync(self._conn, self._store, then=self._after_sync)
        # Messages a pass could not download ahead of time, so it does not ask for them
        # again on every pass. Never more than the `_AHEAD` it looks at.
        self._unreadable: set[tuple[str, int]] = set()
        self._keeper: Optional[threading.Thread] = None
        self._keeper_stop = threading.Event()
        self._downloads = downloads
        # Drafts being sent right now. In memory on purpose: after a restart nothing is
        # in flight, and `send_started_at` in the cache says a send was cut short.
        self._sending: set[str] = set()
        self._sending_lock = threading.Lock()
        self._style_lock = threading.RLock()
        # A digest lets us distinguish edits from accepting the model output as-is.
        self._proposed: dict[str, tuple[str, bytes]] = {}
        # The last few conversations archived or binned here, and the ids of the messages
        # that moved, so the move can be undone.
        self._moved: dict[str, tuple[str, list[str]]] = {}
        # Where attachments were saved, so only those can be shown in the file manager.
        self._saved: set[str] = set()

    def _account(self) -> str:
        profile = email_profile(self._secrets, self._account_id)
        return str(profile.get("address") or "") if profile.get("app_password") else ""

    # -- lifecycle -------------------------------------------------------------------
    def keep_synced(self, every: float = _KEEP_EVERY, first: float = _KEEP_FIRST) -> None:
        """From now on, bring the mailbox up to date every `every` seconds, whether or not
        the Mail screen is open, so it is already current when it is opened. Called once,
        when the app starts. Each pass does all a pass does: with sorting on, new mail is
        sorted then too."""
        if self._keeper is not None:
            return

        def loop() -> None:
            wait = first
            while not self._keeper_stop.wait(wait):
                failing = False
                try:
                    if self._account():
                        failing = bool(self._store.get("last_error"))
                        self._sync.request()
                except Exception:
                    # The cache was closed under it: the app is shutting down.
                    pass
                wait = _keep_wait(wait, every, failing)

        self._keeper = threading.Thread(target=loop, name="mail-keeper", daemon=True)
        self._keeper.start()

    def close(self) -> None:
        # First, or it could start a pass after the one under way has been stopped.
        self._keeper_stop.set()
        if self._keeper is not None:
            self._keeper.join(5.0)
        self._sync.stop()
        self._conn.close()
        self._store.close()

    def forget(self) -> None:
        """The Email connector was disconnected: drop the connection and all cached mail.
        The pass under way is ended first, or it would write the mail straight back."""
        self._sync.stop()
        self._conn.close()
        with self._style_lock:
            self._store.clear()
            self._proposed.clear()
            self._moved.clear()

    # -- reading ---------------------------------------------------------------------
    def status(self) -> dict[str, Any]:
        """Answered from the cache alone, so the screen can ask as often as it likes."""
        account = self._account()
        return {
            "ok": True,
            "connected": bool(account),
            "address": account,
            "syncing": self._sync.running,
            "revision": self._store.revision,
            "draft_revision": self._store.draft_revision,
            "last_sync": float(self._store.get("last_sync") or 0),
            "last_error": self._store.get("last_error"),
            "can_archive": bool(self._store.get("can_archive")),
            "can_bin": bool(self._store.get("can_bin")),
            "has_bin": self._store.get("has_bin") == "1",
            # None until a pass has looked: "no Sent folder" is said only once that is known.
            "has_sent": {"1": True, "0": False}.get(self._store.get("has_sent")),
            "sorting": self._sorting(),
            # False until the user has answered the question once, either way.
            "sorting_asked": bool(self._store.get("sorting")),
        }

    def sync(self) -> dict[str, Any]:
        account = self._account()
        if not account:
            return {"ok": False, "error": "Email is not connected."}
        # Another mailbox's mail goes now, not only once this one has logged in.
        self._store.forget_others(account)
        return {"ok": True, "started": self._sync.request()}

    def threads(self, tab: str = "all") -> dict[str, Any]:
        """The inbox, or with sorting on one of its tabs. With sorting off, and for a
        sender the user has excluded, nothing sorting once said is shown. "sent" is what
        the user wrote, each row naming who it went to in `to`."""
        if tab == "sent":
            account = self._account()
            folder = self._store.folder_for(account, "sent")
            rows = self._store.sent(account, folder, INBOX) if folder else []
            for row in rows:
                # Names where the mail gives them, as the inbox shows a sender's name.
                people = _people(row.pop("recipients"))
                row["awaiting_reply"] = row.pop("sent_last") and any(
                    address.casefold() != account.casefold() for _, address in people
                )
                row["to"] = ", ".join(" ".join(name.split()) or address for name, address in people)
            return {"ok": True, "threads": rows}
        rows = self._store.threads(self._account(), INBOX)
        sorting, rules = self._sorting(), self._excluded()
        for row in rows:
            if not sorting or triage.excluded(row["sender"], rules):
                row["category"] = row["summary"] = ""
        if tab in triage.TABS and sorting:
            rows = [row for row in rows if row["category"] == tab]
        return {"ok": True, "threads": rows}

    def binned(self) -> dict[str, Any]:
        """What is in the mailbox's bin, newest first, each message by itself."""
        return {"ok": True, "messages": [_public(row) for row in self._store.binned(self._account())]}

    def people(self) -> dict[str, Any]:
        """Who the user may be about to write to: everyone in the synced mail and everyone
        they wrote to before it, those they have written to themselves first, then the most
        frequent."""
        account = self._account()
        sent, seen = self._store.folder_for(account, "sent"), {}
        for row in self._store.headers(account):
            mine = row["folder"] == sent
            for name, address in _people(row["recipients"], row["cc"], *([] if row["bulk"] else [row["sender"]])):
                key = address.casefold()
                if key == account.casefold() or triage.automated(address):
                    continue
                entry = seen.setdefault(key, {"text": address, "sent": 0, "times": 0})
                entry["sent"] += mine
                entry["times"] += 1
                if name and entry["text"] == address:
                    entry["text"] = _address(name, address)
        for key, (text, times) in json.loads(self._store.get("wrote_to") or "{}").items():
            if key == account.casefold() or triage.automated(key):
                continue
            entry = seen.setdefault(key, {"text": text, "sent": 0, "times": 0})
            entry["before"] = times
            if "<" not in entry["text"]:
                entry["text"] = text
        found = sorted(
            seen.values(), key=lambda entry: (entry["sent"], entry.get("before", 0), entry["times"]), reverse=True
        )
        return {"ok": True, "people": [entry["text"] for entry in found[:_PEOPLE]]}

    # -- sorting ---------------------------------------------------------------------
    def _sorting(self) -> bool:
        return self._store.get("sorting") == "on"

    def _drafting(self) -> bool:
        """Drafting ahead works from what sorting found, so it is on only while sorting is."""
        return self._sorting() and self._store.get("drafting") == "on"

    def _excluded(self) -> list[str]:
        try:
            rules = json.loads(self._store.get("excluded") or "[]")
        except ValueError:
            return []
        return [rule for rule in rules if isinstance(rule, str)] if isinstance(rules, list) else []

    def settings(self) -> dict[str, Any]:
        return {
            "ok": True,
            "sorting": self._sorting(),
            "excluded": self._excluded(),
            # Why the last attempt to sort did not work, or "". Shown here and nowhere else.
            "sort_error": self._store.get("sort_error"),
            # Whether Mimi writes a first draft for mail that needs a reply. Kept as the
            # user set it while sorting is off, and does nothing until sorting is back on.
            "drafting": self._store.get("drafting") == "on",
            "draft_error": self._store.get("draft_error"),
        }

    def put_settings(self, changes: Any) -> dict[str, Any]:
        """Turn sorting or drafting ahead on or off, and say whose mail is never sent to
        be sorted."""
        account = self._account()
        if not account:
            return _not_connected()
        changes = changes if isinstance(changes, dict) else {}
        if "excluded" in changes:
            rules = changes["excluded"]
            if not isinstance(rules, list) or len(rules) > _MAX_EXCLUDED:
                return {"ok": False, "error": "This list could not be saved."}
            clean = []
            for rule in rules:
                rule = " ".join(str(rule).split()).lower() if isinstance(rule, str) else ""
                if not rule:
                    continue
                if not _EXCLUDE_RULE.fullmatch(rule) or len(rule) > 254:
                    return {
                        "ok": False,
                        "error": f'"{rule[:80]}" is not an address or a domain. '
                        "Write ana@example.com, or @example.com for everyone there.",
                    }
                clean.append(rule)
            clean = list(dict.fromkeys(clean))
        for name in ("sorting", "drafting"):
            if name in changes and not isinstance(changes[name], bool):
                # Anything but a plain yes or no is refused: taken as "no" it would turn
                # sorting off and remove everything it had written.
                return {"ok": False, "error": "This setting could not be saved."}
        if "excluded" in changes:
            self._store.put("excluded", json.dumps(clean))
            # What was already said about their mail goes too, not only out of sight.
            self._store.forget_sorting(
                account,
                [row["key"] for row in self._store.threads(account, INBOX) if triage.excluded(row["sender"], clean)],
            )
        if "sorting" in changes:
            on = changes["sorting"]
            self._store.put("sorting", "on" if on else "off")
            self._store.put("sort_error", "")
            if on:
                self._sync.request()
            else:
                self._store.forget_sorting(account)
        if "drafting" in changes:
            # Turning it off leaves the drafts already written: they are the user's now.
            self._store.put("drafting", "on" if changes["drafting"] else "off")
            self._store.put("draft_error", "")
            if changes["drafting"]:
                self._sync.request()
        return self.settings()

    def _after_sync(self, account: str, check: Callable[[], None]) -> None:
        """The second phase of a sync pass, once the list of mail is up to date. The text
        is downloaded first, so that sorting reads it from the cache."""
        self._download_ahead(account, check)
        self._sort(account, check)
        self._draft_ahead(account, check)
        self._look_back(account, check)

    def _look_back(self, account: str, check: Callable[[], None]) -> None:
        """Note who the user wrote to before the mail that is kept here, so To and Cc can
        offer them. Once a month, well before today's mail leaves the cache."""
        sent, now = self._store.folder_for(account, "sent"), time.time()
        if not sent or now < float(self._store.get("wrote_to_next") or 0):
            return
        # Said first: a server that refuses this is asked again tomorrow, not at each pass.
        self._store.put("wrote_to_next", str(now + 86_400))
        people: dict[str, list[Any]] = {}
        try:
            _, uids = self._conn.window(sent, days=3650, newest=1, cap=_LOOK_BACK)
            for end in range(len(uids), 0, -200):  # newest first, so the newest name is kept
                check()
                for headers in self._conn.recipients(sent, uids[max(0, end - 200) : end]):
                    for name, address in _people(*headers):
                        entry = people.setdefault(address.casefold(), [address, 0])
                        entry[1] += 1
                        if name and entry[0] == address:
                            entry[0] = _address(name, address)
        except MailError:
            return
        check()
        self._store.put("wrote_to", json.dumps(people, ensure_ascii=False))
        self._store.put("wrote_to_next", str(now + 30 * 86_400))

    def _download_ahead(self, account: str, check: Callable[[], None]) -> None:
        """Download the text of the newest inbox mail that is not in the cache yet, newest
        first, so a message opens at once instead of waiting for the mail server. One
        message at a time: the connection is free between them for whatever the user
        clicks. Trouble reaching the mailbox ends the pass, as it does anywhere else."""
        epoch = self._store.epoch
        waiting = self._store.without_body(account, INBOX, _AHEAD)
        # Only what is still waiting is remembered, so this never outgrows the window.
        self._unreadable &= {(row["folder"], row["uid"]) for row in waiting}
        kept = 0
        for row in waiting:
            at = (row["folder"], row["uid"])
            if row["size"] > _AHEAD_MAX_BYTES or at in self._unreadable:
                continue
            check()
            msg = self._conn.message(*at)
            try:
                rendered = render_message(msg) if msg is not None else None
            except Exception:
                rendered = None
            if rendered is None:
                # Gone from the mailbox, or an email that cannot be read. Opening it says so.
                self._unreadable.add(at)
                continue
            self._store.put_body(
                account, *at, rendered, time.time(), epoch=epoch, listed=True, signals=reply_headers(msg)
            )
            kept += 1
            if kept % 25 == 0:
                self._store.changed()
        if kept:
            # The list shows the first words of what has arrived.
            self._store.changed()

    def _text_to_sort(self, account: str, newest: dict[str, Any], epoch: int) -> Optional[str]:
        """The start of the newest message's text. Read from the cache when it is there
        (the user opened the message, or it is among the newest, downloaded ahead of
        time), fetched otherwise; a very large message is not fetched just to be sorted.
        What is fetched here is not kept. A message that cannot be read is sorted by its
        sender and subject alone, so one odd email never costs the conversations sent
        with it. Return None when the local rules already settle the question."""
        folder, uid = newest["folder"], newest["uid"]
        rendered = self._store.body(account, folder, uid, time.time())
        if rendered is None and newest["size"] <= _SORT_MAX_BYTES:
            msg = self._conn.message(folder, uid)
            if msg is not None:
                newest = {**newest, **reply_headers(msg)}
            try:
                rendered = render_message(msg) if msg is not None else None
            except Exception:
                rendered = None
        text = (rendered or {}).get("text", "")
        # A verification code can be present only in the body. Keep it out
        # of the classification request, including outside the prefetch window.
        veto = triage.auto_reply_veto(newest, text)
        if veto:
            self._store.suppress_reply(account, folder, uid, veto, epoch)
            return None
        return text[: triage.TEXT_LIMIT]

    def _sort(self, account: str, check: Callable[[], None]) -> None:
        """The second phase of a sync pass. Does nothing, and asks no model, unless the
        user has turned sorting on."""
        if not self._sorting() or self._sort_complete is None:
            return
        epoch, rules = self._store.epoch, self._excluded()
        # An excluded sender's mail is never sent, and so never sorted. Left out before
        # the pass's limit is counted, or sixty of theirs would use it up every time.
        waiting = [
            item
            for item in self._store.to_sort(account, INBOX, _SORT_TRIES)
            if not triage.excluded(item["newest"]["sender"], rules)
        ][:_SORT_PER_PASS]
        ruled, ask = [], []
        for item in waiting:
            newest = item["newest"]
            # The cache already checked incoming headers and, when available,
            # the body. Re-checking only a subject could hide a personal request.
            category = triage.by_rule(newest, account, True) if item["sent"] else None
            if category:
                ruled.append({"key": item["key"], "category": category, "summary": "", "for_message": item["for_message"]})
            else:
                ask.append(item)
        if not self._store.put_sorted(account, ruled, epoch):
            return
        for start in range(0, len(ask), _SORT_BATCH):
            check()
            # Asked again before each request: the user may have turned sorting off, or
            # excluded a sender, while the last one was on its way.
            if not self._sorting():
                return
            rules = self._excluded()
            batch = [
                item
                for item in ask[start : start + _SORT_BATCH]
                if not triage.excluded(item["newest"]["sender"], rules)
            ]
            if not batch:
                continue
            try:
                items = []
                candidates = []
                for item in batch:
                    newest = item["newest"]
                    text = self._text_to_sort(account, newest, epoch)
                    if text is not None:
                        candidates.append(item)
                        items.append({
                            "key": item["key"], "sender": newest["sender"],
                            "subject": newest["subject"], "text": text,
                        })
                batch = candidates
                if not batch:
                    continue
                check()
                if epoch != self._store.epoch or not self._sorting():
                    return
                rules = self._excluded()
                items = [item for item in items if not triage.excluded(item["sender"], rules)]
                if not items:
                    continue
                said = triage.sort_batch(self._sort_complete, items, self._language())
                problem = ""
            except (MailError, _Stopped):
                # The mailbox's trouble, or the pass being told to stop: the pass's to deal with.
                raise
            except Exception as exc:  # every way a provider can fail lands here
                said = {}
                problem = f"Mimi could not sort new mail. {exc}"[:400]
            # The answer came back to a different world if, meanwhile, the mailbox was
            # disconnected, sorting was turned off, or one of these senders was excluded.
            if epoch != self._store.epoch or not self._sorting():
                return
            self._store.put("sort_error", problem)
            rules = self._excluded()
            batch = [item for item in batch if not triage.excluded(item["newest"]["sender"], rules)]
            done = [
                {"key": item["key"], "category": said[item["key"]][0], "summary": said[item["key"]][1], "for_message": item["for_message"]}
                for item in batch
                if item["key"] in said
            ]
            # Each batch is kept as it comes back, so the list fills in as sorting goes.
            if not self._store.put_sorted(account, done, epoch):
                return
            # Asked about and not answered, or the request failed: counted, so it stops.
            self._store.note_unsorted(account, [item for item in batch if item["key"] not in said], epoch)

    def _draft_ahead(self, account: str, check: Callable[[], None]) -> None:
        """The last phase of a sync pass: write a first draft of a reply for recent mail
        that sorting said needs one. Does nothing, and asks no model, unless the user has
        turned it on. The draft is kept under Drafts like any other and nothing is sent.
        Each message gets one try: a draft the user discarded is not written again."""
        if not self._drafting() or self._complete is None:
            return
        epoch, rules, drafted = self._store.epoch, self._excluded(), self._store.drafted_for(account)
        recent = time.time() - _AHEAD_DRAFT_SECONDS
        profile = email_profile(self._secrets, self._account_id)
        done = 0
        for row in self._store.threads(account, INBOX):
            if done >= _AHEAD_DRAFTS:
                return
            key = row["key"]
            if row.get("reply_suppressed") or row["category"] != triage.NEEDS_REPLY or row["date"] < recent:
                continue
            if triage.excluded(row["sender"], rules):
                continue
            received = self._store.thread_rows(account, key, INBOX)
            if not received:
                continue
            answer = max(received, key=lambda r: (r["date"], r["uid"]))
            identity = answer["message_id"] or f"{answer['folder']}/{answer['uid']}"
            if drafted.get(key) == identity:
                continue
            check()
            # Asked again before each one: it may have been turned off meanwhile.
            if not self._drafting():
                return
            done += 1
            # Noted before the model is asked, so a pass cut short does not ask twice.
            self._store.note_drafted(account, key, identity, epoch)
            if self._store.reply_draft(account, key):
                continue  # the user has a reply under way; it is theirs
            made = self.create_draft(answer["folder"], answer["uid"], ahead_for=(key, identity))
            draft = self._store.draft(account, (made.get("draft") or {}).get("id", "")) if made.get("ok") else None
            if draft is None or draft["body"].strip():
                continue
            try:
                text = reply_writer.write_reply(
                    self._complete,
                    original=draft["orig_text"],
                    sender=draft["orig_sender"],
                    subject=draft["orig_subject"],
                    date=draft["orig_date"],
                    comments=[],
                    name=str(profile.get("display_name") or "").strip(),
                    ahead=True,
                    style=writing.prompt(self._styles(account), "default"),
                )
                problem = "" if text else "The model returned nothing."
            except _Stopped:
                raise
            except Exception as exc:  # every way a provider can fail lands here
                text, problem = "", str(exc)
            if epoch != self._store.epoch:
                return
            self._store.put("draft_error", f"Mimi could not draft a reply. {problem}"[:400] if problem else "")
            now = self._store.draft(account, draft["id"])
            if now is None or now["body"].strip() or draft["id"] in self._sending:
                continue  # discarded, or the user began writing while the model was asked
            if not text or not self._drafting() or triage.excluded(answer["sender"], self._excluded()):
                # Nothing to put in it: an empty reply nobody asked for is not left behind.
                self._store.delete_draft(account, draft["id"])
                continue
            if self._store.update_draft(account, draft["id"], {"body": text}, time.time()):
                self._remember_proposal(account, draft["id"], "default", text)

    def thread(self, key: str) -> dict[str, Any]:
        account = self._account()
        rows = self._store.thread(account, key, INBOX)
        if not rows:
            return {"ok": False, "error": "This conversation is no longer in the mailbox."}
        received = [row for row in rows if row["folder"] == INBOX]
        # What a reply answers: the newest message that came in, not the user's own last word.
        answer = (received or rows)[-1]
        draft = self._store.reply_draft(account, key)
        return {
            "ok": True,
            "key": key,
            "subject": rows[-1]["subject"],
            "in_inbox": bool(received),
            "messages": [_public(row) for row in rows],
            "answer": {"folder": answer["folder"], "uid": answer["uid"], "message_id": answer["message_id"]},
            "draft": draft["id"] if draft else "",
        }

    @_answers
    def message(self, folder: str, uid: int) -> dict[str, Any]:
        """One message ready to show. Served from the cache when it is there; a search
        result is not, so it is fetched and shown without being kept."""
        if not _named(folder, uid):
            return {"ok": False, "error": _GONE}
        account, epoch = self._account(), self._store.epoch
        row = self._store.row(account, folder, uid)
        rendered = self._store.body(account, folder, uid, time.time()) if row else None
        if rendered is None:
            msg = self._conn.message(folder, uid)
            if msg is None:
                return {"ok": False, "error": _GONE}
            rendered = render_message(msg)
            if row:
                self._store.put_body(
                    account, folder, uid, rendered, time.time(), epoch=epoch, signals=reply_headers(msg)
                )
            else:
                item = {"uid": uid, "flags": "", "size": 0, "has_attachments": False, "headers": msg}
                row = {**message_row(account, folder, item), "has_attachments": bool(rendered["attachments"])}
        draft = self._store.reply_draft(account, row["thread_key"])
        return {
            "ok": True,
            **_public(row),
            "thread_key": row["thread_key"],
            "draft": draft["id"] if draft else "",
            **rendered,
            "text": text_with_links(rendered),
        }

    @_answers
    def search(self, query: str) -> dict[str, Any]:
        """Search on the server, so it reaches mail outside the window and archived mail."""
        # One line of plain words: a line break inside a search would end the command early.
        query = " ".join(query.split())
        if not query:
            return {"ok": True, "results": []}
        account = self._account()
        roles = self._conn.describe()["roles"]
        # Gmail's All Mail holds everything; elsewhere, look where mail usually is.
        folders = [roles["all"]] if roles.get("all") else [INBOX, roles.get("sent"), roles.get("archive")]
        # A message whose conversation is in the inbox can be opened as that conversation,
        # with everything that can be done to it there. By its own id: on Gmail the copy
        # found is the one in All Mail.
        inbox = {r["message_id"]: r["thread_key"] for r in self._store.headers(account) if r["folder"] == INBOX}
        inbox.pop("", None)
        results = []
        for folder in dict.fromkeys(name for name in folders if name):
            for item in self._conn.headers(folder, self._conn.search(folder, query)):
                row = message_row(account, folder, item)
                results.append({
                    **_public(row), "folder_name": folder_label(folder), "thread_key": inbox.get(row["message_id"], ""),
                })
        return {"ok": True, "results": sorted(results, key=lambda r: r["date"], reverse=True)}

    # -- changing the mailbox --------------------------------------------------------
    # Each change is made inside `store.changing()`, from before the cache is written
    # until the server has answered, and is followed by a request to sync. A pass that
    # read the mailbox from before the change is then refused when it tries to write, and
    # the request makes sure a pass that reads it afterwards follows.
    @_answers
    def mark_message_read(self, folder: str, uid: int) -> dict[str, Any]:
        if not _named(folder, uid):
            return {"ok": False, "error": _GONE}
        try:
            with self._store.changing():
                self._conn.set_seen(folder, [uid], True)
                self._store.set_seen(self._account(), folder, [uid], True)
        finally:
            self._sync.request()
        return {"ok": True}

    @_answers
    def mark_thread(self, key: str, read: bool) -> dict[str, Any]:
        account = self._account()
        rows = self._store.thread_rows(account, key, INBOX)
        uids = [row["uid"] for row in rows]
        try:
            with self._store.changing():
                # The cache first, so the list answers at once; put back if the server refuses.
                self._store.set_seen(account, INBOX, uids, read)
                try:
                    self._conn.set_seen(INBOX, uids, read)
                except MailError:
                    self._store.set_flags(account, INBOX, {row["uid"]: row["flags"] for row in rows})
                    raise
        finally:
            self._sync.request()
        return {"ok": True}

    def archive(self, key: str) -> dict[str, Any]:
        return self._move(key, "archive")

    def bin(self, key: str) -> dict[str, Any]:
        return self._move(key, "bin")

    @_answers
    def _move(self, key: str, role: str) -> dict[str, Any]:
        account = self._account()
        # Every copy in the inbox, including two copies of one message (sent to you and to
        # a list you are on). What the reader shows is de-duplicated; what moves is not.
        rows = self._store.thread_rows(account, key, INBOX)
        if not rows:
            return {"ok": False, "error": "This conversation is no longer in the inbox."}
        uids, epoch = [row["uid"] for row in rows], self._store.epoch
        try:
            with self._store.changing():
                self._store.remove(account, INBOX, uids)
                try:
                    self._conn.move(INBOX, uids, role)
                except MailError:
                    # Put back, unless the mailbox was disconnected in the meantime.
                    self._store.add(rows, epoch=epoch)
                    raise
        finally:
            self._sync.request()
        ids = [row["message_id"] for row in rows]
        self._moved.pop(key, None)
        # A message without an id of its own cannot be found again where it went.
        undo = all(mid and mid.isascii() for mid in ids)
        if undo:
            self._moved[key] = (role, ids)
            if len(self._moved) > 20:
                self._moved.pop(next(iter(self._moved)))
        return {"ok": True, "undo": undo}

    @_answers
    def put_back(self, key: str) -> dict[str, Any]:
        """Undo the last archive or bin of a conversation. Its messages are looked up by
        their own ids, because a move gives them new places."""
        account, epoch = self._account(), self._store.epoch
        role, ids = self._moved.get(key, ("", []))
        folder = self._conn.describe()["roles"].get(role) if role else None
        uids = self._conn.with_ids(folder, ids) if folder else []
        if not uids:
            return {"ok": False, "error": "This can no longer be undone. Look for the conversation with Search."}
        try:
            with self._store.changing():
                self._conn.move(folder, uids, "inbox")
                self._moved.pop(key, None)
                try:
                    # Listed again at once, in the places they have now.
                    back = self._conn.headers(INBOX, self._conn.with_ids(INBOX, ids))
                    self._store.add([message_row(account, INBOX, item) for item in back], epoch=epoch)
                except MailError:
                    pass  # They are back all the same, and the next pass lists them.
        finally:
            self._sync.request()
        return {"ok": True}

    @_answers
    def restore(self, folder: str, uid: int) -> dict[str, Any]:
        """Put one message from the bin back in the inbox."""
        account = self._account()
        row = self._store.row(account, folder, uid) if _named(folder, uid) else None
        if row is None or folder != self._store.folder_for(account, "bin"):
            return {"ok": False, "error": "This message is no longer in the bin."}
        epoch = self._store.epoch
        try:
            with self._store.changing():
                self._store.remove(account, folder, [uid])
                try:
                    self._conn.move(folder, [uid], "inbox")
                except MailError:
                    self._store.add([row], epoch=epoch)
                    raise
        finally:
            self._sync.request()
        return {"ok": True}

    @_answers
    def save_attachment(self, folder: str, uid: int, index: int) -> dict[str, Any]:
        """Save the attachment at `index` in the message's list into Downloads. By place,
        not by name: two attachments may share a name."""
        if not _named(folder, uid) or not isinstance(index, int) or index < 0:
            return {"ok": False, "error": _GONE}
        msg = self._conn.message(folder, uid)
        if msg is None:
            return {"ok": False, "error": _GONE}
        parts = attachments(msg)
        if index >= len(parts):
            return {"ok": False, "error": "This message has no such attachment."}
        name, part = parts[index]
        safe = Path(_safe_filename(_BIDI.sub("", name)))
        stem, suffix = safe.stem[:120] or "attachment", safe.suffix[:20]
        directory = self._downloads or Path.home() / "Downloads"
        try:
            directory.mkdir(parents=True, exist_ok=True)
            for n in range(1000):
                target = directory / (f"{stem}{suffix}" if n == 0 else f"{stem}-{n}{suffix}")
                try:
                    # "x" refuses a name that is taken, a dangling link included, so
                    # nothing already in Downloads is ever written over or through.
                    with open(target, "xb") as handle:
                        handle.write(attachment_bytes(part))
                    self._saved.add(str(target))
                    return {"ok": True, "path": str(target)}
                except FileExistsError:
                    continue
        except OSError as exc:
            return {"ok": False, "error": f"Could not save the file: {exc.strerror or exc}"}
        return {"ok": False, "error": "Could not save the file: too many files with this name."}

    def saved(self, path: str) -> Optional[Path]:
        """An attachment saved from here since the app started, or None for any other path."""
        return Path(path) if path in self._saved and Path(path).is_file() else None

    # -- writing preferences ----------------------------------------------------------
    def _styles(self, account: str) -> dict[str, Any]:
        return json.loads(self._store.get(f"writing:{account}") or "{}")

    def writing_styles(self) -> dict[str, Any]:
        account = self._account()
        if not account:
            return _not_connected()
        profiles = self._styles(account)
        visible = {}
        for audience, profile in profiles.items():
            samples = profile.get("samples", [])
            visible[audience] = {
                **writing.clean_settings(profile),
                "learned": writing.suggest(samples) if samples else {},
            }
        return {"ok": True, "styles": visible}

    def put_writing_style(self, audience: str, values: Any) -> dict[str, Any]:
        account = self._account()
        if not account:
            return _not_connected()
        try:
            if audience not in writing.AUDIENCES:
                raise ValueError
            profile = writing.clean_settings(values)
        except ValueError:
            return {"ok": False, "error": "Check the audience and writing preferences."}
        with self._style_lock:
            profiles = self._styles(account)
            if profile["learn"]:
                profile["samples"] = profiles.get(audience, {}).get("samples", [])
            else:
                # Turning learning off forgets both old observations and pending ones.
                self._proposed = {k: v for k, v in self._proposed.items() if v[0] != audience}
            profiles[audience] = profile
            self._store.put(f"writing:{account}", json.dumps(profiles))
            return self.writing_styles()

    @_answers
    def suggest_writing_style(self, keys: Any) -> dict[str, Any]:
        """The latest sent reply per selected conversation. Never use an inbound message."""
        account = self._account()
        if not account:
            return _not_connected()
        if (not isinstance(keys, list) or not 1 <= len(keys) <= 5
                or any(not isinstance(key, str) or not _KEY.fullmatch(key) for key in keys)
                or len(set(keys)) != len(keys)):
            return {"ok": False, "error": "Choose one to five different sent conversations."}
        folder = self._store.folder_for(account, "sent")
        samples = []
        for key in keys:
            rows = self._store.thread_rows(account, key, folder) if folder else []
            if not rows:
                return {"ok": False, "error": "A selected example is no longer in Sent. Refresh and try again."}
            row = max(rows, key=lambda r: (r["date"], r["uid"]))
            if row["size"] > _AHEAD_MAX_BYTES:
                return {"ok": False, "error": "An example is too large. Choose a smaller message."}
            msg = self._conn.message(folder, row["uid"])
            if (msg is None or thread_key(msg, account=account, folder=folder, uid=row["uid"]) != key
                    or account.casefold() not in {address.casefold() for _, address in _people(msg.get("From"))}):
                return {"ok": False, "error": "Choose messages sent from this address."}
            sample = writing.traits(render_message(msg)["text"])
            if not sample:
                return {"ok": False, "error": "Choose examples that contain your own reply text."}
            samples.append(sample)
        return {"ok": True, "suggestion": writing.suggest(samples)}

    def _remember_proposal(self, account: str, draft_id: str, audience: str, text: str) -> None:
        with self._style_lock:
            self._proposed.pop(draft_id, None)
            if self._styles(account).get(audience, {}).get("learn"):
                if len(self._proposed) >= 256:
                    self._proposed.pop(next(iter(self._proposed)))
                self._proposed[draft_id] = (audience, hashlib.sha256(text.strip().encode()).digest())

    def _learn_from_edits(self, account: str, row: dict[str, Any]) -> None:
        with self._style_lock:
            proposed = self._proposed.pop(row["id"], None)
            if not proposed or proposed[1] == hashlib.sha256(row["body"].strip().encode()).digest():
                return
            profiles = self._styles(account)
            profile = profiles.get(proposed[0])
            sample = writing.traits(row["body"])
            if profile and profile.get("learn") and sample:
                profile["samples"] = [sample, *profile.get("samples", [])[:9]]
                self._store.put(f"writing:{account}", json.dumps(profiles))

    # -- comments --------------------------------------------------------------------
    # Comments and drafts are kept by conversation, not by where its mail sits, so they
    # are there for a search result too, and stay when the conversation is archived.
    def comments(self, key: str) -> dict[str, Any]:
        return {"ok": True, **self._store.comments(self._account(), key)}

    def put_comments(self, key: str, comments: Any, note: Any) -> dict[str, Any]:
        """Save the whole list, as the screen does while the user types."""
        account = self._account()
        if not account:
            return _not_connected()
        if not _KEY.fullmatch(str(key)) or not isinstance(comments, list) or len(comments) > _MAX_COMMENTS:
            return {"ok": False, "error": "These comments could not be saved."}
        kept = []
        for comment in comments:
            if not isinstance(comment, dict):
                continue
            quote = " ".join(str(comment.get("quote") or "").split())[:_QUOTE_LIMIT]
            if quote:
                kept.append(
                    {
                        "message_id": _one_line(comment.get("message_id"))[:998],
                        "quote": quote,
                        "note": str(comment.get("note") or "")[:_NOTE_LIMIT],
                    }
                )
        self._store.put_comments(account, key, kept, str(note or "")[:_NOTE_LIMIT])
        return {"ok": True}

    # -- drafts ----------------------------------------------------------------------
    def _draft(self, row: dict[str, Any], *, include_quote: bool = True) -> dict[str, Any]:
        try:
            attachment = self._store.drive_attachment(row)
        except VaultUnavailable:
            # Keep the draft list usable. Opening and sending require the actual
            # attachment so a locked file can never be silently omitted.
            if include_quote:
                raise
            attachment = None
        question = json.loads(row["question"]) if row.get("question") else None
        if question and not include_quote:
            # Prior decisions and guidance are only needed when the draft is opened.
            question = {k: question[k] for k in ("id", "prompt", "choices")}
        return {
            # Only an open draft needs its original. The list is polled frequently.
            **({"quote": _with_original({**row, "body": ""}).lstrip("\n")} if include_quote and row["orig_text"] else {}),
            "id": row["id"],
            **({"question": question} if question else {}),
            **({"drive_file": attachment} if attachment else {}),
            "thread_key": row["thread_key"],
            "to": row["recipients"],
            "cc": row["cc"],
            "subject": row["subject"],
            "body": row["body"],
            # Who a reply answers, and which of their messages; "" for a new message.
            "answers": row["orig_sender"] if row["thread_key"] else "",
            "answers_id": row["orig_message_id"],
            "reply": bool(row["thread_key"]),
            "forward": _is_forward(row),
            "files": self._store.files(row["account"], row["id"]),
            "interrupted": bool(row["send_started_at"]) and row["id"] not in self._sending,
            "updated_at": row["updated_at"],
        }

    def drafts(self) -> dict[str, Any]:
        return {"ok": True, "drafts": [self._draft(row, include_quote=False) for row in self._store.drafts(self._account())]}

    @_answers
    def draft(self, draft_id: str) -> dict[str, Any]:
        row = self._store.draft(self._account(), draft_id)
        return {"ok": True, "draft": self._draft(row)} if row else {"ok": False, "error": _NO_DRAFT}

    @_answers
    def create_draft(
        self, folder: str = "", uid: int = 0, reply_all: bool = False, *,
        ahead_for: Optional[tuple[str, str]] = None,
    ) -> dict[str, Any]:
        """A new message, or with `folder` and `uid` a reply to that message. A reply takes
        what it will need from the original now (who to answer, how to thread, the text to
        quote), so it can still be sent after the original has been archived or has left
        the cache. A conversation has one reply draft; asking again gives it back, unless
        it answers an earlier message and nothing has been written in it yet, in which case
        it is started again for this one."""
        account, epoch = self._account(), self._store.epoch
        if not account:
            return _not_connected()
        row = dict.fromkeys(
            ("thread_key", "recipients", "cc", "subject", "body", "orig_message_id",
             "orig_references", "orig_subject", "orig_sender", "orig_date", "orig_text"),
            "",
        )
        if folder or uid:
            if not _named(folder, uid):
                return {"ok": False, "error": _GONE}
            msg = self._conn.message(folder, uid)
            if msg is None:
                return {"ok": False, "error": _GONE}
            key = thread_key(msg, account=account, folder=folder, uid=uid)
            answered = _one_line(msg.get("Message-ID"))
            existing = self._store.reply_draft(account, key)
            if existing:
                if ahead_for:
                    return {"ok": False}
                in_use = (existing["body"].strip() or existing.get("drive_file") or existing.get("question")
                          or self._store.files(account, existing["id"]) or existing["id"] in self._sending)
                if existing["orig_message_id"] == answered or in_use:
                    return {"ok": True, "draft": self._draft(existing)}
                # Left empty on an earlier message of the conversation. Kept, it would
                # answer, thread under and quote a message the user is no longer looking at.
                self._store.delete_draft(account, existing["id"])
            to, cc = reply_recipients(msg, account, bool(reply_all))
            sender = _people(msg.get("From"))
            subject = _one_line(decode_mime_header(msg.get("Subject", "")))
            try:
                original = render_message(msg)["text"]
            except Exception:
                if ahead_for:
                    # A header-only guess cannot authorize writing about a
                    # message whose content the local checks could not inspect.
                    return {"ok": False}
                raise
            if ahead_for:
                # Check the exact message that would reach the writer, before
                # saving a draft. An old cache may predate automated-mail rules.
                author = decode_mime_header(msg.get("From", ""))
                if (ahead_for != (key, answered or f"{folder}/{uid}") or not self._drafting()
                        or triage.excluded(author, self._excluded())):
                    return {"ok": False}
                veto = triage.auto_reply_veto(
                    {"sender": author, "subject": subject, **reply_headers(msg)}, original
                )
                if veto:
                    self._store.suppress_reply(account, folder, uid, veto, epoch)
                    return {"ok": False}
            row.update(
                thread_key=key,
                recipients=to,
                cc=cc,
                subject=subject if subject.lower().startswith("re:") else f"Re: {subject}".strip(),
                orig_message_id=answered,
                orig_references=_one_line(msg.get("References")),
                orig_subject=subject,
                orig_sender=_address(*sender[0]) if sender else "",
                orig_date=_sent_on(msg),
                # ponytail: one cap (render's 20,000 characters) for what the model reads
                # and what is quoted. Keep the whole text for quoting if long mail is cut short.
                orig_text=original,
            )
        else:
            # Pressing New message again gives back the one still empty, not another.
            for old in self._store.drafts(account):
                if (not old["thread_key"] and not old.get("drive_file") and not any(old[name] for name in DRAFT_FIELDS)
                        and not self._store.files(account, old["id"])):
                    return {"ok": True, "draft": self._draft(old)}
        row.update(id=uuid.uuid4().hex, account=account, updated_at=time.time())
        try:
            # Refused if the mailbox was disconnected while the original was being fetched.
            if not self._store.add_draft(row, epoch=epoch):
                return _not_connected()
        except sqlite3.IntegrityError:
            # Two requests at once for one conversation: the other one made its reply draft.
            if ahead_for:
                return {"ok": False}
            return {"ok": True, "draft": self._draft(self._store.reply_draft(account, row["thread_key"]))}
        return {"ok": True, "draft": self._draft({**row, "send_started_at": 0})}

    @_answers
    def forward(self, folder: str, uid: int) -> dict[str, Any]:
        """A new message that passes another one on: its text below the user's, its files
        attached. Everything is taken from the original now, so it can still be sent after
        the original has moved."""
        # ponytail: the text, with where its links go, and the files; not the email's own
        # layout or the pictures in it. Drafts here are plain text; send an HTML part too
        # if that is ever missed.
        account, epoch = self._account(), self._store.epoch
        if not account:
            return _not_connected()
        msg = self._conn.message(folder, uid) if _named(folder, uid) else None
        if msg is None:
            return {"ok": False, "error": _GONE}
        mid = _one_line(msg.get("Message-ID"))
        for old in self._store.drafts(account):
            # Pressing Forward again gives back the one still empty, not another.
            if mid and _is_forward(old) and old["orig_message_id"] == mid and not (
                old["recipients"] or old["cc"] or old["body"].strip()
            ):
                return {"ok": True, "draft": self._draft(old)}
        files = [_file(name, attachment_bytes(part), part.get_content_type()) for name, part in attachments(msg)]
        if sum(len(f["data"]) for f in files) > _FILES_LIMIT:
            return {"ok": False, "error": f"The files on this message are too large to pass on. {_FILES_TOO_LARGE}"}
        subject = _one_line(decode_mime_header(msg.get("Subject", "")))
        sender = ", ".join(_address(*pair) for pair in _people(msg.get("From"))[:1])
        lines = {
            "From": sender,
            "Date": _sent_on(msg),
            "Subject": subject,
            "To": ", ".join(_address(*pair) for pair in _people(*msg.get_all("To", []))),
            "Cc": ", ".join(_address(*pair) for pair in _people(*msg.get_all("Cc", []))),
        }
        head = "\n".join(f"{name}: {value}" for name, value in lines.items() if value)
        row = {
            "id": uuid.uuid4().hex, "account": account, "thread_key": "", "recipients": "", "cc": "",
            "subject": subject if subject.lower().startswith(_FORWARDED) else f"Fwd: {subject}".strip(),
            "body": "", "orig_message_id": mid, "orig_references": "", "orig_subject": subject,
            "orig_sender": sender, "orig_date": lines["Date"],
            "orig_text": f"---------- Forwarded message ----------\n{head}\n\n{render_message(msg, links=True)['text']}",
            "updated_at": time.time(),
        }
        # Refused if the mailbox was disconnected while the original was being fetched.
        if not self._store.add_draft(row, epoch=epoch) or not self._store.add_files(account, row["id"], files):
            return _not_connected()
        return {"ok": True, "draft": self._draft({**row, "send_started_at": 0})}

    @_answers
    def attach(self, draft_id: str, name: Any, data_url: Any) -> dict[str, Any]:
        """Keep a file from the computer with a draft, to go out with it."""
        account = self._account()
        if not account:
            return _not_connected()
        _, comma, encoded = str(data_url or "").partition(",")
        try:
            data = base64.b64decode(encoded, validate=True) if comma else None
        except ValueError:
            data = None
        if data is None:
            return {"ok": False, "error": "This file could not be read."}
        with self._sending_lock:
            if draft_id in self._sending:
                return {"ok": False, "error": "This message is already being sent."}
            if sum(f["size"] for f in self._store.files(account, draft_id)) + len(data) > _FILES_LIMIT:
                return {"ok": False, "error": _FILES_TOO_LARGE}
            if not self._store.add_files(account, draft_id, [_file(name, data)]):
                return {"ok": False, "error": _NO_DRAFT}
        return {"ok": True, "files": self._store.files(account, draft_id)}

    @_answers
    def detach(self, draft_id: str, file_id: str) -> dict[str, Any]:
        account = self._account()
        if not account:
            return _not_connected()
        with self._sending_lock:
            if draft_id in self._sending:
                return {"ok": False, "error": "This message is already being sent."}
            self._store.delete_file(account, draft_id, file_id)
        return {"ok": True, "files": self._store.files(account, draft_id)}

    @_answers
    def update_draft(self, draft_id: str, fields: Any) -> dict[str, Any]:
        account = self._account()
        if not account:
            return _not_connected()
        fields = fields if isinstance(fields, dict) else {}
        clean = {}
        if "drive_file" in fields:
            item = fields["drive_file"]
            try:
                clean["drive_file"] = json.dumps(sources.validate_file(item)) if item is not None else ""
            except sources.SourceError as exc:
                return {"ok": False, "error": str(exc)}
        for name, column in _DRAFT_NAMES.items():
            if name not in fields:
                continue
            value, (limit, too_long) = fields[name], _DRAFT_LIMITS[column]
            if not isinstance(value, str):
                return {"ok": False, "error": "This draft could not be saved."}
            # A header on one line: a line break in one would start another header.
            value = value if column == "body" else _one_line(value)
            if len(value) > limit:
                return {"ok": False, "error": too_long}
            clean[column] = value
        with self._sending_lock:
            if draft_id in self._sending:
                return {"ok": False, "error": "This message is already being sent."}
            if "resolve_question" in fields:
                # A stale editor must not dismiss a more recent question. Save a
                # regenerated reply and clear its question in the same transaction.
                current = self._store.draft(account, draft_id)
                if not current:
                    return {"ok": False, "error": _NO_DRAFT}
                if not current["question"] or json.loads(current["question"])["id"] != fields["resolve_question"]:
                    return {"ok": False, "error": "The question changed. Reopen this draft."}
                clean["question"] = ""
            if not self._store.update_draft(account, draft_id, clean, time.time()):
                return {"ok": False, "error": _NO_DRAFT}
        return {"ok": True}

    def delete_draft(self, draft_id: str) -> dict[str, Any]:
        account = self._account()
        if not account:
            return _not_connected()
        with self._sending_lock:
            if draft_id in self._sending:
                return {"ok": False, "error": "This message is already being sent."}
            self._store.delete_draft(account, draft_id)
            with self._style_lock:
                self._proposed.pop(draft_id, None)
        return {"ok": True}

    def write_reply(
        self, draft_id: str, guidance: str = "", *, audience: str = "default", answers: Any = None,
        context: str = "",
    ) -> dict[str, Any]:
        """Return the editable text to the screen. Only a private question is persisted here."""
        account = self._account()
        if not account:
            return _not_connected()
        row = self._store.draft(account, draft_id)
        if row is None:
            return {"ok": False, "error": _NO_DRAFT}
        if not row["thread_key"]:
            return self._write_new(account, row, str(guidance or ""), audience)
        noted = self._store.comments(account, row["thread_key"])
        try:
            decisions = reply_writer.clean_answers(answers)
            if audience not in writing.AUDIENCES or not isinstance(context, str) or len(context) > 40_000:
                raise ValueError
        except ValueError:
            return {"ok": False, "error": "Check the audience, answers and selected sources."}
        # Nothing said yet: a first draft from the email alone, with a gap wherever the
        # answer is the user's to give.
        ahead = not (row["body"].strip() or context.strip() or decisions or str(guidance or "").strip()
                     or reply_writer.has_something_to_say(noted["comments"], noted["note"]))
        profile = email_profile(self._secrets, self._account_id)
        try:
            if self._complete is None:
                raise RuntimeError("No model is set up.")
            text = reply_writer.write_reply(
                self._complete,
                original=row["orig_text"],
                sender=row["orig_sender"],
                subject=row["orig_subject"],
                date=row["orig_date"],
                comments=noted["comments"],
                note=noted["note"],
                name=str(profile.get("display_name") or "").strip(),
                guidance=str(guidance or ""),
                draft=row["body"],
                style=writing.prompt(self._styles(account), audience),
                answers=decisions,
                context=context,
                ahead=ahead,
            )
            if not text:
                raise RuntimeError("The model returned nothing. Try again.")
            evidence = [
                row["orig_text"], row["orig_subject"], noted["note"], *[c["note"] for c in noted["comments"]],
                str(guidance or ""), *[pair["answer"] for pair in decisions],
            ]
            question = None if ahead else reply_writer.clarification(text, sources=evidence)
            if question:
                if len(decisions) >= 10:
                    raise RuntimeError("Please complete the remaining details directly in the draft.")
                reply_writer.check_private_sources(question["prompt"], context, evidence)
                # Keep the question with its local draft. Slack excerpts stay
                # ephemeral and must be reselected after leaving.
                pending = {
                    **question, "id": uuid.uuid4().hex, "audience": audience,
                    "answers": decisions, "guidance": str(guidance or "")[:reply_writer.GUIDANCE_LIMIT],
                    "had_sources": bool(context),
                }
                with self._sending_lock:
                    current = self._store.draft(account, draft_id)
                    if not current:
                        return {"ok": False, "error": _NO_DRAFT}
                    if draft_id in self._sending or current["question"] != row["question"]:
                        return {"ok": False, "error": "This draft changed. Reopen it and try again."}
                    if not self._store.update_draft(account, draft_id, {"question": json.dumps(pending)}, time.time()):
                        return {"ok": False, "error": _NO_DRAFT}
                return {"ok": True, "question": pending}
            reply_writer.check_private_sources(text, context, [*evidence, row["body"]])
            self._remember_proposal(account, draft_id, audience, text)
        except Exception as exc:  # every way a provider can fail lands here
            return {"ok": False, "error": f"Mimi could not write the reply. {exc}".strip()}
        return {"ok": True, "text": text}

    def _write_new(self, account: str, row: dict[str, Any], guidance: str, audience: str) -> dict[str, Any]:
        """The text of a new message, or the words above a forwarded one, from what the
        user says it should say. A gap only they can fill is left in brackets."""
        if not (guidance.strip() or row["body"].strip()):
            return {"ok": False, "error": "Say in a few words what the message should say."}
        if audience not in writing.AUDIENCES:
            return {"ok": False, "error": "Check the audience, answers and selected sources."}
        profile = email_profile(self._secrets, self._account_id)
        try:
            if self._complete is None:
                raise RuntimeError("No model is set up.")
            subject, text = reply_writer.write_new(
                self._complete,
                to=row["recipients"],
                subject=row["subject"],
                guidance=guidance,
                draft=row["body"],
                passing_on=row["orig_text"],
                name=str(profile.get("display_name") or "").strip(),
                style=writing.prompt(self._styles(account), audience),
            )
            if not text:
                raise RuntimeError("The model returned nothing. Try again.")
            self._remember_proposal(account, row["id"], audience, text)
        except Exception as exc:  # every way a provider can fail lands here
            return {"ok": False, "error": f"Mimi could not write the message. {exc}".strip()}
        return {"ok": True, "text": text, "subject": subject}

    @_answers
    def send_draft(self, draft_id: str, *, reviewed: dict[str, Any] | None = None) -> dict[str, Any]:
        """Send a draft through the same path the agent's `email_send` uses, so it threads,
        files its Sent copy and fails the same way. Once the server has accepted the
        message this answers success whatever happens to the Sent copy, so nothing
        invites a second send."""
        account = self._account()
        if not account:
            return _not_connected()
        with self._sending_lock:
            if draft_id in self._sending:
                return {"ok": False, "error": "This message is already being sent."}
            self._sending.add(draft_id)
        # The draft stays marked as on its way until it has been deleted, so a second
        # request arriving just as the first ends cannot find it and send it again.
        try:
            row = self._store.draft(account, draft_id)
            if row is None:
                return {"ok": False, "error": _NO_DRAFT}
            if row["question"]:
                return {"ok": False, "error": "Answer or dismiss the private question before sending."}
            if row["thread_key"] and reply_writer.unfinished(row["body"]):
                return {"ok": False, "error": "Complete the missing details in the reply before sending."}
            # A different editor may have saved after the preview was opened.
            # Compare the same snapshot we compose from, using update_draft's header rules.
            attachment = self._store.drive_attachment(row)
            files = (reviewed or {}).get("files") or []
            if (reviewed or {}).get("drive_file") != attachment or files != self._store.files(account, draft_id):
                return {"ok": False, "error": "The attachment changed. Open the draft and review it again."}
            if reviewed is not None:
                for name, column in _DRAFT_NAMES.items():
                    value = reviewed.get(name)
                    if not isinstance(value, str) or row[column] != (value if name == "body" else _one_line(value)):
                        return {"ok": False, "error": "The saved draft changed. Reopen it in Drafts and review it again."}
            profile, servers, err = load_profile(self._secrets, self._account_id)
            if err:
                return {
                    "ok": False,
                    "error": "Mail does not know this mailbox's servers. Add them under Connectors, Email.",
                }
            to, cc, problem = check_recipients(row["recipients"], row["cc"])
            if problem:
                return {"ok": False, "error": problem}
            try:
                msg = compose_message(
                    profile,
                    servers,
                    to=to,
                    cc=cc,
                    subject=row["subject"],
                    body=_with_original(row),
                    reply_headers={
                        "message_id": row["orig_message_id"],
                        "references": row["orig_references"],
                        "subject": row["orig_subject"],
                    }
                    if row["thread_key"]
                    else None,
                    imap_factory=self._imap_factory,
                )
                if isinstance(msg, dict):
                    raise ValueError(msg.get("error"))
                for item in self._store.files(account, draft_id, data=True):
                    main, kind = item["mime"].split("/", 1)
                    msg.add_attachment(item["data"], maintype=main, subtype=kind, filename=item["name"])
                if attachment:
                    sources.attach_reviewed(self._secrets, msg, attachment)
                msg["Date"] = formatdate(localtime=True)
            except Exception as exc:
                # Nothing has left the computer yet.
                return {"ok": False, "error": f"This message could not be put together: {exc}"}
            self._store.mark_sending(draft_id, time.time())
            try:
                result = send_message(
                    profile, servers, msg, imap_factory=self._imap_factory, smtp_factory=self._smtp_factory
                )
            except Exception as exc:
                result = {"error": f"send failed: {exc}"}
            finally:
                self._store.mark_sending(draft_id, 0)
            if "error" in result:
                return {"ok": False, "error": _plain_send_error(str(result["error"]))}
            self._store.delete_draft(account, draft_id)
            try:
                self._learn_from_edits(account, row)
            except Exception:
                # The server has already accepted the message. An optional style
                # update must never invite another send.
                pass
            if row["thread_key"]:
                # The reply has answered them.
                self._store.put_comments(account, row["thread_key"], [], "")
        finally:
            with self._sending_lock:
                self._sending.discard(draft_id)
        self._sync.request()
        unfiled = str(result.get("sent_copy") or "").startswith("delivered, but")
        return {"ok": True, "note": "Sent, but no copy could be saved in your Sent folder." if unfiled else ""}
