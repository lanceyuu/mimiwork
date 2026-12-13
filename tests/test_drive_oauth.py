"""Google Drive browser sign-in and reads, with no live credentials or network."""

import time
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest

from coworker.connectors import accounts, drive_oauth, integration_tools
from coworker.secrets import SecretStore

_EMAIL = "owner@example.com"
_KEY = f"google_drive:account:{_EMAIL}"
_SCOPE = "https://www.googleapis.com/auth/drive.readonly"
_REDIRECT = "http://127.0.0.1:51822/"
_CONFIG = {"client_id": "desktop-id", "client_secret": "desktop-secret"}


def test_drive_sign_in_only_requests_read_access_and_keeps_secrets_out_of_the_url(monkeypatch):
    monkeypatch.setenv("MIMIWORK_GOOGLE_CLIENT_ID", "desktop-id")
    monkeypatch.setenv("MIMIWORK_GOOGLE_CLIENT_SECRET", "desktop-secret")
    config = drive_oauth.client_config(SecretStore())
    assert config == _CONFIG
    url = urlsplit(drive_oauth.authorize_url(config, _REDIRECT, "state", "challenge"))
    assert (url.scheme, url.netloc, url.path) == (
        "https",
        "accounts.google.com",
        "/o/oauth2/v2/auth",
    )
    params = parse_qs(url.query)
    assert params["scope"] == [_SCOPE]
    assert params["client_id"] == ["desktop-id"]
    assert params["redirect_uri"] == [_REDIRECT]
    assert params["state"] == ["state"]
    assert params["code_challenge"] == ["challenge"]
    assert params["code_challenge_method"] == ["S256"]
    assert params["access_type"] == ["offline"]
    assert "consent" in params["prompt"][0].split()
    assert "desktop-secret" not in url.query


def test_drive_sign_in_verifies_the_account_before_returning_durable_credentials(monkeypatch):
    def post(url, *, data, timeout):
        assert url == "https://oauth2.googleapis.com/token"
        assert data == {
            **_CONFIG,
            "grant_type": "authorization_code",
            "code": "code",
            "code_verifier": "verifier",
            "redirect_uri": _REDIRECT,
        }
        return httpx.Response(
            200,
            json={
                "access_token": "access",
                "refresh_token": "refresh",
                "expires_in": 3600,
                "scope": _SCOPE,
                "id_token": "unused",
            },
        )

    def whoami(method, url, *, headers, **kwargs):
        assert (method, url) == ("GET", "https://www.googleapis.com/drive/v3/about?fields=user")
        assert headers == {"Authorization": "Bearer access"}
        return httpx.Response(200, json={"user": {"emailAddress": _EMAIL}})

    monkeypatch.setattr(httpx, "post", post)
    monkeypatch.setattr(httpx, "request", whoami)
    profile = drive_oauth.exchange(_CONFIG, _REDIRECT, "code", "verifier")
    assert profile["mode"] == "browser"
    assert profile["account"] == _EMAIL
    assert profile["access_token"] == "access"
    assert profile["refresh_token"] == "refresh"
    assert profile["expires"] > time.time() + 3500
    assert "client_secret" not in profile and "id_token" not in profile


@pytest.mark.parametrize(
    "override",
    [
        {"scope": "https://www.googleapis.com/auth/drive"},
        {"refresh_token": ""},
        {"access_token": ""},
        {"access_token": "private\r\n"},
        {"expires_in": 0},
        {"token_type": "unsupported"},
        {},
    ],
)
def test_drive_rejects_an_unusable_grant_or_missing_email_without_leaking_details(
    monkeypatch, override
):
    grant = {"access_token": "private", "refresh_token": "private", "expires_in": 3600, **override}
    monkeypatch.setattr(httpx, "post", lambda *a, **k: httpx.Response(200, json=grant))
    monkeypatch.setattr(
        httpx, "request", lambda *a, **k: httpx.Response(403, json={"error": "private"})
    )
    with pytest.raises(drive_oauth.SignInError) as err:
        drive_oauth.exchange(_CONFIG, _REDIRECT, "private", "private")
    assert "private" not in str(err.value)


@pytest.fixture
def connected(monkeypatch):
    monkeypatch.setenv("MIMIWORK_GOOGLE_CLIENT_ID", "desktop-id")
    monkeypatch.setenv("MIMIWORK_GOOGLE_CLIENT_SECRET", "desktop-secret")
    store = SecretStore()
    accounts.add_account(
        store,
        "google_drive",
        _EMAIL,
        {
            "mode": "browser",
            "enabled": True,
            "account": _EMAIL,
            "client_id": "desktop-id",
            "access_token": "old",
            "refresh_token": "refresh",
            "expires": time.time() - 10,
        },
    )
    tools = {t.__name__: t for t in integration_tools.make_integration_tools(store)}
    return store, tools


def test_each_drive_tool_uses_renewed_access_only_for_the_requested_account(monkeypatch, connected):
    store, tools = connected
    accounts.add_account(store, "google_drive", "manual", {"access_token": "manual-token"})
    accounts.set_default(store, "google_drive", "manual")
    refreshes = []
    used = []

    def post(url, *, data, timeout):
        refreshes.append(data)
        return httpx.Response(200, json={"access_token": "new", "expires_in": 3600})

    def read(method, url, *, headers, params):
        used.append(headers["Authorization"])
        return {"ok": True, "data": {}}

    monkeypatch.setattr(httpx, "post", post)
    monkeypatch.setattr(integration_tools, "_request", read)
    assert tools["drive_search_files"]("plan", account=_EMAIL)["account"] == _EMAIL
    assert tools["drive_list_folder"](account=_EMAIL)["ok"]
    assert tools["drive_read_file"]("id", account=_EMAIL)["ok"]
    assert tools["drive_list_folder"]()["account"] == "manual"
    assert used == ["Bearer new"] * 4 + ["Bearer manual-token"]
    assert refreshes == [{**_CONFIG, "grant_type": "refresh_token", "refresh_token": "refresh"}]
    renewed = SecretStore().get(_KEY)
    assert renewed["refresh_token"] == "refresh" and renewed["access_token"] == "new"


def test_an_early_drive_401_retries_once_and_saves_rotated_credentials(monkeypatch, connected):
    store, tools = connected
    store.put(_KEY, {**store.get(_KEY), "expires": time.time() + 1200})
    used = []

    def denied(method, url, *, headers, params):
        used.append(headers["Authorization"])
        return {"error": "HTTP 401"}

    grant = {"access_token": "new", "refresh_token": "rotated", "expires_in": 3600}
    monkeypatch.setattr(httpx, "post", lambda *a, **k: httpx.Response(200, json=grant))
    monkeypatch.setattr(integration_tools, "_request", denied)
    assert "reconnect" in tools["drive_list_folder"]()["error"]
    assert used == ["Bearer old", "Bearer new"]
    assert store.get(_KEY)["refresh_token"] == "rotated"


@pytest.mark.parametrize("action", ["disconnect", "disable", "replace"])
def test_a_pending_drive_refresh_respects_later_settings_changes(monkeypatch, connected, action):
    store, tools = connected

    def post(*args, **kwargs):
        if action == "disconnect":
            accounts.disconnect_account(store, "google_drive", _EMAIL)
        elif action == "disable":
            store.put("google_drive:default", {"enabled": False, "default_account": _EMAIL})
        else:
            store.put(_KEY, {"access_token": "replacement"})
        return httpx.Response(200, json={"access_token": "stale", "expires_in": 3600})

    monkeypatch.setattr(httpx, "post", post)
    monkeypatch.setattr(integration_tools, "_request", lambda *a, **k: pytest.fail("stale read"))
    assert "error" in tools["drive_list_folder"]()
    if action == "disconnect":
        assert store.get(_KEY) is None
    elif action == "disable":
        assert not store.get("google_drive:default")["enabled"]
        assert store.get(_KEY)["access_token"] == "old"
    else:
        assert store.get(_KEY)["access_token"] == "replacement"


def test_revoked_access_prompts_reconnection_without_automatically_launching_sign_in(
    monkeypatch, connected
):
    store, tools = connected
    error = {"error": "invalid_grant", "error_description": "private details"}
    monkeypatch.setattr(httpx, "post", lambda *a, **k: httpx.Response(400, json=error))
    monkeypatch.setattr(integration_tools, "_request", lambda *a, **k: pytest.fail("read"))
    result = tools["drive_list_folder"]()
    assert "Reconnect Google Drive" in result["error"]
    assert "private" not in str(result)
    assert store.get(_KEY)["access_token"] == "old"
