"""Approval cards must show the exact proposed message without persisting it in clear."""

from __future__ import annotations

import json
from dataclasses import asdict
from unittest.mock import Mock

import pytest

from coworker import google_grants
from coworker.google_grants import VaultUnavailable
from coworker.inbox import InboxItem, InboxStore, is_google_approval
from coworker.inbox_routing import InboxBinding, deliver


def _park(store, tool="gmail_create_draft", call="call-one"):
    return store.add_approval(
        "session-one",
        "Confirm example-subject",
        body="Summary for example-subject",
        data={
            "tool": tool,
            "arguments": {
                "to": "example-recipient@example.com",
                "subject": "example-subject",
                "body": "example-body",
            },
            "standing_target": "example-target",
        },
        tool_call_id=call,
    )


@pytest.mark.parametrize("tool", ["gmail_create_draft", "gmail_send_email", "drive_read_file"])
def test_full_approval_and_single_resolution_survive_restart_privately(tmp_path, tool):
    path = tmp_path / "inbox.json"
    card = _park(InboxStore(path), tool)
    for secret in ("example-", "session-one", "call-one"):
        assert secret not in path.read_text()
    legacy_view = InboxItem(**json.loads(path.read_text())["items"][0])
    assert legacy_view.kind == "notification" and legacy_view.state == "resolved"
    reloaded = InboxStore(path)
    assert reloaded.pending() == [card]
    assert _park(reloaded, tool) == card
    assert reloaded.resolve(card.id, "allow")
    assert not reloaded.resolve(card.id, "deny")
    assert "example-" not in path.read_text()
    restored = InboxStore(path).for_tool_call("session-one", "call-one")
    assert restored.resolution == "allow"
    assert restored.data == card.data


def test_a_locked_saved_approval_stays_pending_and_unrelated_approvals_still_work(
    tmp_path, monkeypatch
):
    path = tmp_path / "inbox.json"
    card = _park(InboxStore(path))
    original = json.loads(path.read_text())["items"][0]
    with monkeypatch.context() as patch:
        patch.setattr(google_grants, "_key", Mock(side_effect=RuntimeError("locked")))
        store = InboxStore(path)
        assert not store.pending()
        assert not store.resolve(card.id, "allow")
        with pytest.raises(VaultUnavailable):
            _park(store)
        other = store.add_approval("session-two", "Write file?", tool_call_id="call-two")
        assert store.resolve(other.id, "allow")
        assert json.loads(path.read_text())["items"][0] == original
    assert store.pending() == [card]
    assert _park(store) == card
    assert InboxStore(path).get(other.id).resolution == "allow"


def test_vault_failure_cannot_create_or_resolve_an_approval_only_in_memory(tmp_path, monkeypatch):
    path = tmp_path / "inbox.json"
    store = InboxStore(path)
    card = _park(store)
    before = path.read_bytes()
    with monkeypatch.context() as patch:
        patch.setattr(google_grants, "_key", Mock(side_effect=RuntimeError("locked")))
        with pytest.raises(VaultUnavailable):
            store.resolve(card.id, "allow")
        with pytest.raises(VaultUnavailable):
            _park(store, call="another")
    assert path.read_bytes() == before
    assert store.pending() == [card]
    assert card.resolution is None
    assert store.resolve(card.id, "deny")


def test_legacy_approval_is_protected_on_load_and_never_mirrored(tmp_path):
    path = tmp_path / "inbox.json"
    legacy = InboxStore().add_approval("s", "Run `gmail_create_draft`?", body="old-preview")
    path.write_text(json.dumps({"items": [asdict(legacy)]}))
    store = InboxStore(path)
    assert store.pending() == [legacy]
    assert "old-preview" not in path.read_text()
    derived = store.add_approval("s", "Save reply?", data={"google_protected": True})
    sender = Mock()
    for item in (legacy, derived, _park(store)):
        assert is_google_approval(item)
        assert not deliver(item, InboxBinding("ops", "slack", "ops"), sender)
    sender.assert_not_called()


def test_swapped_approval_contents_cannot_be_authorized(tmp_path):
    path = tmp_path / "inbox.json"
    store = InboxStore(path)
    one = _park(store)
    two = _park(store, call="call-two")
    doc = json.loads(path.read_text())
    a, b = [item["data"] for item in doc["items"]]
    a["google_approval"], b["google_approval"] = b["google_approval"], a["google_approval"]
    path.write_text(json.dumps(doc))
    reloaded = InboxStore(path)
    assert not reloaded.pending()
    assert not reloaded.resolve(one.id, "allow")
    assert not reloaded.resolve(two.id, "allow")


async def test_google_cards_can_only_be_answered_in_app_even_with_a_bound_channel(tmp_path):
    from unittest.mock import AsyncMock

    from coworker.connectors.base import InteractionEvent, MessageEvent, SessionSource
    from coworker.interactions import encode
    from coworker.server.manager import SessionManager

    manager = SessionManager(data_dir=tmp_path)
    manager.inbox_routing.set_binding("default", channel="telegram", target="123")
    card = _park(manager.inbox)
    other = manager.inbox.add_approval("session-two", "Write file?")
    gateway = AsyncMock()
    manager.gateway = gateway
    try:
        await manager.mirror_inbox_item(card)
        gateway.deliver_interactive.assert_not_called()
        gateway.deliver.assert_not_called()
        await manager.mirror_inbox_item(other)
        gateway.deliver_interactive.assert_awaited_once()

        reply = MessageEvent(
            text=f"approve [ow:{card.id}]",
            source=SessionSource("telegram", "123", user_id="user"),
        )
        assert manager._resolve_inbox_reply(reply) is True
        assert card.state == "pending"
        await manager._on_interaction(
            InteractionEvent(
                platform="telegram",
                chat_id="123",
                message_id="1",
                value=encode(card.id, "allow"),
                user_id="user",
            )
        )
        assert card.state == "pending"
        assert manager.inbox.resolve(card.id, "deny")
    finally:
        manager.gateway = None
        await manager.aclose()
