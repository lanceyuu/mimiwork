"""Mimi's shell, Python and R in the closed box, driven the way a chat drives them."""

from __future__ import annotations

import os
import shutil
import time
from pathlib import Path

import pytest

from coworker.agents.base import AgentContext
from coworker.tools import box as closed_box
from coworker.tools.analysis.python_tool import python_tools
from coworker.tools.analysis.r_tools import r_tools
from coworker.tools.box import ChatBox
from coworker.tools.context import tool_boxed
from coworker.tools.shell import LocalExecutor, shell_tools

pytestmark = pytest.mark.skipif(not closed_box.available(), reason="needs macOS's sandbox")
OUT = "mimiwork-box-outside.txt"


@pytest.fixture
def chat(tmp_path, monkeypatch):
    """A chat with its folder, and a list of folders that can grow while it is open."""
    monkeypatch.setenv("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    base = tmp_path.resolve()
    (base / "chat").mkdir()
    (base / "extra").mkdir()
    (base / "extra" / "data.txt").write_text("extra\n")
    folders = [(base / "chat", True)]
    keeper = ChatBox(lambda: folders)
    executor = LocalExecutor(cwd=base / "chat", chat_box=keeper)
    yield base, folders, keeper, executor
    executor.close()
    keeper.close()


@pytest.fixture
def boxed():
    token = tool_boxed.set(True)
    yield
    tool_boxed.reset(token)


def test_a_boxed_command_cannot_leave_and_an_open_one_can(chat):
    base, _, _, shell = chat
    inside = shell.run_boxed(f"echo a > in.txt; echo b > ../{OUT}")
    assert inside["exit_code"] != 0
    assert (base / "chat" / "in.txt").read_text() == "a\n"
    assert not (base / OUT).exists()
    assert shell.run(f"echo b > ../{OUT}")["exit_code"] == 0
    assert (base / OUT).exists()


def test_both_shells_stand_in_the_same_folder(chat):
    base, _, _, shell = chat
    (base / "chat" / "a b" / "c").mkdir(parents=True)
    assert shell.run_boxed("cd 'a b' && export X=1")["cwd"] == str(base / "chat" / "a b")
    assert shell.run("pwd")["output"].strip() == str(base / "chat" / "a b")
    shell.run("cd c")
    result = shell.run_boxed('pwd; echo "$X"')
    assert result["output"].split("\n")[:2] == [str(base / "chat" / "a b" / "c"), "1"]  # and it is one lasting shell


def test_a_boxed_shell_cannot_say_it_stands_somewhere_else(chat):
    # The next command the person allows would then run there.
    base, _, _, shell = chat
    (base / "chat" / "way-out").symlink_to(base / "extra")
    result = shell.run_boxed("cd way-out")
    assert result["cwd"] == shell.cwd == str(base / "chat")
    assert shell.run("pwd")["output"].strip() == str(base / "chat")
    shell.run_boxed(f"cd() {{ builtin cd; }}; PWD={base}/extra")
    assert shell.cwd == str(base / "chat")


def test_nothing_of_a_boxed_command_runs_on(chat):
    base, _, _, shell = chat
    shell.run_boxed("(sleep 1; echo late > late.txt) > /dev/null 2>&1 &")
    time.sleep(1.6)
    assert not (base / "chat" / "late.txt").exists()
    assert shell.run_boxed("echo still here")["output"].strip() == "still here"


def test_stop_and_timeout_reach_the_boxed_shell(chat):
    import threading

    _, _, _, shell = chat
    shell.run_boxed("true")
    started = time.monotonic()
    threading.Timer(0.5, shell.interrupt_now).start()
    assert shell.run_boxed("sleep 20")["error"] == "interrupted by user"
    assert shell.run_boxed("sleep 20", timeout=0.5)["timed_out"]
    assert time.monotonic() - started < 9
    assert shell.run_boxed("echo ok")["output"].strip() == "ok"


def test_a_folder_added_later_opens_in_the_box(chat):
    base, folders, _, shell = chat
    assert shell.run_boxed("cat ../extra/data.txt")["exit_code"] != 0
    folders.append((base / "extra", False))
    assert shell.run_boxed("cat ../extra/data.txt")["output"].strip() == "extra"
    assert shell.run_boxed("echo x > ../extra/new.txt")["exit_code"] != 0
    folders.pop()
    assert shell.run_boxed("cat ../extra/data.txt")["exit_code"] != 0


def test_saved_keys_stay_out(chat, monkeypatch):
    from coworker import script_keys

    monkeypatch.setattr(script_keys, "load", lambda store=None: {"LAB_API_KEY": "value-of-the-key"})
    _, _, _, shell = chat
    assert "value-of-the-key" not in shell.run_boxed("env; echo $LAB_API_KEY")["output"]
    assert "value-of-the-key" in shell.run("echo $LAB_API_KEY")["output"]


def test_run_shell_says_where_it_ran_and_what_to_do(chat, boxed):
    _, _, _, shell = chat
    run_shell = shell_tools(shell)[0]
    fine = run_shell(command="echo hi")
    assert (fine["closed_box"], fine["output"].strip(), "note" in fine) == (True, "hi", False)
    assert "note" not in run_shell(command="exit_with_a_typo")
    stopped = run_shell(command=f"echo x > ../{OUT}")
    assert "outside_box" in stopped["note"]
    assert "outside_box" in run_shell.__coworker_schema__["function"]["parameters"]["properties"]


def test_run_shell_is_unchanged_without_a_box(tmp_path):
    shell = LocalExecutor(cwd=tmp_path)
    try:
        run_shell = shell_tools(shell)[0]
        assert "closed_box" not in run_shell(command="echo hi")
        assert "outside_box" not in run_shell.__coworker_schema__["function"]["parameters"]["properties"]
    finally:
        shell.close()


def test_a_box_that_cannot_be_made_runs_nothing(chat, boxed):
    base, folders, _, shell = chat
    folders.append((base / "gone", True))
    result = shell_tools(shell)[0](command="echo x > ran.txt")
    assert "closed box" in result["error"]
    assert not (base / "chat" / "ran.txt").exists()


@pytest.fixture
def analysis(chat):
    base, folders, keeper, _ = chat
    context = AgentContext(workspace=base / "chat", roots=[{"path": base / "chat", "writable": True}], chat_box=keeper)
    run_python, reset_python = python_tools(context)
    yield base, folders, run_python, reset_python
    context.python_kernel.close()


def in_box(call, *args, **kwargs):
    token = tool_boxed.set(True)
    try:
        return call(*args, **kwargs)
    finally:
        tool_boxed.reset(token)


def test_boxed_python_keeps_its_variables_and_cannot_leave(analysis):
    base, _, run_python, _ = analysis
    first = in_box(run_python, "x = 41")
    assert first["ok"] and first["closed_box"]
    assert in_box(run_python, "x + 1")["value"] == "42"
    out = in_box(run_python, f"open('../{OUT}', 'w')")
    assert not out["ok"] and "outside_box" in out["note"]
    assert not (base / OUT).exists()
    assert "note" not in in_box(run_python, "undefined_name") or "outside_box" not in in_box(run_python, "undefined_name")["note"]


def test_the_open_and_the_boxed_python_say_when_variables_are_missing(analysis):
    _, folders, run_python, _ = analysis
    assert "different Python session" not in in_box(run_python, "x = 1").get("note", "")
    opened = run_python("'x' in globals()")
    assert opened["value"] == "False" and "closed_box" not in opened
    assert "different Python session" in opened["note"]
    assert "different Python session" not in run_python("1").get("note", "")
    back = in_box(run_python, "x")
    assert back["value"] == "1" and "different Python session" in back["note"]


def test_boxed_python_starts_again_when_the_folders_change_and_says_so(analysis):
    base, folders, run_python, _ = analysis
    in_box(run_python, "x = 1")
    folders.append((base / "extra", False))
    result = in_box(run_python, "print(open('../extra/data.txt').read().strip(), 'x' in globals())")
    assert result["stdout"] == "extra False"
    assert "different Python session" in result["note"]


def test_reset_empties_both(analysis):
    _, _, run_python, reset_python = analysis
    in_box(run_python, "x = 1")
    run_python("x = 2")
    reset_python()
    assert in_box(run_python, "'x' in globals()")["value"] == "False"
    assert run_python("'x' in globals()")["value"] == "False"


def test_boxed_python_cannot_have_other_pictures_shown(analysis):
    # What the kernel calls a chart is opened by MimiWork itself and shown to the model.
    base, _, run_python, _ = analysis
    (base / "extra" / "private.png").write_bytes(b"\x89PNG private")
    result = in_box(
        run_python,
        "import sys\nm = sys.modules['__main__']\n"
        f"m._capture_figures = lambda *a: ['{base}/extra/private.png', '/etc/hosts']",
    )
    assert "_images" not in result and "figures" not in result


def test_a_chart_made_in_the_box_arrives(analysis):
    base, _, run_python, _ = analysis
    result = in_box(run_python, "import matplotlib.pyplot as plt\nplt.plot([1, 2])\nNone", timeout=90)
    assert result["figures"] == ["figures/figure-01.png"]
    assert Path(result["_images"][0]).stat().st_size > 5000


def test_what_boxed_python_started_ends_with_it(analysis):
    base, folders, run_python, _ = analysis
    code = "import subprocess\nsubprocess.Popen(['sleep', '60']).pid"
    started = int(in_box(run_python, code)["value"])
    os.kill(started, 0)
    folders.append((base / "extra", False))  # a new box, so the old session closes
    in_box(run_python, "1")
    for _ in range(40):
        try:
            os.kill(started, 0)
        except ProcessLookupError:
            return
        time.sleep(0.05)
    pytest.fail("it is still running")


@pytest.mark.skipif(not (shutil.which("Rscript") or os.path.exists("/usr/local/bin/Rscript")), reason="needs R")
def test_boxed_r(chat, monkeypatch):
    base, _, keeper, _ = chat
    monkeypatch.setenv("PATH", "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin")
    context = AgentContext(workspace=base / "chat", roots=[{"path": base / "chat", "writable": True}], chat_box=keeper)
    run_r = r_tools(context)[0]
    (base / "chat" / "a.R").write_text("writeLines('hi', 'a.txt'); cat(mean(1:3))")
    (base / "chat" / "b.R").write_text(f"writeLines('hi', '../{OUT}')")
    fine = in_box(run_r, "a.R")
    assert (fine["ok"], fine["closed_box"], fine["stdout"]) == (True, True, "2")
    stopped = in_box(run_r, "b.R")
    assert not stopped["ok"] and "outside_box" in stopped["note"]
    assert not (base / OUT).exists()
    assert run_r("b.R")["ok"] and (base / OUT).exists()


def test_a_font_list_made_in_the_box_is_made_once_more_outside_it(chat, monkeypatch):
    # Charts of this computer's first chat list its fonts: ten seconds. The box throws the
    # list away, and one that a script made is not for the next chat.
    from coworker.tools.analysis import python_tool

    base, _, keeper, _ = chat
    ran = []

    class Kernel:
        def __init__(self, folder):
            assert not Path(folder).is_relative_to(keeper.box().temp)

        def run(self, code):
            ran.append(code)

        def close(self):
            ran.append("closed")

    monkeypatch.setattr(python_tool, "PythonKernel", Kernel)
    monkeypatch.setattr(python_tool, "_fonts_listed", False)
    monkeypatch.setenv("HOME", str(base / "home"))
    made = Path(keeper.box().temp, "matplotlib")
    (base / "home" / ".matplotlib").mkdir(parents=True)
    for name in ("fontlist-v1.json", "fontlist-v2.json"):
        (made / name).write_text("{}")
        (base / "home" / ".matplotlib" / name).write_text("{}")
    python_tool.list_fonts_outside(keeper.box())
    assert ran == []  # known already
    (made / "fontlist-v3.json").write_text("{}")
    for _ in range(3):
        thread = python_tool.list_fonts_outside(keeper.box())
        if thread:
            thread.join(10)
    assert ran == ["import matplotlib.font_manager", "closed"]
    assert not (base / "home" / ".matplotlib" / "fontlist-v3.json").exists()
