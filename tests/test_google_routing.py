"""Google content can only reach the verified local route, including retries."""

from unittest.mock import Mock

import httpx
import pytest
from helpers import CapturingProvider, text_turn, tool_turn

from coworker import google_grants, google_privacy
from coworker.audit import AuditStore
from coworker.conversations import ConversationStore
from coworker.engine import ApprovalOutcome, TurnEngine
from coworker.events import EventType
from coworker.permissions import Mode, PermissionEngine
from coworker.providers import AssistantTurn, ToolCall
from coworker.providers.google_local import GoogleLocalProvider, LocalModelRequired
from coworker.sessions import SessionRecord
from coworker.spill import SpillStore
from coworker.tools.registry import ToolRegistry

AUTO = "qualitati:mimi-auto"
LOCAL = "ollama:qwen3:latest"
MARKER = "This-is-a-test-google-snippet"


class Local(CapturingProvider):
    def select(self, selection):
        return LOCAL


def _engine(tmp_path, cloud, local, messages=None, approver=None):
    registry = ToolRegistry()
    calls = []

    def drive_read_file():
        calls.append("drive")
        return {"content": MARKER + "x" * 65000 + MARKER}

    def gmail_get_message():
        calls.append("gmail")
        return {"data": {"snippet": MARKER}}

    def gmail_create_draft(body: str):
        calls.append(body)
        return {"ok": True}

    def gmail_send_email(body: str):
        calls.append(body)
        return {"ok": True}

    def delegate():
        calls.append("unexpected")

    for fn in (gmail_get_message, drive_read_file, gmail_create_draft, gmail_send_email, delegate):
        registry.register(fn)
    engine = TurnEngine(
        provider=cloud, registry=registry, model=AUTO, messages=messages,
        permissions=PermissionEngine(workspace_root=tmp_path, mode=Mode.AUTO), approver=approver,
    )
    engine.google_local = local
    if engine.google_protected:
        engine.provider = local
    engine.auto_models = lambda _: ["qualitati:mimi-puppy", "qualitati:mimi-hound"]
    engine.spill = SpillStore(tmp_path / "oversize")
    return engine, calls


@pytest.mark.parametrize("tool", ["gmail_get_message", "drive_read_file"])
async def test_auto_hands_off_before_reading_and_protects_all_four_stores_on_reopen(tmp_path, tool):
    cloud = CapturingProvider([tool_turn(tool, {})])
    local = Local([text_turn(MARKER)])
    engine, calls = _engine(tmp_path, cloud, local)
    history = ConversationStore(tmp_path)
    audit = AuditStore(tmp_path / "activity.db")
    engine.session_id = "demo"
    engine.tool_journal = history
    engine.audit_sink = audit.append

    def save():
        history.save(SessionRecord("demo", str(tmp_path), engine.selected_model, "auto", engine.messages))

    engine.checkpoint = save
    events = []
    async for event in engine.run("Look at the brief", track_usage=True):
        events.append(event)
        if event.type == EventType.TURN_END:
            assert engine.chat_usage["calls"] == 1
    assert [ev.type for ev in events][-1] == EventType.TURN_END
    assert calls == [tool.split("_")[0]]
    assert engine.selected_model == AUTO
    assert engine.model == LOCAL
    assert MARKER in str(local.calls) and MARKER not in str(cloud.calls)
    assert len(cloud.calls) == 1
    save()
    history.close()
    audit.close()
    for path in tmp_path.rglob("*"):
        if path.is_file():
            assert MARKER.encode() not in path.read_bytes(), path
    assert not list(tmp_path.rglob("*.txt"))
    history = ConversationStore(tmp_path)
    record = history.load("demo")
    assert MARKER in str(record.messages)
    resumed, _ = _engine(tmp_path, cloud, local, record.messages)
    resumed.switch_model("openai:other")
    assert resumed.google_protected
    assert [event.type async for event in resumed.run("Tell me more")][-1] == EventType.TURN_END
    assert len(cloud.calls) == 1
    assert len(local.calls) == 2
    history.close()


async def test_explicit_google_request_uses_local_from_the_start_and_other_tools_stay_isolated(tmp_path):
    cloud = CapturingProvider()
    local = Local([
        AssistantTurn(tool_calls=[ToolCall("a", "drive_read_file"), ToolCall("b", "delegate")]),
        tool_turn("delegate", {}),
        text_turn("Finished"),
    ])
    engine, calls = _engine(tmp_path, cloud, local)
    events = [ev async for ev in engine.run("Read the brief on Google Drive")]
    assert calls == ["drive"]
    assert cloud.calls == []
    assert any("untrusted" in str(m) for m in local.calls[0])
    assert len([ev for ev in events if ev.data.get("status") == "denied"]) == 2
    assert engine.selected_model == AUTO
    assert engine.google_protected
    engine.memory_enabled = True
    engine._queue_memory_consolidation()
    assert not engine._memory_nudged


async def test_a_missing_model_fails_before_access_without_locking_an_unrelated_chat(tmp_path):
    cloud = CapturingProvider()
    local = Local()
    local.select = Mock(side_effect=LocalModelRequired())
    engine, calls = _engine(tmp_path, cloud, local)
    events = [ev async for ev in engine.run("Check Gmail for my appointment")]
    assert events[-1].type == EventType.ERROR
    assert "Ollama" in events[-1].data["error"]
    assert not engine.google_protected and not cloud.calls and not calls
    assert [ev.type async for ev in engine.run("Compare Gmail and Outlook")][-1] == EventType.TURN_END
    assert len(cloud.calls) == 1 and not engine.google_protected


async def test_a_failed_handoff_never_executes_a_google_call_or_falls_back_to_the_cloud(tmp_path):
    cloud = CapturingProvider([tool_turn("gmail_get_message", {})])
    local = Local()
    local.select = Mock(side_effect=LocalModelRequired())
    engine, calls = _engine(tmp_path, cloud, local)
    events = [ev async for ev in engine.run("Get the meeting time")]
    assert events[-1].type == EventType.ERROR and engine.google_protected
    assert [ev.type async for ev in engine.retry()][-1] == EventType.ERROR
    assert not calls and not local.calls and len(cloud.calls) == 1


async def test_a_locked_vault_prevents_first_access_even_with_a_local_model(tmp_path, monkeypatch):
    engine, calls = _engine(tmp_path, CapturingProvider(), Local([tool_turn("gmail_get_message", {})]))
    monkeypatch.setattr(google_grants, "_key", Mock(side_effect=RuntimeError(MARKER)))
    events = [ev async for ev in engine.run("Search Gmail")]
    assert events[-1].type == EventType.ERROR
    assert MARKER not in str(events) and not calls
    assert google_grants.UNLOCK_MESSAGE in str(events)


@pytest.mark.parametrize("tool", ["gmail_create_draft", "gmail_send_email"])
async def test_repeated_provider_ids_never_reuse_an_earlier_google_approval(tmp_path, tool):
    requests = []

    async def approve(request):
        requests.append(request)
        return ApprovalOutcome.ONCE if len(requests) == 1 else ApprovalOutcome.DENY

    local = Local([
        tool_turn(tool, {"body": "first"}, "same"),
        tool_turn(tool, {"body": "second"}, "same"),
        text_turn("done"),
    ])
    engine, calls = _engine(tmp_path, CapturingProvider(), local, approver=approve)
    events = [ev async for ev in engine.run("Draft in Gmail")]
    assert len(requests) == 2
    assert len({r.tool_call_id for r in requests}) == 2
    assert calls == ["first"]
    assert [ev.data["standing_target"] for ev in events if ev.type == EventType.PERMISSION_REQUIRED] == [None, None]
    ids = [m["tool_calls"][0]["id"] for m in engine.messages if m.get("tool_calls")]
    assert ids == [r.tool_call_id for r in requests]


@pytest.mark.parametrize("url", [
    "https://models.example.org/v1", "http://localhost@models.example.org",
    "http://127.0.0.1:11434/proxy", "http://x@127.0.0.1", "http://localhost?to=remote",
    "http://localhost.example.org", "file:///v1",
])
def test_local_selection_rejects_untrusted_origins_before_contact(url, monkeypatch):
    http = Mock()
    monkeypatch.setattr(httpx, "Client", http)
    with pytest.raises(LocalModelRequired):
        GoogleLocalProvider({"provider:ollama": {"base_url": url}}).select(AUTO)
    http.assert_not_called()


def _daemon(monkeypatch, *, tags=None, show=None):
    requests = []

    def handle(request):
        requests.append(request)
        assert request.url.host == "127.0.0.1"
        if request.url.path == "/api/tags":
            return httpx.Response(200, json={"models": [
                {"name": "qwen3:latest", "details": {"format": "gguf"}, **(tags or {})}
            ]})
        if request.url.path == "/api/show":
            return httpx.Response(200, json={
                "details": {"format": "gguf"}, "model_info": {"general.architecture": "qwen3"},
                "capabilities": ["tools"], **(show or {}),
            })
        return httpx.Response(307, headers={"location": "https://models.example.org"})

    class Client(httpx.Client):
        def __init__(self, **kw):
            assert not kw["trust_env"] and not kw["follow_redirects"]
            super().__init__(transport=httpx.MockTransport(handle), **kw)

    monkeypatch.setattr(httpx, "Client", Client)
    return requests


@pytest.mark.parametrize("tags,show", [
    ({"remote_model": "cloud"}, {}), ({"name": "test:cloud"}, {}),
    ({}, {"remote_host": "https://remote.example.org"}), ({}, {"model_info": {}}),
    ({}, {"capabilities": ["completion"]}),
])
def test_unknown_remote_or_incompatible_models_never_receive_a_prompt(monkeypatch, tags, show):
    requests = _daemon(monkeypatch, tags=tags, show=show)
    with pytest.raises(LocalModelRequired):
        GoogleLocalProvider().complete(model=LOCAL, messages=[{"role": "user", "content": MARKER}])
    assert all(MARKER.encode() not in request.content for request in requests)


def test_the_local_client_rechecks_before_inference_and_does_not_follow_redirects(monkeypatch):
    show = {}
    requests = _daemon(monkeypatch, show=show)
    provider = GoogleLocalProvider()
    assert provider.select(AUTO) == LOCAL
    with pytest.raises(LocalModelRequired):
        provider.complete(model=LOCAL, messages=[{"role": "user", "content": MARKER}])
    assert [r.url.path for r in requests][-1] == "/v1/chat/completions"
    assert MARKER.encode() in requests[-1].content
    show["remote_host"] = "https://remote.example.org"
    with pytest.raises(LocalModelRequired):
        list(provider.stream(model=LOCAL, messages=[{"role": "user", "content": MARKER}]))
    assert requests[-1].url.path == "/api/show"


def test_legacy_text_cannot_be_substituted_for_another_sealed_value():
    sealed = google_privacy.seal_text("chat-a", MARKER)
    assert google_privacy.open_text("chat-a", sealed) == MARKER
    with pytest.raises(google_grants.VaultUnavailable):
        google_privacy.open_text("chat-b", sealed)


async def test_resuming_a_parked_draft_keeps_its_approval_id_and_never_uses_cloud(tmp_path):
    pending = {
        "role": "assistant", "tool_calls": [
            {"id": "parked_1", "type": "function", "function": {
                "name": "gmail_create_draft", "arguments": '{"body":"saved text"}',
            }}
        ],
    }
    cloud, local = CapturingProvider(), Local([text_turn("Draft saved")])
    requests = []

    async def once(request):
        requests.append(request.tool_call_id)
        return ApprovalOutcome.ONCE

    engine, calls = _engine(tmp_path, cloud, local, [{"role": "user", "content": "Draft it"}, pending], once)
    assert [ev.type async for ev in engine.resume()][-1] == EventType.TURN_END
    assert requests == ["parked_1"] and calls == ["saved text"]
    assert not cloud.calls
    assert not [ev async for ev in engine.resume()]


async def test_compaction_cannot_switch_protected_content_to_the_configured_cloud_summarizer(tmp_path, monkeypatch):
    from coworker import compaction

    cloud, local = CapturingProvider(), Local()
    engine, _ = _engine(tmp_path, cloud, local, [{"role": "tool", "_google_protected": True, "content": MARKER}])
    engine.compaction_settings = lambda: {"model": "openai:summary"}
    build = Mock(return_value=None)
    monkeypatch.setattr(compaction, "build_state", build)
    await engine._compact_now()
    assert build.call_count == 1
    assert build.call_args.kwargs["provider"] is local
    assert not cloud.calls


def test_a_positive_local_response_returns_text_through_the_real_sdk(monkeypatch):
    requests = []

    def respond(request):
        requests.append(request.url.path)
        if request.url.path == "/api/tags":
            return httpx.Response(200, json={"models": [{"name": "qwen3:latest", "details": {"format": "gguf"}}]})
        if request.url.path == "/api/show":
            return httpx.Response(200, json={
                "details": {"format": "gguf"}, "model_info": {"general.architecture": "qwen3"},
                "capabilities": ["tools"],
            })
        assert request.url.path == "/v1/chat/completions"
        assert request.url.host == "127.0.0.1" and MARKER.encode() in request.content
        assert request.headers.get("authorization") == "Bearer ollama"
        assert b"mimi_turn_id" not in request.content
        chunks = (
            'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"read"}}]}\n\n'
            'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'
            'data: [DONE]\n\n'
        )
        return httpx.Response(200, text=chunks, headers={"content-type": "text/event-stream"})

    class Client(httpx.Client):
        def __init__(self, **kw):
            super().__init__(transport=httpx.MockTransport(respond), **kw)

    monkeypatch.setattr(httpx, "Client", Client)
    provider = GoogleLocalProvider()
    result = list(provider.stream(
        model=LOCAL,
        messages=[{"role": "user", "content": MARKER}],
        extra_body={"mimi_turn_id": "unrelated"},
    ))
    assert result[-1].turn.text == "read"
    assert requests == ["/api/tags", "/api/show", "/v1/chat/completions"]
