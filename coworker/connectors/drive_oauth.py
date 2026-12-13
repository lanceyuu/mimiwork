"""Google Drive desktop sign-in and renewal of read-only access for one account."""

from __future__ import annotations

import re
import threading
import time
from typing import Any
from urllib.parse import urlencode

import httpx

from ..secrets import SecretStore
from . import accounts
from .browser_oauth import SignInError, setting
from .descriptors import _validate_google_drive

_SCOPE = "https://www.googleapis.com/auth/drive.readonly"
_TOKEN_URL = "https://oauth2.googleapis.com/token"
_REFRESH_LOCK = threading.Lock()
_RECONNECT = "Reconnect Google Drive in Connectors to continue."


def client_config(store: SecretStore) -> dict[str, str] | None:
    client_id = setting(store, "MIMIWORK_GOOGLE_CLIENT_ID")
    if not client_id:
        return None
    config = {"client_id": client_id}
    secret = setting(store, "MIMIWORK_GOOGLE_CLIENT_SECRET")
    if secret:
        config["client_secret"] = secret
    return config


def authorize_url(config: dict, redirect_uri: str, state: str, challenge: str) -> str:
    return "https://accounts.google.com/o/oauth2/v2/auth?" + urlencode(
        {
            "client_id": config["client_id"],
            "redirect_uri": redirect_uri,
            "state": state,
            "response_type": "code",
            "scope": _SCOPE,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
            "access_type": "offline",
            # Explicit consent ensures a new refresh token on reconnect.
            "prompt": "select_account consent",
        }
    )


def _tokens(config: dict, **grant: str) -> dict[str, Any]:
    try:
        response = httpx.post(_TOKEN_URL, data={**config, **grant}, timeout=15)
        data = response.json()
    except (httpx.HTTPError, ValueError):
        raise SignInError("Could not reach Google Drive. Please try again.") from None
    if not response.is_success or not isinstance(data, dict):
        if isinstance(data, dict) and data.get("error") == "invalid_client":
            raise SignInError("Google Drive sign-in needs setup in this version of MimiWork.")
        if response.status_code in (400, 401):
            raise SignInError(_RECONNECT)
        raise SignInError("Google Drive is unavailable. Please try again.")
    # Google can omit an unchanged scope and refresh token when renewing access.
    if data.get("scope", _SCOPE) != _SCOPE:
        raise SignInError("Please allow read-only access to Google Drive and try again.")
    access = data.get("access_token")
    refresh = data.get("refresh_token") or grant.get("refresh_token")
    ttl = data.get("expires_in")
    if not (
        data.get("token_type", "Bearer") == "Bearer"
        and isinstance(access, str)
        and re.fullmatch(r"[!-~]+", access)
        and "${" not in access
        and isinstance(refresh, str)
        and re.fullmatch(r"[!-~]+", refresh)
        and "${" not in refresh
        and type(ttl) is int
        and ttl > 0
    ):
        raise SignInError("Google could not keep you signed in. Please reconnect Google Drive.")
    return {
        "access_token": access,
        "refresh_token": refresh,
        "expires": time.time() + ttl,
        "scope": _SCOPE,
    }


def exchange(config: dict, redirect_uri: str, code: str, verifier: str) -> dict[str, Any]:
    tokens = _tokens(
        config,
        grant_type="authorization_code",
        code=code,
        redirect_uri=redirect_uri,
        code_verifier=verifier,
    )
    result = _validate_google_drive(tokens)
    email = (result.identity or "").strip()
    if not result.ok or not re.fullmatch(r"[^@\s]+@[^@\s]+", email) or "${" in email:
        raise SignInError("Could not verify your Google Drive account. Please try again.")
    return {
        **tokens,
        "type": "oauth",
        "mode": "browser",
        "client_id": config["client_id"],
        "enabled": True,
        "account": email,
    }


def access_token(store: SecretStore, account_id: str, profile: dict, *, rejected: str = "") -> str:
    """Renew only the browser account the tool resolved, even if the default changes."""

    def enabled() -> bool:
        return (store.get("google_drive:default") or {}).get("enabled", True)

    if not profile.get("enabled", True) or not enabled():
        raise SignInError("Google Drive is disabled.")
    if profile.get("mode") != "browser":
        return profile["access_token"]

    def current(p: dict) -> bool:
        expires = p.get("expires")
        return (
            isinstance(expires, (int, float))
            and expires > time.time() + 60
            and bool(p.get("access_token"))
            and p["access_token"] != rejected
        )

    if current(profile):
        return profile["access_token"]
    key = accounts.prefix("google_drive") + account_id
    with _REFRESH_LOCK:
        # Parallel reads can share the first refresh. A disconnect or a new login
        # while Google responds must win over the old grant.
        saved = store.get(key) or {}
        if not enabled() or not saved.get("enabled") or saved.get("mode") != "browser":
            raise SignInError(_RECONNECT)
        if current(saved):
            return saved["access_token"]
        config = client_config(store)
        if (
            not config
            or config["client_id"] != saved.get("client_id")
            or not saved.get("refresh_token")
        ):
            raise SignInError(_RECONNECT)
        updated = _tokens(config, grant_type="refresh_token", refresh_token=saved["refresh_token"])
        if not enabled() or not store.replace_if_unchanged(key, saved, {**saved, **updated}):
            raise SignInError("Your Google Drive connection changed. Please try again.")
        return updated["access_token"]
