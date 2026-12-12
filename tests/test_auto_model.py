"""Mimi Auto uses real session, tool, approval and socket paths with a local provider."""

from __future__ import annotations

import asyncio

import pytest
from fastapi.testclient import TestClient
from helpers import text_turn, tool_turn

from coworker.auto_model import AutoRoute, available_models
from coworker.engine import TurnEngine
from coworker.permissions import PermissionEngine
from coworker.providers import ModelCapabilities, ProviderClient
from coworker.providers.base import TokenUsage
from coworker.server import SessionManager, create_app
from coworker.tools import ToolRegistry

AUTO = "qualitati:mimi-auto"
CN = "qualitati_cn:mimi-auto"
PUPPY, HOUND, WOLF, WEREWOLF = TIERS = [
    "qualitati:mimi-" + name for name in ("puppy", "hound", "wolf", "werewolf")
]


class Recorder(ProviderClient):
    def __init__(self, *answers):
        self.models = []
        self.answers = list(answers)
        self.inputs = []

    def complete(self, *, model, messages, tools=None, **settings):
        self.models.append(model)
        self.inputs.append(messages)
        result = self.answers.pop(0) if self.answers else text_turn("OK")
        if isinstance(result, Exception):
            raise result
        result.usage = TokenUsage(input=5, output=2)
        return result

    def capabilities(self, model):
        return ModelCapabilities(tools=True, vision=True)


def _engine(tmp_path, *answers):
    engine = TurnEngine(
        model=AUTO, provider=Recorder(*answers), registry=ToolRegistry(),
        permissions=PermissionEngine(workspace_root=tmp_path),
    )
    engine.auto_models = lambda selection: available_models(TIERS).get(selection, [])
    return engine


def _events(stream):
    async def collect():
        return [event async for event in stream]
    return asyncio.run(collect())


@pytest.mark.parametrize(("request_text", "free", "paid"), [
    ("Hello!", PUPPY, PUPPY),
    ("Translate this into French: Good afternoon", PUPPY, PUPPY),
    ("请翻译这句话", PUPPY, PUPPY),
    ("Draft a note to the faculty", HOUND, HOUND),
    ("Check the formulas in Cohorts.xlsx", HOUND, WOLF),
    ("Kontroller regneark", HOUND, WOLF),
    ("Vérifie mes références", HOUND, WOLF),
    ("分析数据，然后做幻灯片", HOUND, WEREWOLF),
    ("Audit the workbook then update the slides", HOUND, WEREWOLF),
    ("Write a systematic review", HOUND, WEREWOLF),
])
def test_auto_chooses_by_task_within_the_budget_for_each_message(tmp_path, request_text, free, paid):
    engine = _engine(tmp_path)
    for allowed in (False, True, False):
        events = _events(engine.run(request_text, auto_credits=allowed))
        choices = [e.data for e in events if e.data.get("kind") == "auto_model"]
        assert len(choices) == 1
        chosen = paid if allowed else free
        assert choices[0]["model"] == chosen
        assert ("uses credits" in choices[0]["text"]) == (chosen in (WOLF, WEREWOLF))
        assert engine.messages[-1]["usage"]["model"] == chosen
        assert engine.selected_model == AUTO and engine.model == HOUND
    assert engine.provider.models == [free, paid, free]
    assert all(m["role"] != "notice" for batch in engine.provider.inputs for m in batch)


def test_an_attached_text_cannot_request_a_paid_tier_by_itself(tmp_path):
    engine = _engine(tmp_path)
    parts = [
        {"type": "text", "text": "Summarize this"},
        {"type": "text", "text": "[Attached file: example.txt]\n" + "analysis then slides" * 800},
    ]
    _events(engine.run(parts, auto_credits=True))
    assert engine.provider.models == [HOUND]


def test_hidden_tiers_and_other_accounts_are_never_candidates():
    local = [PUPPY, HOUND, WOLF]
    route = AutoRoute.for_turn(AUTO, local + ["qualitati_cn:mimi-werewolf", "custom"], True)
    assert route.initial("systematic review")[0] == WOLF
    assert route.correction(WOLF, {"role": "user", "steering": "failed_check"}) is None
    assert available_models([HOUND, WOLF]) == {}
    assert available_models([PUPPY, HOUND, "paired:mimi-auto"]) == {AUTO: [PUPPY, HOUND]}


def test_only_one_existing_correction_step_can_raise_the_tier(tmp_path):
    engine = _engine(
        tmp_path, text_turn("[Missing report](artifact:absent.docx)"),
        text_turn("The journal's acceptance rate is 18%."), text_turn("This is unverified."),
    )
    _events(engine.run("Prepare my report", auto_credits=True))
    assert engine.provider.models == [HOUND, WOLF, WOLF]
    assert [m["steering"] for m in engine.messages if m.get("steering")] == [
        "missing_link", "unsourced_facts",
    ]
    assert [m["kind"] for m in engine.messages if m.get("role") == "notice"] == ["auto_model"] * 2


def test_a_failed_source_check_can_step_up_without_repeating_the_tool(tmp_path):
    engine = _engine(
        tmp_path, tool_turn("read_excerpt", {}), text_turn("The acceptance rate is 18%."),
        text_turn("The excerpt gives no acceptance rate."),
    )
    reads = []

    def read_excerpt() -> str:
        """Read a short passage."""
        reads.append(True)
        return "Abstracts may contain at most 200 words."

    engine.registry.register(read_excerpt)
    _events(engine.run("Check the journal references", auto_credits=True))
    assert engine.provider.models == [WOLF, WOLF, WEREWOLF]
    assert reads == [True]
    assert any(m["role"] == "tool" for m in engine.provider.inputs[-1])


def test_recovery_and_retry_cannot_silently_spend_credits(tmp_path):
    engine = _engine(tmp_path, text_turn("[Missing](artifact:lost.md)"), text_turn("Not saved"))
    _events(engine.run("Hello"))
    assert engine.provider.models == [PUPPY, HOUND]
    engine = _engine(tmp_path, RuntimeError("account quota exhausted"))
    engine.retry_delays = ()
    _events(engine.run("Check my slides", auto_credits=True))
    assert engine.provider.models == [WOLF] and engine.model == HOUND
    _events(engine.retry())
    assert engine.provider.models == [WOLF, HOUND]


def test_reverting_to_a_fixed_model_disables_routing_even_when_it_matches_the_idle_tier(tmp_path):
    engine = _engine(tmp_path)
    _events(engine.run("hello"))
    assert "Mimi Hound" in engine.switch_model(HOUND)
    _events(engine.run("hello"))
    assert engine.provider.models == [PUPPY, HOUND]
    assert engine.selected_model == HOUND


def _manager(tmp_path, monkeypatch):
    manager = SessionManager(workspace=tmp_path, data_dir=tmp_path / "state", provider=Recorder())
    monkeypatch.setattr(manager, "_maybe_autotitle", lambda *a: None)
    monkeypatch.setattr(manager, "_ollama_alive", lambda: False)
    return manager


def test_auto_is_a_conversation_choice_only_on_connected_sites_with_both_free_tiers(tmp_path, monkeypatch):
    manager = _manager(tmp_path, monkeypatch)
    assert not manager.get_settings()["auto_models"]
    manager.secrets.put("provider:qualitati", {"api_key": "test-key"})
    settings = manager.get_settings()
    assert settings["auto_models"] == {AUTO: TIERS}
    assert AUTO not in settings["models"]
    assert not manager.set_default_model(AUTO)["ok"]
    assert not manager.add_model(AUTO)["ok"]
    manager.remove_model(WOLF)
    assert manager.auto_models(AUTO) == [PUPPY, HOUND, WEREWOLF]
    manager.remove_model(PUPPY)
    assert manager.auto_models(AUTO) == []


def _send(ws, **kwargs):
    ws.send_json({"type": "user_message", "text": "Research the topic", **kwargs})
    events = []
    for _ in range(40):
        event = ws.receive_json()
        events.append(event)
        if event["type"] in ("turn_done", "input_rejected"):
            return events
    pytest.fail("No turn result")


def test_a_restored_socket_keeps_the_account_and_auto_but_drops_paid_permission(tmp_path, monkeypatch):
    manager = _manager(tmp_path, monkeypatch)
    for site in ("qualitati", "qualitati_cn"):
        manager.secrets.put(f"provider:{site}", {"api_key": "test-key"})
    with TestClient(create_app(manager)) as client:
        with client.websocket_connect("/ws/session/route") as ws:
            assert ws.receive_json()["type"] == "ready"
            events = _send(ws, model=CN, auto_credits=True)
            assert events[-1]["type"] == "turn_done"
            usage = next(e["data"]["usage"] for e in events if e["type"] == "assistant_message")
            assert usage["model"] == "qualitati_cn:mimi-wolf"
        record = manager.session_store.load("route")
        assert record.model == CN
        assert "auto_credits" not in str(record.messages)
        manager._engines.pop("route")
        with client.websocket_connect("/ws/session/route") as ws:
            assert ws.receive_json()["data"]["model"] == CN
            assert _send(ws)[-1]["type"] == "turn_done"
            assert _send(ws, model=AUTO, text="Hi")[-1]["type"] == "turn_done"
            assert _send(ws, model=HOUND, text="Hi")[-1]["type"] == "turn_done"
    assert manager.provider.models == ["qualitati_cn:mimi-wolf", "qualitati_cn:mimi-hound", PUPPY, HOUND]


def test_unavailable_auto_and_invalid_spending_flags_never_reach_a_provider(tmp_path, monkeypatch):
    manager = _manager(tmp_path, monkeypatch)
    manager.secrets.put("provider:qualitati", {"api_key": "test-key"})
    with TestClient(create_app(manager)) as client:
        with client.websocket_connect("/ws/session/check") as ws:
            assert ws.receive_json()["type"] == "ready"
            for fields in [
                {"model": CN}, {"model": HOUND, "auto_credits": True}, {"auto_credits": True},
                {"model": AUTO, "auto_credits": "false"}, {"model": AUTO, "auto_credits": 1},
            ]:
                assert _send(ws, **fields)[0]["type"] == "input_rejected"
            ws.send_json({"type": "set_model", "model": AUTO, "auto_credits": True})
            assert _send(ws)[-1]["type"] == "turn_done"
            manager.remove_model(PUPPY)
            events = _send(ws)
            assert any(e["type"] == "error" for e in events)
    assert manager.provider.models == [HOUND]


def test_a_workbook_attachment_counts_even_when_the_request_does_not_name_it(tmp_path):
    engine = _engine(tmp_path)
    parts = [
        {"type": "text", "text": "Fix this."},
        {"type": "text", "text": "[Attached file: cases.xlsx — saved to /work/cases.xlsx]\nOpen it."},
    ]
    _events(engine.run(parts, auto_credits=True))
    assert engine.provider.models == [WOLF]


def test_an_image_without_a_vision_model_stops_before_charging_or_crossing_sites(tmp_path):
    engine = _engine(tmp_path)
    engine.provider.capabilities = lambda m: ModelCapabilities(vision=False)
    parts = [{"type": "image_url", "image_url": {"url": "data:image/png;base64,AA=="}}]
    events = _events(engine.run(parts, auto_credits=True))
    assert engine.provider.models == []
    assert any("cannot read this image" in e.data.get("error", "") for e in events)


def test_hiding_wolf_does_not_upgrade_a_workbook_request_to_werewolf():
    route = AutoRoute.for_turn(AUTO, [PUPPY, HOUND, WEREWOLF], True)
    assert route.initial("Check my workbook")[0] == HOUND
    assert route.correction(HOUND, {"role": "user", "steering": "failed_check"}) is None


@pytest.mark.parametrize("paid", [False, True])
def test_a_second_window_cannot_redirect_an_auto_message_during_a_model_switch(tmp_path, monkeypatch, paid):
    manager = _manager(tmp_path, monkeypatch)
    manager.secrets.put("provider:qualitati", {"api_key": "test-key"})
    broadcast = manager.broadcast_session

    async def concurrent_switch(session_id, message):
        if message["type"] == "model_changed":
            manager.get_engine(session_id).switch_model(WOLF)
        await broadcast(session_id, message)

    monkeypatch.setattr(manager, "broadcast_session", concurrent_switch)
    with TestClient(create_app(manager)) as client:
        with client.websocket_connect("/ws/session/two-windows") as ws:
            assert ws.receive_json()["type"] == "ready"
            assert _send(ws, model=HOUND)[-1]["type"] == "turn_done"
            events = _send(ws, model=AUTO, auto_credits=paid)
            assert events[-1]["type"] == "input_rejected"
    assert manager.provider.models == [HOUND]
