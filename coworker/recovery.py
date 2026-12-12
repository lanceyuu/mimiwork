"""Reversible snapshots for files changed by Mimi's managed write tools.

The snapshot happens immediately before the tool crosses its write boundary.  If the
copy cannot be made, the tool is stopped: an Undo button that only works sometimes is
worse than no Undo button at all.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import shutil
import stat
import tempfile
import threading
import time
import uuid
from contextlib import ExitStack
from pathlib import Path
from typing import Any, Callable

from .tools.office.paths import resolve_write

logger = logging.getLogger(__name__)
_MAX_TRANSACTIONS = 20
_DIRECT_TARGETS: dict[str, tuple[str, ...]] = {
    "write_file": ("path",),
    "replace_in_file": ("path",),
    "delete_file": ("path",),
    "write_document": ("path",),
    "edit_document": ("path",),
    "revise_document": ("path",),
    "write_presentation": ("path",),
    "edit_presentation": ("path",),
    "write_workbook": ("path",),
    "edit_workbook": ("path",),
    "edit_image": ("output",),
    "annotate_image": ("output",),
    "combine_images": ("output",),
    "generate_image": ("output",),
    "save_slide_photo": ("output",),
}
_PATCH_LINE = re.compile(r"^\*\*\* (?:Add|Delete|Update) File:\s*(.+?)\s*$", re.MULTILINE)
_MOVE_LINE = re.compile(r"^\*\*\* Move to:\s*(.+?)\s*$", re.MULTILINE)
_DIFF_LINE = re.compile(r"^(?:---|\+\+\+)\s+([^\t\n]+)", re.MULTILINE)


_Stamp = tuple[int, ...] | None


def _stamp(path: Path) -> _Stamp:
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode):
        raise ValueError(f"Unable to check {path.name}. Check its location before trying again.")
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _check_stamp(path: Path, expected: _Stamp) -> None:
    if _stamp(path) != expected:
        raise ValueError(f"“{path.name}” changed while Mimi was checking it. Try again.")


def _version(path: Path) -> tuple[str | None, _Stamp]:
    """None is a known deletion. A missing hash field means we never saw the result."""
    stamp = _stamp(path)
    if stamp is None:
        return None, None
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    _check_stamp(path, stamp)
    return digest.hexdigest(), stamp


def _atomic_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, raw = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(value, fh, ensure_ascii=False, indent=2)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(raw, path)
    finally:
        try:
            os.unlink(raw)
        except FileNotFoundError:
            pass


class RecoverySession:
    """One engine's recovery boundary; roots are read live for added folders."""

    def __init__(
        self,
        base: Path,
        session_id: str,
        roots: Callable[[], Any],
    ) -> None:
        key = hashlib.sha256(session_id.encode("utf-8")).hexdigest()
        self.base = Path(base) / "recovery" / key
        self.session_id = session_id
        self._roots = roots
        self._lock = threading.RLock()
        self._turn_id = ""
        self.base.mkdir(parents=True, exist_ok=True)

    @property
    def _index(self) -> Path:
        return self.base / "transactions.json"

    def _load(self) -> list[dict[str, Any]]:
        try:
            value = json.loads(self._index.read_text(encoding="utf-8"))
        except (FileNotFoundError, json.JSONDecodeError, OSError):
            return []
        return value if isinstance(value, list) else []

    def _save(self, rows: list[dict[str, Any]]) -> None:
        if len(rows) > _MAX_TRANSACTIONS:
            expired = rows[:-_MAX_TRANSACTIONS]
            rows = rows[-_MAX_TRANSACTIONS:]
            for row in expired:
                shutil.rmtree(self.base / str(row.get("id") or "missing"), ignore_errors=True)
        _atomic_json(self._index, rows)

    def begin_turn(self) -> None:
        with self._lock:
            self._turn_id = uuid.uuid4().hex

    def _raw_targets(self, tool: str, args: dict[str, Any]) -> list[str]:
        out = [
            str(args[key])
            for key in _DIRECT_TARGETS.get(tool, ())
            if isinstance(args.get(key), str) and str(args[key]).strip()
        ]
        if tool == "apply_patch":
            patch = str(args.get("patch") or "")
            out.extend(_PATCH_LINE.findall(patch))
            out.extend(_MOVE_LINE.findall(patch))
        elif tool == "apply_unified_diff":
            for raw in _DIFF_LINE.findall(str(args.get("diff") or "")):
                raw = raw.strip()
                if raw == "/dev/null":
                    continue
                out.append(raw[2:] if raw.startswith(("a/", "b/")) else raw)
        return list(dict.fromkeys(out))

    def capture(self, tool: str, args: dict[str, Any]) -> str | None:
        """Return the write ID to pass to finish as soon as the tool returns."""
        raw_targets = self._raw_targets(tool, args)
        if not raw_targets:
            return None
        with self._lock:
            if not self._turn_id:
                self.begin_turn()
            rows = self._load()
            txn = next((row for row in rows if row.get("id") == self._turn_id), None)
            if txn is None:
                txn = {
                    "id": self._turn_id,
                    "created_at": time.time(),
                    "restored_at": None,
                    "entries": [],
                }
                rows.append(txn)
            captured = {entry["path"]: entry for entry in txn["entries"]}
            write_id = uuid.uuid4().hex
            txn_dir = self.base / self._turn_id
            txn_dir.mkdir(parents=True, exist_ok=True)
            for raw in raw_targets:
                target = resolve_write(raw, self._roots())
                key = str(target)
                if key in captured:
                    prior = captured[key]
                    if prior.get("pending") != write_id:
                        # A second write must not absorb someone's intervening edits
                        # into Mimi's original Undo point.
                        self._check_version(prior)
                        prior.pop("after_sha256")
                        prior["pending"] = write_id
                    continue
                if target.exists() and not target.is_file():
                    raise ValueError(f"cannot make a recovery copy of a directory: {raw}")
                entry: dict[str, Any] = {
                    "path": key,
                    "name": target.name,
                    "existed": target.is_file(),
                    "tool": tool,
                    "pending": write_id,
                }
                if target.is_file():
                    blob = f"{len(txn['entries']):04d}-{uuid.uuid4().hex}.bak"
                    shutil.copy2(target, txn_dir / blob)
                    entry["blob"] = blob
                    entry["size"] = target.stat().st_size
                else:
                    entry["size"] = 0
                txn["entries"].append(entry)
                captured[key] = entry
            self._save(rows)
            return write_id

    def finish(self, write_id: str | None) -> None:
        """Seal only this call's targets, even if a stopped worker finishes late."""
        if not write_id:
            return
        with self._lock:
            try:
                rows = self._load()
                pending = [
                    entry for row in rows for entry in row["entries"]
                    if entry.get("pending") == write_id
                ]
                for entry in pending:
                    entry["after_sha256"], _ = _version(self._target(entry))
                    del entry["pending"]
                if pending:
                    self._save(rows)
            except (OSError, ValueError, RuntimeError) as exc:
                # The tool already ran. Leave the persisted write unverified so Undo
                # fails safely and the agent has no reason to repeat the operation.
                logger.warning("Unable to record the saved file version for Undo: %s", exc)

    def _target(self, entry: dict[str, Any]) -> Path:
        target = resolve_write(entry["path"], self._roots())
        if str(target) != entry["path"]:
            raise ValueError(f"“{entry['name']}” changed location. Check the original folder.")
        return target

    def _check_version(self, entry: dict[str, Any]) -> tuple[Path, _Stamp]:
        name = entry["name"]
        if "after_sha256" not in entry:
            raise ValueError(
                f"Mimi couldn't verify the saved version of “{name}”. "
                "Undo stopped to protect your work. Check the file's version history."
            )
        target = self._target(entry)
        digest, stamp = _version(target)
        if digest != entry["after_sha256"]:
            raise ValueError(
                f"“{name}” changed since Mimi last worked on it. "
                "Keep a separate copy of your edits and restore Mimi's version before trying again."
            )
        return target, stamp

    def list(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = [row for row in self._load() if row.get("entries")]
        rows.sort(key=lambda row: float(row.get("created_at") or 0), reverse=True)
        return [
            {
                "id": row["id"],
                "created_at": row.get("created_at", 0),
                "restored_at": row.get("restored_at"),
                "files": [
                    {
                        "path": entry.get("path", ""),
                        "name": entry.get("name", ""),
                        "action": "modified" if entry.get("existed") else "created",
                    }
                    for entry in row.get("entries", [])
                    if row.get("restored_at") or not entry.get("undone")
                ],
            }
            for row in rows
        ]

    def restore(self, transaction_id: str) -> dict[str, Any]:
        with self._lock:
            rows = self._load()
            txn = next((row for row in rows if row.get("id") == transaction_id), None)
            if txn is None:
                return {"ok": False, "error": "recovery point not found"}
            if txn.get("restored_at"):
                return {"ok": False, "error": "this recovery point was already restored"}
            # A locked file can stop a multi-file Undo midway. A retry must leave
            # completed files alone, even if the user has since edited them again.
            entries = [entry for entry in txn.get("entries", []) if not entry.get("undone")]
            if not entries:
                return {"ok": False, "error": "recovery point contains no files"}

            restored: list[str] = []
            removed: list[str] = []
            try:
                # Stage every copy before changing a user file. A large copy may take
                # long enough for another editor to save any of the files in the turn.
                with ExitStack() as cleanup:
                    prepared = []
                    for entry in entries:
                        target, stamp = self._check_version(entry)
                        staged = None
                        if entry["existed"]:
                            blob = self.base / transaction_id / entry["blob"]
                            if not blob.is_file():
                                return {"ok": False, "error": f"recovery copy is missing for {target.name}"}
                            target.parent.mkdir(parents=True, exist_ok=True)
                            fd, raw = tempfile.mkstemp(prefix=".undo-", dir=target.parent)
                            os.close(fd)
                            staged = Path(raw)
                            cleanup.callback(staged.unlink, missing_ok=True)
                            shutil.copy2(blob, staged)
                        prepared.append((entry, target, staged, stamp))

                    for _, target, _, stamp in prepared:
                        _check_stamp(target, stamp)
                    for entry, target, staged, stamp in prepared:
                        _check_stamp(target, stamp)
                        if staged is not None:
                            if stamp is None:
                                # Never overwrite a newly arrived file at a deleted path.
                                os.link(staged, target)
                            else:
                                os.replace(staged, target)
                            restored.append(str(target))
                        elif stamp is not None:
                            target.unlink()
                            removed.append(str(target))
                        entry["undone"] = True
            except (OSError, RuntimeError, ValueError) as exc:
                if restored or removed:
                    changed = ", ".join(Path(path).name for path in restored + removed)
                    try:
                        self._save(rows)
                    except OSError:
                        return {"ok": False, "error": (
                            f"Undo changed {changed} but couldn't save its progress. "
                            "Check the files before trying again."
                        )}
                    return {"ok": False, "error": (
                        f"Undo changed {changed} and stopped at “{target.name}”. "
                        f"Try Undo again for the remaining files. {exc}"
                    )}
                return {"ok": False, "error": str(exc)}
            txn["restored_at"] = time.time()
            self._save(rows)
            return {"ok": True, "restored": restored, "removed": removed}
