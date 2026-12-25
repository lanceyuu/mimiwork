"""Reversible snapshots for files changed by Mimi's managed write tools and by scripts.

The snapshot happens immediately before the tool crosses its write boundary.  If the
copy cannot be made, the tool is stopped: an Undo button that only works sometimes is
worse than no Undo button at all.

A script does not say which files it touches. So on a Mac every file in the folders it may
change is copied before it runs, which takes no space (APFS), and compared afterwards. A
script that runs without a question needs those copies; one the person allowed runs anyway.
"""

from __future__ import annotations

import ctypes
import errno
import filecmp
import hashlib
import json
import logging
import os
import re
import shutil
import stat
import sys
import tempfile
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from copy import copy as shallow_copy
from pathlib import Path
from typing import Any, Callable

from .roots import normalize_roots
from .tools.files import send_to_trash
from .tools.office.paths import display_path, resolve_write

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
    "export_references": ("output",),
}
SCRIPT_TOOLS = ("run_shell", "run_python", "run_r")
# Copying takes about a second for this many files.
_MAX_FILES = 5_000
# New files of one script to remember. With more, Undo leaves them all where they are.
_MAX_NEW = 1_000
# All copies of all chats together, in bytes. The oldest make room.
_MAX_KEPT = 5_000_000_000
# What programs can make again, git's own history, and MimiWork's working files.
_LEFT_OUT = {".git", "node_modules", "__pycache__", ".venv", "venv", ".coworker"}
_NOT_WORK = re.compile(r"\.DS_Store|~\$.*|analysis_steps(-\d+)?\.py")
_ONLINE_ONLY = 0x40000000  # <sys/stat.h>: SF_DATALESS, a synced file that is not on this disk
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


def _copy(source: str, copy: Path) -> bool:
    """A copy that shares the original's space on the disk. False when there is nothing to
    copy: the file went away, or is closed to this program and so to its scripts."""
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.clonefile(os.fsencode(source), os.fsencode(copy), 1) == 0:  # 1: never follow a link
        return True
    code = ctypes.get_errno()
    if code in (errno.ENOENT, errno.EACCES, errno.EPERM):
        return False
    raise ValueError(f"no safety copy can be made of {Path(source).name} ({os.strerror(code)})")


def _born(path: str) -> float:
    """When this file was made. A move keeps that, and unpacking an old file sets it back."""
    try:
        return os.lstat(path).st_birthtime
    except OSError:
        return 0.0


def open_in_office(target: Path) -> bool:
    """Office keeps a "~$…" lock file beside an open document and saves over the file when
    it closes, which would undo changes written meanwhile. Long names lose their first
    characters in the lock's name (none, one or two), so those three forms are matched."""
    try:
        for sibling in target.parent.iterdir():
            name = sibling.name
            if name.startswith("~$") and name[2:] in {target.name, target.name[1:], target.name[2:]}:
                return True
    except OSError:
        return False
    return False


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


def _as_roots(roots: Any) -> list[Any]:
    """The chat's folders as a list. A single folder is one Mimi may change."""
    if isinstance(roots, (str, Path)):
        return [{"path": roots, "writable": True}]
    return list(roots or [])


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
        self._disk = self.base.stat().st_dev
        # The scripts that are running: write ID → turn, start, what each file was before with
        # its copy, and the files the person changed since Mimi last did.
        self._scripts: dict[str, tuple[str, float, dict[str, tuple[_Stamp, Path | None]], set[str]]] = {}
        for left in self.base.glob("*/before-*"):  # MimiWork was closed while a script ran
            shutil.rmtree(left, ignore_errors=True)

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

    def for_helper(self) -> "RecoverySession":
        """The same Undo, for an agent that works within this turn: its turns are not new ones."""
        helper = shallow_copy(self)
        helper.begin_turn = lambda: None  # type: ignore[method-assign]
        return helper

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
        if tool in SCRIPT_TOOLS:
            if sys.platform != "darwin" or args.get("run_in_background"):
                return None
            return self._capture_script()
        raw_targets = self._raw_targets(tool, args)
        if not raw_targets:
            return None
        with self._lock:
            if not self._turn_id:
                self.begin_turn()
            rows = self._load()
            txn = self._transaction(rows, self._turn_id)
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

    @staticmethod
    def _transaction(rows: list[dict[str, Any]], turn_id: str) -> dict[str, Any]:
        txn = next((row for row in rows if row.get("id") == turn_id), None)
        if txn is None:
            txn = {"id": turn_id, "created_at": time.time(), "restored_at": None, "entries": []}
            rows.append(txn)
        return txn

    # -- scripts ----------------------------------------------------------------------

    def _files(self, limit: int | None = None) -> dict[str, _Stamp]:
        """Every file a script could change here, and what tells one version from the next.
        With a limit, ValueError says why they cannot be copied."""
        found: dict[str, _Stamp] = {}
        waiting = [str(root.path) for root in normalize_roots(_as_roots(self._roots())) if root.writable]
        if any(self.base.resolve().is_relative_to(folder) for folder in waiting):
            raise ValueError("The folder also holds MimiWork's own files, so no safety copy can be made.")
        while waiting:
            try:
                entries = list(os.scandir(waiting.pop()))
            except OSError:
                continue  # gone, or closed to this program and so to its scripts
            for entry in entries:
                if entry.is_dir(follow_symlinks=False):
                    if entry.name not in _LEFT_OUT:
                        waiting.append(entry.path)
                    continue
                if not entry.is_file(follow_symlinks=False) or _NOT_WORK.fullmatch(entry.name):
                    continue
                try:
                    info = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                if info.st_flags & stat.UF_IMMUTABLE:
                    continue  # locked in Finder: a script cannot change it, nor could we remove a copy
                found[entry.path] = (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
                if limit is None:
                    continue
                if len(found) > limit:
                    raise ValueError(f"The folder holds more than {limit:,} files, too many for a safety copy.")
                if info.st_flags & _ONLINE_ONLY:
                    raise ValueError("Some files here are only online, so no safety copy can be made.")
                if info.st_dev != self._disk:
                    raise ValueError("The folder is on another disk, where no safety copy can be made.")
        return found

    def why_no_copy(self) -> str:
        """Why a script's changes could not be undone here, for the person; "" when they can."""
        if sys.platform != "darwin":
            return "No safety copy can be made on this computer."
        try:
            self._files(_MAX_FILES)
        except ValueError as exc:
            return str(exc)
        return ""

    def _capture_script(self) -> str:
        with self._lock:
            files = self._files(_MAX_FILES)
            if not self._turn_id:
                self.begin_turn()
            write_id = uuid.uuid4().hex
            folder = self.base / self._turn_id / f"before-{write_id}"
            folder.mkdir(parents=True)
            copies = [folder / str(n) for n in range(len(files))]
            try:
                with ThreadPoolExecutor(4) as pool:
                    copied = list(pool.map(_copy, files, copies, chunksize=64))
            except ValueError:
                shutil.rmtree(folder, ignore_errors=True)
                raise
            # One without a copy stays in the list: missing there, it would pass for a file
            # the script made, and Undo would delete it.
            before = {
                path: (stamp, copy if ok else None)
                for (path, stamp), copy, ok in zip(files.items(), copies, copied)
            }
            theirs = set() if self._scripts else self._changed_since(self._turn_id)
            self._scripts[write_id] = (self._turn_id, time.time(), before, theirs)
            return write_id

    def _changed_since(self, turn_id: str) -> set[str]:
        """The files of this turn that someone else changed after Mimi did."""
        found = set()
        for row in self._load():
            for entry in row["entries"] if row.get("id") == turn_id else []:
                try:
                    if "after_sha256" in entry and _version(Path(entry["path"]))[0] != entry["after_sha256"]:
                        found.add(entry["path"])
                except (OSError, ValueError):
                    continue
        return found

    def _finish_script(self, write_id: str) -> None:
        turn_id, started, before, theirs = self._scripts.pop(write_id)
        try:
            after = self._files()
            changed = [
                path for path, (stamp, copy) in before.items()
                if copy and after.get(path) != stamp
                and not (path in after and filecmp.cmp(copy, path, shallow=False))
            ]
            copied = {stamp[:2] for stamp, copy in before.values() if copy and stamp}
            # Made by the script, or a file of this folder under another name. Any other was
            # there before: moved in from Downloads, say, and Undo would delete the only one.
            new = [
                path for path, stamp in after.items()
                if path not in before and (_born(path) >= started or (stamp and stamp[:2] in copied))
            ]
            if len(new) > _MAX_NEW:
                new = []
            rows = self._load()
            txn = self._transaction(rows, turn_id)
            entries = {entry["path"]: entry for entry in txn["entries"]}
            for path in [*changed, *new]:
                if open_in_office(Path(path)):
                    continue  # what changed is what the person saved
                entry = entries.get(path)
                if entry is None or path in theirs:
                    if entry is None:
                        entry = {"path": path, "name": Path(path).name, "tool": "script"}
                        txn["entries"].append(entry)
                    entry.pop("blob", None)
                    entry.update(existed=path in before, size=0)
                    if path in before:
                        stamp, copy = before[path]
                        entry.update(blob=f"{uuid.uuid4().hex}.bak", size=stamp[2] if stamp else 0)
                        os.replace(copy, self.base / turn_id / entry["blob"])
                entry.pop("after_sha256", None)
                entry["script"] = True
                try:
                    entry["after_sha256"], _ = _version(Path(path))
                except (OSError, ValueError):
                    continue  # Undo stops there and says so
                if not entry["existed"] and entry["after_sha256"] is None:
                    txn["entries"].remove(entry)  # made and removed again
            if txn["entries"]:
                self._save(rows)
                self._make_room()
        finally:
            shutil.rmtree(self.base / turn_id / f"before-{write_id}", ignore_errors=True)
            try:
                (self.base / turn_id).rmdir()  # when nothing was kept
            except OSError:
                pass

    def _make_room(self) -> None:
        """Keep the copies of all chats under a limit. Undo then says that one is missing."""
        turns = []
        for turn in self.base.parent.glob("*/*/"):
            try:
                turns.append((turn.stat().st_mtime, turn, sum(f.stat().st_size for f in turn.glob("*.bak"))))
            except OSError:
                continue
        total = sum(size for _, _, size in turns)
        for _, turn, size in sorted(turns):
            if total <= _MAX_KEPT:
                return
            if size and turn.name != self._turn_id:
                shutil.rmtree(turn, ignore_errors=True)
                total -= size

    def finish(self, write_id: str | None) -> None:
        """Seal only this call's targets, even if a stopped worker finishes late."""
        if not write_id:
            return
        with self._lock:
            if write_id in self._scripts:
                try:
                    self._finish_script(write_id)
                except (OSError, ValueError, RuntimeError) as exc:
                    logger.warning("Unable to record what a script changed for Undo: %s", exc)
                return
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
            # Someone may have saved a file of theirs while a script ran, and it looks like
            # the script's work. So nothing a script left is destroyed.
            taken = self.base / transaction_id / time.strftime("MimiWork Undo %Y-%m-%d %H.%M.%S")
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
                        if entry.get("script") and stamp is not None:
                            away = taken / display_path(target, self._roots()).lstrip("/")
                            away.parent.mkdir(parents=True, exist_ok=True)
                            shutil.move(str(target), str(away))
                            if staged is None:
                                removed.append(str(target))
                            stamp = None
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
            finally:
                if taken.exists():
                    try:
                        send_to_trash(taken)
                    except (OSError, RuntimeError) as exc:
                        logger.warning("Kept in %s, because the Trash is closed: %s", taken, exc)
            txn["restored_at"] = time.time()
            self._save(rows)
            return {"ok": True, "restored": restored, "removed": removed}
