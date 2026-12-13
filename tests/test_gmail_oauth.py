"""Desktop Gmail grants are separate from Drive and from each other."""

import time
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest

from coworker.connectors import drive_oauth, gmail_accounts, gmail_oauth, integration_tools, setup
from coworker.secrets import SecretStore

_EMAIL = "owner@example.org"
_KEY = f"gmail:account:{_EMAIL}"
_READ = "https://www.googleapis.com/auth/gmail.readonly"
_COMPOSE = "https://www.googleapis.com/auth/gmail.compose"
_REDIRECT = "http://127.0.0.1:51822/"
_CONFIG = {"client_id": "desktop-id", "client_secret": "desktop-secret"}


def test_gmail_uses_the_same_google_client_but_a_separate_mail_only_grant(monkeypatch):
    monkeypatch.setenv("MIMIWORK_GOOGLE_CLIENT_ID", "desktop-id")
    monkeypatch.setenv("MIMIWORK_GOOGLE_CLIENT_SECRET", "desktop-secret")
    store = SecretStore()
    assert drive_oauth.client_config(store) == gmail_oauth.client_config(store) == _CONFIG
    url = gmail_oauth.authorize_url(_CONFIG, _REDIRECT, "state", "challenge")
    assert url.startswith("https://accounts.google.com/o/oauth2/v2/auth?")
    assert "desktop-secret" not in url
    params = parse_qs(urlsplit(url).query)
    assert set(params["scope"][0].split()) == {_READ, _COMPOSE}
    assert "include_granted_scopes" not in params
    assert params["prompt"] == ["select_account consent"]
    assert params["access_type"] == ["offline"]
    assert params["redirect_uri"] == [_REDIRECT]
    assert params["code_challenge"] == ["challenge"]
    assert params["code_challenge_method"] == ["S256"]


def _grant(**updates):
    return httpx.Response(
        200,
        json={
            "access_token": "private-access",
            "refresh_token": "private-refresh",
            "expires_in": 3600,
            "scope": f"{_COMPOSE} {_READ}",
            **updates,
        },
    )


@pytest.mark.parametrize("scope", [_READ, _COMPOSE, _READ + " " + _COMPOSE + " drive", None])
def test_partial_or_mixed_grants_never_reach_the_mailbox(monkeypatch, scope):
    monkeypatch.setattr(httpx, "post", lambda *a, **k: _grant(scope=scope))
    monkeypatch.setattr(httpx, "request", lambda *a, **k: pytest.fail("unexpected profile lookup"))
    with pytest.raises(gmail_oauth.SignInError, match="permissions"):
        gmail_oauth.exchange(_CONFIG, _REDIRECT, "code", "verifier")


def test_gmail_only_keeps_renewable_credentials_for_the_verified_address(monkeypatch):
    def post(url, *, data, timeout):
        assert url == "https://oauth2.googleapis.com/token"
        assert data == {
            **_CONFIG,
            "grant_type": "authorization_code",
            "code": "code",
            "code_verifier": "verifier",
            "redirect_uri": _REDIRECT,
        }
        return _grant(id_token="unused")

    monkeypatch.setattr(httpx, "post", post)
    monkeypatch.setattr(
        httpx, "request", lambda *a, **k: httpx.Response(200, json={"emailAddress": _EMAIL.upper()})
    )
    profile = gmail_oauth.exchange(_CONFIG, _REDIRECT, "code", "verifier")
    assert profile["mode"] == "browser"
    assert profile["account"] == _EMAIL
    assert profile["expires"] > time.time() + 3500
    assert "client_secret" not in profile and "id_token" not in profile
    assert profile["refresh_token"] == "private-refresh"


@pytest.mark.parametrize("address", ["", "invalid", "a@b\nc@d", "${PRIVATE}@example.org"])
def test_profile_lookup_never_accepts_an_invalid_mailbox_or_discloses_details(monkeypatch, address):
    monkeypatch.setattr(httpx, "post", lambda *a, **k: _grant())
    monkeypatch.setattr(
        httpx, "request", lambda *a, **k: httpx.Response(200, json={"emailAddress": address})
    )
    with pytest.raises(gmail_oauth.SignInError, match="verify your Gmail account"):
        gmail_oauth.exchange(_CONFIG, _REDIRECT, "code", "verifier")


@pytest.fixture
def connected(monkeypatch):
    monkeypatch.setenv("MIMIWORK_GOOGLE_CLIENT_ID", "desktop-id")
    monkeypatch.setenv("MIMIWORK_GOOGLE_CLIENT_SECRET", "desktop-secret")
    store = SecretStore()
    gmail_accounts.managed_connect_account(
        store,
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


def test_a_manual_mailbox_can_coexist_without_replacing_browser_credentials_or_filters(
    connected, monkeypatch
):
    store, _ = connected
    gmail_accounts.set_filters(store, senders=["@private.example"])
    monkeypatch.setattr(
        httpx,
        "request",
        lambda *a, **k: httpx.Response(200, json={"emailAddress": "two@example.org"}),
    )
    result = setup.connect_connector(store, "gmail", {"access_token": "manual"})
    assert result == {"ok": True, "account": "two@example.org"}
    assert gmail_accounts.default_account(store) == _EMAIL
    assert gmail_accounts.get_filters(store)["senders"] == ["@private.example"]
    assert store.get(_KEY)["refresh_token"] == "refresh"
    assert store.get("gmail:account:two@example.org")["access_token"] == "manual"


def test_all_tools_refresh_only_the_selected_mailbox_once(connected, monkeypatch):
    store, tools = connected
    gmail_accounts.managed_connect_account(
        store, {"account": "manual@example.org", "access_token": "manual"}
    )
    gmail_accounts.set_default(store, "manual@example.org")
    store.put("google_drive:account:" + _EMAIL, {"access_token": "drive"})
    refreshes = []
    calls = []

    def refresh(url, *, data, timeout):
        refreshes.append(data)
        return httpx.Response(200, json={"access_token": "renewed", "expires_in": 3600})

    def request(method, url, *, headers, **options):
        calls.append((method, headers["Authorization"]))
        return {"ok": True, "data": {}}

    monkeypatch.setattr(httpx, "post", refresh)
    monkeypatch.setattr(integration_tools, "_request", request)
    assert tools["gmail_search_messages"]("q", account=_EMAIL)["account"] == _EMAIL
    assert tools["gmail_get_message"]("id", account=_EMAIL)["ok"]
    for name in ("gmail_create_draft", "gmail_send_email"):
        assert tools[name].__aisuite_tool_metadata__.requires_approval
        assert tools[name]("to@example.org", "Subject", "Body", account=_EMAIL)["ok"]
    assert tools["gmail_search_messages"]("q")["account"] == "manual@example.org"
    assert calls == [("GET", "Bearer renewed")] * 2 + [("POST", "Bearer renewed")] * 2 + [
        ("GET", "Bearer manual")
    ]
    assert refreshes == [{**_CONFIG, "grant_type": "refresh_token", "refresh_token": "refresh"}]
    assert store.get(_KEY)["refresh_token"] == "refresh"
    assert store.get("google_drive:account:" + _EMAIL)["access_token"] == "drive"


@pytest.mark.parametrize("action", ["disconnect", "disable", "replace"])
def test_slow_gmail_refresh_respects_account_changes(connected, monkeypatch, action):
    store, tools = connected

    def refresh(*args, **kwargs):
        if action == "disconnect":
            gmail_accounts.disconnect_account(store, _EMAIL)
        elif action == "disable":
            store.put("gmail:default", {"enabled": False, "default_account": _EMAIL})
        else:
            store.put(_KEY, {"access_token": "replacement"})
        return _grant()

    monkeypatch.setattr(httpx, "post", refresh)
    monkeypatch.setattr(integration_tools, "_request", lambda *a, **k: pytest.fail("stale read"))
    assert "error" in tools["gmail_search_messages"]("q")
    assert (store.get(_KEY) or {}).get("access_token") == {
        "disconnect": None,
        "disable": "old",
        "replace": "replacement",
    }[action]


@pytest.mark.parametrize("status", [400, 503])
def test_only_revoked_grants_require_signing_in_again(connected, monkeypatch, status):
    store, tools = connected
    monkeypatch.setattr(
        httpx,
        "post",
        lambda *a, **k: httpx.Response(
            status, json={"error": "invalid_grant", "error_description": "private"}
        ),
    )
    monkeypatch.setattr(integration_tools, "_request", lambda *a, **k: pytest.fail("read"))
    result = tools["gmail_search_messages"]("q")
    assert "error" in result and "private" not in str(result)
    row = next(c for c in setup.connector_list(store) if c["name"] == "gmail")
    assert row["accounts"][0]["needs_reauth"] is (status == 400)


@pytest.mark.parametrize(
    "name", ["gmail_search_messages", "gmail_create_draft", "gmail_send_email"]
)
def test_only_reads_are_retried_after_a_401(connected, monkeypatch, name):
    store, tools = connected
    store.put(_KEY, {**store.get(_KEY), "expires": time.time() + 3600})
    calls = []

    def request(method, url, *, headers, **options):
        calls.append(headers["Authorization"])
        return {"error": "HTTP 401", "details": "private"}

    monkeypatch.setattr(httpx, "post", lambda *a, **k: _grant())
    monkeypatch.setattr(integration_tools, "_request", request)
    read = name == "gmail_search_messages"
    result = tools[name]("q") if read else tools[name]("to@example.org", "Subject", "Body")
    assert calls == (["Bearer old", "Bearer private-access"] if read else ["Bearer old"])
    assert "Reconnect Gmail" in result["error"] and "private" not in str(result)
    assert store.get(_KEY)["needs_reauth"]


def test_gmail_withholds_content_when_the_label_filter_cannot_be_checked(connected, monkeypatch):
    store, tools = connected
    gmail_accounts.set_filters(store, labels=["Sensitive"])

    def request(method, url, **kwargs):
        if url.endswith("/labels"):
            return {"error": "HTTP 403"}
        return {"ok": True, "data": {"snippet": "private", "labelIds": ["Label_1"]}}

    monkeypatch.setattr(httpx, "post", lambda *a, **k: _grant())
    monkeypatch.setattr(integration_tools, "_request", request)
    result = tools["gmail_get_message"]("id")
    assert "error" in result and "private" not in str(result)


@pytest.mark.parametrize(
    ("reason", "reauthorize"),
    [
        ("insufficientPermissions", True),
        ("ACCESS_TOKEN_SCOPE_INSUFFICIENT", True),
        ("rateLimitExceeded", False),
    ],
)
def test_authorization_and_quota_errors_have_distinct_recovery_paths(
    connected, monkeypatch, reason, reauthorize
):
    store, tools = connected
    monkeypatch.setattr(httpx, "post", lambda *a, **k: _grant())

    def request(method, url, **kwargs):
        return {
            "error": "HTTP 403",
            "details": {"error": {"message": "private", "details": [{"reason": reason}]}},
        }

    monkeypatch.setattr(integration_tools, "_request", request)
    result = tools["gmail_search_messages"]("q")
    assert ("Reconnect Gmail" in result["error"]) == reauthorize
    assert "private" not in str(result)
    assert bool(store.get(_KEY).get("needs_reauth")) is reauthorize


def test_reconnecting_the_same_address_replaces_just_its_grant(connected, monkeypatch):
    store, tools = connected
    saved = store.get(_KEY)
    store.put(_KEY, {**saved, "needs_reauth": True})
    gmail_accounts.managed_connect_account(
        store, {"account": "other@example.org", "access_token": "unrelated"}
    )
    gmail_accounts.set_default(store, "other@example.org")
    gmail_accounts.set_filters(store, senders=["@hidden.example"])
    monkeypatch.setattr(httpx, "post", lambda *a, **k: _grant())
    monkeypatch.setattr(
        httpx, "request", lambda *a, **k: httpx.Response(200, json={"emailAddress": _EMAIL})
    )
    profile = gmail_oauth.exchange(_CONFIG, _REDIRECT, "code", "verifier")
    gmail_accounts.managed_connect_account(store, profile)
    assert len(gmail_accounts.list_accounts(store)) == 2
    assert gmail_accounts.default_account(store) == "other@example.org"
    assert gmail_accounts.get_filters(store)["senders"] == ["@hidden.example"]
    assert store.get(_KEY)["refresh_token"] == "private-refresh"
    assert not store.get(_KEY).get("needs_reauth")
