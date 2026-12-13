"""Slack's desktop PKCE flow grants user scopes only. Socket Mode stays separate."""

from __future__ import annotations

import threading
import time
from urllib.parse import urlencode

import httpx

from ..secrets import SecretStore
from .browser_oauth import SignInError, setting

_SCOPES = ("channels:read", "groups:read", "chat:write", "files:write")
_PROFILE = "slack:default"
_RECONNECT = "Please reconnect Slack in Connectors."
_REFRESH_LOCK = threading.Lock()


def client_config(store: SecretStore) -> dict[str, str] | None:
    client_id = setting(store, "MIMIWORK_SLACK_CLIENT_ID")
    return {"client_id": client_id} if client_id else None


def _history_opt_in(config: dict) -> bool:
    # Slack can retain scopes from earlier installations, even after an unchecked reconnect.
    return config.get("history") in (True, "1")


def authorize_url(config: dict, redirect_uri: str, state: str, challenge: str) -> str:
    scopes = (*_SCOPES, "channels:history", "groups:history") if _history_opt_in(config) else _SCOPES
    return "https://slack.com/oauth/v2/authorize?" + urlencode(
        {
            "client_id": config["client_id"],
            "scope": "",
            "user_scope": ",".join(scopes),
            "redirect_uri": redirect_uri,
            "state": state,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        }
    )


def _post(method: str, **kwargs) -> dict:
    try:
        response = httpx.post(f"https://slack.com/api/{method}", timeout=15, **kwargs)
        data = response.json()
    except (httpx.HTTPError, ValueError):
        raise SignInError("Could not reach Slack. Please try again.") from None
    # Slack can report an unsuccessful exchange with HTTP 200. Keep provider
    # messages and transport details out of the browser and the model context.
    if not response.is_success or not isinstance(data, dict) or data.get("ok") is not True:
        raise SignInError(_RECONNECT)
    return data


def _credentials(data: dict, *, refreshing: bool = False) -> dict:
    # Initial user grants are nested. A rotation may return credentials at
    # the top level, where a bot token would normally appear.
    user = data.get("authed_user")
    if refreshing and data.get("access_token"):
        user = data
    if not isinstance(user, dict) or user.get("token_type", "user") != "user":
        raise SignInError(_RECONNECT)
    token = user.get("access_token")
    if (
        not isinstance(token, str)
        or not token.strip()
        or "${" in token
        or token.startswith(("xoxb-", "xoxe.xoxb-"))
    ):
        raise SignInError(_RECONNECT)
    if not refreshing or "scope" in user:
        if not set(_SCOPES).issubset(str(user.get("scope", "")).split(",")):
            raise SignInError(
                "Slack needs permission to find channels and send messages and files."
            )
    creds = {"access_token": token}
    if refreshing or "expires_in" in user or "refresh_token" in user:
        refresh, lifetime = user.get("refresh_token"), user.get("expires_in")
        if (
            not isinstance(refresh, str)
            or not refresh.strip()
            or "${" in refresh
            or type(lifetime) is not int
            or lifetime <= 0
        ):
            raise SignInError(_RECONNECT)
        creds.update(refresh_token=refresh, expires=time.time() + lifetime)
    return creds


def exchange(config: dict, redirect_uri: str, code: str, verifier: str) -> dict:
    data = _post(
        "oauth.v2.access",
        data={
            "client_id": config["client_id"],
            "redirect_uri": redirect_uri,
            "code": code,
            "code_verifier": verifier,
        },
    )
    creds = _credentials(data)
    identity = _post("auth.test", headers={"Authorization": f"Bearer {creds['access_token']}"})
    team_id, user_id = identity.get("team_id"), identity.get("user_id")
    if (
        not isinstance(team_id, str)
        or not team_id.isalnum()
        or not isinstance(user_id, str)
        or not user_id.isalnum()
        or identity.get("bot_id")
    ):
        raise SignInError(_RECONNECT)
    # Workspace names are user-controlled. SecretStore interprets dollar-brace
    # references in stored strings as environment variables at read time.
    label = f"{identity.get('team') or team_id}, {identity.get('user') or user_id}"
    return {
        "type": "oauth",
        "mode": "browser",
        "enabled": True,
        "account": label.replace("${", "$ {"),
        "team_id": team_id,
        "slack_user_id": user_id,
        "client_id": config["client_id"],
        "allow_history": _history_opt_in(config),
        **creds,
    }


def user_profile(store: SecretStore, *, require_history: bool = False) -> dict:
    # Each refresh token can be spent once. Concurrent sends must observe the
    # replacement, and an in-flight refresh must never undo a disconnect.
    with _REFRESH_LOCK:
        profile = store.get(_PROFILE) or {}
        if (
            profile.get("mode") != "browser"
            or not profile.get("enabled")
            or not profile.get("team_id")
            or not profile.get("access_token")
        ):
            raise SignInError(_RECONNECT)
        # Older profiles have no recorded choice. Reconnect before reading messages.
        if require_history and profile.get("allow_history") is not True:
            raise SignInError("Reconnect Slack with channel history enabled to read messages.")
        expires = profile.get("expires")
        if expires is None or (isinstance(expires, (int, float)) and expires > time.time() + 60):
            return profile
        if not profile.get("refresh_token") or not profile.get("client_id"):
            raise SignInError(_RECONNECT)
        data = _post(
            "oauth.v2.access",
            data={
                "client_id": profile["client_id"],
                "grant_type": "refresh_token",
                "refresh_token": profile["refresh_token"],
            },
        )
        updated = {**profile, **_credentials(data, refreshing=True)}
        if not store.replace_if_unchanged(_PROFILE, profile, updated):
            raise SignInError("The Slack connection changed. Please try again.")
        return updated
