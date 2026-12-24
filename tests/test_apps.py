"""Apps: one HTML file Mimi writes, the user runs inside MimiWork.

The store is a folder per app; the bridge's ask goes through the app's own model;
nothing with an external resource is accepted, because the sandbox would show a
blank page and nobody would know why.
"""

from __future__ import annotations

import json

import pytest
from helpers import CapturingProvider

from coworker.apps import AppStore, app_tools, validate_html
from coworker.apps.store import builtin_starters, pack, unpack
from coworker.providers.base import AssistantTurn
from coworker.server.manager import SessionManager

HTML = "<!doctype html><html><body><h1>Hi</h1><script>Mimi.ask('x')</script></body></html>"


def _manager(tmp_path, monkeypatch, provider=None) -> SessionManager:
    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    return SessionManager(data_dir=tmp_path / "data", provider=provider or CapturingProvider())


def test_an_app_round_trips_through_its_folder(tmp_path):
    store = AppStore(tmp_path / "apps")
    app = store.create(title="Translator", html=HTML, icon="🌐", description="Translates.")
    assert app.id.startswith("app-")
    assert (tmp_path / "apps" / app.id / "index.html").read_text() == HTML
    again = AppStore(tmp_path / "apps")
    assert [a.title for a in again.list()] == ["Translator"]
    assert again.html(app.id) == HTML
    assert again.delete(app.id) and again.list() == []


def test_apps_may_use_the_web_but_not_be_empty():
    assert validate_html('<script src="https://cdn.x/y.js"></script>') is None
    assert validate_html('<audio src="http://stream.example/radio.mp3"></audio>') is None
    assert validate_html("") is not None
    assert validate_html(HTML) is None
    assert validate_html('<a href="#top">ok</a><img src="data:image/png;base64,AA">') is None


def test_ids_that_are_not_ours_never_become_paths(tmp_path):
    store = AppStore(tmp_path / "apps")
    assert store.get("../../etc") is None
    assert store.html("app-zzzzzzzz") == ""
    assert store.delete("nope") is False


def test_a_small_change_edits_the_file_and_never_guesses_where(tmp_path):
    store = AppStore(tmp_path / "apps")
    create, update, _listing = app_tools(store)
    made = create(title="Cards [v1]", html=HTML)
    assert made["link"] == f"[Cards (v1)](app:{made['id']})"
    assert update(id=made["id"], edits=[{"find": "<h1>Hi</h1>", "replace": "<h1>Hello</h1>"}])["ok"]
    assert store.html(made["id"]) == HTML.replace("Hi", "Hello") and store.get(made["id"]).has_previous
    for bad in ({"find": "h1", "replace": "h2"}, {"find": "Goodbye", "replace": ""}, {"find": ""}, "Hi"):
        assert "Nothing was changed" in update(id=made["id"], edits=[bad])["error"]
    assert "error" in update(id="app-00000000", edits=[{"find": "a", "replace": "b"}])
    assert store.html(made["id"]) == HTML.replace("Hi", "Hello")
    assert update(id=made["id"], title="Cards")["title"] == "Cards"  # nothing about the page itself


def test_state_is_a_small_object_or_nothing(tmp_path):
    store = AppStore(tmp_path / "apps")
    app = store.create(title="T", html=HTML)
    assert store.state(app.id) == {}
    store.set_state(app.id, {"history": [1, 2]})
    assert store.state(app.id) == {"history": [1, 2]}
    with pytest.raises(ValueError):
        store.set_state(app.id, ["not", "an", "object"])  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        store.set_state(app.id, {"big": "x" * 300_000})


def test_the_tools_write_only_under_apps_and_remember_who_built_it(tmp_path):
    store = AppStore(tmp_path / "apps")
    create, update, listing = app_tools(store, session_id="sess-1")
    res = create(title="Cards", html=HTML, icon="🃏", description="Flashcards", model="a:b")
    assert res["ok"]
    app = store.get(res["id"])
    assert app.builder_session == "sess-1" and app.icon == "🃏" and app.model == "a:b"
    assert update(id=res["id"], html=HTML.replace("Hi", "Hello"), title="Cards 2")["ok"]
    assert "Hello" in store.html(res["id"]) and store.get(res["id"]).title == "Cards 2"
    assert "error" in update(id="app-00000000", html=HTML)
    assert "error" in create(title="Bad", html="")
    assert listing()["apps"][0]["title"] == "Cards 2"
    assert {p.name for p in (tmp_path / "apps").iterdir()} == {res["id"]}


def test_ask_uses_the_apps_own_model_and_counts_the_call(tmp_path, monkeypatch):
    provider = CapturingProvider([AssistantTurn(text="Bonjour", finish_reason="stop")])
    m = _manager(tmp_path, monkeypatch, provider)
    app = m.app_store.create(title="T", html=HTML, model="qualitati:mimi-hound")
    res = m.app_ask(app.id, "Translate: hello", system="Reply with the translation only.")
    assert res == {"ok": True, "text": "Bonjour"}
    assert provider.calls[0][0] == {"role": "system", "content": "Reply with the translation only."}
    assert m.app_store.get(app.id).asks == 1
    assert not m.app_ask(app.id, "")["ok"]
    assert not m.app_ask("app-00000000", "x")["ok"]
    assert not m.app_ask(app.id, "x" * 40_000)["ok"]


def test_an_app_hears_why_a_question_failed_in_plain_words(tmp_path, monkeypatch):
    class Broke(CapturingProvider):
        def complete(self, **_kw):
            raise RuntimeError("Error code: 402 - {'detail': {'code': 'INSUFFICIENT_CREDITS'}}")

    m = _manager(tmp_path, monkeypatch, Broke())
    app = m.app_store.create(title="T", html=HTML)
    assert "balance is empty" in m.app_ask(app.id, "Hello")["error"]


def test_a_copy_keeps_its_model_but_does_not_inherit_usage_or_saved_values(tmp_path, monkeypatch):
    provider = CapturingProvider([AssistantTurn(text=" ", finish_reason="stop")])
    m = _manager(tmp_path, monkeypatch, provider)
    original = m.app_store.create(title="T", html=HTML, model="qualitati:mimi-hound")
    m.app_store.set_state(original.id, {"last": "private text"})
    copy = m.import_app({"title": "T (copy)", "html": HTML, "model": original.model})["app"]
    assert copy["id"] != original.id and copy["model"] == original.model
    assert m.app_store.state(copy["id"]) == {}
    assert "empty answer" in m.app_ask(copy["id"], "Hello")["error"]
    assert m.app_store.get(copy["id"]).asks == 0


def test_import_export_is_one_share_file(tmp_path, monkeypatch):
    m = _manager(tmp_path, monkeypatch)
    res = m.import_app({"title": "Shared", "icon": "🔁", "description": "d", "html": HTML})
    assert res["ok"]
    app = m.app_store.get(res["app"]["id"])
    text = pack(app, HTML)
    manifest, html = unpack(text)
    assert manifest["title"] == "Shared" and manifest["mimiwork_app"] == 1 and html == HTML
    assert unpack(HTML) == ({}, HTML)
    # Import hands the server the file as it is; it carries its own name, icon and description.
    back = m.import_app({"title": "Shared.mimiapp", "html": text})["app"]
    assert (back["title"], back["icon"], back["description"]) == ("Shared", "🔁", "d")
    assert m.get_app(back["id"])["html"] == HTML
    assert m.import_app({"title": "word-count", "html": HTML})["app"]["title"] == "word-count"
    assert not m.import_app({"title": "x", "html": ""})["ok"]


def test_the_starters_are_valid_apps():
    starters = builtin_starters()
    assert {s["title"] for s in starters} >= {"Translator", "Rewrite in my voice"}
    for s in starters:
        assert validate_html(s["html"]) is None
        assert "Mimi.ask(" in s["html"]


def test_rest_shapes(tmp_path, monkeypatch):
    m = _manager(tmp_path, monkeypatch)
    created = m.import_app({"title": "T", "html": HTML})["app"]
    assert m.list_apps()["apps"][0]["id"] == created["id"]
    got = m.get_app(created["id"])
    assert got["ok"] and got["html"] == HTML
    assert m.update_app(created["id"], {"title": "New", "model": "x:y"})["app"]["model"] == "x:y"
    assert m.update_app(created["id"], {"model": ""})["app"]["model"] is None
    assert m.set_app_state(created["id"], {"a": 1})["ok"]
    assert m.app_state(created["id"])["state"] == {"a": 1}
    assert not m.set_app_state(created["id"], "nope")["ok"]
    assert m.delete_app(created["id"])["ok"]
    assert m.get_app(created["id"]) == {"ok": False, "error": "not found"}
    assert json.dumps(m.list_apps()) == '{"apps": []}'


# -- versions, opening line, the gallery (Coze-inspired, owner ask 2026-09-02) ----------


def test_an_update_keeps_the_previous_file_and_undo_swaps_them(tmp_path):
    store = AppStore(tmp_path / "apps")
    app = store.create(title="T", html=HTML)
    assert store.get(app.id).has_previous is False
    with pytest.raises(ValueError):
        store.revert(app.id)  # nothing to go back to yet
    store.set_html(app.id, HTML.replace("Hi", "Second"))
    assert store.get(app.id).has_previous is True
    store.revert(app.id)
    assert "<h1>Hi</h1>" in store.html(app.id), "undo brings the first version back"
    store.revert(app.id)
    assert "<h1>Second</h1>" in store.html(app.id), "undo again is redo"


def test_the_opening_line_and_suggestions_round_trip_and_are_capped(tmp_path, monkeypatch):
    m = _manager(tmp_path, monkeypatch)
    res = m.import_app(
        {"title": "T", "html": HTML, "intro": "Paste a paragraph to start.", "suggestions": ["a", "", "b"] + ["x"] * 9}
    )
    app = res["app"]
    assert app["intro"] == "Paste a paragraph to start."
    assert app["suggestions"] == ["a", "b", "x", "x", "x", "x"], "blanks dropped, six at most"
    got = m.update_app(app["id"], {"suggestions": "nope"})["app"]
    assert got["suggestions"] == []
    pack_text = pack(m.app_store.get(app["id"]), HTML)
    manifest, _ = unpack(pack_text)
    assert manifest["intro"] == "Paste a paragraph to start." and manifest["suggestions"] == []
    assert m.revert_app(app["id"]) == {"ok": False, "error": "there is no earlier version to go back to"}
    m.update_app(app["id"], {"html": HTML.replace("Hi", "v2")})
    assert "<h1>Hi</h1>" in m.revert_app(app["id"])["html"]


def test_the_gallery_has_categorised_working_templates():
    starters = builtin_starters()
    assert len(starters) >= 8
    assert {s["category"] for s in starters} >= {"Writing", "Research", "Teaching", "Meetings", "Everyday"}
    for s in starters:
        assert validate_html(s["html"]) is None, s["name"]
        assert "Mimi.ask(" in s["html"], s["name"]
        assert s["intro"] and 2 <= len(s["suggestions"]) <= 6, s["name"]
        assert "Mimi.onSuggestion" in s["html"], s["name"]
    assert [s["category"] for s in starters] == sorted(s["category"] for s in starters)


def test_an_app_saves_a_text_file_into_downloads_but_nothing_runnable(tmp_path, monkeypatch):
    from pathlib import Path

    m = _manager(tmp_path, monkeypatch)
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    app = m.app_store.create(title="Cal", html=HTML)
    ics = "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n"
    r = m.save_app_file(app.id, "../../Team meeting.ics", ics)
    assert r["ok"], r
    p = Path(r["path"])
    assert p.parent == tmp_path / "home" / "Downloads" and p.name == "Team-meeting.ics"
    assert p.read_bytes() == ics.encode()
    assert Path(m.save_app_file(app.id, "Team meeting.ics", "x")["path"]).name == "Team-meeting-2.ics"
    assert not m.save_app_file(app.id, "run.command", "echo hi")["ok"]
    assert not m.save_app_file(app.id, "big.txt", "x" * (2 * 1024 * 1024 + 1))["ok"]
    assert not m.save_app_file("app-missing", "a.ics", "x")["ok"]


def test_the_radio_app_is_installed_once_on_first_run(tmp_path, monkeypatch):
    monkeypatch.setenv("COWORKER_SEED_BUILTIN_APPS", "1")
    store = AppStore(tmp_path / "apps", seed_builtin=True)
    (radio,) = store.list()
    assert radio.title == "Radio" and radio.icon == "mic" and len(radio.suggestions) == 4
    assert "bbc_world_service" in store.html(radio.id)
    # Deleting it is respected: a restart does not bring it back.
    store.delete(radio.id)
    assert AppStore(tmp_path / "apps", seed_builtin=True).list() == []
    # The plain constructor (tests, tools) never seeds.
    assert AppStore(tmp_path / "apps2").list() == []
