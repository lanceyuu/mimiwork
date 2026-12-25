"""P3 gate tests — persistent shell executor.

The executor drives the OS-native shell (bash on POSIX, PowerShell on Windows), so the
command strings here are parameterized per-OS. The behavior under test (cwd/env persistence,
exit codes, timeout-and-recover, truncation) is identical across both.
"""

from __future__ import annotations

import shutil
import sys
import threading
import time

import pytest

from coworker.permissions import PermissionEngine
from coworker.tools import ToolRegistry
from coworker.tools.shell import LocalExecutor, shell_tools

_WIN = sys.platform == "win32"

# Per-OS command snippets exercising the same behavior in the native shell.
SET_ENV = "$env:GREETING='hello_world'" if _WIN else "export GREETING=hello_world"
ECHO_ENV = "echo $env:GREETING" if _WIN else "echo $GREETING"
EXIT_OK = "cmd /c exit 0" if _WIN else "true"
EXIT_FAIL = "cmd /c exit 1" if _WIN else "false"
SLEEP_5 = "Start-Sleep -Seconds 5" if _WIN else "sleep 5"
PRINT_1000 = (
    'foreach ($i in 1..1000) { "line$i" }'
    if _WIN
    else "for i in $(seq 1 1000); do echo line$i; done"
)


@pytest.fixture
def executor(tmp_path):
    ex = LocalExecutor(cwd=tmp_path, default_timeout=10)
    yield ex
    ex.close()


def test_cwd_persists_across_calls(executor, tmp_path):
    (tmp_path / "sub").mkdir()
    executor.run("cd sub")
    result = executor.run("pwd")
    assert result["exit_code"] == 0
    assert "sub" in result["output"]
    assert executor.cwd.endswith("sub")


def test_env_persists_across_calls(executor):
    executor.run(SET_ENV)
    result = executor.run(ECHO_ENV)
    assert "hello_world" in result["output"]


def test_a_cancelled_turn_cannot_start_a_command_after_waiting_for_the_old_shell(executor, tmp_path):
    from concurrent.futures import ThreadPoolExecutor

    from coworker.tools.cancellation import tool_stop

    stop = threading.Event()
    executor._run_lock.acquire()

    def run_cancelled():
        token = tool_stop.set(stop)
        try:
            return executor.run("echo unwanted > should-not-exist.txt")
        finally:
            tool_stop.reset(token)

    with ThreadPoolExecutor() as pool:
        pending = pool.submit(run_cancelled)
        stop.set()
        try:
            assert pending.result(1)["error"] == "interrupted by user"
        finally:
            executor._run_lock.release()
    assert not (tmp_path / "should-not-exist.txt").exists()
    assert "next task" in executor.run("echo next task")["output"]


def test_exit_code_captured(executor):
    assert executor.run(EXIT_OK)["exit_code"] == 0
    assert executor.run(EXIT_FAIL)["exit_code"] == 1


def test_timeout_kills_command(executor):
    start = time.monotonic()
    result = executor.run(SLEEP_5, timeout=1)
    elapsed = time.monotonic() - start
    assert result["timed_out"] is True
    assert elapsed < 4.0  # did not block for the full sleep
    # session survives the timeout — still usable (POSIX keeps the shell; Windows respawns)
    assert executor.run("echo alive")["output"].strip().endswith("alive")


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX process groups")
def test_nothing_goes_on_after_stop(executor, tmp_path):
    # Three real commands ran into their time limit with steps left (2026-12-25). The rest
    # went on unseen while the agent already tried again.
    threading.Timer(0.3, executor.interrupt_now).start()
    result = executor.run("(trap '' INT; sleep 1.5; touch late); touch next")
    assert result["error"] == "interrupted by user"
    time.sleep(1.7)
    assert not (tmp_path / "late").exists() and not (tmp_path / "next").exists()
    assert executor.run("echo alive")["output"].strip() == "alive"


def test_large_output_truncated_keeps_tail(tmp_path):
    ex = LocalExecutor(cwd=tmp_path, max_output_chars=200, default_timeout=10)
    try:
        result = ex.run(PRINT_1000)
        assert result["truncated"] is True
        assert len(result["output"]) <= 200
        # the END survives (where test/build verdicts live), the head is dropped
        assert "line1000" in result["output"]
        assert "line1\n" not in result["output"]
    finally:
        ex.close()


def test_shell_tool_integration(executor, tmp_path):
    reg = ToolRegistry()
    reg.register_all(shell_tools(executor))
    assert {"run_shell", "shell_task_output", "shell_task_kill"} <= set(reg.names())

    spec = reg.get("run_shell")
    assert spec.metadata.requires_approval is True
    # polling/killing the agent's own background tasks doesn't need approval
    assert reg.get("shell_task_output").metadata.requires_approval is False
    assert reg.get("shell_task_kill").metadata.requires_approval is False

    eng = PermissionEngine(workspace_root=tmp_path)
    decision = eng.evaluate("run_shell", {"command": "echo hi"}, spec.metadata)
    assert not decision.allowed and decision.needs_user  # high-risk → asks

    out = reg.execute("run_shell", {"command": "echo hi"})
    assert "hi" in out["output"]


def test_run_shell_accepts_description_and_clamped_timeout(executor):
    reg = ToolRegistry()
    reg.register_all(shell_tools(executor))
    # `description` rides along for approval prompts/audit; it must not break execution.
    out = reg.execute(
        "run_shell",
        {"command": "echo ok", "description": "Say ok", "timeout_seconds": 99999},
    )
    assert out["exit_code"] == 0 and "ok" in out["output"]


# -- background tasks ------------------------------------------------------------

ECHO_THEN_SLEEP = (
    "Write-Output started; Start-Sleep -Seconds 30"
    if _WIN
    else "echo started; sleep 30"
)
QUICK_ECHO = "Write-Output quick_done" if _WIN else "echo quick_done"


def _poll_output(reg, task_id, *, until_status=None, deadline=10.0):
    """Poll shell_task_output, accumulating output until a status is reached."""
    acc = ""
    end = time.monotonic() + deadline
    while time.monotonic() < end:
        res = reg.execute("shell_task_output", {"task_id": task_id})
        acc += res["output"]
        if until_status is None or res["status"] == until_status:
            if until_status is None and not acc:
                time.sleep(0.1)
                continue
            return acc, res
        time.sleep(0.1)
    return acc, res


def test_background_task_runs_and_exits(executor):
    reg = ToolRegistry()
    reg.register_all(shell_tools(executor))
    started = reg.execute(
        "run_shell", {"command": QUICK_ECHO, "run_in_background": True}
    )
    assert started["status"] == "running" and started["task_id"]

    acc, res = _poll_output(reg, started["task_id"], until_status="exited")
    assert res["status"] == "exited"
    assert res["exit_code"] == 0
    assert "quick_done" in acc

    # output reads are incremental: a second read returns nothing new
    again = reg.execute("shell_task_output", {"task_id": started["task_id"]})
    assert again["output"] == ""


def test_background_task_kill(executor):
    reg = ToolRegistry()
    reg.register_all(shell_tools(executor))
    started = reg.execute(
        "run_shell", {"command": ECHO_THEN_SLEEP, "run_in_background": True}
    )
    acc, _ = _poll_output(reg, started["task_id"])
    assert "started" in acc  # it's alive and producing output

    killed = reg.execute("shell_task_kill", {"task_id": started["task_id"]})
    assert killed["status"] == "killed"

    res = reg.execute("shell_task_output", {"task_id": started["task_id"]})
    assert res["status"] == "exited"


def test_background_unknown_task_errors(executor):
    reg = ToolRegistry()
    reg.register_all(shell_tools(executor))
    assert (
        "unknown task"
        in reg.execute("shell_task_output", {"task_id": "bg-99"})["error"]
    )
    assert (
        "unknown task" in reg.execute("shell_task_kill", {"task_id": "bg-99"})["error"]
    )


def test_an_exited_task_reports_its_last_line_even_if_the_pipe_drains_late(executor):
    """The exit status can be visible before the reader thread has stored the final
    line. "exited" must come with the complete output, or a caller that stops reading
    on exit loses it (flaky on Ubuntu CI until 2026-09-13)."""
    import threading
    import time
    from types import SimpleNamespace

    from coworker.tools.shell import _BackgroundTask, _Tail

    task = _BackgroundTask.__new__(_BackgroundTask)
    task.id, task.command = "late", "echo late"
    task._lock, task._buffer = threading.Lock(), _Tail(1000)
    task.proc = SimpleNamespace(poll=lambda: 0)

    def slow_reader():
        time.sleep(0.3)
        with task._lock:
            task._buffer.append("late_line\n")

    task._reader = threading.Thread(target=slow_reader, daemon=True)
    task._reader.start()
    executor._bg_tasks["late"] = task
    res = executor.background_output("late")
    assert res["status"] == "exited" and "late_line" in res["output"]


def test_command_output_is_bounded_while_it_arrives_not_after():
    from coworker.tools.shell import _Tail

    tail = _Tail(200)
    for i in range(1, 10_001):
        tail.append(f"line{i}\n")
        assert tail._size <= 200 + len("line10000\n"), "the buffer never grows past one line over"
    output, truncated = tail.take()
    assert truncated and len(output) <= 200 and output.endswith("line10000\n")


def test_background_output_already_read_is_not_kept(executor):
    reg = ToolRegistry()
    reg.register_all(shell_tools(executor))
    started = reg.execute("run_shell", {"command": PRINT_1000, "run_in_background": True})
    task = executor._bg_tasks[started["task_id"]]
    _poll_output(reg, started["task_id"], until_status="exited")
    assert task._buffer.take() == ("", False)


@pytest.mark.skipif(_WIN, reason="uses sh")
def test_a_program_run_for_a_tool_ends_at_stop_with_what_it_started(tmp_path):
    from coworker.tools.cancellation import run_until_stopped, tool_stop

    done = run_until_stopped(["sh", "-c", "echo out; echo err >&2; exit 3"], cwd=str(tmp_path), timeout=10)
    assert (done.returncode, done.stdout, done.stderr) == (3, "out\n", "err\n")
    run_until_stopped(["sh", "-c", "(sleep 1; touch late) >/dev/null 2>&1 &"], cwd=str(tmp_path), timeout=10)
    stop = threading.Event()
    token = tool_stop.set(stop)
    try:
        threading.Timer(0.3, stop.set).start()
        with pytest.raises(InterruptedError):
            run_until_stopped(["sh", "-c", "sleep 20"], cwd=str(tmp_path), timeout=30)
    finally:
        tool_stop.reset(token)
    time.sleep(0.9)
    assert not (tmp_path / "late").exists()


@pytest.mark.skipif(sys.platform == "win32", reason="Windows installs Python as python")
def test_python_and_pip_work_where_only_python3_exists(tmp_path, monkeypatch):
    # A Mac has python3 and no python, and "python: command not found" is no use to anyone.
    programs = tmp_path / "bin"
    programs.mkdir()
    (programs / "python3").symlink_to(sys.executable)
    # Only these: on many Linux systems /bin is /usr/bin, with a python and a pip of its own.
    for name in ("bash", "cat"):
        (programs / name).symlink_to(shutil.which(name))
    monkeypatch.setenv("PATH", str(programs))
    ex = LocalExecutor(cwd=tmp_path, default_timeout=10)
    try:
        assert ex.run("python -c 'print(6 * 7)' | cat")["output"].strip() == "42"
        assert ex.run("bash -c \"python -c 'print(6 * 7)'\"")["output"].strip() == "42"
        assert "No module named" not in ex.run("type pip")["output"]
        assert "python3 -m pip" in ex.run("type pip")["output"]
    finally:
        ex.close()


@pytest.mark.skipif(sys.platform == "win32", reason="Windows installs Python as python")
def test_a_python_of_the_users_own_is_left_alone(tmp_path, monkeypatch):
    programs = tmp_path / "bin"
    programs.mkdir()
    for name in ("python", "python3"):
        (programs / name).write_text(f"#!/bin/sh\necho the real {name}\n")
        (programs / name).chmod(0o755)
    monkeypatch.setenv("PATH", f"{programs}:/bin")
    ex = LocalExecutor(cwd=tmp_path, default_timeout=10)
    try:
        assert ex.run("python")["output"].strip() == "the real python"
    finally:
        ex.close()
