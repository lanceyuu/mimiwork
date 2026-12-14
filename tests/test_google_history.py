"""Use the ephemeral OS key fixture and generated content. No account is involved."""

from __future__ import annotations

import json
from unittest.mock import Mock

import pytest

from coworker import google_grants
from coworker.conversations import ConversationStore
from coworker.google_grants import VaultUnavailable
from coworker.sessions import SessionRecord

_MARKER = "private-orchard-7fb9"


def _record(sid="chat", tool="gmail_get_message"):
    return SessionRecord(
        session_id=sid,
        workspace="/example",
        mode="interactive",
        model="local",
        title=_MARKER + " title",
        messages=[
            {"role": "user", "content": "Read the sample"},
            {"role": "assistant", "tool_calls": [{"id": "id", "function": {"name": tool}}]},
            {"role": "tool", "tool_call_id": "id", "content": _MARKER},
            {"role": "assistant", "content": _MARKER + " summary"},
        ],
        grants={"commands": [_MARKER]},
        extra_roots=[{"path": "/test", "label": _MARKER}],
        compaction={"summary": _MARKER},
    )


def _prepare(store, index=1, name="gmail_get_message"):
    return store.prepare_tool_run(
        "chat",
        index,
        0,
        call_id="id",
        tool_name=name,
        arguments_hash="hash",
        recovery_policy="replay_safe",
    )


def _assert_private(path):
    for file in path.rglob("*"):
        if file.is_file():
            assert _MARKER.encode() not in file.read_bytes(), file.name


@pytest.mark.parametrize("tool", ["gmail_get_message", "drive_read_file"])
def test_google_turns_survive_append_reopen_rename_and_fork_without_readable_copies(tmp_path, tool):
    store = ConversationStore(tmp_path)
    record = _record(tool=tool)
    store.save(record)
    assert store.is_google_protected("chat")
    store.set_auto_title("chat", _MARKER + " generated")
    assert store.display_title("chat") == _MARKER + " generated"
    assert store.title_state("chat")["auto_title"] == _MARKER + " generated"
    store.rename("chat", _MARKER + " manual")
    store.set_origin("chat", "fork", _MARKER)
    store.set_extra_roots("chat", record.extra_roots)
    record.messages.append({"role": "assistant", "content": _MARKER + " continued"})
    store.save(record)
    store.close()
    _assert_private(tmp_path)

    store = ConversationStore(tmp_path)
    replayed = store.load("chat")
    assert replayed.messages == record.messages
    assert replayed.title == store.list()[0].title == _MARKER + " manual"
    assert replayed.origin_label == store.list()[0].origin_label == _MARKER
    assert replayed.compaction == record.compaction
    assert replayed.grants == record.grants
    assert replayed.extra_roots == record.extra_roots
    replayed.messages = replayed.messages[-1:]
    store.save(replayed)
    fork = store.fork("chat")
    assert store.is_google_protected(fork)
    assert store.load(fork).messages == replayed.messages
    assert store.load(fork).origin_label == replayed.title
    assert store.delete("chat")
    assert not store.is_google_protected("chat")
    _assert_private(tmp_path)


def test_the_first_google_intent_also_protects_later_results_and_denials_after_restart(tmp_path):
    store = ConversationStore(tmp_path)
    assert _prepare(store)["state"] == "prepared"
    store.start_tool_run("chat", 1, 0)
    store.finish_tool_run("chat", 1, 0, result=_MARKER, result_status="ok")
    _prepare(store, 2, "read_file")
    store.cancel_tool_run("chat", 2, 0, reason=_MARKER, result_status="denied")
    store.close()
    _assert_private(tmp_path)

    store = ConversationStore(tmp_path)
    assert store.is_google_protected("chat")
    assert _prepare(store)["result"] == _MARKER
    denied = store.get_tool_run("chat", 2, 0)
    assert json.loads(denied["result"])["reason"] == _MARKER
    assert denied["state"] == "failed"
    store.save(_record(tool="read_file"))
    _assert_private(tmp_path)


def test_locked_history_is_preserved_and_unrelated_chats_remain_usable(tmp_path, monkeypatch):
    store = ConversationStore(tmp_path)
    record = _record()
    store.save(record)
    _prepare(store)
    store.start_tool_run("chat", 1, 0)
    store.close()
    with monkeypatch.context() as patch:
        patch.setattr(google_grants, "_key", Mock(side_effect=RuntimeError("locked")))
        store = ConversationStore(tmp_path)
        assert store.list()[0].title == "Locked conversation"
        assert store.summary("chat")["title"] == "Locked conversation"
        for action in [
            lambda: store.load("chat"),
            lambda: store.protect_google("chat"),
            lambda: store.rename("chat", "new title"),
            lambda: store.save(_record(tool="read_file")),
            lambda: store.finish_tool_run("chat", 1, 0, result=_MARKER, result_status="ok"),
            lambda: store.protect_google("before_first_call"),
        ]:
            with pytest.raises(VaultUnavailable):
                action()
        ordinary = SessionRecord(
            "ordinary",
            "/example",
            "local",
            "interactive",
            messages=[{"role": "user", "content": "Hello"}],
        )
        store.save(ordinary)
        assert store.load("ordinary").messages == ordinary.messages
        assert not store.is_google_protected("ordinary")
    assert store.load("chat").messages == record.messages
    assert store.load("chat").title == record.title
    assert store.get_tool_run("chat", 1, 0)["state"] == "running"
    _assert_private(tmp_path)


def test_a_google_call_upgrades_earlier_text_and_journal_entries_in_the_same_chat(tmp_path):
    store = ConversationStore(tmp_path)
    record = _record(tool="read_file")
    store.save(record)
    _prepare(store, 1, "read_file")
    store.start_tool_run("chat", 1, 0)
    store.finish_tool_run("chat", 1, 0, result=_MARKER, result_status="ok")
    assert not store.is_google_protected("chat")
    _prepare(store, 2, "drive_read_file")
    assert store.get_tool_run("chat", 1, 0)["result"] == _MARKER
    assert store.load("chat").messages == record.messages
    _assert_private(tmp_path)


@pytest.mark.parametrize("source", ["transcript", "journal", "inline"])
def test_legacy_content_can_be_upgraded_after_an_initially_locked_restart(
    tmp_path, monkeypatch, source
):
    store = ConversationStore(tmp_path)
    record = _record(tool="read_file")
    store.save(record)
    store._conn.execute("DELETE FROM store_meta WHERE key='google_history_v1'")
    if source == "journal":
        _prepare(store, 1, "read_file")
        store.start_tool_run("chat", 1, 0)
        store.finish_tool_run("chat", 1, 0, result=_MARKER, result_status="ok")
        store._conn.execute("UPDATE tool_runs SET tool_name='gmail_get_message'")
    elif source == "inline":
        record = _record()
        store._file("chat").unlink()
        store._conn.execute("UPDATE sessions SET messages=?", (json.dumps(record.messages),))
    else:
        record = _record()
        store._file("chat").write_text("".join(json.dumps(m) + "\n" for m in record.messages))
    store._conn.commit()
    store.close()
    with monkeypatch.context() as patch:
        patch.setattr(google_grants, "_key", Mock(side_effect=RuntimeError("locked")))
        store = ConversationStore(tmp_path)
        assert store.is_google_protected("chat")
        with pytest.raises(VaultUnavailable):
            store.load("chat")
        assert store.list()[0].title == "Locked conversation"
    assert store.load("chat").messages == record.messages
    if source == "journal":
        assert store.get_tool_run("chat", 1, 0)["result"] == _MARKER
    _assert_private(tmp_path)


def test_individual_batches_cannot_be_substituted_across_conversations_or_positions(tmp_path):
    store = ConversationStore(tmp_path)
    record = _record()
    store.save(record)
    record.messages.append({"role": "user", "content": "One more question"})
    store.save(record)
    other = _record(sid="other")
    store.save(other)
    path = store._file("chat")
    batches = path.read_bytes().splitlines(keepends=True)
    for modified in (batches[::-1], [store._file("other").read_bytes()], [b'{"role":"user"}\n']):
        path.write_bytes(b"".join(modified))
        with pytest.raises(VaultUnavailable):
            store.load("chat")


def test_a_torn_encrypted_tail_can_be_repaired_without_exposing_the_valid_prefix(tmp_path):
    store = ConversationStore(tmp_path)
    record = _record()
    store.save(record)
    with store._file("chat").open("ab") as stream:
        stream.write(b'{"_google_messages_v1":"torn')
    assert store.load("chat").messages == record.messages
    record.messages.append({"role": "assistant", "content": _MARKER})
    store.save(record)
    assert store.load("chat").messages == record.messages
    _assert_private(tmp_path)


def test_a_replaced_vault_key_cannot_overwrite_saved_titles_or_journal_results(
    tmp_path, monkeypatch
):
    store = ConversationStore(tmp_path)
    record = _record()
    store.save(record)
    _prepare(store)
    store.start_tool_run("chat", 1, 0)
    with monkeypatch.context() as patch:
        patch.setattr(google_grants, "_key", lambda create: b"x" * 32)
        with pytest.raises(VaultUnavailable):
            store.rename("chat", "replacement")
        with pytest.raises(VaultUnavailable):
            store.finish_tool_run("chat", 1, 0, result=_MARKER, result_status="ok")
    assert store.load("chat").title == record.title
    assert store.get_tool_run("chat", 1, 0)["state"] == "running"


def test_an_interrupted_upgrade_retries_after_atomic_replacement_and_sql_rollback(
    tmp_path, monkeypatch
):
    store = ConversationStore(tmp_path)
    record = _record(tool="read_file")
    store.save(record)
    original = store._write_all

    def stop_after_replace(sid, messages):
        original(sid, messages)
        raise OSError("simulated interruption")

    with monkeypatch.context() as patch:
        patch.setattr(store, "_write_all", stop_after_replace)
        with pytest.raises(OSError):
            store.protect_google("chat")
        assert store.is_google_protected("chat")
    store.close()
    store = ConversationStore(tmp_path)
    assert store.load("chat").messages == record.messages
    assert store.load("chat").title == record.title
    _assert_private(tmp_path)


def test_first_startup_preserves_ordinary_legacy_chats_beside_an_upgraded_conversation(tmp_path):
    store = ConversationStore(tmp_path)
    ordinary = SessionRecord(
        "plain",
        "/example",
        "local",
        "interactive",
        messages=[{"role": "user", "content": "Open the workbook"}],
    )
    store.save(ordinary)
    store.save(_record(tool="read_file"))
    store._conn.execute("DELETE FROM store_meta WHERE key='google_history_v1'")
    store._conn.execute(
        "UPDATE sessions SET messages = ?, title = NULL, n_msgs = 0 WHERE session_id='plain'",
        (json.dumps(ordinary.messages),),
    )
    store._file("plain").unlink()
    record = _record()
    store._file("chat").write_text("".join(json.dumps(m) + "\n" for m in record.messages))
    store._conn.commit()
    store.close()
    store = ConversationStore(tmp_path)
    assert store.load("plain").messages == ordinary.messages
    assert store.load("plain").title == "Open the workbook"
    assert not store.is_google_protected("plain")
    assert store.load("chat").messages == record.messages
    assert store.is_google_protected("chat")
    encrypted = store._file("chat").read_bytes()
    store.close()
    store = ConversationStore(tmp_path)
    assert store._file("chat").read_bytes() == encrypted
    assert store.load("chat").messages == record.messages
    _assert_private(tmp_path)
