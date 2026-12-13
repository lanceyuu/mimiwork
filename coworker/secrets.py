"""Secret store — one canonical, file-backed store for connector/MCP credentials.

Design (from OpenClaw): secrets **never enter the model's context, prompts, or traces**.
The store holds profiles keyed by `connector[:account]`; values may be literals OR
`${ENV_VAR}` references resolved at read time from the process env / `~/.config/coworker/.env`.

The user-only JSON file stores Gmail and Drive grants as encrypted envelopes.
Only the selected profile is opened or upgraded. Other credentials stay untouched.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any, Optional

from . import google_grants

_REF = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}")
_IS_WINDOWS = sys.platform == "win32"


def state_dir() -> Path:
    """Where coworker keeps its state — the one cross-platform source of truth.

    Resolution order:
    1. `$COWORKER_STATE_DIR` — explicit override on any OS (used by tests/sidecars).
    2. Windows: `%APPDATA%\\coworker` (e.g. `C:\\Users\\You\\AppData\\Roaming\\coworker`),
       the native per-user app-data location.
    3. macOS / Linux: `~/.config/coworker` (XDG-style, unchanged from prior behavior) —
       unless it can't be used (e.g. a sudo install left `~/.config` owned by root, so the
       sidecar died before writing a log; field report 2026-10-21). Then the native per-user
       dir: macOS `~/Library/Application Support/coworker`, Linux `$XDG_STATE_HOME/coworker`
       or `~/.local/state/coworker`. Once the fallback holds data it stays chosen.

    The desktop shell (`surfaces/gui/src-tauri/src/lib.rs` `state_dir`) applies the same rule
    and passes its pick to the sidecar as `COWORKER_STATE_DIR`, so both always agree.
    """
    base = os.environ.get("COWORKER_STATE_DIR")
    if base:
        return Path(base).expanduser()
    if sys.platform == "win32":
        appdata = os.environ.get("APPDATA")
        if appdata:
            return Path(appdata) / "coworker"
    home = Path.home()
    default = home / ".config" / "coworker"
    if sys.platform == "darwin":
        fallback = home / "Library" / "Application Support" / "coworker"
    else:
        fallback = Path(os.environ.get("XDG_STATE_HOME") or home / ".local" / "state") / "coworker"
    for d in (default, fallback):  # an existing usable dir wins (never strand data)
        if d.is_dir() and os.access(d, os.W_OK | os.X_OK):
            return d
    for d in (default, fallback):
        try:
            d.mkdir(parents=True, exist_ok=True)
        except OSError:
            continue
        if os.access(d, os.W_OK | os.X_OK):
            return d
    raise PermissionError(
        f"MimiWork can't create its settings folder {default} (nor {fallback}). "
        f"{default.parent} is probably owned by another user — fix it in Terminal with: "
        f"sudo chown -R $(whoami) {default.parent}"
    )


def _load_dotenv(path: Path) -> dict[str, str]:
    env: dict[str, str] = {}
    if not path.is_file():
        return env
    # Windows Notepad saves "ANSI" (cp1252) or UTF-16 with a BOM; a strict utf-8 read
    # raised UnicodeDecodeError out of every secrets.get(), and /v1/settings 500'd —
    # the Models page sat on "Loading…" for good (Windows field report 2026-09-07).
    try:
        raw = path.read_bytes()
    except OSError:
        return env
    if raw[:2] in (b"\xff\xfe", b"\xfe\xff"):
        text = raw.decode("utf-16")  # Notepad's "Unicode" — BOM-marked, never guessed
    else:
        try:
            text = raw.decode("utf-8-sig")
        except UnicodeDecodeError:
            text = raw.decode("cp1252", errors="replace")
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        env[key.strip()] = value.strip().strip('"').strip("'")
    return env


def _restrict_to_user(path: Path, *, is_dir: bool) -> None:
    """Restrict a path so only the current user can access it.

    POSIX expresses this with mode bits (0700 dir / 0600 file). Windows has no such bits —
    `os.chmod` there only toggles the read-only flag, so a 0600 chmod is a silent no-op and
    the file inherits broad ACLs (SYSTEM, Administrators, …). Use an ACL instead: strip
    inherited entries and grant the current user alone. Best-effort on Windows so a transient
    icacls failure never blocks saving a key."""
    if _IS_WINDOWS:
        user = os.environ.get("USERNAME")
        if not user:
            return
        domain = os.environ.get("USERDOMAIN")
        account = f"{domain}\\{user}" if domain else user
        # A directory grant MUST be inheritable — (OI) object-inherit for files, (CI)
        # container-inherit for subdirs — so everything created inside (the SQLite stores,
        # conversations, …) inherits the user's access. Without these flags, /inheritance:r
        # leaves the directory with a non-inheritable ACE and any child file ends up with an
        # empty DACL → sqlite3 "unable to open database file", crashing the server on launch.
        grant = f"{account}:(OI)(CI)F" if is_dir else f"{account}:F"
        try:
            subprocess.run(
                ["icacls", str(path), "/inheritance:r", "/grant:r", grant],
                capture_output=True,
                check=False,
            )
        except OSError:
            pass
        return
    os.chmod(path, 0o700 if is_dir else 0o600)


def write_private_text(path: str | Path, content: str) -> Path:
    """Atomically write a user-only text file using the SecretStore's OS protections."""
    target = Path(path).expanduser()
    target.parent.mkdir(parents=True, exist_ok=True)
    try:
        _restrict_to_user(target.parent, is_dir=True)
    except OSError:
        pass
    tmp = target.with_name(target.name + ".tmp")
    tmp.write_text(content, encoding="utf-8")
    _restrict_to_user(tmp, is_dir=False)
    os.replace(tmp, target)
    return target


class SecretStore:
    """File-backed secret store. Reads resolve `${VAR}` refs; status never leaks values."""

    # Separate callers construct their own stores for the same file. Lazy
    # upgrades must not race a refresh or disconnect in another instance.
    _lock = threading.Lock()

    def __init__(self, path: Optional[str | Path] = None) -> None:
        self.path = Path(path).expanduser() if path else state_dir() / "secrets.json"
        self._dotenv_path = self.path.parent / ".env"

    # -- reads ------------------------------------------------------------------
    def get(self, profile: str) -> Optional[dict[str, Any]]:
        """Return a profile with `${VAR}` refs resolved, or None if absent."""
        data = self._read().get(profile)
        if data is None:
            return None
        try:
            if google_grants.legacy(profile, data):
                with self._lock:
                    store = self._read()
                    data = store.get(profile)
                    if data is None:
                        return None
                    if google_grants.legacy(profile, data):
                        store[profile] = google_grants.seal(profile, data)
                        self._write(store)
            data = google_grants.unseal(profile, data)
        except (google_grants.VaultUnavailable, OSError):
            # Never fall back to plaintext if a vault or migration write fails.
            data = google_grants.locked_view(data)
        return self.resolve(data)

    def resolve(self, value: Any) -> Any:
        """Resolve `${VAR}` refs in a value (recursively) from env + the local `.env`."""
        env = _load_dotenv(self._dotenv_path)

        def _walk(v: Any) -> Any:
            if isinstance(v, str):
                return _REF.sub(
                    lambda m: os.environ.get(m.group(1))
                    or env.get(m.group(1))
                    or m.group(0),
                    v,
                )
            if isinstance(v, dict):
                return {k: _walk(x) for k, x in v.items()}
            if isinstance(v, list):
                return [_walk(x) for x in v]
            return v

        return _walk(value)

    def status(self) -> list[dict[str, Any]]:
        """Profile metadata only — **never** the secret values themselves."""
        out: list[dict[str, Any]] = []
        for profile, data in self._read().items():
            data = data if isinstance(data, dict) else {}
            expires = data.get("expires")
            expired = isinstance(expires, (int, float)) and expires < time.time()
            out.append(
                {
                    "profile": profile,
                    "type": data.get("type"),
                    "account": data.get("account_id"),
                    "expired": bool(expired),
                }
            )
        return out

    # -- writes -----------------------------------------------------------------
    def put(self, profile: str, data: dict[str, Any]) -> None:
        with self._lock:
            store = self._read()
            # A missing or changed key must not turn a reconnect into an
            # implicit deletion of a grant the user may yet recover.
            google_grants.unseal(profile, store.get(profile, {}))
            store[profile] = google_grants.seal(profile, data)
            self._write(store)

    def put_google_account(
        self, connector: str, account_id: str, data: dict[str, Any]
    ) -> None:
        """Save a grant and update its pointer together, retaining Gmail filters."""
        if connector not in {"gmail", "google_drive"} or not account_id:
            raise ValueError("Invalid Google account")
        key = f"{connector}:account:{account_id}"
        default = f"{connector}:default"
        with self._lock:
            store = self._read()
            pointer = store.get(default, {})
            # If migration could not open the legacy default, leave both
            # profiles intact even if the vault becomes available mid-flow.
            if google_grants.has_grant(pointer):
                raise google_grants.VaultUnavailable()
            google_grants.unseal(key, store.get(key, {}))
            store[key] = google_grants.seal(key, data)
            pointer.setdefault("default_account", account_id)
            pointer.setdefault("enabled", True)
            if connector == "gmail":
                pointer["type"] = "oauth"
            else:
                pointer.setdefault("type", data.get("type") or "token")
            store[default] = pointer
            self._write(store)

    def migrate_account(
        self, default_key: str, expected: dict[str, Any], account_key: str, account_id: str,
        pointer: dict[str, Any],
    ) -> None:
        """Move a legacy account without expanding environment references on disk.

        Both halves of the change must land together. A concurrent disconnect or
        reconnect supersedes the older profile.
        """
        with self._lock:
            store = self._read()
            if default_key not in store:
                return
            try:
                account = dict(google_grants.unseal(default_key, store[default_key]))
                if self.resolve(account) != expected:
                    return
                account.pop("default_account", None)
                if default_key == "gmail:default":
                    account.pop("filters", None)
                account.setdefault("account", account_id)
                google_grants.unseal(account_key, store.get(account_key, {}))
                store[account_key] = google_grants.seal(account_key, account)
                store[default_key] = google_grants.seal(default_key, pointer)
            except google_grants.VaultUnavailable:
                return
            self._write(store)

    def replace_if_unchanged(
        self, profile: str, expected: dict[str, Any], data: dict[str, Any]
    ) -> bool:
        """A slow token refresh must never undo a disconnect or a newer sign-in."""
        with self._lock:
            store = self._read()
            if profile not in store:
                return False
            try:
                current = google_grants.unseal(profile, store[profile])
                if self.resolve(current) != expected:
                    return False
                store[profile] = google_grants.seal(profile, data)
            except google_grants.VaultUnavailable:
                return False
            self._write(store)
            return True

    def delete(self, profile: str) -> bool:
        with self._lock:
            store = self._read()
            if profile not in store:
                return False
            del store[profile]
            self._write(store)
            return True

    # -- internals --------------------------------------------------------------
    def _read(self) -> dict[str, Any]:
        if not self.path.is_file():
            return {}
        try:
            return json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return {}

    def _write(self, store: dict[str, Any]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        try:
            _restrict_to_user(self.path.parent, is_dir=True)
        except OSError:
            pass
        tmp = self.path.with_name(self.path.name + ".tmp")
        tmp.write_text(json.dumps(store, indent=2), encoding="utf-8")
        _restrict_to_user(tmp, is_dir=False)
        os.replace(tmp, self.path)
