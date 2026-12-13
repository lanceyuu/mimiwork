"""One independent Mail service per connected Email address."""

from __future__ import annotations

import hashlib
import threading
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from ..connectors import accounts
from ..secrets import SecretStore
from .service import MailService


class Mailboxes:
    """Keep the identity, connection, cache and background jobs of a mailbox together.

    An account switch in one window must never redirect another window's in-flight
    searches, autosaves or sends. Only the initial status request chooses a default.
    """

    def __init__(self, secrets: SecretStore, path: Path, **options: Any) -> None:
        self._secrets = secrets
        self._path = path
        self._options = options
        self._lock = threading.RLock()
        self._boxes: dict[str, MailService] = {}
        self._idle = threading.Condition(self._lock)
        self._active: dict[MailService, int] = {}
        self._syncing = False
        # The old single-account database contains local-only comments and drafts.
        # Move it once, before anyone can add a second account or change the default.
        first = accounts.default_account(secrets, "email")
        self._known = {key for key, _ in accounts.list_accounts(secrets, "email")}
        if first and path.is_file() and not self._cache(first).exists():
            path.rename(self._cache(first))

    def _cache(self, key: str) -> Path:
        # Keep user-supplied addresses out of file names on every platform.
        digest = hashlib.sha256(key.encode("utf-8")).hexdigest()
        return self._path.with_stem(f"{self._path.stem}-{digest}")

    def _open(self, key: str) -> MailService:
        with self._lock:
            if key not in self._boxes:
                self._known.add(key)
                self._boxes[key] = MailService(
                    self._secrets, self._cache(key), account=key, **self._options
                )
            box = self._boxes[key]
            if self._syncing:
                box.keep_synced()
            return box

    def get(self, account: str = "") -> MailService | None:
        with self._lock:
            key, _, profile = accounts.resolve(self._secrets, "email", account)
            return self._open(key) if profile else None

    @contextmanager
    def request(self, account: str):
        # Disconnect may arrive while SMTP is waiting for a receipt. Do not
        # close the database underneath the send or the UI could invite a retry.
        with self._idle:
            box = self.get(account)
            if box:
                self._active[box] = self._active.get(box, 0) + 1
        try:
            yield box
        finally:
            if box:
                with self._idle:
                    self._active[box] -= 1
                    if not self._active[box]:
                        del self._active[box]
                        self._idle.notify_all()

    def status(self, account: str = "") -> dict[str, Any]:
        with self._lock:
            keys = [key for key, _ in accounts.list_accounts(self._secrets, "email")]
            key = account.strip().lower()
            # Status alone can tell the view to remount on the current default if
            # its selected mailbox was removed in another window.
            if key not in keys:
                key = accounts.default_account(self._secrets, "email")
            if not key:
                return {
                    "ok": True, "connected": False, "address": "", "accounts": [],
                    "account_id": "", "last_sync": 0, "syncing": False, "revision": 0,
                    "last_error": "", "can_archive": False, "can_bin": False,
                    "sorting": False, "sorting_asked": False,
                }
            return {**self._open(key).status(), "accounts": keys, "account_id": key}

    def keep_synced(self) -> None:
        with self._lock:
            self._syncing = True
            for key, _ in accounts.list_accounts(self._secrets, "email"):
                self._open(key)

    def forget(self, account: str = "") -> None:
        """Called after removing credentials, including if this box was never opened."""
        with self._idle:
            targets = {account.strip().lower()} if account else self._known.copy()
            for key in targets:
                box = self._boxes.get(key)
                self._idle.wait_for(lambda: box not in self._active)
                if box is not None:
                    self._boxes.pop(key, None)
                    box.forget()
                    box.close()
                self._cache(key).unlink(missing_ok=True)
                self._known.discard(key)

    def close(self) -> None:
        with self._lock:
            self._syncing = False
            for box in self._boxes.values():
                box.close()
            self._boxes.clear()
