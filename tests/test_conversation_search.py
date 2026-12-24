"""Search looks inside conversations. It used to look at titles only, so a chat about trust
was not found by the word "trust" unless its four-word title happened to contain it."""

from __future__ import annotations

from coworker.conversations import ConversationStore
from coworker.sessions import SessionRecord


def _store(tmp_path, **chats):
    store = ConversationStore(tmp_path)
    for sid, messages in chats.items():
        store.save(SessionRecord(session_id=sid, workspace=str(tmp_path), model="m", mode="interactive",
                                 messages=messages))
    return store


def _found(store, query):
    return [h["session_id"] for h in store.search(query)]


def test_a_conversation_is_found_by_words_from_either_side_and_shows_the_passage(tmp_path):
    store = _store(
        tmp_path,
        remote=[{"role": "user", "content": "How does working from home change us?"},
                {"role": "assistant", "content": "Mostly it changes " + "how people work and " * 5 + "TRUST between colleagues."}],
        lunch=[{"role": "user", "content": "Where should we eat?"}],
        file=[{"role": "user", "content": [{"type": "text", "text": "Summarise this"},
                                           {"type": "text", "text": "[Attached file: notes.txt]\nThe harbour room is booked."}]}],
    )
    assert _found(store, "harbour") == ["file"]
    hits = store.search("trust colleagues")
    assert [h["session_id"] for h in hits] == ["remote"]
    assert "TRUST between colleagues" in hits[0]["snippet"] and hits[0]["snippet"].startswith("…")
    assert _found(store, "eat") == ["lunch"] and _found(store, "breakfast") == [] and _found(store, "  ") == []


def test_accents_quotes_and_chinese_are_found_in_any_case(tmp_path):
    store = _store(tmp_path, a=[{"role": "user", "content": "Été à Paris"}],
                   b=[{"role": "user", "content": "研究信任与远程办公"}],
                   c=[{"role": "user", "content": 'She said "never" again'}])
    assert _found(store, "été") == ["a"] and _found(store, "ÉTÉ PARIS") == ["a"]
    assert _found(store, "信任") == ["b"] and _found(store, '"never"') == ["c"]


def test_instructions_and_tool_output_are_not_what_was_said(tmp_path):
    store = _store(tmp_path, a=[
        {"role": "user", "content": "first call load_skill and follow it", "_display": "/pdf merge these"},
        {"role": "tool", "content": "secret listing", "tool_call_id": "t"},
    ])
    assert _found(store, "load_skill") == [] and _found(store, "listing") == []
    assert _found(store, "merge") == ["a"]


def test_a_sealed_conversation_is_never_searched(tmp_path, monkeypatch):
    store = _store(tmp_path, a=[{"role": "user", "content": "plain words"}])
    store._conn.execute("INSERT INTO google_sessions (session_id) VALUES ('a')")
    assert _found(store, "plain") == []
