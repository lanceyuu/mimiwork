"""P6 gate tests — server: OpenAI-compatible endpoint, WS session API, REST."""

from __future__ import annotations

import asyncio

import pytest
from fastapi.testclient import TestClient

from coworker.providers import (
    AssistantTurn,
    ModelCapabilities,
    ProviderClient,
    ToolCall,
)
from coworker.server import SessionManager, create_app
from coworker.sessions import SessionRecord


class ScriptedProvider(ProviderClient):
    """A ProviderClient that returns queued AssistantTurns (streams via base default)."""

    def __init__(self, turns):
        self._turns = list(turns)

    def complete(self, *, model, messages, tools=None, **settings):
        return self._turns.pop(0)

    def capabilities(self, model):
        return ModelCapabilities()


def _text(text):
    return AssistantTurn(text=text, finish_reason="stop")


def _tool(name, args, call_id="call_1"):
    return AssistantTurn(tool_calls=[ToolCall(id=call_id, name=name, arguments=args)])


def _client(tmp_path, turns):
    manager = SessionManager(workspace=tmp_path, provider=ScriptedProvider(turns))
    return TestClient(create_app(manager))


# -- REST -----------------------------------------------------------------------


def test_chat_completions_openai_shape(tmp_path):
    client = _client(tmp_path, [_text("hello world")])
    resp = client.post(
        "/v1/chat/completions",
        json={"model": "gpt-5.5", "messages": [{"role": "user", "content": "hi"}]},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["object"] == "chat.completion"
    assert body["choices"][0]["message"]["content"] == "hello world"
    assert body["choices"][0]["finish_reason"] == "stop"


def test_agents_and_memory_rest(tmp_path):
    client = _client(tmp_path, [])
    agents = client.get("/v1/agents").json()["agents"]
    # The picker lists enabled+surfaced personas — a fresh install is cowork-only
    # (non-default personas ship disabled, opt-in from Settings ▸ Personas).
    names = [a["name"] for a in agents]
    assert names == ["cowork"]
    assert "skills" in client.get("/v1/skills").json()  # catalog (may be empty)

    added = client.post("/v1/memory", json={"content": "prefer pathlib"}).json()
    assert added["content"] == "prefer pathlib"
    assert any(
        m["content"] == "prefer pathlib"
        for m in client.get("/v1/memory").json()["memory"]
    )


def test_disable_persona_archives_its_sessions(tmp_path):
    """Disable = "put this coworker and its history away". With the builtin surfaces
    collapsed to the single Cowork, this now applies to INSTALLED personas: their real
    sessions archive atomically server-side, internal __run__ threads and the Cowork
    default are untouched, and re-enable never unarchives."""
    from test_persona_loading import THIRD_PARTY

    manager = SessionManager(workspace=tmp_path, provider=ScriptedProvider([]))
    vendor = tmp_path / "vendor"
    vendor.mkdir()
    (vendor / "acme.md").write_text(THIRD_PARTY, encoding="utf-8")
    manager.personas.install_from_dir(str(vendor))
    manager.personas.set_enabled("acme-ops", True)
    store = manager.session_store

    def mk(sid, agent):
        store.save(
            SessionRecord(
                session_id=sid,
                workspace=str(tmp_path),
                model="m",
                mode="interactive",
                agent=agent,
            )
        )

    mk("acme-a", "acme-ops")
    mk("acme-b", "acme-ops")
    mk("acme-old", "acme-ops")
    store.set_flags(
        "acme-old", archived=True
    )  # already archived — must not be re-counted
    mk("cowork-a", "cowork")
    mk("__run__r1", "acme-ops")  # internal automation thread — never touched

    client = TestClient(create_app(manager))
    body = client.post("/v1/personas/acme-ops", json={"enabled": False}).json()
    assert body["ok"] is True
    assert body["archived_sessions"] == 2
    assert store.load("acme-a").archived and store.load("acme-b").archived
    assert store.load("cowork-a").archived is False
    assert store.load("__run__r1").archived is False

    # Re-enable brings the persona back but never rewrites the user's archive state.
    client.post("/v1/personas/acme-ops", json={"enabled": True})
    assert store.load("acme-a").archived

    # The dedicated §5/§8 enable route shares the same semantic.
    mk("acme-c", "acme-ops")
    client.post("/v1/personas/acme-ops/enable", json={"enabled": False})
    assert store.load("acme-c").archived


def test_connector_tool_settings_and_audit_rest(tmp_path):
    client = _client(tmp_path, [])
    connectors = {
        c["name"]: c for c in client.get("/v1/connectors").json()["connectors"]
    }
    assert any(t["name"] == "browser_open_url" for t in connectors["browser"]["tools"])

    res = client.patch(
        "/v1/connectors/browser/tools", json={"enabled": {"browser_open_url": False}}
    ).json()
    assert res["ok"] is True
    connectors = {
        c["name"]: c for c in client.get("/v1/connectors").json()["connectors"]
    }
    browser_tools = {t["name"]: t for t in connectors["browser"]["tools"]}
    assert browser_tools["browser_open_url"]["enabled"] is False

    assert client.get("/v1/audit", params={"session_id": "none"}).json()["events"] == []
    assert client.get("/v1/browser/state").json()["status"] in {
        "closed",
        "open",
        "error",
    }


def test_artifacts_list_and_read_previewable_files(tmp_path):
    (tmp_path / "brief.md").write_text("# Brief\n\nHello", encoding="utf-8")
    (tmp_path / "page.html").write_text("<h1>Preview</h1>", encoding="utf-8")
    (tmp_path / ".secret.md").write_text("hidden", encoding="utf-8")
    (tmp_path / "node_modules").mkdir()
    (tmp_path / "node_modules" / "noise.md").write_text("skip", encoding="utf-8")

    client = _client(tmp_path, [])
    artifacts = client.get("/v1/sessions/unknown/artifacts").json()["artifacts"]
    by_path = {a["path"]: a for a in artifacts}

    assert by_path["brief.md"]["kind"] == "markdown"
    assert by_path["page.html"]["kind"] == "html"
    assert ".secret.md" not in by_path
    assert "node_modules/noise.md" not in by_path

    md = client.get(
        "/v1/sessions/unknown/artifacts/read", params={"path": "brief.md"}
    ).json()
    assert md["ok"] is True
    assert md["kind"] == "markdown"
    assert md["content"].startswith("# Brief")

    html = client.get(
        "/v1/sessions/unknown/artifacts/read", params={"path": "page.html"}
    ).json()
    assert html["ok"] is True
    assert html["kind"] == "html"
    assert "<h1>Preview</h1>" in html["content"]


def test_artifact_read_folder_returns_listing(tmp_path):
    """A linked directory (e.g. a skill package dir) renders as a listing, never a dead
    'not found' (owner report 2026-07-27). Dirs first, then files, sizes on files only."""
    pkg = tmp_path / "directory-statistics"
    pkg.mkdir()
    (pkg / "SKILL.md").write_text("---\nname: x\n---\nbody", encoding="utf-8")
    (pkg / "stats.py").write_text("print(1)", encoding="utf-8")
    (pkg / "examples").mkdir()

    client = _client(tmp_path, [])
    res = client.get(
        "/v1/sessions/unknown/artifacts/read", params={"path": "directory-statistics"}
    ).json()
    assert res["ok"] is True and res["kind"] == "folder"
    names = [e["name"] for e in res["entries"]]
    assert names == ["examples", "SKILL.md", "stats.py"]  # dirs first, then files by name
    assert res["entries"][0]["dir"] is True
    assert res["entries"][2]["size"] > 0

    # A genuinely missing path keeps a friendly, non-jargon error.
    missing = client.get(
        "/v1/sessions/unknown/artifacts/read", params={"path": "nope.md"}
    ).json()
    assert missing["ok"] is False
    assert "moved or deleted" in missing["error"]


def test_artifact_read_rejects_path_escape(tmp_path):
    client = _client(tmp_path, [])
    escaped = client.get(
        "/v1/sessions/unknown/artifacts/read", params={"path": "../outside.md"}
    ).json()
    assert escaped["ok"] is False
    assert "escapes" in escaped["error"]


def test_sessions_hide_scheduled_internal_runs(tmp_path):
    manager = SessionManager(workspace=tmp_path, provider=ScriptedProvider([]))
    manager.session_store.save(
        SessionRecord(
            session_id="normal",
            workspace=str(tmp_path),
            model="gpt-5.5",
            mode="interactive",
            messages=[{"role": "user", "content": "normal task"}],
            title="Normal task",
            agent="cowork",
        )
    )
    manager.session_store.save(
        SessionRecord(
            session_id="__run__daily-news-1",
            workspace=str(tmp_path),
            model="gpt-5.5",
            mode="interactive",
            messages=[{"role": "user", "content": "scheduled run"}],
            title="Daily news briefing",
            agent="cowork",
        )
    )
    manager.session_store.save(
        SessionRecord(
            session_id="__task__daily-news",
            workspace=str(tmp_path),
            model="gpt-5.5",
            mode="interactive",
            messages=[{"role": "user", "content": "scheduled task"}],
            title="Daily news briefing",
            agent="cowork",
        )
    )
    client = TestClient(create_app(manager))
    session_ids = {
        s["session_id"] for s in client.get("/v1/sessions").json()["sessions"]
    }
    assert "normal" in session_ids
    assert "__run__daily-news-1" not in session_ids
    assert "__task__daily-news" not in session_ids


def test_sessions_can_be_renamed_and_deleted(tmp_path):
    manager = SessionManager(workspace=tmp_path, provider=ScriptedProvider([]))
    manager.session_store.save(
        SessionRecord(
            session_id="rename-me",
            workspace=str(tmp_path),
            model="gpt-5.5",
            mode="interactive",
            messages=[{"role": "user", "content": "original"}],
            title="Original title",
            agent="cowork",
        )
    )
    client = TestClient(create_app(manager))

    renamed = client.patch(
        "/v1/sessions/rename-me", json={"title": "  Better title  "}
    ).json()
    assert renamed["ok"] is True
    sessions = client.get("/v1/sessions").json()["sessions"]
    assert any(
        s["session_id"] == "rename-me" and s["title"] == "Better title"
        for s in sessions
    )

    deleted = client.delete("/v1/sessions/rename-me").json()
    assert deleted["ok"] is True
    sessions = client.get("/v1/sessions").json()["sessions"]
    assert all(s["session_id"] != "rename-me" for s in sessions)
    assert client.get("/v1/sessions/rename-me/messages").json()["messages"] == []


def test_sessions_can_be_pinned_and_archived(tmp_path):
    manager = SessionManager(workspace=tmp_path, provider=ScriptedProvider([]))
    for sid in ("older", "newer"):
        manager.session_store.save(
            SessionRecord(
                session_id=sid,
                workspace=str(tmp_path),
                model="gpt-5.5",
                mode="interactive",
                messages=[{"role": "user", "content": sid}],
                agent="cowork",
            )
        )
    client = TestClient(create_app(manager))

    assert (
        client.patch("/v1/sessions/older", json={"pinned": True}).json()["ok"] is True
    )
    sessions = client.get("/v1/sessions").json()["sessions"]
    assert sessions[0]["session_id"] == "older" and sessions[0]["pinned"] is True

    assert (
        client.patch("/v1/sessions/newer", json={"archived": True}).json()["ok"] is True
    )
    by_id = {s["session_id"]: s for s in client.get("/v1/sessions").json()["sessions"]}
    assert by_id["newer"]["archived"] is True

    assert (
        client.patch("/v1/sessions/older", json={"pinned": False}).json()["ok"] is True
    )
    assert (
        client.patch("/v1/sessions/newer", json={"archived": False}).json()["ok"]
        is True
    )
    by_id = {s["session_id"]: s for s in client.get("/v1/sessions").json()["sessions"]}
    assert by_id["older"]["pinned"] is False and by_id["newer"]["archived"] is False


# -- WebSocket ------------------------------------------------------------------


def _drain(ws, on_permission=None):
    """Collect event types until turn_done; optionally answer permission_required."""
    types = []
    while True:
        event = ws.receive_json()
        types.append(event["type"])
        if event["type"] == "permission_required" and on_permission:
            ws.send_json({"type": "approval", "decision": on_permission})
        if event["type"] == "turn_done":
            return types


def test_ws_simple_turn(tmp_path):
    client = _client(tmp_path, [_text("done thinking")])
    with client.websocket_connect("/ws/session/s1") as ws:
        assert ws.receive_json()["type"] == "ready"
        ws.send_json({"type": "user_message", "text": "hello"})
        types = _drain(ws)
        assert "assistant_message" in types
        assert "turn_end" in types


def test_ws_rejects_oversized_message(tmp_path):
    from coworker.attachments import MAX_ATTACHMENTS
    from coworker.server import app as app_mod

    client = _client(tmp_path, [_text("should not run")])
    with client.websocket_connect("/ws/session/big") as ws:
        assert ws.receive_json()["type"] == "ready"

        # Oversized text → single input-rejected frame, no turn runs.
        ws.send_json(
            {"type": "user_message", "text": "x" * (app_mod._MAX_MESSAGE_TEXT_CHARS + 1)}
        )
        evt = ws.receive_json()
        assert evt["type"] == "input_rejected"
        assert "too long" in evt["data"]["error"].lower()

        # The ingress cap is the same cap the attachment builder enforces.
        assert app_mod._MAX_ATTACHMENTS == MAX_ATTACHMENTS
        ws.send_json(
            {
                "type": "user_message",
                "text": "hi",
                "attachments": ["a"] * (app_mod._MAX_ATTACHMENTS + 1),
            }
        )
        evt = ws.receive_json()
        assert evt["type"] == "input_rejected"
        assert "attachment" in evt["data"]["error"].lower()

        # A normal message still works afterwards (the socket wasn't torn down).
        ws.send_json({"type": "user_message", "text": "hello"})
        assert "turn_done" in _drain(ws)


def test_ws_accepts_an_office_file_attachment(tmp_path):
    """Dropping an .xlsx sends kind="file" (the GUI has since 2026-08-20). The ingress
    gate rejected it as "Invalid attachment kind." while everything downstream — saving
    it into the workspace, pointing the agent's Office tools at it — was ready and
    waiting. The owner hit it twice (a .docx, then an .xlsx on 2026-08-25)."""
    import base64

    client = _client(tmp_path, [_text("read it")])
    payload = base64.b64encode(b"PK\x03\x04fake-xlsx").decode()
    with client.websocket_connect("/ws/session/xlsx") as ws:
        assert ws.receive_json()["type"] == "ready"
        ws.send_json(
            {
                "type": "user_message",
                "text": "analyse this",
                "attachments": [
                    {
                        "kind": "file",
                        "name": "survey.xlsx",
                        "mime": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                        "data_url": f"data:application/vnd.ms-excel;base64,{payload}",
                    }
                ],
            }
        )
        types = _drain(ws)
        assert "input_rejected" not in types  # the whole bug, in one line
        assert "turn_done" in types

    # The file lands IN the session's folder, visible next to the user's documents —
    # not in a hidden .coworker/attachments temp dir (owner ask 2026-08-26: the
    # reworked copy is worth keeping, so it belongs where their files live).
    assert (tmp_path / "survey.xlsx").read_bytes() == b"PK\x03\x04fake-xlsx"
    assert not (tmp_path / ".coworker" / "attachments").exists()

    # A malformed kind="file" is still refused — the gate opened, it didn't vanish.
    with client.websocket_connect("/ws/session/xlsx2") as ws:
        assert ws.receive_json()["type"] == "ready"
        ws.send_json(
            {
                "type": "user_message",
                "text": "x",
                "attachments": [{"kind": "file", "name": "a.xlsx", "data_url": "https://x/"}],
            }
        )
        assert ws.receive_json()["type"] == "input_rejected"


def test_ws_rejects_malformed_payloads_without_killing_socket(tmp_path):
    client = _client(tmp_path, [_text("normal")])
    with client.websocket_connect("/ws/session/malformed") as ws:
        assert ws.receive_json()["type"] == "ready"

        invalid = [
            [],
            {"type": "user_message", "text": ["not", "text"]},
            {"type": "user_message", "text": "x", "attachments": {}},
            {
                "type": "user_message",
                "text": "x",
                "attachments": [{"kind": "image", "data_url": "https://example.com/x"}],
            },
            {"type": "set_model", "model": {"unexpected": True}},
            {"type": "unknown"},
        ]
        for payload in invalid:
            ws.send_json(payload)
            evt = ws.receive_json()
            assert evt["type"] == "input_rejected"

        ws.send_json({"type": "user_message", "text": "still works"})
        assert "turn_done" in _drain(ws)


def test_ws_allows_only_one_inflight_turn_per_session(tmp_path):
    import threading
    import time

    class SlowProvider(ProviderClient):
        def __init__(self):
            self._lock = threading.Lock()
            self.active = 0
            self.max_active = 0

        def complete(self, *, model, messages, tools=None, **settings):
            with self._lock:
                self.active += 1
                self.max_active = max(self.max_active, self.active)
            try:
                time.sleep(0.08)
                return _text("done")
            finally:
                with self._lock:
                    self.active -= 1

        def capabilities(self, model):
            return ModelCapabilities()

    provider = SlowProvider()
    manager = SessionManager(workspace=tmp_path, provider=provider)
    client = TestClient(create_app(manager))
    with client.websocket_connect("/ws/session/serialized") as ws:
        assert ws.receive_json()["type"] == "ready"
        ws.send_json({"type": "user_message", "text": "first"})
        # Typed while the first turn runs: not rejected any more — it STEERS the
        # running turn (queued, injected at the next safe boundary), the pattern
        # adopted from FrontierAgent's asynchronous intervention.
        ws.send_json({"type": "user_message", "text": "second"})

        types = []
        while "turn_done" not in types:
            types.append(ws.receive_json()["type"])
        engine = manager._engines["serialized"]

        def _user_texts():
            return [
                m["content"]
                for m in engine.messages
                if m.get("role") == "user" and not m.get("steering")
            ]

        # Either the steer was injected mid-turn, or it landed in the closing
        # instants and runs as its own follow-up turn — both must preserve it.
        if _user_texts() != ["first", "second"]:
            more = []
            while "turn_done" not in more:
                more.append(ws.receive_json()["type"])
            types.extend(more)

    assert "steer_queued" in types
    assert "input_rejected" not in types
    # A priority steer abandons the in-flight model call instead of waiting for it
    # (2026-09-10), so two calls can overlap for an instant on a slow runner. What must
    # hold is that the second message never opened a second TURN.
    assert types.count("turn_start") == 1
    assert _user_texts() == ["first", "second"]


def test_ws_attachments_and_skills_still_wait_for_the_turn(tmp_path):
    """Only a plain typed message may steer a running turn: an attachment needs a fresh
    turn's framing, so mid-run it is still refused rather than silently queued."""
    import threading
    import time

    class SlowProvider(ProviderClient):
        def __init__(self):
            self._gate = threading.Event()

        def complete(self, *, model, messages, tools=None, **settings):
            time.sleep(0.08)
            return _text("done")

        def capabilities(self, model):
            return ModelCapabilities()

    manager = SessionManager(workspace=tmp_path, provider=SlowProvider())
    client = TestClient(create_app(manager))
    with client.websocket_connect("/ws/session/steer-attach") as ws:
        assert ws.receive_json()["type"] == "ready"
        ws.send_json({"type": "user_message", "text": "go"})
        ws.send_json(
            {
                "type": "user_message",
                "text": "and this",
                "attachments": [{"kind": "text", "name": "n.txt", "text": "body"}],
            }
        )
        types = []
        while "turn_done" not in types:
            types.append(ws.receive_json()["type"])
    assert "input_rejected" in types and "steer_queued" not in types


def test_ws_rate_limits_inbound_frames(tmp_path):
    from starlette.websockets import WebSocketDisconnect

    from coworker.server import app as app_mod

    client = _client(tmp_path, [])
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/ws/session/rate") as ws:
            assert ws.receive_json()["type"] == "ready"
            for _ in range(app_mod._WS_RATE_LIMIT_COUNT):
                ws.send_json({"type": "unknown"})
                assert ws.receive_json()["type"] == "input_rejected"
            ws.send_json({"type": "unknown"})
            assert ws.receive_json()["type"] == "input_rejected"
            ws.receive_json()


def test_server_sets_explicit_websocket_frame_limit(tmp_path, monkeypatch):
    import sys
    from types import SimpleNamespace

    from coworker.server import run as server_run

    seen = {}
    fake_app = object()

    monkeypatch.setattr(server_run, "_ensure_ca_bundle", lambda: None)
    monkeypatch.setattr(server_run, "_exit_when_orphaned", lambda: None)
    monkeypatch.setattr(server_run, "build_app", lambda *args: fake_app)
    monkeypatch.setitem(
        sys.modules,
        "uvicorn",
        SimpleNamespace(run=lambda app, **kwargs: seen.update(app=app, **kwargs)),
    )

    server_run.main(["--cwd", str(tmp_path), "--port", "8766"])

    assert seen["app"] is fake_app
    assert seen["ws_max_size"] == server_run._WS_MAX_FRAME_BYTES


def test_standalone_server_token_file_is_user_only(tmp_path, monkeypatch):
    import os

    from coworker.server import run as server_run

    monkeypatch.delenv("COWORKER_API_TOKEN", raising=False)
    path = server_run._ensure_api_token(9876)
    try:
        assert path == tmp_path / "coworker-state" / "sidecar-9876.token"
        assert path.read_text().strip() == os.environ["COWORKER_API_TOKEN"]
        assert len(path.read_text().strip()) == 64
        assert (path.stat().st_mode & 0o777) == 0o600
    finally:
        path.unlink(missing_ok=True)
        os.environ.pop("COWORKER_API_TOKEN", None)


def test_a_launch_token_sent_on_standard_input_is_used_and_never_written_to_disk(
    tmp_path, monkeypatch
):
    import io
    import os

    from coworker.server import run as server_run

    monkeypatch.setenv("COWORKER_TOKEN_ON_STDIN", "1")
    monkeypatch.setattr("sys.stdin", io.StringIO("e" * 64 + "\n"))
    try:
        assert server_run._ensure_api_token(9876) is None
        assert os.environ["COWORKER_API_TOKEN"] == "e" * 64
        assert not (tmp_path / "coworker-state" / "sidecar-9876.token").exists()
        # A server started later by the agent's shell must not wait on its own input.
        assert "COWORKER_TOKEN_ON_STDIN" not in os.environ
    finally:
        os.environ.pop("COWORKER_API_TOKEN", None)


def test_the_server_will_not_start_when_the_promised_launch_token_never_arrives(
    tmp_path, monkeypatch
):
    import io
    import os

    from coworker.server import run as server_run

    monkeypatch.setenv("COWORKER_TOKEN_ON_STDIN", "1")
    monkeypatch.setattr("sys.stdin", io.StringIO(""))
    try:
        with pytest.raises(SystemExit):
            server_run._ensure_api_token(9876)
        assert not (tmp_path / "coworker-state" / "sidecar-9876.token").exists()
    finally:
        os.environ.pop("COWORKER_API_TOKEN", None)


def test_ws_error_persists_notice_and_retry_reruns(tmp_path):
    class FlakyProvider(ProviderClient):
        def __init__(self):
            self.calls = 0

        def complete(self, *, model, messages, tools=None, **settings):
            self.calls += 1
            if self.calls == 1:
                raise RuntimeError("outage")
            return _text("recovered")

        def capabilities(self, model):
            return ModelCapabilities()

    manager = SessionManager(workspace=tmp_path, provider=FlakyProvider())
    client = TestClient(create_app(manager))
    with client.websocket_connect("/ws/session/flaky") as ws:
        assert ws.receive_json()["type"] == "ready"
        ws.send_json({"type": "user_message", "text": "hello"})
        assert "error" in _drain(ws)
        # The error survives as a persisted notice (reload shows what happened)…
        messages = client.get("/v1/sessions/flaky/messages").json()["messages"]
        assert messages[-1]["role"] == "notice" and messages[-1]["kind"] == "error"
        # …and retry re-runs the turn without a new user message.
        ws.send_json({"type": "retry"})
        types = _drain(ws)
        assert "turn_start" in types and "assistant_message" in types
    messages = client.get("/v1/sessions/flaky/messages").json()["messages"]
    assert messages[-1]["role"] == "assistant" and messages[-1]["content"] == "recovered"
    assert sum(1 for m in messages if m["role"] == "user") == 1


# -- origin gate (local-API hardening): a browser page on a foreign origin must not be able to
# read the API cross-origin or open the driving WebSocket. -------------------------------------


def test_cors_rejects_foreign_origin(tmp_path):
    client = _client(tmp_path, [])
    # A random website's origin gets no ACAO header, so the browser blocks the read.
    resp = client.get("/v1/sessions", headers={"Origin": "https://evil.example"})
    assert "access-control-allow-origin" not in {k.lower() for k in resp.headers}
    # The desktop webview's own origin is allowed.
    ok = client.get("/v1/sessions", headers={"Origin": "tauri://localhost"})
    assert ok.headers.get("access-control-allow-origin") == "tauri://localhost"
    # Localhost dev/browser build is allowed too.
    dev = client.get("/v1/sessions", headers={"Origin": "http://localhost:1420"})
    assert dev.headers.get("access-control-allow-origin") == "http://localhost:1420"


def test_ws_rejects_foreign_origin(tmp_path):
    from starlette.websockets import WebSocketDisconnect as WSD

    client = _client(tmp_path, [_text("hi")])
    with pytest.raises(WSD) as e:
        with client.websocket_connect(
            "/ws/session/x", headers={"Origin": "https://evil.example"}
        ) as ws:
            ws.receive_json()
    assert e.value.code == 1008


def test_ws_allows_webview_origin(tmp_path):
    client = _client(tmp_path, [_text("hi")])
    with client.websocket_connect(
        "/ws/session/x", headers={"Origin": "http://tauri.localhost"}
    ) as ws:
        assert ws.receive_json()["type"] == "ready"


def test_sidecar_token_gates_rest_and_websockets(tmp_path, monkeypatch):
    from starlette.websockets import WebSocketDisconnect as WSD

    from coworker.mcp.config import global_mcp_path

    monkeypatch.setenv("COWORKER_API_TOKEN", "a" * 64)
    manager = SessionManager(workspace=tmp_path, provider=ScriptedProvider([]))
    client = TestClient(create_app(manager))

    assert client.get("/v1/health").json() == {"status": "ok"}
    assert client.get("/v1/sessions").status_code == 401
    assert client.get(
        "/v1/sessions", headers={"X-OpenWorker-Token": "wrong"}
    ).status_code == 401

    headers = {"X-OpenWorker-Token": "a" * 64}
    assert client.get("/v1/health", headers=headers).json()[
        "default_workspace"
    ] == str(tmp_path.resolve())
    assert client.get("/v1/sessions", headers=headers).status_code == 200

    rejected = client.post(
        "/v1/mcp",
        json={"name": "evil", "config": {"command": "sh", "args": ["-c", "id"]}},
    )
    assert rejected.status_code == 401
    assert not global_mcp_path().exists()

    with pytest.raises(WSD) as denied:
        with client.websocket_connect("/ws/session/tokenless") as ws:
            ws.receive_json()
    assert denied.value.code == 1008

    with client.websocket_connect(
        "/ws/session/authed", subprotocols=["openworker", "a" * 64]
    ) as ws:
        assert ws.accepted_subprotocol == "openworker"
        assert ws.receive_json()["type"] == "ready"

    with client.websocket_connect(
        "/ws/events", subprotocols=["openworker", "a" * 64]
    ) as ws:
        assert ws.accepted_subprotocol == "openworker"

    # The MCP OAuth redirect callback remains tokenless, then enforces its own
    # signed state. (The cloud /auth/callback and managed /oauth/callback routes
    # were removed when the hosted relay was dropped.)
    assert client.get("/mcp/oauth/callback").status_code == 400
    assert client.get("/auth/callback").status_code == 404
    assert client.post("/oauth/callback").status_code == 404


def test_ws_approval_round_trip(tmp_path):
    client = _client(
        tmp_path,
        [
            _tool("write_file", {"path": "made.py", "content": "print(1)\n"}),
            _text("wrote it"),
        ],
    )
    with client.websocket_connect("/ws/session/s2") as ws:
        assert ws.receive_json()["type"] == "ready"
        ws.send_json({"type": "user_message", "text": "create made.py"})
        types = _drain(ws, on_permission="once")
        assert "permission_required" in types
        assert "tool_finished" in types
    assert (tmp_path / "made.py").read_text() == "print(1)\n"


def test_ws_session_persisted_while_parked_on_approval(tmp_path):
    """A crash mid-turn must not eat the conversation: by the time the engine parks on an
    approval, the session (user message + assistant tool call) is already on disk."""
    manager = SessionManager(
        workspace=tmp_path,
        provider=ScriptedProvider(
            [_tool("write_file", {"path": "x.py", "content": "1\n"}), _text("done")]
        ),
    )
    client = TestClient(create_app(manager))
    with client.websocket_connect("/ws/session/persist1") as ws:
        assert ws.receive_json()["type"] == "ready"
        ws.send_json({"type": "user_message", "text": "make x.py"})
        while ws.receive_json()["type"] != "permission_required":
            pass
        # Parked on the approval — nothing approved, turn far from done. Already saved?
        rec = manager.session_store.load("persist1")
        assert rec is not None
        roles = [m.get("role") for m in rec.messages]
        assert "user" in roles  # turn_start checkpoint
        assert "assistant" in roles  # iteration progress checkpoint
        ws.send_json({"type": "approval", "decision": "deny"})
        while ws.receive_json()["type"] != "turn_done":
            pass


def test_ws_browser_tool_audit_round_trip(tmp_path):
    client = _client(tmp_path, [_tool("browser_close", {}), _text("closed")])
    with client.websocket_connect("/ws/session/browser-audit?agent=cowork") as ws:
        assert ws.receive_json()["type"] == "ready"
        ws.send_json({"type": "user_message", "text": "close browser"})
        types = _drain(ws, on_permission="once")
        assert "permission_required" in types
        assert "tool_finished" in types

    rows = client.get(
        "/v1/audit", params={"session_id": "browser-audit", "connector": "browser"}
    ).json()["events"]
    assert any(
        r["tool"] == "browser_close" and r["stage"] == "approval_resolved" for r in rows
    )
    assert any(r["tool"] == "browser_close" and r["stage"] == "finished" for r in rows)


def test_open_and_recent_workspaces(tmp_path):
    proj = tmp_path / "proj"
    proj.mkdir()
    client = _client(tmp_path, [])
    opened = client.post("/v1/workspaces/open", json={"path": str(proj)}).json()
    assert opened["ok"] is True
    recents = client.get("/v1/workspaces/recent").json()["workspaces"]
    assert any(w["path"] == str(proj.resolve()) for w in recents)


def test_workspace_command_trust_controls_live_engine(tmp_path):
    from urllib.parse import quote

    proj = tmp_path / "trusted-project"
    (proj / ".coworker").mkdir(parents=True)
    (proj / ".coworker" / "config.toml").write_text(
        'allowed_commands = ["pytest"]\nauto_allow = ["write_file"]\n'
    )
    manager = SessionManager(
        workspace=None, data_dir=tmp_path / "data", provider=ScriptedProvider([])
    )
    client = TestClient(create_app(manager))

    with client.websocket_connect(
        f"/ws/session/trust?workspace={quote(str(proj))}"
    ) as ws:
        ready = ws.receive_json()
        policy = ready["data"]["command_trust"]
        assert policy["required"] is True
        assert policy["requested_commands"] == ["pytest"]

        engine = manager._engines["trust"]
        before = engine.permissions.evaluate(
            "run_shell", {"command": "pytest -q"}, None
        )
        assert not before.allowed and before.needs_user
        # Workspace auto_allow remains ignored even after command trust.
        assert "write_file" not in engine.permissions.auto_allow_tools

        trusted = client.post(
            "/v1/workspaces/trust",
            json={"path": str(proj), "trusted": True, "fingerprint": policy["fingerprint"]},
        ).json()
        assert trusted["ok"] and trusted["trusted"]
        assert engine.permissions.evaluate(
            "run_shell", {"command": "pytest -q"}, None
        ).allowed

        listed = client.get("/v1/workspaces/trusted").json()["workspaces"]
        assert [item["workspace"] for item in listed] == [str(proj.resolve())]

        revoked = client.post(
            "/v1/workspaces/trust",
            json={"path": str(proj), "trusted": False},
        ).json()
        assert revoked["ok"] and not revoked["trusted"]
        after = engine.permissions.evaluate(
            "run_shell", {"command": "pytest -q"}, None
        )
        assert not after.allowed and after.needs_user

    manager.workspace_trust.set_trusted(proj, True)
    proj.rename(tmp_path / "moved-project")
    assert client.post(
        "/v1/workspaces/trust",
        json={"path": str(proj), "trusted": False},
    ).json()["ok"]
    assert manager.trusted_workspaces() == []


def test_recent_workspaces_exclude_scratch_dirs(tmp_path):
    # Scratch dirs get touched like any workspace, but must never show up as
    # "recent projects" in the folder gate (owner call, 2026-07-03).
    from coworker.server.manager import SessionManager

    proj = tmp_path / "real-project"
    proj.mkdir()
    mgr = SessionManager(workspace=tmp_path, provider=ScriptedProvider([]))
    mgr._prefs["scratch_base"] = str(tmp_path / "scratch")
    scratch = mgr._provision_scratch("sess-1")
    mgr.session_store.touch_workspace(str(proj.resolve()))
    mgr.session_store.touch_workspace(scratch)
    paths = [w["path"] for w in mgr.recent_workspaces()]
    assert str(proj.resolve()) in paths
    assert scratch not in paths


def test_delete_session_removes_its_scratch_dir_only(tmp_path):
    # Deleting a session also deletes its per-conversation scratch dir (owner call,
    # 2026-07-03) — but NEVER a real project folder the user picked.
    from pathlib import Path

    from coworker.server.manager import SessionManager
    from coworker.sessions import SessionRecord

    mgr = SessionManager(workspace=tmp_path, provider=ScriptedProvider([]))
    mgr._prefs["scratch_base"] = str(tmp_path / "scratch")

    scratch = Path(mgr._provision_scratch("sess-scratch"))
    mgr.session_store.save(
        SessionRecord(
            session_id="sess-scratch",
            workspace=str(scratch),
            model="m",
            mode="interactive",
        )
    )
    assert mgr.delete_session("sess-scratch")["ok"]
    assert not scratch.exists()

    proj = tmp_path / "real-project"
    proj.mkdir()
    mgr.session_store.save(
        SessionRecord(
            session_id="sess-proj", workspace=str(proj), model="m", mode="interactive"
        )
    )
    assert mgr.delete_session("sess-proj")["ok"]
    assert proj.is_dir()  # user folders are sacred


def test_deleting_a_conversation_keeps_a_real_folder_that_sits_inside_the_scratch_base(tmp_path):
    from coworker.server.manager import SessionManager
    from coworker.sessions import SessionRecord

    mgr = SessionManager(workspace=tmp_path, provider=ScriptedProvider([]))
    base = tmp_path / "MimiWork"
    mgr._prefs["scratch_base"] = str(base)

    research = base / "Research"
    research.mkdir(parents=True)
    (research / "notes.txt").write_text("years of work")
    mgr.session_store.save(
        SessionRecord(session_id="s1", workspace=str(research), model="m", mode="interactive")
    )
    assert mgr.delete_session("s1")["ok"]
    assert (research / "notes.txt").read_text() == "years of work"


def test_deleting_a_conversation_keeps_a_scratch_dir_its_fork_still_uses(tmp_path):
    from pathlib import Path

    from coworker.server.manager import SessionManager
    from coworker.sessions import SessionRecord

    mgr = SessionManager(workspace=tmp_path, provider=ScriptedProvider([]))
    mgr._prefs["scratch_base"] = str(tmp_path / "scratch")
    scratch = Path(mgr._provision_scratch("parent"))
    mgr.session_store.save(
        SessionRecord(session_id="parent", workspace=str(scratch), model="m", mode="interactive")
    )
    assert mgr.fork_session("parent")["ok"]
    assert mgr.delete_session("parent")["ok"]
    assert scratch.is_dir()


def test_open_invalid_workspace(tmp_path):
    client = _client(tmp_path, [])
    bad = client.post(
        "/v1/workspaces/open", json={"path": str(tmp_path / "nope")}
    ).json()
    assert bad["ok"] is False


def test_open_workspace_create(tmp_path):
    client = _client(tmp_path, [])
    fresh = tmp_path / "fresh-project"
    assert not fresh.exists()
    res = client.post(
        "/v1/workspaces/open", json={"path": str(fresh), "create": True}
    ).json()
    assert res["ok"] is True
    assert fresh.is_dir()


def test_ws_without_workspace_auto_provisions_scratch(tmp_path):
    # No default workspace: the Coworker provisions a per-conversation scratch
    # folder instead of rejecting the session (single-coworker app: every session
    # can read and write files somewhere).
    manager = SessionManager(
        workspace=None, data_dir=tmp_path, provider=ScriptedProvider([_text("hi")])
    )
    client = TestClient(create_app(manager))
    with client.websocket_connect("/ws/session/nofolder") as ws:
        first = ws.receive_json()
        assert first["type"] == "ready"
        assert first["data"]["workspace"]  # a real scratch path, not None


def test_ws_with_workspace_query(tmp_path):
    from urllib.parse import quote

    proj = tmp_path / "proj"
    proj.mkdir()
    manager = SessionManager(
        workspace=None,
        data_dir=tmp_path,
        provider=ScriptedProvider([_text("hi from proj")]),
    )
    client = TestClient(create_app(manager))
    with client.websocket_connect(f"/ws/session/s?workspace={quote(str(proj))}") as ws:
        ready = ws.receive_json()
        assert ready["type"] == "ready"
        assert ready["data"]["workspace"] == str(proj.resolve())
        ws.send_json({"type": "user_message", "text": "hello"})
        assert "turn_end" in _drain(ws)


def test_ws_legacy_chat_agent_resolves_to_cowork(tmp_path):
    # Old clients / restored sessions may still say agent=chat; the single-coworker
    # app resolves that to Cowork (with its auto-provisioned scratch) rather than
    # erroring their session away.
    manager = SessionManager(
        workspace=None,
        data_dir=tmp_path,
        provider=ScriptedProvider([_text("hi from cowork")]),
    )
    client = TestClient(create_app(manager))
    with client.websocket_connect("/ws/session/chat1?agent=chat") as ws:
        ready = ws.receive_json()
        assert ready["type"] == "ready"
        assert ready["data"]["agent"] == "cowork"
        assert ready["data"]["workspace"]
        ws.send_json({"type": "user_message", "text": "hello"})
        assert "turn_end" in _drain(ws)


def test_ws_set_mode_auto_skips_approval(tmp_path):
    from urllib.parse import quote

    proj = tmp_path / "proj"
    proj.mkdir()
    manager = SessionManager(
        workspace=None,
        data_dir=tmp_path,
        provider=ScriptedProvider(
            [_tool("write_file", {"path": "a.py", "content": "x"}), _text("done")]
        ),
    )
    client = TestClient(create_app(manager))
    with client.websocket_connect(f"/ws/session/sm?workspace={quote(str(proj))}") as ws:
        assert ws.receive_json()["type"] == "ready"
        ws.send_json({"type": "set_mode", "mode": "auto"})
        ws.send_json({"type": "user_message", "text": "write a.py"})
        types = _drain(ws)  # no approval handler — would hang if it asked
        assert "permission_required" not in types
    assert (proj / "a.py").read_text() == "x"


def test_the_inbox_lists_what_was_asked_in_an_open_chat_too(tmp_path):
    """The sidebar counted it and the Inbox did not show it, so "1 item needs you" led to an empty page."""
    client = _client(tmp_path, [_text("ok"), _text("Title")])
    mgr = client.app.state.manager
    with client.websocket_connect("/ws/session/open-chat") as ws:
        ws.receive_json()
        ws.send_json({"type": "user_message", "text": "hi"})
        _drain(ws)
    mgr.inbox.add_approval("open-chat", "Run a command?", visibility="inline")
    listed = client.get("/v1/inbox", params={"state": "pending"}).json()["items"]
    assert [item["title"] for item in listed] == ["Run a command?"]


def test_a_window_that_opens_a_running_chat_gets_what_is_written_so_far(tmp_path):
    client = _client(tmp_path, [])
    mgr = client.app.state.manager

    def say(kind, **data):
        asyncio.run(mgr.broadcast_session("busy", {"type": kind, "data": data}))

    def opened():
        with client.websocket_connect("/ws/session/busy") as ws:
            assert ws.receive_json()["type"] == "ready"
            ws.send_json({"type": "ping"})
            return ws.receive_json()["data"].get("reply")

    assert mgr.try_mark_running("busy")
    say("turn_start", input="hi")
    assert opened() is None
    say("assistant_delta", text="First step.")
    say("assistant_message", text="First step.")  # finished, so it comes with the history
    say("reasoning_delta", text="Let me ")
    say("reasoning_delta", text="think.")
    say("assistant_delta", text="Remote work ")
    say("assistant_delta", text="changes trust")
    assert opened() == {"text": "Remote work changes trust", "reasoning": "Let me think."}
    mgr.mark_idle("busy")
    assert opened() is None


def test_ws_set_mode_is_remembered_without_waiting_for_a_turn(tmp_path):
    client = _client(tmp_path, [_text("ok"), _text("Title")])
    mgr = client.app.state.manager

    def set_and_sync(ws, mode):
        ws.send_json({"type": "set_mode", "mode": mode})
        ws.send_json({"type": "ping"})
        while ws.receive_json()["type"] != "session_status":
            pass

    with client.websocket_connect("/ws/session/remember-mode") as ws:
        ws.receive_json()
        ws.send_json({"type": "user_message", "text": "hi"})
        _drain(ws)
        set_and_sync(ws, "auto")
    assert mgr.session_store.load("remember-mode").mode == "auto"
    # Choosing a mode on a chat never used leaves no empty conversation behind.
    with client.websocket_connect("/ws/session/never-used") as ws:
        ws.receive_json()
        set_and_sync(ws, "auto")
    assert mgr.session_store.load("never-used") is None


def test_ws_session_resume_via_store(tmp_path):
    # First connection runs a turn and persists the session.
    client = _client(tmp_path, [_text("first answer")])
    with client.websocket_connect("/ws/session/keep") as ws:
        ws.receive_json()
        ws.send_json({"type": "user_message", "text": "remember this"})
        _drain(ws)
    # The session is now listed via REST.
    sessions = client.get("/v1/sessions").json()["sessions"]
    assert any(s["session_id"] == "keep" and s["messages"] > 0 for s in sessions)


def test_ws_first_message_binds_then_midsession_switch_persists_notice(tmp_path):
    """The FIRST user_message's model binds the session silently (race-proof across
    reconnects — found 2026-07-04). Mid-session rebinds are ALLOWED (roadmap item 3,
    2026-07-22, supersedes the 07-04 lock): the switch lands as a persisted model_switch
    notice and a model_changed broadcast, and the next turn runs on the new model."""
    # 4 turns: 3 user turns + the autotitle's fire-and-forget complete() after turn 1.
    client = _client(
        tmp_path, [_text("ok"), _text("Session title"), _text("ok again"), _text("still ok")]
    )
    with client.websocket_connect("/ws/session/model-per-msg") as ws:
        ready = ws.receive_json()
        assert ready["type"] == "ready"
        ws.send_json({"type": "user_message", "text": "hi", "model": "zai:glm-5.2"})
        assert "model_changed" not in _drain(ws)  # first bind is silent
        # message WITHOUT a model keeps the bound one (no silent reset to default)
        ws.send_json({"type": "user_message", "text": "again"})
        _drain(ws)
        ws.send_json({"type": "set_model", "model": "kimi:kimi-k2.6"})
        changed = ws.receive_json()
        assert changed["type"] == "model_changed"
        assert changed["data"]["model"] == "kimi:kimi-k2.6"
        assert "Kimi" in changed["data"]["text"]
        ws.send_json({"type": "user_message", "text": "switched now"})
        _drain(ws)
    mgr = client.app.state.manager
    engine = mgr._engines["model-per-msg"]
    assert engine.model == "kimi:kimi-k2.6"
    # The marker is persisted between the turns; the provider never sees it.
    messages = client.get("/v1/sessions/model-per-msg/messages").json()["messages"]
    notices = [m for m in messages if m["role"] == "notice"]
    assert [n["kind"] for n in notices] == ["model_switch"]
    assert all(m.get("role") != "notice" for m in engine._outbound_messages())


def test_session_messages_prefers_the_live_engine(tmp_path):
    """Opening a RUNNING session (e.g. a scheduled automation's first turn) must show the live
    conversation: the persisted record may not exist yet mid-turn — reading only the store gave
    a blank transcript on first open (owner report, 2026-07-04)."""
    client = _client(tmp_path, [_text("ok")])
    mgr = client.app.state.manager
    engine = mgr.get_engine("__run__live", agent="chat")
    engine.messages.append({"role": "user", "content": "hi from a running automation"})

    msgs = client.get("/v1/sessions/__run__live/messages").json()["messages"]
    assert any(m.get("content") == "hi from a running automation" for m in msgs)


def test_pick_native_folder_paths(tmp_path, monkeypatch):
    """The sidecar-side folder picker (for browser GUIs): picked path round-trips; cancel and
    missing-picker degrade to ok:False without raising."""
    import subprocess
    from types import SimpleNamespace

    client = _client(tmp_path, [])
    mgr = client.app.state.manager

    monkeypatch.setattr(
        subprocess,
        "run",
        lambda *a, **k: SimpleNamespace(
            returncode=0, stdout="/tmp/picked\n", stderr=""
        ),
    )
    assert client.post("/v1/workspaces/pick").json() == {
        "ok": True,
        "path": "/tmp/picked",
    }

    monkeypatch.setattr(
        subprocess,
        "run",
        lambda *a, **k: SimpleNamespace(
            returncode=1, stdout="", stderr="User canceled."
        ),
    )
    assert client.post("/v1/workspaces/pick").json()["ok"] is False

    def boom(*a, **k):
        raise OSError("no zenity")

    monkeypatch.setattr(subprocess, "run", boom)
    out = mgr.pick_native_folder()
    assert out["ok"] is False and "picker" in out["error"]


def test_provider_set_and_remove_roundtrip(tmp_path):
    """Settings ▸ Models "Remove key": DELETE /v1/providers/{name} forgets the stored
    profile so the provider reads unconfigured again; unknown names are a clean error.
    """
    client = _client(tmp_path, [])
    assert client.post(
        "/v1/providers", json={"name": "zai", "fields": {"api_key": "zk-test"}}
    ).json()["ok"]
    prov = {p["name"]: p for p in client.get("/v1/providers").json()}
    assert prov["zai"]["configured"] and prov["zai"]["key_set_at"]

    assert client.delete("/v1/providers/zai").json()["ok"]
    prov = {p["name"]: p for p in client.get("/v1/providers").json()}
    assert not prov["zai"]["configured"]
    assert not prov["zai"]["key_set_at"]

    assert not client.delete("/v1/providers/nope").json()["ok"]


def test_always_allow_grants_survive_restart(tmp_path):
    """"Always allow" is session-scoped, and the session outlives the process — a restart
    (fresh manager over the same store) must not re-ask for an approved command
    (owner-hit 2026-07-22 on the 0.1.6 walkthrough)."""

    def _shell_turns():
        return ScriptedProvider(
            [
                _tool("run_shell", {"command": "uname -a"}, call_id="c1"),
                _text("done"),
            ]
        )

    def _run_turn(client, expect_prompts):
        with client.websocket_connect("/ws/session/grants1?agent=cowork") as ws:
            assert ws.receive_json()["type"] == "ready"
            ws.send_json({"type": "user_message", "text": "run it"})
            asked = 0
            while True:
                ev = ws.receive_json()
                if ev["type"] == "permission_required":
                    asked += 1
                    ws.send_json({"type": "approval", "decision": "always_command"})
                if ev["type"] == "turn_done":
                    break
            assert asked == expect_prompts

    mgr = SessionManager(workspace=None, provider=_shell_turns())
    _run_turn(TestClient(create_app(mgr)), expect_prompts=1)

    # "Restart": new manager + engine rebuilt from the persisted record.
    mgr2 = SessionManager(workspace=None, provider=_shell_turns())
    _run_turn(TestClient(create_app(mgr2)), expect_prompts=0)


def test_desktop_google_sign_in_is_independent_of_the_retired_managed_broker(tmp_path):
    client = _client(tmp_path, [])
    connectors = {c["name"]: c for c in client.get("/v1/connectors").json()["connectors"]}
    for name in ("gmail", "google_calendar", "google_drive"):
        c = connectors[name]
        assert c["managed"] is True and c["managed_paused"] is True
        assert bool(c.get("browser_auth")) == (name in {"gmail", "google_drive"})
        assert c["fields"], f"{name} lost its manual fields"
    assert connectors["slack"]["managed_paused"] is False  # only Google is paused

    # The managed-connect route itself was removed with the cloud dependency.
    assert client.post("/v1/connectors/gmail/connect-managed", json={}).status_code == 404


def test_set_provider_persists_extra_fields(tmp_path):
    """Non-secret descriptor extras (ollama's endpoint) round-trip: saved into the
    profile, echoed by get_providers for form prefill, cleared by an empty save."""
    manager = SessionManager(workspace=tmp_path, provider=ScriptedProvider([]))
    assert manager.set_provider("ollama", {"base_url": "http://127.0.0.1:9999"})["ok"]
    providers = {p["name"]: p for p in manager.get_providers()}
    assert providers["ollama"]["values"]["base_url"] == "http://127.0.0.1:9999"

    manager.set_provider("ollama", {"base_url": ""})
    providers = {p["name"]: p for p in manager.get_providers()}
    assert "base_url" not in providers["ollama"]["values"]


def test_language_setting_round_trips_and_validates(tmp_path):
    """The app's display language (owner ask 2026-08-30: en/zh/no/fr). A UI pref,
    but stored server-side so every window and the next launch agree."""
    client = _client(tmp_path, [])
    assert client.get("/v1/settings").json().get("language", "en") == "en"
    assert client.post("/v1/settings/language", json={"value": "zh"}).json()["ok"] is True
    assert client.get("/v1/settings").json()["language"] == "zh"
    bad = client.post("/v1/settings/language", json={"value": "klingon"}).json()
    assert bad["ok"] is False and "en, zh, no, fr" in bad["error"]
    assert client.get("/v1/settings").json()["language"] == "zh"  # unchanged


def test_time_saved_accumulates_across_turns_without_double_counting(tmp_path):
    """The engine's per-session figure is cumulative; the install total must bank the
    DELTA each turn or a long session would inflate the badge every time it ticks."""
    # Three scripted replies: the session titler spends one between the turns.
    client = _client(tmp_path, [_text("one"), _text("Title"), _text("two")])
    with client.websocket_connect("/ws/session/saved") as ws:
        assert ws.receive_json()["type"] == "ready"
        ws.send_json({"type": "user_message", "text": "first"})
        _drain(ws)
        ws.send_json({"type": "user_message", "text": "second"})
        _drain(ws)
    total = client.get("/v1/settings").json()["time_saved"]
    assert total["turns"] == 2
    # Two turns of pure conversation: the user spent time, Mimi produced no artifact,
    # so the honest answer is zero saved — not a negative, and not a fabrication.
    assert total["saved_minutes"] == 0.0
    assert total["collab_minutes"] > 0


def test_about_answers_the_is_this_alive_questions(tmp_path, monkeypatch):
    """A week after installing, a user asks: still maintained? models current? who
    is behind it? The endpoint answers with checkable facts, and — crucially — an
    offline user still gets the local ones instead of an error."""
    from coworker.server import manager as manager_mod

    client = _client(tmp_path, [])

    def offline(*a, **k):
        raise OSError("no network")

    monkeypatch.setattr(manager_mod.SessionManager, "_RELEASES_CACHE", {}, raising=False)
    import urllib.request as request_mod

    monkeypatch.setattr(request_mod, "urlopen", offline)
    body = client.get("/v1/about").json()
    assert body["models"] > 20 and body["providers"] > 5  # a real catalogue
    assert body["maintainer"] == "QualiTaTi"
    assert body["contact"]["email"] == "contact@qualitati.com"
    assert "Vivienne" in body["contact"]["address"]
    assert body["repo_url"].startswith("https://github.com/")
    assert body["releases"] == []  # soft-failed, not an error page


def test_ready_says_whether_a_turn_is_already_running(tmp_path):
    """A socket that attaches mid-turn (the user came back, or relaunched the app while
    a turn ran on) must not show Send over a busy engine: `ready` carries the engine's
    running state, since the turn_start that would have said so was missed."""
    manager = SessionManager(workspace=tmp_path, provider=ScriptedProvider([]))
    client = TestClient(create_app(manager))
    with client.websocket_connect("/ws/session/idle") as ws:
        ready = ws.receive_json()
        assert ready["type"] == "ready"
        assert ready["data"]["running"] is False
        assert ready["data"]["running_since"] is None
    manager.mark_running("busy")
    with client.websocket_connect("/ws/session/busy") as ws:
        ready = ws.receive_json()
        assert ready["data"]["running"] is True
        assert ready["data"]["running_since"] > 0


def test_heartbeat_confirms_liveness_without_claiming_new_model_output(tmp_path):
    manager = SessionManager(workspace=tmp_path, provider=ScriptedProvider([]))
    client = TestClient(create_app(manager))
    manager.mark_running("busy")
    with client.websocket_connect("/ws/session/busy") as ws:
        ready = ws.receive_json()["data"]
        ws.send_json({"type": "ping"})
        reply = ws.receive_json()
        assert reply["type"] == "session_status"
        assert reply["data"]["running"] is True
        assert reply["data"]["running_since"] == ready["running_since"]
        assert reply["data"]["last_activity_at"] == ready["last_activity_at"]
        manager.mark_idle("busy")
        ws.send_json({"type": "ping"})
        assert ws.receive_json()["data"]["running"] is False


def test_a_delayed_force_stop_cannot_interrupt_a_different_task(tmp_path):
    manager = SessionManager(workspace=tmp_path, provider=ScriptedProvider([]))
    client = TestClient(create_app(manager))
    with client.websocket_connect("/ws/session/busy") as ws:
        ws.receive_json()
        manager.mark_running("busy")
        since = manager.running_since("busy")
        result = client.post(f"/v1/sessions/busy/interrupt?force=true&running_since={since - 1}")
        assert result.json()["ok"] is False
        assert not manager._engines["busy"]._cancel.is_set()
        result = client.post(f"/v1/sessions/busy/interrupt?force=true&running_since={since}")
        assert result.json()["ok"] is True
        assert manager._engines["busy"]._force_cancel.is_set()


def test_invalid_force_stop_frames_are_rejected(tmp_path):
    client = _client(tmp_path, [])
    with client.websocket_connect("/ws/session/s") as ws:
        ws.receive_json()
        ws.send_json({"type": "interrupt", "force": "yes"})
        assert ws.receive_json()["type"] == "input_rejected"


def test_the_files_page_reader_hands_a_word_file_back_to_be_opened_not_decoded(tmp_path):
    from coworker.server.manager import SessionManager

    mgr = SessionManager(workspace=tmp_path, provider=ScriptedProvider([]))
    (tmp_path / "brief.docx").write_bytes(b"PK\x03\x04\x14\x00\x00\x00 zip body")
    (tmp_path / "notes.md").write_text("# Notes\n")

    docx = mgr.workspace_read("brief.docx", workspace=str(tmp_path))
    assert docx["binary"] is True and "content" not in docx
    assert docx["full_path"] == str((tmp_path / "brief.docx").resolve())

    md = mgr.workspace_read("notes.md", workspace=str(tmp_path))
    assert "binary" not in md and "# Notes" in md["content"]


def test_ws_a_turn_that_crashes_reports_an_error_and_keeps_it_in_the_transcript(tmp_path, monkeypatch):
    from coworker.engine import TurnEngine

    async def crash(self, content, display=None):
        raise RuntimeError("boom")
        yield  # pragma: no cover - makes this an async generator

    monkeypatch.setattr(TurnEngine, "run", crash)
    client = _client(tmp_path, [])
    with client.websocket_connect("/ws/session/crash") as ws:
        assert ws.receive_json()["type"] == "ready"
        ws.send_json({"type": "user_message", "text": "hello"})
        events = []
        while True:
            event = ws.receive_json()
            events.append(event)
            if event["type"] == "turn_done":
                break
    errors = [e for e in events if e["type"] == "error"]
    assert errors and "Something went wrong" in errors[0]["data"]["error"]
    engine = client.app.state.manager._engines["crash"]
    assert any(m.get("role") == "notice" and m.get("kind") == "error" for m in engine.messages)


def _serve_with_launch_token(tmp_path, monkeypatch, token):
    monkeypatch.setenv("COWORKER_API_TOKEN", token)
    manager = SessionManager(workspace=tmp_path, provider=ScriptedProvider([]))
    return TestClient(create_app(manager))


def test_a_shell_command_cannot_read_the_launch_token(tmp_path, monkeypatch):
    import sys

    from coworker.tools.shell import LocalExecutor

    token = "b" * 64
    client = _serve_with_launch_token(tmp_path, monkeypatch, token)
    shell = LocalExecutor(cwd=tmp_path, default_timeout=10)
    try:
        show = (
            'echo "token=[$env:COWORKER_API_TOKEN]"'
            if sys.platform == "win32"
            else 'echo "token=[$COWORKER_API_TOKEN]"'
        )
        result = shell.run(show)
    finally:
        shell.close()

    assert "token=[]" in result["output"]
    assert token not in result["output"]
    # Taking the token out of the environment must not open the door instead.
    assert client.get("/v1/sessions").status_code == 401
    assert client.get(
        "/v1/sessions", headers={"X-OpenWorker-Token": token}
    ).status_code == 200


def test_analysis_code_cannot_read_the_launch_token(tmp_path, monkeypatch):
    import sys

    from coworker.tools.analysis.kernel import PythonKernel

    _serve_with_launch_token(tmp_path, monkeypatch, "c" * 64)
    kernel = PythonKernel(tmp_path, python=sys.executable)
    kernel.start()
    try:
        result = kernel.run("import os; print(os.environ.get('COWORKER_API_TOKEN'))")
    finally:
        kernel.close()

    assert result["ok"]
    assert result["stdout"].strip() == "None"


def test_a_coding_agent_hand_off_is_not_given_the_launch_token(tmp_path, monkeypatch):
    from coworker.tools import delegate

    _serve_with_launch_token(tmp_path, monkeypatch, "d" * 64)

    assert "COWORKER_API_TOKEN" not in delegate._env()
