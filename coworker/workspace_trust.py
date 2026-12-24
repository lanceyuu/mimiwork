"""User-owned trust decisions for repository-provided command allowances.

A repository may declare command prefixes in `.coworker/config.toml`, but those grants
take effect only after the user trusts that exact canonical workspace root. The same goes
for the programs in `.coworker/mcp.json`. Trust covers both files as the user saw them:
when either changes, the folder is untrusted until the user agrees again.
"""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
from typing import Optional

from .secrets import state_dir


# What a project may ask for: command allowances and programs to start.
CONFIG_FILES = ("config.toml", "mcp.json")


def config_fingerprint(workspace: str | Path) -> str:
    """One hash over both project config files, as they are on disk now."""
    digest = hashlib.sha256()
    for name in CONFIG_FILES:
        try:
            content = (Path(workspace).expanduser() / ".coworker" / name).read_bytes()
        except OSError:
            content = b""
        digest.update(hashlib.sha256(content).digest())
    return digest.hexdigest()


class WorkspaceTrustStore:
    def __init__(self, path: Optional[str | Path] = None) -> None:
        self.path = (
            Path(path) if path is not None else state_dir() / "workspace_trust.json"
        )

    @staticmethod
    def canonical(path: str | Path) -> str:
        return str(Path(path).expanduser().resolve())

    def _load(self) -> dict[str, str]:
        """Trusted path -> fingerprint of the config the user agreed to. A list is the
        format before fingerprints: those folders stay listed and ask once more."""
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return {}
        values = data.get("trusted_workspaces") if isinstance(data, dict) else None
        if isinstance(values, list):
            return {v: "" for v in values if isinstance(v, str) and v}
        if not isinstance(values, dict):
            return {}
        return {k: v for k, v in values.items() if k and isinstance(v, str)}

    def is_trusted(self, workspace: str | Path) -> bool:
        canonical = self.canonical(workspace)
        agreed = self._load().get(canonical)
        return bool(agreed) and agreed == config_fingerprint(canonical)

    def list(self) -> list[str]:
        return sorted(self._load())

    def set_trusted(
        self, workspace: str | Path, trusted: bool, *, fingerprint: Optional[str] = None
    ) -> str:
        """`fingerprint` is the config the user was shown; omitted, the one on disk."""
        canonical = self.canonical(workspace)
        values = self._load()
        if trusted:
            values[canonical] = fingerprint or config_fingerprint(canonical)
        else:
            values.pop(canonical, None)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_name(f".{self.path.name}.{os.getpid()}.tmp")
        tmp.write_text(
            json.dumps({"trusted_workspaces": dict(sorted(values.items()))}, indent=2) + "\n",
            encoding="utf-8",
        )
        os.chmod(tmp, 0o600)
        tmp.replace(self.path)
        return canonical
