"""Tests for automation — models, store, next-run math, scheduler loop, tools, REST.

No network and no LLM: the scheduler's runner is injected with a fake; the agent-facing tools
operate on a real SQLite store; execution policy (catch-up, overlap) is exercised directly.
"""

from __future__ import annotations

import asyncio
import time
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

import pytest
from helpers import wait_until

from coworker.automation import (
    Schedule,
    ScheduledTask,
    Scheduler,
    TaskRun,
    TaskStore,
    compute_next_run,
)
from coworker.automation.tools import scheduling_tools


def _task(**kw) -> ScheduledTask:
    kw.setdefault("title", "Daily brief")
    kw.setdefault("instructions", "search the web and brief me")
    kw.setdefault("schedule", Schedule(kind="cron", cron="10 19 * * *"))
    kw.setdefault("workspace", "/tmp/cw-auto")
    return ScheduledTask(**kw)


# -- model / schedule ----------------------------------------------------------
def test_schedule_human():
    assert Schedule("cron", cron="10 19 * * *").human() == "Every day at ~7:10 PM"
    assert "Monday" in Schedule("cron", cron="0 9 * * 1").human()
    assert Schedule("cron", cron="0 9 5 * *").human() == "Monthly on day 5 at ~9:00 AM"
    assert Schedule("once", fire_at="2026-07-01T09:00:00").human().startswith("Once at")


def test_weekly_labels_match_the_day_the_scheduler_actually_runs():
    after = datetime(2026, 6, 5, 18, tzinfo=timezone.utc).timestamp()
    for day in range(8):
        sched = Schedule("cron", cron=f"0 0 * * {day}", timezone="UTC")
        fire = compute_next_run(_task(schedule=sched), after=after)
        weekday = datetime.fromtimestamp(fire, timezone.utc).weekday()
        name = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"][weekday]
        assert sched.human() == f"Every {name} at ~12:00 AM"
    assert Schedule("cron", "0 9 * * 1-5").human() == "Weekdays at ~9:00 AM"
    assert Schedule("cron", "0 9 * * 0,6").human() == "Weekends at ~9:00 AM"
    assert Schedule("cron", "0 9 * 6 *").human() == "0 9 * 6 *"


def test_task_gets_own_thread_id():
    t = _task()
    assert t.task_session_id == f"__task__{t.id}"
    assert t.public()["schedule"] == "Every day at ~7:10 PM"


def test_compute_next_run_cron_explicit_utc():
    t = _task(schedule=Schedule(kind="cron", cron="10 19 * * *", timezone="UTC"))
    after = datetime(2026, 6, 5, 18, 0, tzinfo=timezone.utc).timestamp()
    nxt = compute_next_run(t, after=after)
    assert datetime.fromtimestamp(nxt, tz=timezone.utc) == datetime(
        2026, 6, 5, 19, 10, tzinfo=timezone.utc
    )


def test_compute_next_run_defaults_to_local_time():
    """Default 'local' tz: '7:10pm' fires at 19:10 on the *machine's* clock, not UTC."""
    t = _task()  # Schedule default timezone == "local"
    assert t.schedule.timezone == "local"
    nxt = compute_next_run(t)
    local = datetime.fromtimestamp(nxt).astimezone()
    assert (local.hour, local.minute) == (19, 10)



def test_a_daily_local_schedule_keeps_its_clock_time_across_the_end_of_summer_time(monkeypatch):
    # Europe's clocks went back on 2026-10-25; a fixed +02:00 offset made 19:10 fire at 18:10.
    monkeypatch.setenv("TZ", "Europe/Paris")
    t = _task()
    paris = ZoneInfo("Europe/Paris")
    before = datetime(2026, 10, 24, 20, 0, tzinfo=paris).timestamp()
    nxt = datetime.fromtimestamp(compute_next_run(t, after=before), tz=paris)
    assert (nxt.day, nxt.hour, nxt.minute) == (25, 19, 10)

def test_compute_next_run_once_in_past_is_none():
    past = "2020-01-01T00:00:00+00:00"
    t = _task(schedule=Schedule(kind="once", fire_at=past))
    assert compute_next_run(t) is None


# -- store ---------------------------------------------------------------------
def test_store_crud_and_due(tmp_path):
    store = TaskStore(tmp_path / "auto.db")
    t = _task(
        schedule=Schedule(kind="cron", cron="* * * * *")
    )  # every minute → due soon
    store.save(t)
    assert store.get(t.id).title == "Daily brief"
    assert [x.id for x in store.list()] == [t.id]
    # next_run computed + due() finds it once we're past next_run
    due = store.due(now=t.next_run + 1)
    assert [x.id for x in due] == [t.id]
    # disabled tasks are not due
    t.enabled = False
    store.save(t)
    assert store.due(now=t.next_run + 1 if t.next_run else 9e9) == []
    assert store.delete(t.id) is True and store.get(t.id) is None


def test_store_runs_history(tmp_path):
    store = TaskStore(tmp_path / "auto.db")
    t = _task()
    store.save(t)
    store.add_run(TaskRun(task_id=t.id, status="ok", result_text="hi"))
    store.add_run(TaskRun(task_id=t.id, status="error", error="boom"))
    runs = store.runs(t.id)
    assert len(runs) == 2 and runs[0].status in ("ok", "error")


# -- scheduler loop ------------------------------------------------------------
async def test_scheduler_runs_due_task_and_advances(tmp_path):
    store = TaskStore(tmp_path / "auto.db")
    t = _task(schedule=Schedule(kind="cron", cron="* * * * *"))
    store.save(t)
    # force it due now
    t.next_run = 1.0
    store.save(t)
    t.next_run = 1.0  # save() recomputes; push it into the past again
    store._conn.execute("UPDATE scheduled_tasks SET next_run=1.0 WHERE id=?", (t.id,))
    store._conn.commit()

    ran: list[str] = []

    async def runner(task, trigger):
        ran.append(task.id)
        return TaskRun(task_id=task.id, status="ok", trigger=trigger)

    sched = Scheduler(store, runner, tick_seconds=0.05)
    sched.start()
    assert await wait_until(lambda: ran == [t.id]), "scheduler never ran the due task"
    await sched.stop()
    advanced = store.get(t.id)
    assert advanced.run_count == 1 and advanced.last_status == "ok"
    assert (
        advanced.next_run is not None and advanced.next_run > 1.0
    )  # moved to the future


async def test_scheduler_skips_overlapping_run(tmp_path):
    store = TaskStore(tmp_path / "auto.db")
    t = _task()
    store.save(t)
    gate = asyncio.Event()
    started = 0

    async def slow_runner(task, trigger):
        nonlocal started
        started += 1
        await gate.wait()
        return TaskRun(task_id=task.id, status="ok")

    sched = Scheduler(store, slow_runner)
    first = asyncio.create_task(sched.run_task(t, trigger="manual"))
    assert await wait_until(lambda: started == 1), "first run never started"
    second = await sched.run_task(t, trigger="manual")  # overlaps → skipped
    assert second is None and started == 1
    gate.set()
    await first


# -- agent-facing tools --------------------------------------------------------
def test_create_and_list_tools(tmp_path):
    store = TaskStore(tmp_path / "auto.db")
    origin = {
        "surface": "cowork",
        "session_id": "s1",
        "workspace": "/tmp/ws",
        "agent": "cowork",
    }
    tools = {
        t.__name__: t
        for t in scheduling_tools(store, origin=origin, default_workspace="/tmp/ws")
    }

    out = tools["create_scheduled_task"](
        title="Brief", instructions="brief me", cron="10 19 * * *"
    )
    assert out["ok"] and out["schedule"] == "Every day at ~7:10 PM"
    # create surfaces a confirm card → gated
    assert (
        tools["create_scheduled_task"].__aisuite_tool_metadata__.requires_approval
        is True
    )

    listed = tools["list_scheduled_tasks"]()["tasks"]
    assert (
        len(listed) == 1
        and listed[0]["origin_session_id" if False else "title"] == "Brief"
    )
    saved = store.list()[0]
    assert saved.origin_session_id == "s1" and saved.workspace == "/tmp/ws"
    assert saved.mode == "accept_edits"  # same default as a new conversation

    bad = tools["create_scheduled_task"](title="x", instructions="y", cron="not-a-cron")
    assert "invalid cron" in bad["error"]
    none = tools["create_scheduled_task"](title="x", instructions="y")
    assert "error" in none  # neither cron nor fire_at


def test_update_and_delete_tools(tmp_path):
    store = TaskStore(tmp_path / "auto.db")
    tools = {
        t.__name__: t
        for t in scheduling_tools(
            store, origin={"workspace": "/tmp/ws"}, default_workspace="/tmp/ws"
        )
    }
    tid = tools["create_scheduled_task"](
        title="X", instructions="do", cron="0 9 * * *"
    )["id"]
    assert (
        tools["update_scheduled_task"](id=tid, enabled=False)["task"]["enabled"]
        is False
    )
    assert store.get(tid).next_run is None  # disabled → no next run
    assert tools["delete_scheduled_task"](id=tid)["ok"] is True
    assert tools["update_scheduled_task"](id=tid)["error"]


async def test_a_scheduled_run_whose_model_fails_is_recorded_as_an_error_and_sends_no_done_notice(
    tmp_path, monkeypatch
):
    from coworker.providers import ModelCapabilities, ProviderClient
    from coworker.server.manager import SessionManager

    class DeadProvider(ProviderClient):
        def complete(self, *, model, messages, tools=None, **settings):
            raise RuntimeError("model is dead (401)")

        def capabilities(self, model):
            return ModelCapabilities()

    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    ws = tmp_path / "ws"
    ws.mkdir()
    manager = SessionManager(data_dir=tmp_path / "data", provider=DeadProvider())
    notified = []

    async def notify(task, run):
        notified.append(run)

    manager._notify_task_done = notify
    task = _task(workspace=str(ws), agent="cowork", notify_on_completion=True)
    manager.task_store.save(task)

    run = await manager._run_scheduled_task(task, trigger="manual")
    assert run.status == "error"
    assert run.error
    assert notified == []


# -- run persists as a continuable session -------------------------------------
async def test_scheduled_run_persists_continuable_session(tmp_path, monkeypatch):
    from coworker.providers import AssistantTurn, ModelCapabilities, ProviderClient
    from coworker.server.manager import SessionManager, _last_assistant_text

    class ScriptedProvider(ProviderClient):
        def __init__(self, turns):
            self._turns = list(turns)

        def complete(self, *, model, messages, tools=None, **settings):
            return self._turns.pop(0)

        def capabilities(self, model):
            return ModelCapabilities()

    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    ws = tmp_path / "ws"
    ws.mkdir()
    # two turns: the scheduled run, then a follow-up question
    provider = ScriptedProvider(
        [
            AssistantTurn(text="Daily brief: all quiet.", finish_reason="stop"),
            AssistantTurn(text="Sure — here is more detail.", finish_reason="stop"),
        ]
    )
    manager = SessionManager(data_dir=tmp_path / "data", provider=provider)
    task = _task(workspace=str(ws), agent="cowork")
    manager.task_store.save(task)

    run = await manager._run_scheduled_task(task, trigger="manual")
    assert run.status == "ok" and run.session_id == f"__run__{run.run_id}"
    assert run.result_text == "Daily brief: all quiet."

    # the run is now a real, reopenable session with the transcript
    record = manager.session_store.load(run.session_id)
    assert (
        record is not None
        and record.workspace
        and any("Scheduled run" in (m.get("content") or "") for m in record.messages)
    )
    # …and it is continuable: a follow-up turn reuses the same thread
    engine = manager.get_engine(run.session_id, workspace=str(ws), agent="cowork")
    async for _ in engine.run("tell me more"):
        pass
    assert _last_assistant_text(engine.messages) == "Sure — here is more detail."


def test_task_engine_has_no_scheduling_tools(tmp_path, monkeypatch):
    """A scheduled run executes its instructions — it must not be able to (re)schedule. With
    instructions like 'every day at 5:32pm, prepare…', an agent holding create_scheduled_task
    creates another automation instead of doing the task."""
    from coworker.providers import (
        AssistantTurn as _AT,
    )
    from coworker.providers import (
        ModelCapabilities,
        ProviderClient,
    )
    from coworker.server import SessionManager

    class _Provider(ProviderClient):
        def complete(self, *, model, messages, tools=None, **settings):
            return _AT(text="ok", finish_reason="stop")

        def capabilities(self, model):
            return ModelCapabilities()

    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    ws = tmp_path / "ws"
    ws.mkdir()
    manager = SessionManager(data_dir=tmp_path / "data", provider=_Provider())
    task = _task(workspace=str(ws), agent="cowork")
    manager.task_store.save(task)

    engine = manager._build_task_engine(task, session_id="__run__test")
    names = set(engine.registry.names())
    assert "create_scheduled_task" not in names
    assert "update_scheduled_task" not in names
    assert "write_file" in names  # the deliverable tools are still there
    assert engine.tool_journal is manager.session_store
    assert engine.session_id == "__run__test"
    assert callable(engine.checkpoint)


async def test_live_scheduled_approval_cannot_start_a_second_resume(
    tmp_path, monkeypatch
):
    import aisuite as ai

    from coworker.engine import TurnEngine
    from coworker.permissions import PermissionEngine
    from coworker.providers import (
        AssistantTurn,
        ModelCapabilities,
        ProviderClient,
        ToolCall,
    )
    from coworker.server import SessionManager
    from coworker.tools import RecoveryPolicy, ToolRegistry

    class ScriptedProvider(ProviderClient):
        def __init__(self):
            self.turns = [
                AssistantTurn(
                    tool_calls=[
                        ToolCall(
                            id="scheduled-call",
                            name="dangerous_action",
                            arguments={},
                        )
                    ]
                ),
                AssistantTurn(text="done", finish_reason="stop"),
            ]

        def complete(self, *, model, messages, tools=None, **settings):
            return self.turns.pop(0)

        def capabilities(self, model):
            return ModelCapabilities()

    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    workspace = tmp_path / "ws"
    workspace.mkdir()
    provider = ScriptedProvider()
    manager = SessionManager(data_dir=tmp_path / "data", provider=provider)
    task = _task(workspace=str(workspace), agent="cowork")
    manager.task_store.save(task)
    effects: list[str] = []

    def build_task_engine(task, *, session_id):
        def dangerous_action():
            effects.append("executed")
            return {"ok": True}

        registry = ToolRegistry()
        registry.register(
            dangerous_action,
            metadata=ai.ToolMetadata(
                name="dangerous_action",
                category="connector",
                risk_level="medium",
                capabilities=["write"],
                requires_approval=True,
            ),
            schema={
                "type": "function",
                "function": {
                    "name": "dangerous_action",
                    "description": "A consequential test action.",
                    "parameters": {"type": "object", "properties": {}},
                },
            },
            recovery_policy=RecoveryPolicy.NON_REPLAYABLE,
        )
        engine = TurnEngine(
            provider=provider,
            registry=registry,
            permissions=PermissionEngine(workspace_root=workspace),
            model="test-model",
            approver=manager._scheduled_approver(task, session_id),
        )
        engine.agent_name = "cowork"
        manager._wire_tool_recovery(engine, session_id)
        return engine

    monkeypatch.setattr(manager, "_build_task_engine", build_task_engine)
    running = asyncio.create_task(manager._run_scheduled_task(task, trigger="manual"))

    pending = []
    for _ in range(100):
        await asyncio.sleep(0.01)
        pending = manager.inbox.pending()
        if pending:
            break
    assert len(pending) == 1
    assert manager.is_running(pending[0].session_id)

    await manager.resolve_inbox(pending[0].id, "allow")
    run = await running

    assert run.status == "ok"
    assert effects == ["executed"]


async def test_manual_run_prepare_and_finalize(tmp_path, monkeypatch):
    from coworker.providers import AssistantTurn, ModelCapabilities, ProviderClient
    from coworker.server.manager import SessionManager

    class ScriptedProvider(ProviderClient):
        def __init__(self, turns):
            self._turns = list(turns)

        def complete(self, *, model, messages, tools=None, **settings):
            return self._turns.pop(0)

        def capabilities(self, model):
            return ModelCapabilities()

    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    ws = tmp_path / "ws"
    ws.mkdir()
    manager = SessionManager(
        data_dir=tmp_path / "data",
        provider=ScriptedProvider(
            [AssistantTurn(text="Done — briefing ready.", finish_reason="stop")]
        ),
    )
    task = _task(workspace=str(ws), agent="cowork")
    manager.task_store.save(task)

    # prepare: a "running" run + a session to open live (NOT executed yet)
    prep = manager.prepare_manual_run(task.id)
    assert prep["ok"] and prep["session_id"] == f"__run__{prep['run_id']}"
    # The prompt wraps the instructions in execute-now framing (so the live agent runs the task
    # instead of re-scheduling it) and carries them verbatim.
    assert prep["agent"] == "cowork"
    assert task.instructions in prep["prompt"]
    assert "do not create or modify any scheduled tasks" in prep["prompt"]
    assert manager.task_store.runs(task.id)[0].status == "running"

    # the GUI drives the run live over the session, then finalize records the outcome
    engine = manager.get_engine(prep["session_id"], workspace=str(ws), agent="cowork")
    async for _ in engine.run(prep["prompt"]):
        pass
    manager.save(prep["session_id"], engine)

    out = manager.finalize_manual_run(task.id, prep["run_id"])
    assert out["ok"] and out["run"]["status"] == "ok"
    assert out["run"]["result_text"] == "Done — briefing ready."
    assert manager.task_store.get(task.id).run_count == 1


@pytest.mark.parametrize(
    ("terminal", "data", "expected_error"),
    [
        ("error", {"error": "Provider unavailable"}, "Provider unavailable"),
        ("interrupted", {}, "stopped"),
        ("turn_end", {"status": "max_iterations_exceeded"}, "step budget"),
        ("turn_end", {"status": "repetition_stop"}, "repeating"),
        ("turn_end", {"status": "tool_failure_stop"}, "tools failed"),
        ("turn_end", {"status": "refused"}, "declined"),
        ("turn_end", {"status": "completed"}, None),
        ("turn_end", {"status": "completed"}, "could not save"),
        (None, {}, "without finishing"),
    ],
)
def test_the_first_live_turn_records_its_own_outcome_without_a_client_callback(
    tmp_path, monkeypatch, terminal, data, expected_error
):
    from fastapi.testclient import TestClient
    from helpers import CapturingProvider

    from coworker.events import Event, EventType
    from coworker.server import SessionManager, create_app

    manager = SessionManager(data_dir=tmp_path / "data", provider=CapturingProvider())
    task = _task(workspace=str(tmp_path / "work"))
    manager.task_store.save(task)
    prep = manager.prepare_manual_run(task.id)
    sid = prep["session_id"]
    engine = manager.get_engine(sid, workspace=task.workspace)

    if expected_error == "could not save":
        save = manager.save

        def fail_final_save(session_id, engine):
            if engine.messages[-1]["role"] == "assistant":
                raise OSError("Disk full")
            save(session_id, engine)

        monkeypatch.setattr(manager, "save", fail_final_save)

    async def turn(content, **kwargs):
        engine.messages.append({"role": "user", "content": content})
        yield Event(EventType.TURN_START, {"input": content})
        # A partial response alone can't tell us whether the run completed.
        engine.messages.append({"role": "assistant", "content": "Here is the draft"})
        if terminal:
            yield Event(EventType(terminal), data)

    monkeypatch.setattr(engine, "run", turn)
    client = TestClient(create_app(manager))
    with client.websocket_connect(f"/ws/session/{sid}") as ws:
        assert ws.receive_json()["type"] == "ready"
        ws.send_json({"type": "user_message", "text": prep["prompt"]})
        while (event := ws.receive_json())["type"] != "turn_done":
            pass
        assert event["data"]["completed"] is (expected_error is None)
    run = manager.task_store.find_run(prep["run_id"])
    assert run.status == ("error" if expected_error else "ok")
    if expected_error:
        assert expected_error in run.error
    else:
        assert run.error is None
    assert manager.task_store.get(task.id).last_status == run.status
    # An older desktop calling finalize again must not rewrite history.
    assert manager.finalize_manual_run(task.id, run.run_id)["run"] == run.to_dict()
    assert manager.task_store.get(task.id).run_count == 1


@pytest.mark.parametrize("kind", ["error", "interrupted"])
def test_manual_history_keeps_a_saved_failure_after_partial_output(tmp_path, kind):
    from coworker.server import SessionManager
    from coworker.sessions import SessionRecord

    manager = SessionManager(data_dir=tmp_path / "data")
    task = _task(workspace=str(tmp_path / "work"))
    manager.task_store.save(task)
    prep = manager.prepare_manual_run(task.id)
    manager.session_store.save(SessionRecord(
        session_id=prep["session_id"], workspace=task.workspace, model="test", mode="interactive",
        messages=[{"role": "assistant", "content": "Partial"}, {"role": "notice", "kind": kind}],
    ))
    result = manager.finalize_manual_run(task.id, prep["run_id"])
    assert result["run"]["status"] == "error" and result["run"]["error"]


# -- REST ----------------------------------------------------------------------
def test_automations_rest(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from coworker.server.app import create_app
    from coworker.server.manager import SessionManager

    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    manager = SessionManager(data_dir=tmp_path / "data")
    # seed a task directly via the store
    t = _task(workspace=str(tmp_path / "ws"))
    manager.task_store.save(t)
    client = TestClient(create_app(manager))

    tasks = client.get("/v1/automations").json()["tasks"]
    assert (
        tasks[0]["title"] == "Daily brief"
        and tasks[0]["schedule"] == "Every day at ~7:10 PM"
    )
    assert (
        client.patch(f"/v1/automations/{t.id}", json={"enabled": False}).json()["task"][
            "enabled"
        ]
        is False
    )
    assert client.get(f"/v1/automations/{t.id}").json()["task"]["id"] == t.id
    assert client.delete(f"/v1/automations/{t.id}").json()["ok"] is True


# -- unseen-run tracking (UX-023 sidebar badges) --------------------------------
def test_unseen_runs_counted_and_cleared_by_mark_seen(tmp_path, monkeypatch):
    """list_automations surfaces unseen counts (runs after the seen mark), with
    unseen_failed keyed to the NEWEST unseen run; mark_automation_seen clears them
    and later runs count fresh."""
    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    from coworker.server.manager import SessionManager

    manager = SessionManager(data_dir=tmp_path / "data")
    t = manager.task_store.save(_task())
    manager.task_store.add_run(TaskRun(task_id=t.id, status="ok"))
    manager.task_store.add_run(TaskRun(task_id=t.id, status="error"))

    row = manager.list_automations()["tasks"][0]
    assert row["unseen_runs"] == 2
    assert row["unseen_failed"] is True  # newest unseen run errored

    assert manager.mark_automation_seen(t.id)["ok"]
    row = manager.list_automations()["tasks"][0]
    assert row["unseen_runs"] == 0 and row["unseen_failed"] is False

    time.sleep(0.01)  # a run strictly after the seen mark
    manager.task_store.add_run(TaskRun(task_id=t.id, status="ok"))
    row = manager.list_automations()["tasks"][0]
    assert row["unseen_runs"] == 1 and row["unseen_failed"] is False

    assert not manager.mark_automation_seen("task-nope")["ok"]


@pytest.mark.asyncio
async def test_scheduled_run_broadcasts_run_started_event(tmp_path, monkeypatch):
    """UX-026: the moment a scheduled run starts, every /ws/events socket hears
    automation_run_started (the top-right toast). Dead sockets drop silently."""
    from coworker.providers import AssistantTurn, ModelCapabilities, ProviderClient
    from coworker.server.manager import SessionManager

    class ScriptedProvider(ProviderClient):
        def complete(self, *, model, messages, tools=None, **settings):
            return AssistantTurn(text="done", finish_reason="stop")

        def capabilities(self, model):
            return ModelCapabilities()

    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    ws = tmp_path / "ws"
    ws.mkdir()
    manager = SessionManager(data_dir=tmp_path / "data", provider=ScriptedProvider())
    task = _task(workspace=str(ws), agent="cowork")
    manager.task_store.save(task)

    heard: list = []

    async def listener(message):
        heard.append(message)

    async def dead(message):
        raise RuntimeError("socket gone")

    manager.register_event_client(listener)
    manager.register_event_client(dead)
    run = await manager._run_scheduled_task(task, trigger="schedule")

    (event,) = [m for m in heard if m["type"] == "automation_run_started"]
    assert event["data"]["task_id"] == task.id
    assert event["data"]["task_title"] == task.title
    assert event["data"]["session_id"] == run.session_id
    assert event["data"]["trigger"] == "schedule"
    assert dead not in manager._event_clients  # dropped, not fatal


# -- the runaway-automation regression (owner-hit 2026-08-31) ------------------
def _force_due(store, task) -> None:
    """Push a saved task's next_run into the past (save() recomputes it)."""
    store._conn.execute(
        "UPDATE scheduled_tasks SET next_run=1.0 WHERE id=?", (task.id,)
    )
    store._conn.commit()


async def test_a_schedule_advances_even_when_recording_the_failure_fails(tmp_path):
    """The runaway loop: on a host out of file descriptors the run failed AND writing
    the failure failed, the exception escaped past the reschedule, so next_run never
    moved and the task came due again on every 30s tick — each retry leaking more
    descriptors. Hundreds of dead sessions, all "[Errno 24] Too many open files"."""
    store = TaskStore(tmp_path / "auto.db")
    t = _task(schedule=Schedule(kind="cron", cron="* * * * *"))
    store.save(t)
    _force_due(store, t)

    async def failing_runner(task, trigger):
        raise OSError(24, "Too many open files")

    sched = Scheduler(store, failing_runner)
    # The store cannot record the failure either — the disk/descriptor problem that
    # broke the run breaks the write about it.
    def refuse(_run):
        raise OSError(24, "Too many open files")

    store.add_run = refuse  # type: ignore[method-assign]

    await sched.run_task(t, trigger="schedule")

    advanced = store.get(t.id)
    assert advanced is not None
    assert advanced.last_status == "error"
    # The one thing that must hold: it is no longer due, so the next tick lets it be.
    assert advanced.next_run is not None and advanced.next_run > time.time()
    assert store.due() == []


def test_finished_automation_runs_do_not_pile_up_live_engines(tmp_path):
    """The root cause of the runaway. Every scheduled run registered a live engine
    under its `__run__` session and nothing ever removed one — `delete_session`
    refuses `__` ids, so the user could not clear them either. On a machine that had
    been up a while that ends as "[Errno 24] Too many open files", every later run
    fails, and (before the scheduler fix) the schedule stopped advancing and retried
    every tick for ever.

    Retiring one is free: the transcript is on disk and reopening rebuilds it."""
    from coworker.server.manager import SessionManager

    mgr = SessionManager(workspace=tmp_path, data_dir=tmp_path / "state")

    class _Engine:
        def __init__(self) -> None:
            self.python_kernel = _Kernel()
            self.executor = _Kernel()

    class _Kernel:
        closed = False

        def close(self) -> None:
            self.closed = True

    engines = {f"__run__r{i}": _Engine() for i in range(40)}
    mgr._engines.update(engines)
    mgr._engines["a-real-session"] = _Engine()  # a person's session, not a run

    newest = "__run__r39"
    mgr._retire_finished_run_engines(keep=newest)

    kept = [sid for sid in mgr._engines if sid.startswith("__run__")]
    assert len(kept) == mgr._RUN_ENGINE_CACHE + 1, kept
    assert newest in kept, "the run just registered must survive"
    assert kept == sorted(kept, key=lambda s: int(s.removeprefix("__run__r")))[-len(kept):], (
        "the survivors must be the newest, not an arbitrary slice"
    )
    # A person's own session is never touched by automation housekeeping.
    assert "a-real-session" in mgr._engines
    # And the retired kernels are actually shut down — dropping the reference does
    # not reclaim a child process holding pipes.
    retired = [sid for sid in engines if sid not in kept]
    assert retired and all(engines[sid].python_kernel.closed for sid in retired)
    # ...and so are their shells, which a reader thread otherwise keeps alive.
    assert all(engines[sid].executor.closed for sid in retired)


def test_a_run_still_going_is_never_retired(tmp_path):
    """Age is not the test — liveness is. A long automation parked on an approval
    must keep its engine however many runs have started since."""
    from coworker.server.manager import SessionManager

    mgr = SessionManager(workspace=tmp_path, data_dir=tmp_path / "state")

    class _Engine:
        python_kernel = None

    for i in range(40):
        mgr._engines[f"__run__r{i}"] = _Engine()
    parked = "__run__r0"  # the oldest of all
    mgr.try_mark_running(parked)

    mgr._retire_finished_run_engines(keep="__run__r39")

    assert parked in mgr._engines, "a live run lost its engine mid-flight"


async def test_a_scheduled_run_reaches_the_five_a_chart(tmp_path, monkeypatch):
    """An automation ran and the chart still read 100% Access.

    Two faults met here. `turn_scheduled` — the flag the classifier reads to place a
    turn on the Automation rung — was initialised to False and set by NOBODY, so that
    rung was unreachable by construction. And banking happens in the websocket turn
    loop, which only interactive sessions go through, so a scheduled run's totals were
    simply dropped. The one rung an automation exists to demonstrate could never
    register (owner-hit 2026-08-31).
    """
    from coworker.providers import AssistantTurn, ModelCapabilities, ProviderClient
    from coworker.server import SessionManager

    class ScriptedProvider(ProviderClient):
        def __init__(self, turns):
            self._turns = list(turns)

        def complete(self, *, model, messages, tools=None, **settings):
            return self._turns.pop(0)

        def capabilities(self, model):
            return ModelCapabilities()

    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    ws = tmp_path / "ws"
    ws.mkdir()
    provider = ScriptedProvider([AssistantTurn(text="All quiet.", finish_reason="stop")])
    manager = SessionManager(data_dir=tmp_path / "data", provider=provider)
    task = _task(workspace=str(ws), agent="cowork")
    manager.task_store.save(task)

    run = await manager._run_scheduled_task(task, trigger="schedule")
    assert run.status == "ok"

    counts = manager._prefs.get("five_a") or {}
    assert counts.get("Automation", 0) >= 1, f"the run never reached the chart: {counts}"
    assert not counts.get("Access"), "a scheduled run is not the model answering directly"


# -- a run that meets an outage ---------------------------------------------------------
class _Outage(RuntimeError):
    status_code = 503


def _run_in_outage(tmp_path, monkeypatch, answers, *, waits=(0, 0, 0), cron="0 9 * * *"):
    """A manager whose model gives these answers in turn; an exception is raised."""
    from coworker.providers import ModelCapabilities, ProviderClient
    from coworker.server.manager import SessionManager

    class Model(ProviderClient):
        calls = 0

        def complete(self, *, model, messages, tools=None, **settings):
            self.calls += 1
            answer = answers.pop(0)
            if isinstance(answer, Exception):
                raise answer
            return answer

        def capabilities(self, model):
            return ModelCapabilities()

    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    monkeypatch.setattr(SessionManager, "_OUTAGE_WAITS", waits)
    (tmp_path / "ws").mkdir()
    model = Model()
    manager = SessionManager(data_dir=tmp_path / "data", provider=model)
    build = manager._build_task_engine

    def impatient(*args, **kwargs):
        engine = build(*args, **kwargs)
        engine.retry_delays = ()  # its own minute and a half of trying again
        return engine

    manager._build_task_engine = impatient
    task = _task(
        workspace=str(tmp_path / "ws"), agent="cowork", schedule=Schedule(kind="cron", cron=cron)
    )
    manager.task_store.save(task)
    return manager, model, task


async def test_a_scheduled_run_waits_out_an_outage_and_goes_on_where_it_stopped(tmp_path, monkeypatch):
    # 15 runs were lost to outages of minutes, and Mimi came back to them a day or more later.
    from coworker.providers import AssistantTurn, ToolCall

    write = ToolCall(id="c1", name="write_file", arguments={"path": "note.txt", "content": "once"})
    manager, model, task = _run_in_outage(tmp_path, monkeypatch, [
        AssistantTurn(text=None, tool_calls=[write], finish_reason="tool_calls"),
        _Outage("Service Unavailable"), _Outage("Service Unavailable"),
        AssistantTurn(text="The note is written.", finish_reason="stop"),
    ])
    run = await manager._run_scheduled_task(task, trigger="schedule")
    assert (run.status, run.error, run.result_text) == ("ok", None, "The note is written.")
    messages = manager.session_store.load(run.session_id).messages
    assert sum(m.get("role") == "user" for m in messages) == 1
    assert sum(m.get("role") == "tool" for m in messages) == 1  # what was done is not done again
    assert len(manager.task_store.runs(task.id)) == 1


async def test_a_scheduled_run_gives_up_after_the_last_wait(tmp_path, monkeypatch):
    manager, model, task = _run_in_outage(tmp_path, monkeypatch, [_Outage("Service Unavailable")] * 9)
    run = await manager._run_scheduled_task(task, trigger="schedule")
    assert run.status == "error" and "temporarily unavailable" in run.error
    assert model.calls == 4


async def test_only_an_outage_is_waited_out(tmp_path, monkeypatch):
    manager, model, task = _run_in_outage(tmp_path, monkeypatch, [RuntimeError("model is dead (401)")] * 9)
    assert (await manager._run_scheduled_task(task, trigger="schedule")).status == "error"
    assert model.calls == 1


async def test_a_run_does_not_wait_past_its_next_time(tmp_path, monkeypatch):
    # Every minute: the next run comes long before ten minutes have gone by.
    manager, model, task = _run_in_outage(
        tmp_path, monkeypatch, [_Outage("Service Unavailable")] * 9, waits=(600,), cron="* * * * *")
    run = await asyncio.wait_for(manager._run_scheduled_task(task, trigger="schedule"), 10)
    assert run.status == "error" and model.calls == 1


async def test_a_waiting_run_says_when_it_tries_again_and_can_be_stopped(tmp_path, monkeypatch):
    # Yearly, so that the next time is always further off than the wait.
    manager, model, task = _run_in_outage(
        tmp_path, monkeypatch, [_Outage("Service Unavailable")] * 9, waits=(600,), cron="0 0 1 6 *")
    going = asyncio.create_task(manager._run_scheduled_task(task, trigger="schedule"))
    for _ in range(200):
        await asyncio.sleep(0.02)
        row = (manager.task_store.runs(task.id) or [None])[0]
        if row and row.error:
            break
    assert row.status == "running" and "Mimi tries again at" in row.error
    assert manager.is_running(row.session_id)
    manager.get_engine(row.session_id).request_interrupt()
    run = await asyncio.wait_for(going, 10)
    assert run.status == "error" and "stopped" in run.error
    assert model.calls == 1


async def test_a_run_the_app_was_closed_on_is_not_shown_as_running_for_ever(tmp_path):
    store = TaskStore(tmp_path / "a.db")
    task = store.save(_task())
    left = store.add_run(TaskRun(task_id=task.id))
    done = store.add_run(TaskRun(task_id=task.id, status="ok"))

    async def runner(task, trigger):
        raise AssertionError("nothing is due")

    scheduler = Scheduler(store, runner)
    scheduler.start()
    await scheduler.stop()
    assert store.find_run(left.run_id).status == "error"
    assert "closed before this run finished" in store.find_run(left.run_id).error
    assert store.find_run(left.run_id).finished_at
    assert store.find_run(done.run_id).status == "ok"
