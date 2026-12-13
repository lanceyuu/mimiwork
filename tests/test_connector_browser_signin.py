"""Desktop sign-in through the authenticated control API and real loopback redirects."""

import asyncio
import base64
import hashlib
import threading
from urllib.parse import parse_qsl, urlsplit

import httpx
import pytest
from helpers import CapturingProvider

from coworker.connectors import accounts, browser_oauth, drive_oauth, gmail_accounts
from coworker.secrets import SecretStore
from coworker.server import SessionManager, connector_oauth, create_app

_API = "/v1/connectors"
_DRIVE = f"{_API}/google_drive/browser-connect"
_GMAIL = f"{_API}/gmail/browser-connect"
_SLACK = f"{_API}/slack/browser-connect"


@pytest.fixture
async def desktop(tmp_path, monkeypatch):
    monkeypatch.setenv("COWORKER_API_TOKEN", "local-session")
    monkeypatch.setenv("MIMIWORK_SLACK_CLIENT_ID", "slack-desktop")
    monkeypatch.setenv("MIMIWORK_GOOGLE_CLIENT_ID", "google-desktop")
    # Other sign-in tests or the developer's desktop may already own the production port.
    monkeypatch.setattr(connector_oauth, "_SLACK_PORT", 0)
    opened = asyncio.Queue()
    loop = asyncio.get_running_loop()

    def browser(url):
        loop.call_soon_threadsafe(opened.put_nowait, dict(parse_qsl(urlsplit(url).query)))
        return True

    monkeypatch.setattr(connector_oauth.webbrowser, "open", browser)
    manager = SessionManager(
        workspace=tmp_path, data_dir=tmp_path / "data", provider=CapturingProvider()
    )
    app = create_app(manager)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as api,
    ):
        assert (await api.post(_DRIVE)).status_code == 401
        api.headers["x-openworker-token"] = "local-session"
        yield manager, api, opened


async def _start(api, opened, path):
    result = (await api.post(path)).json()
    assert result["ok"] and set(result) == {"ok", "flow_id"}
    params = await asyncio.wait_for(opened.get(), 3)
    assert params["state"] != result["flow_id"]
    assert params["code_challenge_method"] == "S256"
    return f"{path}/{result['flow_id']}", params


@pytest.mark.parametrize("path", [_SLACK, _DRIVE, _GMAIL])
async def test_real_loopback_redirect_connects_existing_chats_without_exposing_credentials(
    desktop, path, monkeypatch
):
    manager, api, opened = desktop
    engine = manager.get_engine("open", agent="cowork")
    slack = path == _SLACK
    name = path.split("/")[-2]
    tool = {
        _SLACK: "slack_send_message",
        _DRIVE: "drive_search_files",
        _GMAIL: "gmail_search_messages",
    }[path]
    assert not engine.registry.get(tool)
    if path == _GMAIL:
        gmail_accounts.managed_connect_account(
            manager.secrets, {"account": "first@example.org", "access_token": "old"}
        )
        gmail_accounts.set_filters(manager.secrets, senders=["@private.example"])
    elif not slack:
        accounts.add_account(manager.secrets, name, "first@example.org", {"access_token": "old"})
    status, params = await _start(api, opened, path)
    assert (await api.get(status)).json()["status"] == "authorizing"
    assert not (await api.post(path)).json()["ok"]
    assert not (await api.get(status + "other")).json()["ok"]
    redirect = params["redirect_uri"]
    assert urlsplit(redirect).hostname == ("localhost" if slack else "127.0.0.1")
    exchanged = []

    def post(url, **kwargs):
        if url.endswith("/auth.test"):
            return httpx.Response(200, json={"ok": True, "team_id": "T1", "user_id": "U1"})
        data = kwargs["data"]
        exchanged.append(data)
        creds = {
            "access_token": "sensitive-access",
            "refresh_token": "sensitive-refresh",
            "expires_in": 3600,
        }
        if slack:
            return httpx.Response(
                200, json={"ok": True, "authed_user": {**creds, "scope": params["user_scope"]}}
            )
        return httpx.Response(200, json=creds)

    monkeypatch.setattr(httpx, "post", post)

    def whoami(method, url, *, headers, **kwargs):
        assert method == "GET" and headers == {"Authorization": "Bearer sensitive-access"}
        email = {"emailAddress": "second@example.org"}
        if path == _GMAIL:
            assert url == "https://gmail.googleapis.com/gmail/v1/users/me/profile"
            return httpx.Response(200, json=email)
        return httpx.Response(200, json={"user": email})

    monkeypatch.setattr(httpx, "request", whoami)
    async with httpx.AsyncClient(trust_env=False) as browser:
        for bad in ["", "wrong", "é"]:
            response = await browser.get(redirect, params={"state": bad, "code": "sensitive-code"})
            assert response.status_code == 400
            assert not exchanged
        response = await browser.get(
            redirect, params={"state": params["state"], "code": "sensitive-code"}
        )
    assert response.status_code == 200 and "connected" in response.text
    assert response.headers["cache-control"] == "no-store"
    assert len(exchanged) == 1
    assert exchanged[0]["redirect_uri"] == redirect and exchanged[0]["code"] == "sensitive-code"
    digest = hashlib.sha256(exchanged[0]["code_verifier"].encode()).digest()
    assert base64.urlsafe_b64encode(digest).decode().rstrip("=") == params["code_challenge"]
    poll = await api.get(status)
    assert poll.json()["status"] == "connected"
    listing = await api.get(_API)
    assert "sensitive-" not in listing.text + poll.text + response.text
    row = next(c for c in listing.json()["connectors"] if c["name"] == name)
    assert row["connected"] and row["browser_auth"] and row["browser_configured"]
    if slack:
        assert row["mode"] == "browser" and not row["two_way"] and not row["channels"]
        assert manager.slack_status()["connected"]
        assert not manager.set_slack_approval_owner("U1", add=True)["ok"]
        assert not manager.connect_connector("slack", {})["ok"]
    elif path == _GMAIL:
        assert {a["email"] for a in row["accounts"]} == {"first@example.org", "second@example.org"}
        assert row["accounts"][1]["mode"] == "browser"
        assert row["account"] == "first@example.org"
        assert row["filters"]["senders"] == ["@private.example"]
        assert not manager.secrets.get("google_drive:default")
    else:
        assert {a["account_id"] for a in row["accounts"]} == {
            "first@example.org",
            "second@example.org",
        }
        assert accounts.default_account(manager.secrets, name) == "first@example.org"
    await engine.prepare_turn()
    assert engine.registry.get(tool).metadata.requires_approval == slack
    if path == _GMAIL:
        for action in ("gmail_send_email", "gmail_create_draft"):
            assert engine.registry.get(action).metadata.requires_approval
    manager.session_connections.set("open", name, False)
    await engine.prepare_turn()
    assert not engine.registry.get(tool)
    manager.session_connections.clear("open", name)
    await engine.prepare_turn()
    assert engine.registry.get(tool)
    assert (await api.post(f"{_API}/{name}/disconnect")).json()["ok"]
    await engine.prepare_turn()
    assert not engine.registry.get(tool)
    assert not manager.secrets.get(f"{name}:default")


async def test_denial_cancellation_and_timeout_leave_existing_access_unchanged(
    desktop, monkeypatch
):
    manager, api, opened = desktop
    manager.secrets.put("slack:default", {"bot_token": "bot", "app_token": "app"})
    assert not (await api.post(_SLACK)).json()["ok"]
    assert not (await api.post(f"{_API}/google_calendar/browser-connect")).json()["ok"]
    status, params = await _start(api, opened, _DRIVE)
    async with httpx.AsyncClient(trust_env=False) as browser:
        result = await browser.get(
            params["redirect_uri"], params={"state": params["state"], "error": "private"}
        )
    assert result.status_code == 400 and "private" not in result.text
    assert (await api.get(status)).json()["status"] == "failed"
    retry, _ = await _start(api, opened, _DRIVE)
    await api.delete(status)
    assert (await api.get(retry)).json()["status"] == "authorizing"
    await api.delete(retry)
    assert (await api.get(retry)).json()["status"] == "failed"
    monkeypatch.setattr(connector_oauth, "_TIMEOUT", 0.02)
    timeout, _ = await _start(api, opened, _DRIVE)
    for _ in range(100):
        result = (await api.get(timeout)).json()
        if result["status"] != "authorizing":
            break
        await asyncio.sleep(0.01)
    assert result["status"] == "failed" and "timed out" in result["error"]
    assert not manager.secrets.get("google_drive:default")
    assert manager.secrets.get("slack:default") == {"bot_token": "bot", "app_token": "app"}


async def test_disconnecting_during_exchange_prevents_late_account_creation(desktop, monkeypatch):
    manager, api, opened = desktop
    waiting = threading.Event()
    release = threading.Event()

    def exchange(*args):
        waiting.set()
        release.wait(5)
        return {"account": "late@example.org", "access_token": "late-access"}

    monkeypatch.setattr(drive_oauth, "exchange", exchange)
    status, params = await _start(api, opened, _DRIVE)
    async with httpx.AsyncClient(trust_env=False) as browser:

        async def submit():
            return await browser.get(
                params["redirect_uri"], params={"state": params["state"], "code": "once"}
            )

        pending = asyncio.create_task(submit())
        try:
            assert await asyncio.to_thread(waiting.wait, 3)
            assert (await submit()).status_code == 400
            await api.post(f"{_API}/google_drive/disconnect")
        finally:
            release.set()
        assert (await pending).status_code == 400
    assert (await api.get(status)).json()["status"] == "failed"
    assert not accounts.list_accounts(manager.secrets, "google_drive")


async def test_unconfigured_clients_and_browser_launch_errors_fail_without_persisting(
    desktop, monkeypatch
):
    manager, api, opened = desktop
    monkeypatch.delenv("MIMIWORK_GOOGLE_CLIENT_ID")
    assert not (await api.post(_DRIVE)).json()["ok"]
    assert not (await api.post(_GMAIL)).json()["ok"]
    assert opened.empty()
    monkeypatch.setattr(connector_oauth.webbrowser, "open", lambda url: False)
    flow = (await api.post(_SLACK)).json()["flow_id"]
    for _ in range(100):
        result = (await api.get(f"{_SLACK}/{flow}")).json()
        if result["status"] != "authorizing":
            break
        await asyncio.sleep(0.01)
    assert result["status"] == "failed" and "browser" in result["error"]
    assert not manager.secrets.get("slack:default")


def test_a_local_google_registration_does_not_inherit_the_packaged_clients_secret(
    monkeypatch, tmp_path
):
    store = SecretStore(tmp_path / "secrets.json")
    monkeypatch.delenv("MIMIWORK_GOOGLE_CLIENT_ID", raising=False)
    monkeypatch.delenv("MIMIWORK_GOOGLE_CLIENT_SECRET", raising=False)
    monkeypatch.setattr(
        browser_oauth,
        "_bundled_settings",
        lambda: {
            "MIMIWORK_GOOGLE_CLIENT_ID": "packaged",
            "MIMIWORK_GOOGLE_CLIENT_SECRET": "matching",
        },
    )
    assert drive_oauth.client_config(store) == {
        "client_id": "packaged",
        "client_secret": "matching",
    }
    (tmp_path / ".env").write_text("MIMIWORK_GOOGLE_CLIENT_ID=custom\n")
    assert drive_oauth.client_config(store) == {"client_id": "custom"}


@pytest.mark.parametrize("path", [_DRIVE, _GMAIL])
async def test_browser_reconnect_cannot_replace_a_locked_account(desktop, path, monkeypatch):
    from coworker import google_grants

    manager, api, opened = desktop
    name = path.split("/")[-2]
    email = "original@example.org"
    manager.secrets.put_google_account(name, email, {"access_token": "old-private"})
    if name == "gmail":
        gmail_accounts.set_filters(manager.secrets, senders=["@hidden.example"])
    before = manager.secrets.path.read_bytes()
    # The vault can generate keys but no longer has the one used to seal the
    # original account. Reconnecting must preserve the recoverable grant.
    with monkeypatch.context() as patch:
        patch.setattr(google_grants, "_key", lambda create: b"z" * 32)
        patch.setattr(
            browser_oauth.provider_for(name),
            "exchange",
            lambda *args: {"account": email, "access_token": "new-private"},
        )
        status, params = await _start(api, opened, path)
        async with httpx.AsyncClient(trust_env=False) as browser:
            response = await browser.get(
                params["redirect_uri"], params={"state": params["state"], "code": "private-code"}
            )
        poll = (await api.get(status)).json()
        assert response.status_code == 400
        assert poll["status"] == "failed"
        assert poll["error"] == "Unlock your computer’s secure storage and try again."
        assert "secure storage" in response.text and "private-code" not in response.text
        assert manager.secrets.path.read_bytes() == before
    assert manager.secrets.get(f"{name}:account:{email}")["access_token"] == "old-private"
    if name == "gmail":
        assert gmail_accounts.get_filters(manager.secrets)["senders"] == ["@hidden.example"]
