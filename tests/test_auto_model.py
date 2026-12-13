"""Mimi Auto uses real session, tool, approval and socket paths with a local provider."""

from __future__ import annotations

import asyncio

import pytest
from fastapi.testclient import TestClient
from helpers import text_turn, tool_turn

from coworker.auto_model import AutoRoute, FreeTask, available_models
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
        self.settings = []

    def complete(self, *, model, messages, tools=None, **settings):
        self.models.append(model)
        self.inputs.append(messages)
        self.settings.append(settings)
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


def test_auto_is_a_chat_default_only_on_connected_sites_with_both_free_tiers(tmp_path, monkeypatch):
    manager = _manager(tmp_path, monkeypatch)
    assert not manager.get_settings()["auto_models"]
    manager.secrets.put("provider:qualitati", {"api_key": "test-key"})
    settings = manager.get_settings()
    assert settings["auto_models"] == {AUTO: TIERS}
    assert AUTO not in settings["models"]
    assert manager.set_default_model(AUTO)["ok"]
    assert manager.get_settings()["chat_model"] == AUTO
    assert manager.get_engine("new-chat").selected_model == AUTO
    assert manager.model == PUPPY
    assert not manager.add_model(AUTO)["ok"]
    manager.remove_model(WOLF)
    assert manager.auto_models(AUTO) == [PUPPY, HOUND, WEREWOLF]
    manager.remove_model(HOUND)
    assert manager.auto_models(AUTO) == []
    assert not manager.set_default_model(AUTO)["ok"]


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


def _out_of_credits():
    return RuntimeError('Error code: 402 - {"detail": {"code": "INSUFFICIENT_CREDITS"}}')


@pytest.mark.parametrize(("task", "paid"), [("Check my slides", WOLF), ("Write a systematic review", WEREWOLF)])
def test_an_empty_balance_completes_the_same_step_on_hound_and_records_the_switch(tmp_path, task, paid):
    engine = _engine(tmp_path, _out_of_credits(), text_turn("Finished"))
    engine.max_iterations = 1
    events = _events(engine.run(task, auto_credits=True))
    assert engine.provider.models == [paid, HOUND]
    assert engine.provider.inputs[0] == engine.provider.inputs[1]
    assert engine.selected_model == AUTO
    assert [m["role"] for m in engine.messages] == ["user", "notice", "notice", "assistant"]
    assert "switched to Mimi Hound" in engine.messages[-2]["text"]
    assert engine.messages[-1]["usage"]["model"] == HOUND
    assert events[-1].data["status"] == "completed" and events[-1].data["iterations"] == 1
    assert not any(e.type.value == "error" for e in events)


def test_running_out_after_a_tool_keeps_its_result_and_further_corrections_free(tmp_path):
    engine = _engine(
        tmp_path, tool_turn("read_excerpt", {}), _out_of_credits(),
        text_turn("The acceptance rate is 18%."), text_turn("The rate is unknown."),
    )
    reads = []

    def read_excerpt() -> str:
        """Read a short passage."""
        reads.append(True)
        return "Abstracts may contain at most 200 words."

    engine.registry.register(read_excerpt)
    events = _events(engine.run("Research this journal", auto_credits=True))
    assert reads == [True]
    assert engine.provider.models == [WOLF, WOLF, HOUND, HOUND]
    assert engine.provider.inputs[1] == engine.provider.inputs[2]
    assert any(m["role"] == "tool" for m in engine.provider.inputs[2])
    assert events[-1].data["status"] == "completed"


def test_an_unaffordable_upgrade_returns_to_the_same_accounts_free_model(tmp_path):
    engine = _engine(
        tmp_path, text_turn("[Missing report](artifact:absent.docx)"),
        _out_of_credits(), text_turn("The file is missing."),
    )
    engine.switch_model(CN)
    choices = [t.replace("qualitati:", "qualitati_cn:") for t in TIERS]
    engine.auto_models = lambda selection: choices
    _events(engine.run("Prepare the report", auto_credits=True))
    assert engine.provider.models == [choices[1], choices[2], choices[1]]
    assert engine.selected_model == CN


def test_a_spent_free_allowance_after_a_paid_refusal_does_not_send_the_user_in_circles(tmp_path):
    limit = RuntimeError("Too many requests")
    limit.status_code = 429
    limit.body = {"detail": {"code": "FREE_TIER_EXHAUSTED", "used": 5, "cap": 5}}
    engine = _engine(tmp_path, _out_of_credits(), limit)
    events = _events(engine.run("Write a systematic review", auto_credits=True))
    assert engine.provider.models == [WEREWOLF, HOUND]
    error = events[-1].data["error"]
    assert "free allowance" in error and "midnight UTC" in error and "5 of 5" in error
    assert "switch the model to Mimi Wolf" not in error
    assert not any(e.data.get("kind") == "retry" for e in events)


def test_a_momentary_failure_after_the_switch_only_retries_the_free_request(tmp_path):
    engine = _engine(tmp_path, _out_of_credits(), RuntimeError("Error code: 503"))
    engine.retry_delays = (0,)
    events = _events(engine.run("Check the workbook", auto_credits=True))
    assert engine.provider.models == [WOLF, HOUND, HOUND]
    assert events[-1].data["status"] == "completed"


def test_a_new_opt_in_can_use_a_replenished_balance(tmp_path):
    engine = _engine(tmp_path, _out_of_credits())
    for allowed in (True, False, True):
        _events(engine.run("Check my slides", auto_credits=allowed))
    assert engine.provider.models == [WOLF, HOUND, HOUND, WOLF]


@pytest.mark.parametrize("model", [WEREWOLF, WOLF, HOUND])
def test_an_explicit_model_stays_fixed_even_if_the_balance_is_empty(tmp_path, model):
    engine = _engine(tmp_path, _out_of_credits())
    engine.switch_model(model)
    events = _events(engine.run("Check my slides"))
    assert engine.provider.models == [model] and engine.selected_model == model
    assert events[-1].type.value == "error"


@pytest.mark.parametrize("error", [
    "Error code: 402 - payment required",
    "Error code: 429 - {'detail': {'code': 'GATEWAY_BUSY'}}",
    "Error code: 401 - unauthorized",
    "Error code: 403 - {'error': {'code': 'permission_error'}}",
    "Error code: 429 - {'error': {'code': 'insufficient_quota'}}",
    "Error code: 429 - {'detail': {'code': 'FREE_TIER_EXHAUSTED'}}",
])
def test_only_a_confirmed_credit_shortfall_triggers_the_switch(tmp_path, error):
    engine = _engine(tmp_path, RuntimeError(error))
    engine.retry_delays = ()
    events = _events(engine.run("Check my slides", auto_credits=True))
    assert engine.provider.models == [WOLF]
    assert events[-1].type.value == "error"


def test_an_interrupted_answer_is_preserved_instead_of_starting_over_on_a_second_model(tmp_path):
    from coworker.providers import StreamChunk

    engine = _engine(tmp_path)

    def partial(**kwargs):
        engine.provider.models.append(kwargs["model"])
        yield StreamChunk(text_delta="Partial answer")
        raise _out_of_credits()

    engine.provider.stream = partial
    events = _events(engine.run("Check the workbook", auto_credits=True))
    assert engine.provider.models == [WOLF]
    assert events[-1].type.value == "error"
    assert engine.messages[-2]["content"] == "Partial answer"


def test_stop_after_the_fallback_notice_prevents_a_second_request(tmp_path):
    engine = _engine(tmp_path, _out_of_credits())

    async def run():
        async for event in engine.run("Check my slides", auto_credits=True):
            if event.data.get("model") == HOUND:
                engine.request_interrupt()
        return event

    assert asyncio.run(run()).type.value == "interrupted"
    assert engine.provider.models == [WOLF]


def test_an_image_can_fall_back_to_puppy_when_only_puppy_can_read_it_for_free(tmp_path):
    engine = _engine(tmp_path, _out_of_credits())
    engine.provider.capabilities = lambda m: ModelCapabilities(vision=m != HOUND)
    parts = [{"type": "text", "text": "Analyse this"}, {"type": "image_url", "image_url": {"url": "data:image/png;base64,AA=="}}]
    _events(engine.run(parts, auto_credits=True))
    assert engine.provider.models == [WOLF, PUPPY]
    assert engine.provider.inputs[0] == engine.provider.inputs[1]


def test_if_no_free_tier_can_see_the_image_auto_keeps_it_with_the_original_model(tmp_path):
    engine = _engine(tmp_path, _out_of_credits())
    engine.provider.capabilities = lambda m: ModelCapabilities(vision=m == WOLF)
    parts = [{"type": "text", "text": "Analyse this"}, {"type": "image_url", "image_url": {"url": "data:image/png;base64,AA=="}}]
    events = _events(engine.run(parts, auto_credits=True))
    assert engine.provider.models == [WOLF]
    assert events[-1].type.value == "error"


def test_a_gateway_refusal_on_the_socket_shows_the_free_tier_live_and_on_reload(tmp_path, monkeypatch):
    manager = _manager(tmp_path, monkeypatch)
    manager.secrets.put("provider:qualitati", {"api_key": "test-key"})
    error = RuntimeError("Payment Required")
    error.body = {"error": {"code": "insufficient_credits"}}
    manager.provider.answers = [error, text_turn("Finished")]
    with TestClient(create_app(manager)) as client:
        with client.websocket_connect("/ws/session/no-credit") as ws:
            assert ws.receive_json()["type"] == "ready"
            events = _send(ws, text="Write a systematic review", model=AUTO, auto_credits=True)
            assert events[-1]["data"]["completed"]
            assert not any(e["type"] == "error" for e in events)
            choices = [e["data"] for e in events if e["data"].get("kind") == "auto_model"]
            assert [c["model"] for c in choices] == [WEREWOLF, HOUND]
        record = manager.session_store.load("no-credit")
        assert record.model == AUTO
        assert record.messages[-2]["text"] == choices[-1]["text"]
        assert record.messages[-1]["usage"]["model"] == HOUND
        assert manager.provider.models == [WEREWOLF, HOUND]


@pytest.mark.parametrize("revoke", [True, False])
def test_a_screen_capture_stays_revocable_until_the_free_retry_and_never_enters_history(tmp_path, revoke):
    engine = _engine(tmp_path, _out_of_credits())
    async def run():
        async for event in engine.run("Analyse this", auto_credits=True):
            if event.data.get("model") == WOLF:
                engine._screen_images["browser_screenshot"] = b"private"
            if revoke and event.data.get("model") == HOUND:
                engine.discard_browser_image()

    asyncio.run(run())
    assert engine.provider.models == [WOLF, HOUND]
    assert "data:image/png" in str(engine.provider.inputs[0])
    assert ("data:image/png" in str(engine.provider.inputs[1])) is not revoke
    assert "data:image/png" not in str(engine.messages)
    assert not engine._screen_images


WEEK = "2026-12-07"
WEEKLY = WEREWOLF + "-weekly"
DAY = "2026-12-13"


def _weekly(engine, *tiers):
    return FreeTask.from_frame({"model": engine.selected_model, "weekly_week": WEEK,
                                **({"weekly_models": list(tiers)} if tiers else {})})


@pytest.mark.parametrize("paid", [True, False])
def test_auto_spends_the_weekly_task_only_for_advanced_work_and_uses_one_id_for_all_steps(tmp_path, paid):
    engine = _engine(tmp_path, text_turn("OK"), text_turn("[Missing](artifact:missing.docx)"), text_turn("No file."))
    _events(engine.run("Hello", free_task=_weekly(engine), auto_credits=paid))
    events = _events(engine.run("Write a systematic review", free_task=_weekly(engine), auto_credits=paid))
    assert engine.provider.models == [PUPPY, WEEKLY, WEEKLY]
    first, second, third = engine.provider.settings
    assert "mimi_weekly_task" not in str(first)
    assert second == third
    task = second["extra_body"]["mimi_weekly_task"]
    assert task.startswith(WEEK + "/") and len(task) == 43
    assert task not in str(engine.provider.inputs)
    assert any("free weekly task" in e.data.get("text", "") for e in events)
    _events(engine.run("Write a systematic review"))
    assert engine.provider.models[-1] == HOUND
    assert "mimi_weekly_task" not in str(engine.provider.settings[-1])


@pytest.mark.parametrize("model", [AUTO, WOLF, WEREWOLF])
def test_rejected_weekly_step_moves_to_hound_without_replaying_work_or_billing(tmp_path, model):
    refusal = RuntimeError('Error code: 409 - {"detail": {"code": "WEEKLY_TASK_UNAVAILABLE"}}')
    engine = _engine(tmp_path, tool_turn("read_excerpt", {}), refusal, text_turn("All done"))
    engine.switch_model(model)
    reads = []

    def read_excerpt() -> str:
        """Read a short passage."""
        from coworker.tools.context import tool_model

        reads.append(tool_model.get())
        return "Abstracts may contain at most 200 words."

    engine.registry.register(read_excerpt)
    events = _events(engine.run("Write a systematic review", free_task=_weekly(engine), auto_credits=model == AUTO))
    weekly = WOLF + "-weekly" if model == WOLF else WEEKLY
    assert engine.provider.models == [weekly, weekly, HOUND]
    assert reads == [HOUND]
    assert engine.provider.inputs[1] == engine.provider.inputs[2]
    assert engine.provider.settings[-1]["extra_body"] == {"mimi_free_only": True}
    assert events[-1].data["status"] == "completed"
    assert engine.selected_model == model and engine.background_model == HOUND
    assert not engine._free_task
    _events(engine.run("Write a systematic review", auto_credits=model == AUTO))
    assert engine.provider.models[-1] == (WOLF if model == WOLF else WEREWOLF)
    assert "mimi_weekly_task" not in str(engine.provider.settings[-1])


@pytest.mark.parametrize("model", [WOLF, WEREWOLF])
def test_retry_of_a_weekly_manual_message_keeps_the_same_task_after_reopening(tmp_path, model):
    engine = _engine(tmp_path, RuntimeError("Unknown provider failure"))
    engine.switch_model(model)
    _events(engine.run("Review this note", free_task=_weekly(engine)))
    reopened = _engine(tmp_path)
    reopened.switch_model(model)
    reopened.messages = list(engine.messages)
    _events(reopened.retry())
    assert reopened.provider.models == [model + "-weekly"]
    assert reopened.provider.settings == engine.provider.settings


def test_the_socket_validates_weekly_requests_and_keeps_them_on_the_selected_site(tmp_path, monkeypatch):
    manager = _manager(tmp_path, monkeypatch)
    manager.secrets.put("provider:qualitati_cn", {"api_key": "test-key"})
    with TestClient(create_app(manager)) as client:
        with client.websocket_connect("/ws/session/weekly") as ws:
            assert ws.receive_json()["type"] == "ready"
            for fields in [
                {"model": CN, "weekly_week": True}, {"model": CN, "weekly_week": WEEK + "/custom"},
                {"model": HOUND, "weekly_week": WEEK}, {"weekly_week": WEEK},
            ]:
                assert _send(ws, **fields)[0]["type"] == "input_rejected"
            events = _send(ws, model=CN, text="Write a systematic review", weekly_week=WEEK)
            assert events[-1]["type"] == "turn_done"
            assert manager.provider.models == ["qualitati_cn:mimi-werewolf-weekly"]


@pytest.mark.parametrize("selection", [AUTO, CN])
def test_existing_mimi_accounts_start_on_auto_and_can_still_choose_a_fixed_default(tmp_path, monkeypatch, selection):
    manager = _manager(tmp_path, monkeypatch)
    provider = selection.partition(":")[0]
    manager.secrets.put(f"provider:{provider}", {"api_key": "test-key"})
    manager.model = provider + ":mimi-hound"
    manager._prefs["default_model"] = manager.model
    with TestClient(create_app(manager)) as client:
        assert client.get("/v1/health").json()["model"] == selection
        with client.websocket_connect("/ws/session/new") as ws:
            assert ws.receive_json()["data"]["model"] == selection
            assert _send(ws, model=manager.model)[-1]["type"] == "turn_done"
        manager._engines.pop("new")
        assert manager.get_engine("new").selected_model == manager.model
        assert manager.get_engine("another").selected_model == selection
        assert manager.set_default_model(manager.model)["chat_model"] == manager.model
        assert manager.get_engine("fixed").selected_model == manager.model
        assert manager.set_default_model(selection)["chat_model"] == selection
        assert manager.get_engine("automatic").selected_model == selection
        assert manager._mail_reply_model() == provider + ":mimi-hound"


@pytest.mark.parametrize(("task", "eligible", "expected"), [
    ("Check my workbook", ["mimi-wolf", "mimi-werewolf"], WOLF + "-weekly"),
    ("Check my workbook", ["mimi-werewolf"], HOUND),
    ("Write a systematic review", ["mimi-wolf"], WOLF + "-weekly"),
    ("Write a systematic review", ["mimi-wolf", "mimi-werewolf"], WEEKLY),
    ("Hello", ["mimi-wolf", "mimi-werewolf"], PUPPY),
])
def test_auto_uses_only_the_weekly_tiers_with_tasks_remaining(tmp_path, task, eligible, expected):
    engine = _engine(tmp_path)
    _events(engine.run(task, free_task=_weekly(engine, *eligible)))
    assert engine.provider.models == [expected]
    assert "_weekly_models" not in str(engine.provider.inputs)
    assert ("mimi_weekly_task" in str(engine.provider.settings)) == expected.endswith("-weekly")
    _events(engine.run("Check my workbook"))
    assert engine.provider.models[-1] == HOUND


def test_a_free_wolf_correction_consumes_only_one_task_and_no_second_allowance(tmp_path):
    engine = _engine(tmp_path, text_turn("[Missing](artifact:lost.md)"), text_turn("I cannot find it."))
    _events(engine.run("Check my workbook", free_task=_weekly(engine, "mimi-wolf", "mimi-werewolf"), auto_credits=True))
    assert engine.provider.models == [WOLF + "-weekly"] * 2
    assert engine.provider.settings[0]["extra_body"] == engine.provider.settings[1]["extra_body"]


def test_a_weekly_offer_for_one_tier_never_labels_a_different_paid_call_free(tmp_path):
    engine = _engine(tmp_path)
    events = _events(engine.run("Write a systematic review", free_task=_weekly(engine, "mimi-wolf"), auto_credits=True))
    assert engine.provider.models == [WEREWOLF]
    assert "mimi_weekly_task" not in str(engine.provider.settings)
    assert any("uses credits" in e.data.get("text", "") for e in events)


def test_the_socket_rejects_bad_allowance_lists_and_sends_the_selected_weekly_model(tmp_path, monkeypatch):
    manager = _manager(tmp_path, monkeypatch)
    manager.secrets.put("provider:qualitati", {"api_key": "test-key"})
    with TestClient(create_app(manager)) as client:
        with client.websocket_connect("/ws/session/counts") as ws:
            assert ws.receive_json()["type"] == "ready"
            for bad in (None, True, [], [[]], ["mimi-hound"], ["mimi-werewolf"], ["mimi-wolf"] * 2):
                assert _send(ws, model=WOLF, weekly_week=WEEK, weekly_models=bad)[0]["type"] == "input_rejected"
            assert _send(ws, model=AUTO, weekly_models=["mimi-wolf"])[0]["type"] == "input_rejected"
            for tier in (AUTO, WOLF):
                events = _send(ws, model=tier, weekly_week=WEEK, weekly_models=["mimi-wolf"])
                assert events[-1]["type"] == "turn_done"
    assert manager.provider.models == [WOLF + "-weekly"] * 2
    assert manager.provider.settings[0]["extra_body"] != manager.provider.settings[1]["extra_body"]


def test_auto_without_weekly_tasks_cannot_let_a_paid_hound_spend_credits(tmp_path):
    engine = _engine(tmp_path)
    _events(engine.run("Check the workbook"))
    assert engine.provider.models == [HOUND]
    assert engine.provider.settings[0]["extra_body"] == {"mimi_free_only": True}


def test_switching_to_wolf_after_an_error_requires_a_fresh_billing_choice(tmp_path):
    engine = _engine(tmp_path, RuntimeError("Unknown provider failure"))
    _events(engine.run("Draft a letter"))
    engine.switch_model(WOLF)
    denied = _events(engine.retry())
    assert engine.provider.models == [HOUND]
    assert any("allowance" in event.data.get("error", "") for event in denied)
    _events(engine.retry(free_task=_weekly(engine)))
    assert engine.provider.models == [HOUND, WOLF + "-weekly"]


def test_a_late_follow_up_cannot_start_a_new_paid_wolf_turn(tmp_path, monkeypatch):
    manager = _manager(tmp_path, monkeypatch)
    manager.secrets.put("provider:qualitati", {"api_key": "test-key"})
    with TestClient(create_app(manager)) as client:
        with client.websocket_connect("/ws/session/late") as ws:
            assert ws.receive_json()["type"] == "ready"
            assert _send(ws, model=WOLF, weekly_week=WEEK)[-1]["type"] == "turn_done"
            assert _send(ws, model=WOLF, steer_only=True)[-1]["type"] == "input_rejected"
    assert manager.provider.models == [WOLF + "-weekly"]


def test_a_retry_on_a_newly_selected_weekly_tier_uses_its_free_offer(tmp_path, monkeypatch):
    manager = _manager(tmp_path, monkeypatch)
    manager.secrets.put("provider:qualitati", {"api_key": "test-key"})
    manager.provider.answers = [RuntimeError("Unknown provider failure"), text_turn("OK")]
    with TestClient(create_app(manager)) as client:
        with client.websocket_connect("/ws/session/switched") as ws:
            assert ws.receive_json()["type"] == "ready"
            assert _send(ws, model=HOUND)[-1]["type"] == "turn_done"
            ws.send_json({"type": "set_model", "model": WOLF})
            assert ws.receive_json()["type"] == "model_changed"
            ws.send_json({"type": "retry", "model": WOLF, "weekly_week": WEEK})
            while ws.receive_json()["type"] != "turn_done":
                pass
    assert manager.provider.models == [HOUND, WOLF + "-weekly"]


def test_auto_adoption_keeps_mail_drafts_off_a_former_paid_default(tmp_path, monkeypatch):
    manager = _manager(tmp_path, monkeypatch)
    manager.secrets.put("provider:qualitati", {"api_key": "test-key"})
    manager.model = WOLF
    assert manager.chat_default_model() == AUTO
    assert manager._mail_reply_model() == HOUND

@pytest.mark.parametrize("model,request_text,tier", [
    (WOLF, "Check my workbook", WOLF),
    (AUTO, "Write a systematic review", WEREWOLF),
    (AUTO, "Check my workbook", WOLF),
    (WEREWOLF, "Review this note", WEREWOLF),
])
def test_daily_tasks_keep_their_id_across_tools_and_reopened_retries(tmp_path, model, request_text, tier):
    engine = _engine(tmp_path, tool_turn("read_excerpt", {}), RuntimeError("Unknown provider failure"))
    engine.switch_model(model)
    task = FreeTask.from_frame({"model": model, "daily_day": DAY, "daily_models": [tier.partition(":")[2]]})
    _events(engine.run(request_text, free_task=task))
    assert engine.provider.models == [tier + "-daily"] * 2
    assert engine.provider.settings[0]["extra_body"] == {"mimi_daily_task": task.task_id}
    assert task.task_id.startswith(DAY + "/") and len(task.task_id) == 43
    assert task.task_id not in str(engine.provider.inputs)
    assert "_free_task" not in str(engine.provider.inputs)
    reopened = _engine(tmp_path)
    reopened.switch_model(model)
    reopened.messages = list(engine.messages)
    _events(reopened.retry())
    assert reopened.provider.models == [tier + "-daily"]
    assert reopened.provider.settings[0] == engine.provider.settings[0] == engine.provider.settings[1]


def test_daily_task_refusal_can_only_fall_back_to_a_free_request(tmp_path):
    refusal = RuntimeError('Error code: 409 - {"detail": {"code": "DAILY_TASK_UNAVAILABLE"}}')
    engine = _engine(tmp_path, refusal, text_turn("Finished"))
    task = FreeTask.from_frame({"model": AUTO, "daily_day": DAY, "daily_models": ["mimi-wolf"]})
    _events(engine.run("Check my workbook", free_task=task, auto_credits=True))
    assert engine.provider.models == [WOLF + "-daily", HOUND]
    assert engine.provider.settings[-1]["extra_body"] == {"mimi_free_only": True}


def test_the_socket_keeps_daily_tasks_on_their_site_and_rejects_mixed_offers(tmp_path, monkeypatch):
    manager = _manager(tmp_path, monkeypatch)
    manager.secrets.put("provider:qualitati_cn", {"api_key": "test-key"})
    with TestClient(create_app(manager)) as client:
        with client.websocket_connect("/ws/session/daily") as ws:
            assert ws.receive_json()["type"] == "ready"
            request = {"model": CN, "daily_day": DAY, "daily_models": ["mimi-wolf"]}
            for change in [
                {"daily_day": "2026-02-31"}, {"daily_day": False}, {"daily_day": ""},
                {"weekly_week": WEEK}, {"weekly_models": []}, {"daily_models": []},
                {"daily_models": ["mimi-wolf", "mimi-wolf"]}, {"daily_models": ["mimi-hound"]},
                {"model": WEREWOLF}, {"model": HOUND}, {"daily_models": [["mimi-wolf"]]},
            ]:
                assert _send(ws, **{**request, **change})[0]["type"] == "input_rejected"
            assert _send(ws, model=CN, daily_day=DAY)[0]["type"] == "input_rejected"
            events = _send(ws, text="Check my workbook", **request)
            assert events[-1]["type"] == "turn_done"
            assert manager.provider.models == ["qualitati_cn:mimi-wolf-daily"]


def test_a_pre_daily_session_reuses_its_original_reservation(tmp_path):
    engine = _engine(tmp_path, RuntimeError("Unknown provider failure"))
    engine.switch_model(WEREWOLF)
    _events(engine.run("Review this note"))
    previous = next(m for m in engine.messages if m["role"] == "user")
    old_id = WEEK + "/" + "f" * 32
    previous.update(_weekly_model=WEREWOLF, _weekly_task=old_id)
    _events(engine.retry(free_task=FreeTask.from_frame({"model": WEREWOLF, "daily_day": DAY}, retry=True)))
    assert engine.provider.models[-1] == WEEKLY
    assert engine.provider.settings[-1]["extra_body"] == {"mimi_weekly_task": old_id}


def test_a_more_complex_follow_up_cannot_claim_a_second_tier_on_retry(tmp_path):
    engine = _engine(tmp_path, tool_turn("read_excerpt", {}), RuntimeError("Unknown provider failure"))
    task = FreeTask.from_frame({"model": AUTO, "daily_day": DAY, "daily_models": ["mimi-wolf", "mimi-werewolf"]})

    def read_excerpt() -> str:
        """Read a short passage."""
        engine.queue_steering("Write a systematic review")
        return "Found it."

    engine.registry.register(read_excerpt)
    _events(engine.run("Check my workbook", free_task=task))
    assert any(m.get("content") == "Write a systematic review" for m in engine.messages)
    _events(engine.retry())
    assert engine.provider.models == [WOLF + "-daily"] * 3
    assert all(call["extra_body"] == {"mimi_daily_task": task.task_id} for call in engine.provider.settings)


def test_manual_messages_require_one_explicit_credit_choice_and_recheck_after_reset(tmp_path, monkeypatch):
    manager = _manager(tmp_path, monkeypatch)
    manager.secrets.put("provider:qualitati", {"api_key": "test-key"})
    tier = {"wolf_daily": {"day": DAY, "remaining": 0}}
    monkeypatch.setattr("coworker.server.app.fresh_task_allowance", lambda *_: tier)
    with TestClient(create_app(manager)) as client:
        with client.websocket_connect("/ws/session/consent") as ws:
            assert ws.receive_json()["type"] == "ready"
            for bad in [{}, {"manual_credits": "yes"}, {"auto_credits": True},
                        {"manual_credits": True, "daily_day": DAY}, {"manual_credits": True, "steer_only": True}]:
                assert _send(ws, model=WOLF, **bad)[-1]["type"] == "input_rejected"
            assert _send(ws, model=AUTO, manual_credits=True)[-1]["type"] == "input_rejected"
            assert _send(ws, model=WOLF, manual_credits=True)[-1]["type"] == "turn_done"
            assert _send(ws)[-1]["type"] == "input_rejected"
            assert _send(ws, model=WOLF)[-1]["type"] == "input_rejected"
            tier["wolf_daily"]["remaining"] = 5
            assert _send(ws, model=WOLF, manual_credits=True)[-1]["type"] == "turn_done"
            tier.clear()
            assert _send(ws, model=WOLF, manual_credits=True)[-1]["type"] == "input_rejected"
    assert manager.provider.models == [WOLF, WOLF + "-daily"]


def test_a_turn_has_one_account_receipt_across_tools_and_the_prompt_never_sees_the_id(tmp_path, monkeypatch):
    manager = _manager(tmp_path, monkeypatch)
    manager.secrets.put("provider:qualitati", {"api_key": "test-key"})
    manager.provider.answers = [tool_turn("read_excerpt", {}), text_turn("OK")]
    receipts = []

    def receipt(secrets, usage):
        receipts.append(usage)
        return "Auto used Wolf. 4 of 5 free tasks left today. 0 credits spent."

    monkeypatch.setattr("coworker.server.app.task_receipt", receipt)
    with TestClient(create_app(manager)) as client:
        with client.websocket_connect("/ws/session/receipt") as ws:
            assert ws.receive_json()["type"] == "ready"
            events = _send(ws, model=AUTO, text="Hello", task_usage=True, shared_empty=True,
                           daily_day=DAY, daily_models=["mimi-wolf"])
            notices = [e["data"] for e in events if e["type"] == "notice" and e["data"]["kind"] == "task_usage"]
            assert len(notices) == 1 and notices[0]["text"].endswith("0 credits spent.")
            assert notices[0]["site"] == "global"
            assert events[-1]["type"] == "turn_done"
    assert manager.provider.models == [WOLF + "-daily"] * 2
    assert len(receipts) == 1 and receipts[0]["calls"] == 2
    assert all(s["extra_body"]["mimi_turn_id"] == receipts[0]["id"] for s in manager.provider.settings)
    assert "_mimi_turn" not in str(manager.provider.inputs)
    assert receipts[0]["id"] not in str(manager.provider.inputs)
    assert manager.session_store.load("receipt").messages[-1]["kind"] == "task_usage"


def test_rejected_step_reports_only_the_actual_free_fallback_as_a_settled_call(tmp_path):
    refusal = RuntimeError('Error code: 409 - {"detail": {"code": "DAILY_TASK_UNAVAILABLE"}}')
    engine = _engine(tmp_path, refusal, text_turn("Finished"))
    task = FreeTask.from_frame({"model": AUTO, "daily_day": DAY, "daily_models": ["mimi-wolf"]})
    _events(engine.run("Check my workbook", free_task=task, track_usage=True))
    usage = engine.messages[0]["_mimi_turn"]
    assert usage["calls"] == 1
    assert engine.provider.settings[-1]["extra_body"] == {
        "mimi_turn_id": usage["id"], "mimi_fallback_from": "wolf", "mimi_free_only": True,
    }
    _events(engine.run("Next task", track_usage=True))
    assert "mimi_fallback_from" not in engine.provider.settings[-1]["extra_body"]
    assert engine.provider.settings[-1]["extra_body"]["mimi_turn_id"] != usage["id"]


def test_a_delayed_receipt_never_displays_an_unverified_zero(tmp_path, monkeypatch):
    import httpx

    from coworker.qualitati import task_receipt

    manager = _manager(tmp_path, monkeypatch)
    manager.secrets.put("provider:qualitati_cn", {"api_key": "test-key"})
    usage = {"selection": CN, "id": "a" * 32, "calls": 2}
    replies = [{"pending": True}, {"pending": False, "tiers": ["wolf"], "credits": 0.125,
                                  "allowances": {"wolf": {"remaining": 4, "limit": 5}}}]

    def post(url, **kw):
        assert url == "https://qualitati.cn/api/llm/v1/task-receipt"
        assert kw["json"] == {"turn_id": usage["id"], "calls": 2, "completed": True}
        return httpx.Response(200, json=replies.pop(0)) if replies else httpx.Response(404)

    monkeypatch.setattr(httpx, "post", post)
    assert task_receipt(manager.secrets, usage) == "Auto used Wolf. 4 of 5 free tasks left today. 0.125 credits spent."
    assert "unconfirmed" in task_receipt(manager.secrets, usage)
