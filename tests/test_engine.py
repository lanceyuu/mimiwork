"""P2 gate tests — turn engine + event bus (scripted provider, no network)."""

from __future__ import annotations

import asyncio
import threading
import time

import aisuite as ai
import pytest
from helpers import ScriptedProvider

from coworker.engine import ApprovalOutcome, PermissionRequest, TurnEngine
from coworker.events import EventType, TurnOutcome
from coworker.permissions import PermissionEngine
from coworker.providers import (
    AssistantTurn,
    ModelCapabilities,
    ProviderClient,
    StreamChunk,
    ToolCall,
)
from coworker.tools import ToolRegistry


def _text_turn(text):
    return AssistantTurn(text=text, finish_reason="stop")


def _tool_turn(name, args, call_id="call_1"):
    return AssistantTurn(
        tool_calls=[ToolCall(id=call_id, name=name, arguments=args)],
        finish_reason="tool_calls",
    )


def _engine(tmp_path, turns, *, approver=None, loop=False, max_iterations=12):
    provider = ScriptedProvider(turns, loop=loop)
    registry = ToolRegistry()
    registry.register_all(ai.toolkits.files(root=str(tmp_path), allow_write=True))
    permissions = PermissionEngine(workspace_root=tmp_path)
    engine = TurnEngine(
        provider=provider,
        registry=registry,
        permissions=permissions,
        model="gpt-5.5",
        approver=approver,
        max_iterations=max_iterations,
    )
    return engine, provider


def _collect(engine, user_input):
    async def _run():
        return [ev async for ev in engine.run(user_input)]

    return asyncio.run(_run())


def _types(events):
    return [ev.type for ev in events]


# -- tests ----------------------------------------------------------------------


def test_no_tool_turn(tmp_path):
    engine, _ = _engine(tmp_path, [_text_turn("all done")])
    events = _collect(engine, "hi")
    assert _types(events) == [
        EventType.TURN_START,
        EventType.ASSISTANT_MESSAGE,
        EventType.TURN_END,
    ]
    assert events[1].data["text"] == "all done"
    assert events[-1].data["status"] == "completed"


def test_tool_turn_order_and_execution(tmp_path):
    (tmp_path / "a.txt").write_text("hello", encoding="utf-8")
    engine, _ = _engine(
        tmp_path,
        [_tool_turn("read_file", {"path": "a.txt"}), _text_turn("it says hello")],
    )
    events = _collect(engine, "read a.txt")
    assert EventType.PERMISSION_REQUIRED not in _types(events)
    assert _types(events) == [
        EventType.TURN_START,
        EventType.ASSISTANT_MESSAGE,
        EventType.TOOL_PROPOSED,
        EventType.TOOL_STARTED,
        EventType.TOOL_FINISHED,
        EventType.ITERATION_END,
        EventType.ASSISTANT_MESSAGE,
        EventType.TURN_END,
    ]
    finished = next(e for e in events if e.type == EventType.TOOL_FINISHED)
    assert finished.data["status"] == "ok"
    assert any(
        m.get("role") == "tool" and "hello" in m["content"] for m in engine.messages
    )


def test_write_requires_approval_then_approved(tmp_path):
    async def approve_once(_req: PermissionRequest):
        return ApprovalOutcome.ONCE

    engine, _ = _engine(
        tmp_path,
        [
            _tool_turn("write_file", {"path": "new.py", "content": "print(1)\n"}),
            _text_turn("wrote new.py"),
        ],
        approver=approve_once,
    )
    events = _collect(engine, "create new.py")
    assert EventType.PERMISSION_REQUIRED in _types(events)
    assert (tmp_path / "new.py").read_text() == "print(1)\n"


def test_denied_tool_yields_error_and_continues(tmp_path):
    async def deny(_req: PermissionRequest):
        return ApprovalOutcome.DENY

    engine, _ = _engine(
        tmp_path,
        [
            _tool_turn("write_file", {"path": "new.py", "content": "x"}),
            _text_turn("ok, skipped it"),
        ],
        approver=deny,
    )
    events = _collect(engine, "create new.py")
    assert not (tmp_path / "new.py").exists()
    finished = next(e for e in events if e.type == EventType.TOOL_FINISHED)
    assert finished.data["status"] == "denied"
    assert _types(events)[-1] == EventType.TURN_END
    assert any(
        m.get("role") == "tool" and "not executed" in m["content"]
        for m in engine.messages
    )


def test_max_iterations_rail(tmp_path):
    engine, provider = _engine(
        tmp_path, [_tool_turn("list_files", {})], loop=True, max_iterations=3
    )
    events = _collect(engine, "loop forever")
    end = events[-1]
    assert end.type == EventType.TURN_END
    assert end.data["status"] == "max_iterations_exceeded"
    assert provider.calls == 3


def test_interrupt_between_iterations(tmp_path):
    engine_holder = {}

    async def approve_and_interrupt(_req: PermissionRequest):
        engine_holder["engine"].request_interrupt()
        return ApprovalOutcome.ONCE

    engine, provider = _engine(
        tmp_path,
        [
            _tool_turn("write_file", {"path": "x.py", "content": "x"}),
            _text_turn("should not be reached"),
        ],
        approver=approve_and_interrupt,
    )
    engine_holder["engine"] = engine
    events = _collect(engine, "do a thing")
    assert events[-1].type == EventType.INTERRUPTED
    assert provider.calls == 1


def test_steering_injects_next_turn(tmp_path):
    engine, provider = _engine(tmp_path, [_text_turn("first"), _text_turn("second")])
    engine.queue_steering("actually, also do this")
    events = _collect(engine, "do the first thing")
    assert provider.calls == 2
    assert any(
        m.get("role") == "user" and m["content"] == "actually, also do this"
        for m in engine.messages
    )
    assert events[-1].data["status"] == "completed"


# -- parallel tool execution ------------------------------------------------------


def _multi_tool_turn(calls):
    return AssistantTurn(
        tool_calls=[
            ToolCall(id=f"call_{i}", name=name, arguments=args)
            for i, (name, args) in enumerate(calls)
        ],
        finish_reason="tool_calls",
    )


def _bare_engine(tmp_path, turns):
    provider = ScriptedProvider(turns)
    registry = ToolRegistry()
    permissions = PermissionEngine(workspace_root=tmp_path)
    engine = TurnEngine(
        provider=provider,
        registry=registry,
        permissions=permissions,
        model="gpt-5.5",
    )
    return engine, registry


def test_low_risk_tool_calls_run_concurrently(tmp_path):
    # Both tools block on a 2-party barrier: the turn only completes if the engine
    # really runs them at the same time (sequential execution would trip the timeout
    # and surface as an error result).
    barrier = threading.Barrier(2, timeout=5)
    low = ai.ToolMetadata(category="search", risk_level="low", requires_approval=False)

    def side_a():
        """Wait for side_b."""
        barrier.wait()
        return {"side": "a"}

    def side_b():
        """Wait for side_a."""
        barrier.wait()
        return {"side": "b"}

    engine, registry = _bare_engine(
        tmp_path,
        [_multi_tool_turn([("side_a", {}), ("side_b", {})]), _text_turn("done")],
    )
    registry.register(side_a, metadata=low)
    registry.register(side_b, metadata=low)

    events = _collect(engine, "go")
    finished = [e for e in events if e.type == EventType.TOOL_FINISHED]
    assert len(finished) == 2
    assert all(e.data["status"] == "ok" for e in finished)
    # a tool result message exists for every call id
    tool_ids = {
        m.get("tool_call_id") for m in engine.messages if m.get("role") == "tool"
    }
    assert tool_ids == {"call_0", "call_1"}


def test_non_low_risk_tool_calls_stay_sequential(tmp_path):
    order = []
    medium = ai.ToolMetadata(
        category="filesystem", risk_level="medium", requires_approval=False
    )

    def first():
        """Record start/end with a delay."""
        order.append("first-start")
        time.sleep(0.2)
        order.append("first-end")
        return "ok"

    def second():
        """Record start/end."""
        order.append("second-start")
        order.append("second-end")
        return "ok"

    engine, registry = _bare_engine(
        tmp_path,
        [_multi_tool_turn([("first", {}), ("second", {})]), _text_turn("done")],
    )
    registry.register(first, metadata=medium)
    registry.register(second, metadata=medium)

    _collect(engine, "go")
    assert order == ["first-start", "first-end", "second-start", "second-end"]


class StreamingProvider(ProviderClient):
    def complete(self, **kwargs):  # pragma: no cover - streamed instead
        raise NotImplementedError

    def capabilities(self, model):
        return ModelCapabilities()

    def stream(self, *, model, messages, tools=None, **settings):
        for piece in ["Hel", "lo, ", "world"]:
            yield StreamChunk(text_delta=piece)
        yield StreamChunk(turn=AssistantTurn(text="Hello, world", finish_reason="stop"))


def test_streaming_emits_deltas(tmp_path):
    registry = ToolRegistry()
    permissions = PermissionEngine(workspace_root=tmp_path)
    engine = TurnEngine(
        provider=StreamingProvider(),
        registry=registry,
        permissions=permissions,
        model="gpt-5.5",
    )
    events = _collect(engine, "say hi")
    deltas = [e.data["text"] for e in events if e.type == EventType.ASSISTANT_DELTA]
    assert deltas == ["Hel", "lo, ", "world"]
    final = next(e for e in events if e.type == EventType.ASSISTANT_MESSAGE)
    assert final.data["text"] == "Hello, world"
    assert events[-1].type == EventType.TURN_END


def _pdf_file_part():
    import base64
    import io

    from pypdf import PdfWriter

    writer = PdfWriter()
    writer.add_blank_page(width=100, height=100)
    buf = io.BytesIO()
    writer.write(buf)
    url = "data:application/pdf;base64," + base64.b64encode(buf.getvalue()).decode()
    return {"type": "file", "file": {"filename": "d.pdf", "file_data": url}}


def test_outbound_adapts_pdf_for_non_pdf_models(tmp_path):
    # ScriptedProvider reports default caps (pdf=False) → the file part must be
    # replaced at send time while the stored history keeps the real document.
    engine, _ = _engine(tmp_path, [_text_turn("ok")])
    engine.messages.append(
        {
            "role": "user",
            "content": [{"type": "text", "text": "read this"}, _pdf_file_part()],
        }
    )
    parts = engine._outbound_messages()[-1]["content"]
    assert all(p["type"] != "file" for p in parts)
    assert "d.pdf" in parts[-1]["text"]
    assert engine.messages[-1]["content"][1]["type"] == "file"  # history untouched


def test_outbound_keeps_pdf_for_native_models(tmp_path):
    class NativeProvider(ScriptedProvider):
        def capabilities(self, model):
            return ModelCapabilities(vision=True, pdf=True)

    engine, _ = _engine(tmp_path, [_text_turn("ok")])
    engine.provider = NativeProvider([_text_turn("ok")])
    message = {
        "role": "user",
        "content": [{"type": "text", "text": "read this"}, _pdf_file_part()],
    }
    engine.messages.append(message)
    assert engine._outbound_messages()[-1]["content"][1]["type"] == "file"


def test_provider_extras_persist_on_message_and_survive_outbound(tmp_path):
    """A turn's provider-private sidecar (`extras`, e.g. Gemini thought signatures) rides
    the persisted assistant message and is NOT stripped by _outbound_messages — the owning
    provider needs it back; foreign providers strip it themselves."""
    turn = AssistantTurn(
        text="ok",
        finish_reason="stop",
        extras={"_gemini": {"text_sig": "c2ln", "call_sigs": []}},
    )
    engine, _ = _engine(tmp_path, [turn])
    _collect(engine, "hi")

    persisted = engine.messages[-1]
    assert persisted["_gemini"] == {"text_sig": "c2ln", "call_sigs": []}
    outbound = engine._outbound_messages()[-1]
    assert outbound["_gemini"] == {"text_sig": "c2ln", "call_sigs": []}
    assert "ts" not in outbound  # display sidecars still stripped


def test_switch_model_appends_notice_only_midsession(tmp_path):
    engine, _ = _engine(tmp_path, [_text_turn("ok")])
    # Fresh session: first bind is silent.
    assert engine.switch_model("zai:glm-5.2") is None
    assert engine.model == "zai:glm-5.2"
    _collect(engine, "hi")
    # Same model: no-op.
    assert engine.switch_model("zai:glm-5.2") is None
    # Real mid-session switch: persisted marker with the matrix label.
    text = engine.switch_model("kimi:kimi-k2.6")
    assert "Kimi K2.6" in text and engine.model == "kimi:kimi-k2.6"
    notice = engine.messages[-1]
    assert notice["role"] == "notice" and notice["kind"] == "model_switch"
    assert all(m.get("role") != "notice" for m in engine._outbound_messages())


def test_switch_model_warns_when_images_meet_text_only_model(tmp_path):
    class NoVisionProvider(ScriptedProvider):
        def capabilities(self, model):
            return ModelCapabilities(vision=False)

    engine, _ = _engine(tmp_path, [_text_turn("ok")])
    engine.provider = NoVisionProvider([_text_turn("ok")])
    engine.messages.append(
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "look"},
                {"type": "image_url", "image_url": {"url": "data:image/png;base64,AA=="}},
            ],
        }
    )
    text = engine.switch_model("zai:glm-5.2")
    assert "images" in text  # degradation is called out in the marker


def test_outbound_replaces_images_for_non_vision_models(tmp_path):
    class NoVisionProvider(ScriptedProvider):
        def capabilities(self, model):
            return ModelCapabilities(vision=False)

    engine, _ = _engine(tmp_path, [_text_turn("ok")])
    engine.provider = NoVisionProvider([_text_turn("ok")])
    engine.messages.append(
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "look"},
                {"type": "image_url", "image_url": {"url": "data:image/png;base64,AA=="}},
            ],
        }
    )
    parts = engine._outbound_messages()[-1]["content"]
    assert all(p["type"] != "image_url" for p in parts)
    assert "not viewable" in parts[-1]["text"]
    assert engine.messages[-1]["content"][1]["type"] == "image_url"  # history untouched


# -- a step that was announced must also happen -------------------------------------------


def test_a_step_announced_without_its_tool_call_is_asked_for(tmp_path):
    """Mimi wrote that it was creating the summary, made no tool call, and the turn ended as
    done without a file (one of four test tasks, 2026-12-24)."""
    turns = [
        _text_turn("Creating the summary…"),
        _tool_turn("write_file", {"path": "summary.md", "content": "# Summary"}),
        _text_turn("Saved: [Summary](artifact:summary.md)"),
    ]
    engine, _ = _engine(tmp_path, turns, approver=_approve_all)
    events = _collect(engine, "write the summary")
    assert (tmp_path / "summary.md").read_text() == "# Summary"
    assert [m["steering"] for m in engine.messages if m.get("steering")] == ["announced"]
    assert not any(e.type == EventType.NOTICE for e in events)  # nothing the person needs to read


@pytest.mark.parametrize("texts", [["On it…", "Still on it..."], ["All done."]])
def test_an_announcement_is_asked_about_once_and_an_answer_never(tmp_path, texts):
    engine, _ = _engine(tmp_path, [_text_turn(text) for text in texts])
    events = _collect(engine, "go")
    assert events[-1].type == EventType.TURN_END and events[-1].data["status"] == "completed"
    assert sum(m.get("steering") == "announced" for m in engine.messages) == len(texts) - 1


# -- a final answer must not link a file that was never saved ------------------------------


async def _approve_all(_req: PermissionRequest):
    return ApprovalOutcome.ONCE


def test_a_link_to_a_file_never_saved_gets_one_nudge_and_then_the_file_is_written(tmp_path):
    turns = [
        _text_turn("Done: [Weekly report](artifact:report-1056.md)"),
        _tool_turn("write_file", {"path": "report-1056.md", "content": "# Report"}),
        _text_turn("Saved: [Weekly report](artifact:report-1056.md)"),
    ]
    engine, _ = _engine(tmp_path, turns, approver=_approve_all)
    events = _collect(engine, "write the report")
    notices = [e.data for e in events if e.type == EventType.NOTICE and e.data.get("kind") == "missing_link"]
    assert len(notices) == 1
    assert (tmp_path / "report-1056.md").read_text() == "# Report"
    nudge = next(m for m in engine.messages if m.get("steering") == "missing_link")
    assert "`report-1056.md`" in nudge["content"]
    assert events[-1].type == EventType.TURN_END and events[-1].data["status"] == "completed"


def test_a_link_to_a_file_that_exists_ends_the_turn_untouched(tmp_path):
    (tmp_path / "out").mkdir()
    (tmp_path / "out" / "summary.md").write_text("# Summary\n\nRevenue grew.")
    engine, _ = _engine(tmp_path, [_text_turn("Here: [Summary](artifact:out/summary.md)")])
    events = _collect(engine, "summarise")
    assert not any(e.type == EventType.NOTICE for e in events)
    assert not any(m.get("steering") for m in engine.messages)


def test_a_model_that_keeps_linking_a_missing_file_is_nudged_only_once(tmp_path):
    turns = [
        _text_turn("See [it](artifact:ghost.md)"),
        _text_turn("Sorry, it was not saved. See [it](artifact:ghost.md)"),
    ]
    engine, _ = _engine(tmp_path, turns)
    events = _collect(engine, "go")
    assert sum(e.type == EventType.NOTICE for e in events) == 1
    assert events[-1].type == EventType.TURN_END
    assert events[-1].data["status"] == "missing_artifact"
    assert events[-2].type == EventType.ERROR and "ghost.md" in events[-2].data["error"]
    assert engine.messages[-1]["role"] == "notice" and "ghost.md" in engine.messages[-1]["text"]
    outcome = TurnOutcome()
    for event in events:
        outcome.observe(event)
    assert "linked file" in outcome.failure


def test_missing_deliverables_fail_even_without_a_spare_step_for_a_retry(tmp_path):
    engine, _ = _engine(tmp_path, [_text_turn("Here is [the file](artifact:missing.docx)")], max_iterations=1)
    events = _collect(engine, "make a report")
    assert events[-1].data["status"] == "missing_artifact"


def test_a_link_can_only_verify_a_regular_file_in_a_granted_folder(tmp_path):
    folder = tmp_path / "given"
    folder.mkdir()
    report = folder / "first draft.md"
    report.write_text("A report.")
    outside = tmp_path / "private.md"
    outside.write_text("Private.")
    engine, _ = _engine(folder, [])
    for path in ("first%20draft.md", str(report)):
        assert not engine._missing_artifact_links(f"[report](artifact:{path})")
    for path in ("../private.md", str(outside), "."):
        assert engine._missing_artifact_links(f"[report](artifact:{path})")


# -- a final answer must not call an unfinished file ready ----------------------------------


def test_a_file_called_ready_while_it_still_has_placeholders_gets_one_nudge(tmp_path):
    (tmp_path / "protocol.md").write_text("Freeze date: [TO BE SPECIFIED]", encoding="utf-8")
    turns = [
        _text_turn("All conflicts fixed: [Protocol](artifact:protocol.md)"),
        _text_turn("The freeze date is still open in [Protocol](artifact:protocol.md)."),
    ]
    engine, _ = _engine(tmp_path, turns)
    events = _collect(engine, "fix the conflicts")
    kinds = [e.data.get("kind") for e in events if e.type == EventType.NOTICE]
    assert kinds == ["failed_check"]
    nudge = next(m for m in engine.messages if m.get("steering") == "failed_check")
    assert "`protocol.md`" in nudge["content"] and "TO BE SPECIFIED" in nudge["content"]
    assert events[-1].data["status"] == "completed"


# -- outside facts need a source opened in the same turn ------------------------------------


def test_journal_policy_recited_without_any_lookup_gets_one_nudge(tmp_path):
    turns = [
        _text_turn("JMR has accepted Registered Reports since 2023; see https://www.ama.org/jmr."),
        _text_turn("I have not verified whether JMR accepts Registered Reports."),
    ]
    engine, _ = _engine(tmp_path, turns)
    events = _collect(engine, "which journals take registered reports?")
    kinds = [e.data.get("kind") for e in events if e.type == EventType.NOTICE]
    assert kinds == ["unsourced_facts"]
    nudge = next(m for m in engine.messages if m.get("steering") == "unsourced_facts")
    assert "since 2023" in nudge["content"]
    assert events[-1].data["status"] == "completed"


def test_citations_after_reading_a_file_are_left_alone(tmp_path):
    (tmp_path / "review.md").write_text("Weaver et al. (2007) showed it.", encoding="utf-8")
    turns = [
        _tool_turn("read_file", {"path": "review.md"}),
        _text_turn("The reviewers point to Weaver et al. (2007)."),
    ]
    engine, _ = _engine(tmp_path, turns)
    events = _collect(engine, "what did the reviewers cite?")
    assert not any(e.type == EventType.NOTICE for e in events)


def test_a_reply_with_no_outside_specifics_is_left_alone(tmp_path):
    engine, _ = _engine(tmp_path, [_text_turn("Sure, I can help with that draft.")])
    events = _collect(engine, "hi")
    assert not any(e.type == EventType.NOTICE for e in events)


def test_writing_a_file_does_not_count_as_opening_a_source(tmp_path):
    turns = [
        _tool_turn("write_file", {"path": "journals.md", "content": "# Journals"}),
        _text_turn("JCP has run Registered Reports since 2020 (acceptance rate 35%)."),
        _text_turn("I have not verified JCP's policy."),
    ]
    engine, _ = _engine(tmp_path, turns, approver=_approve_all)
    events = _collect(engine, "list journals")
    kinds = [e.data.get("kind") for e in events if e.type == EventType.NOTICE]
    assert "unsourced_facts" in kinds


def test_listing_a_folder_cannot_substantiate_a_journal_policy(tmp_path):
    turns = [
        _tool_turn("list_files", {}),
        _text_turn("JCP has run Registered Reports since 2020 (acceptance rate 35%)."),
        _text_turn("I have not verified the journal policy."),
    ]
    engine, _ = _engine(tmp_path, turns)
    events = _collect(engine, "check which journals accept registered reports")
    assert any(e.type == EventType.TOOL_FINISHED and e.data["status"] == "ok" for e in events)
    assert any(e.type == EventType.NOTICE and e.data["kind"] == "unsourced_facts" for e in events)


def test_an_irrelevant_read_does_not_clear_a_citation_and_an_unresolved_warning_survives_reload(tmp_path):
    (tmp_path / "source.txt").write_text("The abstract limit is 200 words.")
    turns = [
        _tool_turn("read_file", {"path": "source.txt"}),
        _text_turn("The acceptance rate is 18%."),
        _text_turn("The acceptance rate is 18%."),
    ]
    engine, _ = _engine(tmp_path, turns)
    events = _collect(engine, "Read this file only.")
    notices = [e.data for e in events if e.type == EventType.NOTICE]
    assert [n["kind"] for n in notices] == ["unsourced_facts", "source_warning"]
    assert "18%" in notices[-1]["text"]
    assert engine.messages[-1]["kind"] == "source_warning"
    assert all(m["role"] != "notice" for m in engine._outbound_messages())


def test_retry_can_substantiate_a_specific_claim_and_the_next_task_starts_fresh(tmp_path):
    (tmp_path / "facts.txt").write_text("The acceptance rate is 18%.")
    turns = [
        _text_turn("The acceptance rate is 18%."),
        _tool_turn("read_file", {"path": "facts.txt"}),
        _text_turn("The acceptance rate is 18%."),
        _text_turn("The acceptance rate is 18%."),
        _text_turn("That number is unverified for the other journal."),
    ]
    engine, _ = _engine(tmp_path, turns)
    for question in ("Check this journal.", "Now check the other journal."):
        events = _collect(engine, question)
        assert [e.data["kind"] for e in events if e.type == EventType.NOTICE] == ["unsourced_facts"]
