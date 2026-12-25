"""How Mimi is asked to close a task that made a file. In the comparison of 24 December 2026 the
files were right, but in five of ten tasks the answer only said that a file had been made."""

import pytest

from coworker.agents.cowork import COWORK_INSTRUCTIONS
from coworker.server import SessionManager

RULE = "write the closing answer for someone who has not opened"


def _call(call_id: str, name: str) -> list[dict]:
    call = {"id": call_id, "type": "function", "function": {"name": name, "arguments": "{}"}}
    return [
        {"role": "assistant", "content": None, "tool_calls": [call]},
        {"role": "tool", "tool_call_id": call_id, "content": '{"ok": true}'},
    ]


@pytest.fixture
def engine(tmp_path):
    engine = SessionManager(workspace=tmp_path).get_engine("s1", workspace=str(tmp_path))
    engine.messages.append({"role": "user", "content": "Fix the totals"})
    return engine


def _carriers(engine) -> list:
    """Which outgoing messages carry the rule: the tool call they answer, or their role."""
    return [m.get("tool_call_id") or m["role"] for m in engine._outbound_messages() if RULE in str(m["content"])]


def test_the_rule_is_absent_while_mimi_still_plans_or_reads(engine):
    # Beside the request, Mimi planned a file for an email reply in 3 of 5 tries.
    assert _carriers(engine) == []
    engine.messages += _call("a", "read_workbook")
    assert _carriers(engine) == []


@pytest.mark.parametrize("tool", ["write_document", "edit_workbook", "run_python", "run_shell"])
def test_the_first_tool_that_can_make_a_file_brings_the_rule(engine, tool):
    engine.messages += _call("a", "read_workbook") + _call("b", tool)
    before = engine._outbound_messages()
    assert _carriers(engine) == ["b"]
    engine.messages += _call("c", tool)
    assert _carriers(engine) == ["b"], "once per turn"
    assert engine._outbound_messages()[: len(before)] == before, "a moving rule would spoil the prompt cache"
    assert RULE not in str(engine.messages), "sent, never stored"


def test_a_correction_from_the_app_keeps_the_rule_and_a_new_request_drops_it(engine):
    engine.messages += _call("b", "write_document")
    engine.messages.append({"role": "user", "content": "I could not find `x.docx`", "steering": "missing_link"})
    assert _carriers(engine) == ["b"]
    engine.messages.append({"role": "user", "content": "Thanks! What is a median?"})
    assert _carriers(engine) == []


def test_a_word_revision_keeps_its_own_closing_format(engine):
    # One line per tracked change. With the rule, a reply packed nine changes into a paragraph
    # and left two of them out.
    engine.messages += _call("a", "revise_document")
    assert _carriers(engine) == []


def test_a_step_in_an_agent_system_is_not_told_to_be_short(engine):
    # Its reply is the work the next agent goes on with, not a note to a person.
    engine.user_text_is_users = False
    engine.messages += _call("a", "run_python")
    assert _carriers(engine) == []


def test_the_office_instructions_do_not_ask_for_a_note_that_a_file_exists():
    assert "summary of what you" not in COWORK_INSTRUCTIONS
