"""Google installed app sign-in. Drive and Gmail share a client, never a grant."""

from __future__ import annotations

import re
import threading
import time
from typing import Any, Callable
from urllib.parse import urlencode

import httpx

from ..secrets import SecretStore
from . import accounts
from .browser_oauth import SignInError, setting
from .descriptors import ValidationResult


class _Reauthorize(SignInError):
    """Retrying the same grant cannot restore access."""


def client_config(store: SecretStore) -> dict[str, str] | None:
    client_id = setting(store, "MIMIWORK_GOOGLE_CLIENT_ID")
    if not client_id:
        return None
    config = {"client_id": client_id}
    secret = setting(store, "MIMIWORK_GOOGLE_CLIENT_SECRET")
    if secret:
        config["client_secret"] = secret
    return config


class GoogleDesktopOAuth:
    def __init__(
        self, name: str, title: str, scope: str, validate: Callable[[dict], ValidationResult]
    ) -> None:
        self.name = name
        self.title = title
        self.scope = scope
        self.validate = validate
        self._refresh_lock = threading.Lock()
        self._reconnect = f"Reconnect {title} in Connectors to continue."

    def authorize_url(self, config: dict, redirect_uri: str, state: str, challenge: str) -> str:
        return "https://accounts.google.com/o/oauth2/v2/auth?" + urlencode(
            {
                "client_id": config["client_id"],
                "redirect_uri": redirect_uri,
                "state": state,
                "response_type": "code",
                "scope": self.scope,
                "code_challenge": challenge,
                "code_challenge_method": "S256",
                "access_type": "offline",
                # Explicit consent ensures a new refresh token on reconnect.
                "prompt": "select_account consent",
            }
        )

    def _tokens(self, config: dict, **grant: str) -> dict[str, Any]:
        try:
            response = httpx.post(
                "https://oauth2.googleapis.com/token", data={**config, **grant}, timeout=15
            )
            data = response.json()
        except (httpx.HTTPError, ValueError):
            raise SignInError(f"Could not reach {self.title}. Please try again.") from None
        if not response.is_success or not isinstance(data, dict):
            if isinstance(data, dict) and data.get("error") == "invalid_client":
                raise SignInError(f"{self.title} sign-in needs setup in this version of MimiWork.")
            if response.status_code in (400, 401):
                raise _Reauthorize(self._reconnect)
            raise SignInError(f"{self.title} is unavailable. Please try again.")
        # An omitted scope means the requested permissions were granted. Google's
        # granular consent can return only some scopes, in any order.
        scope = data.get("scope", self.scope)
        if not isinstance(scope, str) or set(scope.split()) != set(self.scope.split()):
            raise _Reauthorize(f"Allow the requested {self.title} permissions and try again.")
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
            raise SignInError(
                f"Google could not keep you signed in. Please reconnect {self.title}."
            )
        return {
            "access_token": access,
            "refresh_token": refresh,
            "expires": time.time() + ttl,
            "scope": self.scope,
        }

    def exchange(self, config: dict, redirect_uri: str, code: str, verifier: str) -> dict[str, Any]:
        tokens = self._tokens(
            config,
            grant_type="authorization_code",
            code=code,
            redirect_uri=redirect_uri,
            code_verifier=verifier,
        )
        result = self.validate(tokens)
        email = (result.identity or "").strip()
        if not result.ok or not re.fullmatch(r"[^@\s]+@[^@\s]+", email) or "${" in email:
            raise SignInError(f"Could not verify your {self.title} account. Please try again.")
        return {
            **tokens,
            "type": "oauth",
            "mode": "browser",
            "client_id": config["client_id"],
            "enabled": True,
            "account": email,
        }

    def access_token(
        self, store: SecretStore, account_id: str, profile: dict, *, rejected: str = ""
    ) -> str:
        """Renew only the browser account the tool resolved, even if the default changes."""

        def enabled() -> bool:
            return (store.get(accounts.default_key(self.name)) or {}).get("enabled", True)

        if not profile.get("enabled", True) or not enabled():
            raise SignInError(f"{self.title} is disabled.")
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

        if profile.get("needs_reauth"):
            raise SignInError(self._reconnect)
        if current(profile):
            return profile["access_token"]
        key = accounts.prefix(self.name) + account_id
        with self._refresh_lock:
            # Parallel reads can share the first refresh. A disconnect or a new login
            # while Google responds must win over the old grant.
            saved = store.get(key) or {}
            if (
                not enabled()
                or not saved.get("enabled")
                or saved.get("mode") != "browser"
                or saved.get("needs_reauth")
            ):
                raise SignInError(self._reconnect)
            if current(saved):
                return saved["access_token"]
            config = client_config(store)
            if not config:
                raise SignInError(f"{self.title} sign-in needs setup in this version of MimiWork.")
            try:
                if config["client_id"] != saved.get("client_id") or not saved.get("refresh_token"):
                    raise _Reauthorize(self._reconnect)
                updated = self._tokens(
                    config, grant_type="refresh_token", refresh_token=saved["refresh_token"]
                )
            except _Reauthorize:
                store.replace_if_unchanged(key, saved, {**saved, "needs_reauth": True})
                raise
            if not enabled() or not store.replace_if_unchanged(key, saved, {**saved, **updated}):
                raise SignInError(f"Your {self.title} connection changed. Please try again.")
            return updated["access_token"]
