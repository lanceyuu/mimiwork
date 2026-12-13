"""Private mail references and reviewed attachments with in-memory connectors."""

from contextlib import contextmanager

import httpx
import pytest
from mail_fakes import FakeMailServer, FakeSMTP, connected_secrets

from coworker.connectors import accounts, slack_directory
from coworker.mail import sources
from coworker.mail.service import MailService


def test_slack_only_reads_the_chosen_workspace_and_channel_and_keeps_tokens_private(tmp_path, monkeypatch):
    store = connected_secrets(tmp_path)
    store.put("slack:default", {"enabled": True, "mode": "browser", "team_id": "T111",
                                "access_token": "private", "allow_history": True})
    calls = []

    def read(url, *, headers, params, timeout):
        calls.append((url, headers, params))
        if url.endswith("/conversations.list"):
            return httpx.Response(200, json={"ok": True, "channels": [
                {"id": "C123", "name": "workshop"}, {"id": "C645", "name": "other"},
            ]})
        return httpx.Response(200, json={"ok": True, "messages": [
            {"text": "Use room 3", "ts": "1710000000.000034", "internal_notes": "private"},
            {"text": "Drop malformed entries", "ts": "https://example.com"},
        ]})

    slack_directory.clear_cache("T111")
    monkeypatch.setattr(httpx, "get", read)
    assert sources.lookup(store, {"action": "connections"}) == {"ok": True, "drives": [], "slack": True}
    assert not calls
    channels = sources.lookup(store, {"action": "channels", "query": "work"})
    assert channels["ok"] and channels["team"] == "T111"
    assert [c["name"] for c in channels["channels"]] == ["workshop"]
    history = {"action": "history", "team": "T111", "channel": "C123"}
    assert not sources.lookup(store, {**history, "team": "T222"})["ok"]
    assert not sources.lookup(store, {**history, "channel": "D123"})["ok"]
    result = sources.lookup(store, history)
    assert result["ok"] and [m["text"] for m in result["messages"]] == ["Use room 3"]
    assert "private" not in str(result)
    assert len(calls) == 2 and calls[1][0].endswith("/conversations.history")
    assert calls[1][2] == {"channel": "C123", "limit": 15}
    assert all(c[1] == {"Authorization": "Bearer private"} for c in calls)
    slack_directory.clear_cache("T111")


@pytest.mark.parametrize("choice", [{}, {"allow_history": False}, {"allow_history": "false"}])
def test_slack_history_requires_an_explicit_choice_before_refresh_or_read(tmp_path, monkeypatch, choice):
    store = connected_secrets(tmp_path)
    store.put("slack:default", {
        "enabled": True, "mode": "browser", "team_id": "T111", "access_token": "private",
        "client_id": "123.456", "refresh_token": "old", "expires": 0, **choice,
    })
    monkeypatch.setattr(httpx, "post", lambda *a, **k: pytest.fail("unexpected refresh"))
    monkeypatch.setattr(httpx, "get", lambda *a, **k: pytest.fail("unexpected channel read"))
    result = sources.lookup(store, {"action": "history", "team": "T111", "channel": "C123"})
    assert not result["ok"] and "Reconnect Slack with channel history" in result["error"]


def test_a_missing_history_grant_or_disabled_connector_returns_actionable_feedback(tmp_path, monkeypatch):
    store = connected_secrets(tmp_path)
    profile = {"bot_token": "private"}
    store.put("slack:default", profile)
    granted = {"ok": False, "error": "missing_scope"}
    monkeypatch.setattr(httpx, "get", lambda *a, **k: httpx.Response(200, json=granted))
    request = {"action": "history", "team": "default", "channel": "C123"}
    assert "Reconnect Slack" in sources.lookup(store, request)["error"]
    store.put("slack:default", {**profile, "enabled": False})
    assert "Enable Slack" in sources.lookup(store, request)["error"]
    assert not sources.lookup(store, {"action": "connections"})["slack"]


DRIVE = "work@example.com"
META = {
    "id": "agenda", "name": "Agenda", "mimeType": "application/vnd.google-apps.document",
    "version": "7", "modifiedTime": "2026-10-12T10:00:00Z",
}
FILE = {
    "id": "agenda", "name": "Agenda.pdf", "account": DRIVE, "version": "7", "modified": META["modifiedTime"],
}


@pytest.fixture
def drive(tmp_path, monkeypatch):
    store = connected_secrets(tmp_path)
    accounts.add_account(store, "google_drive", "other@example.com", {"access_token": "different"})
    accounts.add_account(store, "google_drive", DRIVE, {"access_token": "work"})
    calls = []
    meta = dict(META)

    @contextmanager
    def stream(method, url, *, params, headers, timeout):
        calls.append((url, params, headers))
        assert method == "GET" and headers == {"Authorization": "Bearer work"}
        if url.endswith("/agenda/export"):
            yield httpx.Response(200, content=b"%PDF-approved" if params["mimeType"] == "application/pdf" else b"Room 3")
        elif url.endswith("/agenda"):
            yield httpx.Response(200, json=meta)
        else:
            assert url.endswith("/files")
            yield httpx.Response(200, json={"files": [meta]})

    monkeypatch.setattr(httpx, "stream", stream)
    return store, calls, meta


def test_drive_search_and_excerpt_stay_with_the_explicit_account_even_when_it_is_not_the_default(drive):
    store, calls, _ = drive
    connections = sources.lookup(store, {"action": "connections"})
    assert connections == {"ok": True, "drives": ["other@example.com", DRIVE], "slack": False}
    lookup = {"action": "files", "drive": DRIVE, "folder": "schedule", "query": "Ana's"}
    assert sources.lookup(store, lookup)["files"] == [{**FILE, "folder": False}]
    assert calls[0][1]["q"] == "name contains 'Ana\\'s' and 'schedule' in parents and trashed=false"
    assert sources.lookup(store, {"action": "excerpt", "file": FILE}) == {"ok": True, "excerpt": "Room 3"}
    assert calls[2][1]["mimeType"] == "text/plain"
    for account in ("", " ", "disconnected@example.com"):
        assert not sources.lookup(store, {**lookup, "drive": account})["ok"]
    assert not sources.lookup(store, {**lookup, "folder": "../outside"})["ok"]
    store.put("google_drive:default", {"enabled": False})
    assert not sources.lookup(store, lookup)["ok"]
    assert sources.lookup(store, {"action": "connections"})["drives"] == []
    assert len(calls) == 4


def test_only_the_reviewed_drive_file_version_and_account_can_reach_an_attachment(tmp_path, drive):
    store, calls, meta = drive
    server, smtp = FakeMailServer(), FakeSMTP()
    service = MailService(store, tmp_path / "mail.db", imap_factory=server.connect, smtp_factory=smtp.connect)
    draft_id = service.create_draft()["draft"]["id"]
    for unsafe in ({"account": ""}, {"name": "Agenda\nBcc: other@example.com"}, {"id": "../other"}, {"extra": "x"}):
        assert not service.update_draft(draft_id, {"drive_file": {**FILE, **unsafe}})["ok"]
    assert service.update_draft(draft_id, {"drive_file": FILE})["ok"]
    assert service.create_draft()["draft"]["id"] != draft_id
    fields = {"to": "ana@example.com", "cc": "", "subject": "Agenda", "body": "Attached."}
    assert service.update_draft(draft_id, fields)["ok"]
    reviewed = service.draft(draft_id)["draft"]
    assert reviewed["drive_file"] == FILE
    for changed in (None, {**FILE, "account": "other@example.com"}, {**FILE, "version": "6"}):
        mismatch = service.send_draft(draft_id, reviewed={**reviewed, "drive_file": changed})
        assert "attachment changed" in mismatch["error"]
    assert not calls and not smtp.sent
    meta["version"] = "8"
    assert "Drive file changed" in service.send_draft(draft_id, reviewed=reviewed)["error"]
    assert not smtp.sent and len(calls) == 1
    meta["version"] = "7"
    assert service.send_draft(draft_id, reviewed=reviewed)["ok"]
    attachment, = smtp.sent[0].iter_attachments()
    assert attachment.get_filename() == "Agenda.pdf"
    assert attachment.get_content() == b"%PDF-approved"
    assert calls[2][1] == {"mimeType": "application/pdf"}


def test_a_drive_revision_during_download_or_disconnection_cancels_the_attachment(drive, monkeypatch):
    store, _, meta = drive
    fetch = sources._drive

    def change_during_download(*args, **kwargs):
        data = fetch(*args, **kwargs)
        if kwargs.get("binary"):
            meta["version"] = "8"
        return data

    monkeypatch.setattr(sources, "_drive", change_during_download)
    with pytest.raises(sources.SourceError, match="Drive file changed"):
        sources.attach_reviewed(store, None, FILE)
    accounts.disconnect_account(store, "google_drive", DRIVE)
    with pytest.raises(sources.SourceError, match="Reconnect"):
        sources.attach_reviewed(store, None, FILE)
