"""Slack browser sign-in, user-scoped sends and grant boundaries, entirely offline."""

import time
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest

from coworker.connectors import slack_directory, slack_oauth
from coworker.connectors.base import SendResult
from coworker.connectors.browser_oauth import SignInError
from coworker.connectors.config import load_settings
from coworker.connectors.tools import make_send_file_tool, make_send_message_tool
from coworker.permissions import Mode, PermissionEngine
from coworker.secrets import SecretStore

CONFIG = {"client_id": "123.456"}
CALLBACK = "http://localhost:8123/slack"
USER = {
    "access_token": "xoxp-user",
    "scope": "chat:write,files:write,channels:read,groups:read",
    "token_type": "user",
}
IDENTITY = {"ok": True, "team": "Acme", "user": "maya", "team_id": "T1", "user_id": "U1"}


@pytest.fixture
def store(tmp_path):
    slack_directory.clear_cache()
    yield SecretStore(tmp_path / "secrets.json")
    slack_directory.clear_cache()


def _slack(monkeypatch, *replies):
    calls = []

    def post(url, **kwargs):
        response = replies[len(calls)]
        calls.append((url, kwargs))
        return httpx.Response(200, json=response)

    monkeypatch.setattr(httpx, "post", post)
    return calls


def _connect(store, monkeypatch, *, history=False, **user_fields):
    calls = _slack(monkeypatch, {"ok": True, "authed_user": {**USER, **user_fields}}, IDENTITY)
    config = {**CONFIG, "history": "1"} if history else CONFIG
    profile = slack_oauth.exchange(config, CALLBACK, "a-code", "verifier")
    store.put("slack:default", profile)
    return calls


def test_desktop_sign_in_uses_pkce_and_only_user_permissions(store, monkeypatch):
    monkeypatch.delenv("MIMIWORK_SLACK_CLIENT_ID", raising=False)
    assert slack_oauth.client_config(store) is None
    monkeypatch.setenv("MIMIWORK_SLACK_CLIENT_ID", CONFIG["client_id"])
    assert slack_oauth.client_config(store) == CONFIG
    url = urlsplit(slack_oauth.authorize_url(CONFIG, CALLBACK, "unique", "challenge"))
    assert (url.scheme, url.netloc, url.path) == ("https", "slack.com", "/oauth/v2/authorize")
    params = parse_qs(url.query, keep_blank_values=True)
    assert params["scope"] == [""]
    assert set(params["user_scope"][0].split(",")) == set(USER["scope"].split(","))
    expanded = slack_oauth.authorize_url({**CONFIG, "history": True}, CALLBACK, "new", "challenge")
    assert set(parse_qs(urlsplit(expanded).query)["user_scope"][0].split(",")) == {
        *USER["scope"].split(","), "channels:history", "groups:history",
    }
    assert params["state"] == ["unique"]
    assert params["code_challenge"] == ["challenge"]
    assert params["code_challenge_method"] == ["S256"]
    assert params["redirect_uri"] == [CALLBACK]
    assert params["client_id"] == [CONFIG["client_id"]]

    exchange, check = _connect(store, monkeypatch)
    assert exchange[0] == "https://slack.com/api/oauth.v2.access"
    assert exchange[1]["data"] == {
        **CONFIG,
        "redirect_uri": CALLBACK,
        "code": "a-code",
        "code_verifier": "verifier",
    }
    assert check[0] == "https://slack.com/api/auth.test"
    assert check[1]["headers"] == {"Authorization": "Bearer xoxp-user"}
    profile = slack_oauth.user_profile(store)
    assert profile["mode"] == "browser" and profile["account"] == "Acme, maya"
    assert "bot_token" not in profile and "app_token" not in profile
    assert not load_settings(store)["slack"].enabled


def test_reconnecting_without_history_overrides_an_earlier_slack_grant(store, monkeypatch):
    scope = USER["scope"] + ",channels:history,groups:history"
    _connect(store, monkeypatch, history=True, scope=scope)
    assert slack_oauth.user_profile(store, require_history=True)["allow_history"] is True

    _connect(store, monkeypatch, scope=scope)
    assert slack_oauth.user_profile(store)["allow_history"] is False
    with pytest.raises(SignInError, match="channel history"):
        slack_oauth.user_profile(store, require_history=True)


@pytest.mark.parametrize(
    "reply",
    [
        {"ok": False, "error": "sensitive"},
        {"ok": True, "access_token": "xoxb-sensitive", "token_type": "bot"},
        {"ok": True, "authed_user": {**USER, "scope": "chat:write"}},
        {"ok": True, "authed_user": {**USER, "expires_in": 43200}},
    ],
)
def test_failed_or_incomplete_grants_are_rejected_without_leaking_details(monkeypatch, reply):
    _slack(monkeypatch, reply)
    with pytest.raises(SignInError) as error:
        slack_oauth.exchange(CONFIG, CALLBACK, "a-code", "verifier")
    assert "sensitive" not in str(error.value)


@pytest.mark.parametrize("history", [False, True])
def test_rotating_tokens_keep_the_history_choice_and_are_reused(store, monkeypatch, history):
    scope = USER["scope"] + (",channels:history,groups:history" if history else "")
    _connect(store, monkeypatch, history=history, scope=scope, expires_in=30, refresh_token="old")
    calls = _slack(
        monkeypatch,
        {
            "ok": True,
            "access_token": "xoxe.xoxp-new",
            "token_type": "user",
            "refresh_token": "next",
            "expires_in": 43200,
        },
    )
    sends = []

    def send(*args):
        sends.append(args)
        return SendResult(True, message_id="123")

    tool = make_send_message_tool(store, slack_browser=True, senders={"slack": send})
    for _ in range(2):
        assert tool("slack:T1/C1:123.4", "hello")["ok"]
    assert sends == [("xoxe.xoxp-new", "C1", "hello", "123.4")] * 2
    assert len(calls) == 1
    assert calls[0][1]["data"] == {**CONFIG, "grant_type": "refresh_token", "refresh_token": "old"}
    saved = store.get("slack:default")
    assert saved["refresh_token"] == "next" and saved["expires"] > time.time() + 43000
    assert saved["allow_history"] is history


def test_disconnect_wins_while_slack_is_renewing_access(store, monkeypatch):
    _connect(store, monkeypatch, expires_in=30, refresh_token="old")

    def disconnect(*args, **kwargs):
        store.delete("slack:default")
        return httpx.Response(
            200,
            json={
                "ok": True,
                "access_token": "renewed",
                "refresh_token": "next",
                "expires_in": 43200,
            },
        )

    monkeypatch.setattr(httpx, "post", disconnect)
    with pytest.raises(SignInError):
        slack_oauth.user_profile(store)
    assert store.get("slack:default") is None


def test_named_channel_sends_only_use_the_signed_in_users_roster(store, monkeypatch):
    store.put("slack:team:T1", {"bot_token": "xoxb-bot"})
    calls, sends = [], []

    def roster(token, *args, **kwargs):
        calls.append(token)
        return [{"name": "sales", "id": f"C{len(calls)}", "is_member": True}]

    def send(*args):
        sends.append(args)
        return SendResult(True, message_id="345")

    monkeypatch.setattr(slack_directory, "_get_pages", roster)
    slack_directory.list_channels(store, "T1")
    _connect(store, monkeypatch)
    senders = {"slack": send, "telegram": send}
    tool = make_send_message_tool(store, slack_browser=True, senders=senders)
    assert "error" in tool("telegram:123", "test")
    assert "error" in tool("slack:T2/C1", "test")
    bot = make_send_message_tool(store, senders=senders)
    assert "error" in bot("slack:C1", "test")
    assert "error" in bot("slack:T1/C1", "test")
    assert tool("#sales", "one")["ok"]
    assert tool("#sales", "two")["ok"]
    _connect(store, monkeypatch, access_token="xoxp-other")
    assert tool("#sales", "three")["ok"]
    assert calls == ["xoxb-bot", "xoxp-user", "xoxp-other"]
    assert sends == [
        ("xoxp-user", "C2", "one", None),
        ("xoxp-user", "C2", "two", None),
        ("xoxp-other", "C3", "three", None),
    ]
    store.put("slack:default", {"bot_token": "xoxb-bot", "app_token": "xapp-app"})
    assert "error" in tool("slack:C1", "test")
    assert len(sends) == 3


def test_user_tools_respect_conversation_access_and_tool_selection(store, monkeypatch):
    from coworker.connectors import connector_list
    from coworker.connectors.integration_tools import make_integration_tools

    def tools(connectors, enabled=None):
        return {
            tool.__name__
            for tool in make_integration_tools(
                store, enabled_connectors=connectors, enabled_tools=enabled
            )
        }

    store.put("slack:default", {"bot_token": "xoxb-bot", "app_token": "xapp-app"})
    assert tools({"slack"}) == set()
    _connect(store, monkeypatch)
    slack = next(c for c in connector_list(store) if c["name"] == "slack")
    assert slack["connected"] and slack["enabled"] and slack["mode"] == "browser"
    assert not slack["two_way"] and not slack["channels"]
    assert USER["access_token"] not in str(slack)
    assert tools({"slack"}) == {"slack_send_message", "slack_send_file"}
    assert tools(set()) == set()
    assert tools({"slack"}, {"slack_send_message"}) == {"slack_send_message"}


def test_user_messages_and_files_keep_separate_approval_and_folder_limits(
    store, tmp_path, monkeypatch
):
    _connect(store, monkeypatch)
    workspace = tmp_path / "work"
    workspace.mkdir()
    (workspace / "note.txt").write_text("hello")
    calls = []

    def upload(*args):
        calls.append(args)
        return SendResult(True, message_id="F1")

    message = make_send_message_tool(store, slack_browser=True)
    file = make_send_file_tool(
        store, workspace=workspace, slack_browser=True, file_senders={"slack": upload}
    )
    engine = PermissionEngine(workspace_root=workspace, mode=Mode.INTERACTIVE)
    target = "slack:C5"
    for tool, name in [(message, "send_message"), (file, "send_file")]:
        engine.task_rules.setdefault(name, set()).add(target)
        meta = tool.__aisuite_tool_metadata__
        assert meta.requires_approval and tool.__name__ == "slack_" + name
        assert tool.__coworker_schema__["function"]["name"] == tool.__name__ == meta.name
        assert engine.evaluate(tool.__name__, {"target": target}, meta).needs_user
    assert "error" in file(target, "../secrets.json")
    assert file(target, "note.txt", comment="read this")["ok"]
    assert calls == [("xoxp-user", "C5", None, "note.txt", b"hello", None, "read this")]
