"""Accept edits on a Mac: scripts that stay in the chat's folders run without a question, in
the closed box and with Undo. Everything else asks and says why."""

from __future__ import annotations

import asyncio
import json
import os

import pytest
from helpers import ScriptedProvider, text_turn, tool_turn

from coworker import recovery as recovery_module
from coworker.engine import ApprovalOutcome
from coworker.events import EventType
from coworker.permissions import Mode
from coworker.providers import AssistantTurn, ToolCall
from coworker.roots import RootDir
from coworker.server.manager import SessionManager
from coworker.tools import box as closed_box

pytestmark = pytest.mark.skipif(not closed_box.available(), reason="needs macOS's sandbox")
OUT = "mimiwork-box-outside.txt"


class Chat:
    def __init__(self, base, answer=ApprovalOutcome.ONCE):
        self.base, self.folder = base, base / "chat"
        self.folder.mkdir()
        self.provider = ScriptedProvider()
        self.manager = SessionManager(workspace=self.folder, data_dir=base / "data", provider=self.provider)
        self.questions, self.answer = [], answer
        self.engine = self.manager.get_engine("s1", approver=self._approve)
        self.engine.permissions.mode = Mode.ACCEPT_EDITS

    async def _approve(self, request):
        self.questions.append(request.reason)
        return self.answer

    def step(self, tool, **arguments):
        """One turn in which Mimi makes this call: what the tool answered."""
        return self.turn(tool_turn(tool, arguments))[0]

    def turn(self, *turns):
        self.provider._turns = [*turns, text_turn("Done.")]
        before = len(self.engine.messages)

        async def run():
            return [event async for event in self.engine.run("Go on")]

        self.events = asyncio.run(run())
        answers = [m["content"] for m in self.engine.messages[before:] if m.get("role") == "tool"]
        return [json.loads(a) for a in answers]


@pytest.fixture
def chat(tmp_path, monkeypatch):
    # What the app has when it is opened from the Dock.
    monkeypatch.setenv("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
    chat = Chat(tmp_path.resolve())
    yield chat
    chat.manager._drop_engine("s1")


def test_a_script_that_stays_in_the_folder_runs_without_a_question(chat):
    result = chat.step("run_shell", command=f"echo in > in.txt; echo out > ../{OUT}")
    assert chat.questions == []
    assert result["closed_box"] is True and "closed box" in result["note"]
    assert (chat.folder / "in.txt").read_text() == "in\n" and not (chat.base / OUT).exists()

    result = chat.step("run_python", code="open('py.txt', 'w').write('x'); 6 * 7")
    assert chat.questions == [] and result["closed_box"] is True and result["value"] == "42"
    assert (chat.folder / "py.txt").exists()


def test_one_that_needs_more_asks_and_says_why_and_then_has_it(chat):
    chat.step("run_shell", command="curl -s --max-time 1 http://127.0.0.1:9/")
    assert "internet" in chat.questions.pop()
    result = chat.step("run_shell", command=f"echo out > ../{OUT}", outside_box=True)
    assert "outside the closed box" in chat.questions.pop()
    assert "closed_box" not in result and (chat.base / OUT).exists()
    chat.answer = ApprovalOutcome.DENY
    chat.step("run_shell", command=f"rm ../{OUT}", outside_box=True)
    assert (chat.base / OUT).exists()


@pytest.mark.parametrize("mode, asks", [(Mode.INTERACTIVE, ["requires approval"]), (Mode.AUTO, [])])
def test_the_other_modes_are_as_they_were(chat, mode, asks):
    chat.engine.permissions.mode = mode
    result = chat.step("run_shell", command=f"echo out > ../{OUT}")
    assert chat.questions == asks
    assert "closed_box" not in result and (chat.base / OUT).exists()


def test_undo_brings_back_what_a_script_changed_in_every_mode(chat, monkeypatch):
    monkeypatch.setattr(recovery_module, "send_to_trash", lambda folder: None)
    (chat.folder / "data.csv").write_text("a,b\n")
    for mode in (Mode.ACCEPT_EDITS, Mode.INTERACTIVE, Mode.AUTO):
        chat.engine.permissions.mode = mode
        chat.step("run_shell", command="rm data.csv; echo x > new.csv")
        assert not (chat.folder / "data.csv").exists()
        point = chat.manager.list_recovery_points("s1")[0]
        assert chat.manager.restore_recovery_point("s1", point["id"])["ok"]
        assert (chat.folder / "data.csv").read_text() == "a,b\n" and not (chat.folder / "new.csv").exists()


def test_without_a_safety_copy_the_person_is_asked(chat, monkeypatch):
    monkeypatch.setattr(recovery_module, "_MAX_FILES", 2)
    for n in range(3):
        (chat.folder / f"{n}.txt").write_text("x")
    result = chat.step("run_shell", command="echo x > 3.txt")
    assert "too many for a safety copy" in chat.questions.pop()
    # The person said yes, so it runs as it always did.
    assert "closed_box" not in result and (chat.folder / "3.txt").exists()
    chat.engine.file_recovery = None
    chat.step("run_shell", command="echo x > 4.txt")
    assert len(chat.questions) == 1


def test_a_tool_of_a_connected_service_never_counts_as_boxed(chat):
    # It would run in its own way, whatever its name is.
    from types import SimpleNamespace

    service = SimpleNamespace(category="connector", risk_level="high", requires_approval=True, capabilities=[])
    for tool in ("run_shell", "run_python", "run_r"):
        decision = chat.engine.permissions.evaluate(tool, {"command": "ls", "code": "1", "script": "a.R"}, service)
        assert not decision.allowed and not decision.boxed


def test_a_copy_that_fails_at_the_last_moment_stops_the_script(chat, monkeypatch):
    def fails():
        raise ValueError("no safety copy can be made of a.txt (No space left on device)")

    monkeypatch.setattr(chat.engine.file_recovery, "_capture_script", fails)
    result = chat.step("run_shell", command="echo x > a.txt")
    assert "No space left" in result["error"] and "outside_box" in result["error"]
    assert not (chat.folder / "a.txt").exists()
    chat.step("run_shell", command="echo x > a.txt", outside_box=True)
    assert (chat.folder / "a.txt").exists()


def test_every_call_of_a_step_has_its_own_place(chat):
    # Some models give their calls no id, or all the same one.
    step = AssistantTurn(finish_reason="tool_calls", tool_calls=[
        ToolCall(id="", name="run_shell", arguments={"command": f"touch ../1-{OUT}"}),
        ToolCall(id="", name="run_shell", arguments={"command": f"touch ../2-{OUT}", "outside_box": True}),
        ToolCall(id="", name="run_shell", arguments={"command": f"touch ../3-{OUT}"}),
    ])
    first, second, third = chat.turn(step)
    assert len(chat.questions) == 1
    assert [("closed_box" in r, r["exit_code"]) for r in (first, second, third)] == [(True, 1), (False, 0), (True, 1)]
    assert [p.name for p in chat.base.glob("*-" + OUT)] == [f"2-{OUT}"]


def test_a_folder_added_later_is_open_from_the_next_script_on(chat):
    extra = chat.base / "extra"
    extra.mkdir()
    (extra / "data.txt").write_text("from the other folder\n")
    assert chat.step("run_shell", command="cat ../extra/data.txt")["exit_code"] != 0
    chat.engine.roots.append(RootDir(path=extra, writable=False))
    assert chat.step("run_shell", command="cat ../extra/data.txt")["output"].strip() == "from the other folder"
    assert chat.step("run_shell", command="echo x > ../extra/new.txt")["exit_code"] != 0
    assert not (extra / "new.txt").exists() and chat.questions == []


def test_closing_a_chat_closes_its_box(chat):
    chat.step("run_python", code="1")
    box = chat.engine.chat_box.box()
    kernel = chat.engine.python_kernel._kernels[box]._process
    assert os.path.isdir(box.temp) and kernel.poll() is None
    chat.manager._drop_engine("s1")
    assert not os.path.exists(box.temp) and not os.path.exists(box.cache)
    assert kernel.wait(timeout=10) is not None


def test_the_step_says_that_it_ran_in_the_box(chat):
    chat.step("run_shell", command="echo hello")
    finished = next(e for e in chat.events if e.type == EventType.TOOL_FINISHED)
    assert finished.data["result_preview"].startswith('{"closed_box": true')
