"""Public client settings shared by the desktop OAuth providers."""

from __future__ import annotations

import json
import sys
from functools import lru_cache
from pathlib import Path

from ..secrets import SecretStore


class SignInError(Exception):
    """A fixed, user-facing message safe to display without leaking provider responses."""


@lru_cache(maxsize=1)
def _bundled_settings() -> dict[str, str]:
    if not getattr(sys, "frozen", False):
        return {}
    try:
        path = Path(__file__).with_name("desktop_oauth.json")
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def setting(store: SecretStore, name: str) -> str:
    """A developer or organization can override the packaged client locally."""
    ref = "${" + name + "}"
    value = store.resolve(ref)
    if value == ref:
        bundled = _bundled_settings()
        if name == "MIMIWORK_GOOGLE_CLIENT_SECRET":
            # A local desktop registration has its own matching credentials.
            if setting(store, "MIMIWORK_GOOGLE_CLIENT_ID") != bundled.get(
                "MIMIWORK_GOOGLE_CLIENT_ID"
            ):
                return ""
        value = bundled.get(name, "")
    return value.strip() if isinstance(value, str) else ""


def provider_for(name: str):
    if name == "slack":
        from . import slack_oauth

        return slack_oauth
    if name == "google_drive":
        from . import drive_oauth

        return drive_oauth
    if name == "gmail":
        from . import gmail_oauth

        return gmail_oauth
    return None
