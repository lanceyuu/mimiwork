"""Persistent shell behind an `Executor` boundary.

`LocalExecutor` keeps one long-lived shell process, so `cd`, `export`, activated venvs,
etc. persist across `run_shell` calls (unlike a per-call `subprocess.run`). The `Executor`
interface is the hedge for a future `ContainerExecutor`/`VMExecutor` (sandboxing) without
touching the engine.

The shell is OS-native: `/bin/bash` on POSIX, `powershell.exe` (`-Command -` REPL) on
Windows. Each backend has its own marker/exit-code protocol and interrupt mechanism, but
the `Executor` contract (and the parsed `{marker} {exit_code} {cwd}` trailer) is identical.

Safety here is permission-gating (high-risk tool → approval) + per-command timeout +
best-effort non-interactive enforcement. A timed-out command is interrupted (SIGINT to the
foreground child on POSIX, Ctrl-Break to the child group on Windows); the shell survives so
session state is preserved.

Background tasks (`run_shell` with `run_in_background`) get their own detached process —
NOT the persistent shell — so a dev server can run while the session keeps working. They
are deliberately not killed by `close()`; they end when they exit or via `shell_task_kill`.

Where the computer has a closed box (tools/box.py), `run_boxed` runs a command in a second
shell that lives in it. The two share the folder they stand in and nothing else.
"""

from __future__ import annotations

import os
import queue
import shlex
import shutil
import signal
import subprocess
import sys
import threading
import time
import uuid
from abc import ABC, abstractmethod
from collections import deque
from pathlib import Path
from typing import Any, Optional

import aisuite as ai

from .box import note_for, with_outside_box
from .cancellation import end_group
from .context import tool_boxed

_IS_WINDOWS = sys.platform == "win32"

# Foreground timeout bounds: long enough for installs/builds/test runs by default, capped so
# a model-requested timeout can't wedge the turn for more than ten minutes.
_DEFAULT_TIMEOUT = 120.0
_MAX_TIMEOUT = 600.0

# Env defaults that discourage commands from blocking on a prompt.
_NONINTERACTIVE_ENV = {
    "GIT_TERMINAL_PROMPT": "0",
    "DEBIAN_FRONTEND": "noninteractive",
    "PYTHONUNBUFFERED": "1",
    "PIP_NO_INPUT": "1",
}


class Executor(ABC):
    @abstractmethod
    def run(self, command: str, timeout: Optional[float] = None) -> dict[str, Any]: ...

    def run_background(self, command: str) -> dict[str, Any]:
        return {"error": "background execution is not supported by this executor"}

    def background_output(self, task_id: str) -> dict[str, Any]:
        return {"error": "background execution is not supported by this executor"}

    def background_kill(self, task_id: str) -> dict[str, Any]:
        return {"error": "background execution is not supported by this executor"}

    def interrupt(self) -> None:  # pragma: no cover - default no-op
        pass

    def close(self) -> None:  # pragma: no cover - default no-op
        pass


class _Tail:
    """The last `limit` characters of a stream, bounded while it arrives. Truncating only
    after the command finished let a noisy build or a dataframe dump hold its whole output
    in memory first; the tail is kept because builds and test runners end on the verdict."""

    def __init__(self, limit: int):
        self.limit = limit
        self._parts: deque[str] = deque()
        self._size = 0
        self._dropped = False

    def append(self, text: str) -> None:
        self._parts.append(text)
        self._size += len(text)
        while self._size > self.limit and len(self._parts) > 1:
            self._size -= len(self._parts.popleft())
            self._dropped = True

    def take(self) -> tuple[str, bool]:
        """Everything held (at most `limit` chars) and whether anything was cut; empties it."""
        text = "".join(self._parts)
        truncated = self._dropped or len(text) > self.limit
        self._parts.clear()
        self._size = 0
        self._dropped = False
        return text[-self.limit :], truncated


def _python_names(env: dict[str, str]) -> str:
    """Shell lines that make `python` and `pip` work where only python3 exists, as on a Mac.
    "python: command not found" sent Mimi round again each time. A `python` of the user's
    own is left alone."""
    path = env.get("PATH")
    if _IS_WINDOWS or shutil.which("python", path=path) or not shutil.which("python3", path=path):
        return ""
    return (
        'python() { python3 "$@"; }; pip() { python3 -m pip "$@"; }; export -f python pip\n'
    )


class _BackgroundTask:
    """One detached background command: its own process (not the persistent shell), a
    reader thread draining output into a buffer, and an incremental-read cursor."""

    def __init__(
        self, task_id: str, command: str, cwd: str, env: dict[str, str], limit: int = 20_000
    ):
        self.id = task_id
        self.command = command
        if _IS_WINDOWS:
            argv = ["powershell.exe", "-NoProfile", "-Command", command]
            spawn_kwargs: dict[str, Any] = {
                "creationflags": subprocess.CREATE_NEW_PROCESS_GROUP
            }
        else:
            argv = ["/bin/bash", "-c", _python_names(env) + command]
            spawn_kwargs = {"start_new_session": True}
        self.proc = subprocess.Popen(
            argv,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            cwd=cwd,
            text=True,
            bufsize=1,
            env=env,
            **spawn_kwargs,
        )
        self._lock = threading.Lock()
        # Holds only what the caller has not read yet: a long-running job's log would
        # otherwise stay in memory for the life of the session.
        self._buffer = _Tail(limit)
        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()

    def _read_loop(self) -> None:
        assert self.proc.stdout is not None
        for line in self.proc.stdout:
            with self._lock:
                self._buffer.append(line)

    def read_new(self) -> tuple[str, bool]:
        with self._lock:
            return self._buffer.take()

    def drain(self, timeout: float = 2.0) -> None:
        """Once the process has exited, wait for the reader to reach EOF so the buffer
        holds every line before the caller reads it (a pipe's last lines can land after
        poll() reports the exit — CI flake on Ubuntu, 2026-09-13)."""
        self._reader.join(timeout)

    def kill(self) -> None:
        if self.proc.poll() is not None:
            return
        if _IS_WINDOWS:
            try:
                subprocess.run(
                    ["taskkill", "/F", "/T", "/PID", str(self.proc.pid)],
                    capture_output=True,
                )
            except (OSError, subprocess.SubprocessError):
                pass
            return
        try:
            os.killpg(os.getpgid(self.proc.pid), signal.SIGTERM)
        except (ProcessLookupError, PermissionError, OSError):
            pass


class LocalExecutor(Executor):
    def __init__(
        self,
        *,
        cwd: str | Path,
        env: Optional[dict[str, str]] = None,
        shell_path: Optional[str] = None,
        default_timeout: float = _DEFAULT_TIMEOUT,
        max_output_chars: int = 20_000,
        chat_box: Any = None,
        box: Any = None,
    ) -> None:
        self.cwd = str(Path(cwd).expanduser().resolve())
        # `chat_box` is the conversation's closed box; `box` is set on the second shell, the
        # one that lives in it.
        self.chat_box = chat_box
        self.box = box
        self._boxed: Optional[LocalExecutor] = None
        self.default_timeout = default_timeout
        self.max_output_chars = max_output_chars
        self._marker = f"__COWORKER_DONE_{uuid.uuid4().hex}__"
        self._is_windows = _IS_WINDOWS
        self._bg_tasks: dict[str, _BackgroundTask] = {}
        self._bg_counter = 0
        # Set by interrupt_now() (user Stop) — run()'s read loop treats it like an
        # early deadline, so the in-flight foreground command dies within one tick.
        self._abort = threading.Event()
        self._run_lock = threading.Lock()

        # Pick a native shell per-OS. POSIX drives bash line-by-line; Windows drives
        # PowerShell in `-Command -` mode, which is a true stdin REPL (executes
        # incrementally, and cwd/env persist across commands).
        if shell_path is None:
            shell_path = "powershell.exe" if self._is_windows else "/bin/bash"
        self._shell_path = shell_path
        self._env = {**os.environ, **_NONINTERACTIVE_ENV, **(env or {})}
        self._script_keys: dict[str, str] = {}
        self._spawn()

    def _spawn(self) -> None:
        """Start (or restart) the shell process and its reader. Reused for self-healing:
        if a command times out and the shell is hard-closed, the next `run` respawns here
        in the last known `cwd` (in-shell env/vars are lost, but the session continues).
        """
        self._script_keys = {}  # a new shell has none of them yet
        if self._is_windows:
            argv = [
                self._shell_path,
                "-NoProfile",
                "-NoLogo",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                "-",
            ]
            # New process group so a timeout can deliver Ctrl-Break to the child (and only
            # the child), without signaling our own process.
            spawn_kwargs: dict[str, Any] = {
                "creationflags": subprocess.CREATE_NEW_PROCESS_GROUP
            }
        else:
            argv = [self._shell_path]
            spawn_kwargs = {"start_new_session": True}
        env = self._env
        if self.box is not None:
            argv, env = self.box.argv(argv), self.box.env(env)

        self._at = self.cwd  # where this shell really stands
        self._proc = subprocess.Popen(
            argv,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            cwd=self.cwd,
            text=True,
            bufsize=1,
            env=env,
            **spawn_kwargs,
        )
        self._queue: "queue.Queue[Optional[str]]" = queue.Queue()
        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()

        if self._is_windows and self._proc.stdin is not None:
            # Silence the REPL prompt so it never pollutes captured command output.
            self._proc.stdin.write("function prompt { '' }\n")
            self._proc.stdin.flush()
        elif self._proc.stdin is not None and (names := _python_names(env)):
            self._proc.stdin.write(names)
            self._proc.stdin.flush()

    def _read_loop(self) -> None:
        try:
            assert self._proc.stdout is not None
            for line in self._proc.stdout:
                self._queue.put(line)
        finally:
            self._queue.put(None)  # EOF sentinel

    def run(self, command: str, timeout: Optional[float] = None) -> dict[str, Any]:
        from .cancellation import tool_stop

        stop = tool_stop.get()
        # A forced task stop can release the agent before the old command has
        # finished resynchronizing its shell. Never let the next task share that
        # command's stdout or have its process killed by the old cleanup.
        while not self._run_lock.acquire(timeout=0.1):
            if stop is not None and stop.is_set():
                return self._result(command, None, "", timed_out=False, error="interrupted by user")
        try:
            if stop is not None and stop.is_set():
                return self._result(command, None, "", timed_out=False, error="interrupted by user")
            return self._run(command, timeout)
        finally:
            self._run_lock.release()

    def run_boxed(self, command: str, timeout: Optional[float] = None) -> dict[str, Any]:
        """Run a command in the conversation's closed box. A process cannot step into the
        box later, so this is a shell of its own, started again when the box changes."""
        try:
            box = self.chat_box.box()
        except (OSError, ValueError) as exc:
            return self._result(
                command, None, "", timed_out=False,
                error=f"nothing was run: the closed box could not be made ({exc})",
            )
        if self._boxed is None or self._boxed.box is not box:
            if self._boxed is not None:
                self._boxed.close()
            self._boxed = LocalExecutor(
                cwd=self.cwd,
                shell_path=self._shell_path,
                default_timeout=self.default_timeout,
                max_output_chars=self.max_output_chars,
                box=box,
            )
        shell = self._boxed
        shell.cwd = self.cwd
        result = shell.run(command, timeout)
        shell.end_leftovers()
        # The shell itself says where it stands, and what runs in it can make it lie: the
        # next command the person allows would start there.
        if self.chat_box.holds(shell.cwd):
            self.cwd = shell.cwd
        return {**result, "cwd": self.cwd}

    def end_leftovers(self) -> None:
        """Stop what the last command left running, so that nothing changes files later,
        when it is no longer that command's work.
        ponytail: a program that starts a session of its own is not seen. It stays in the box."""
        shell = str(self._proc.pid)
        for _ in range(5):  # what was starting something new at that moment
            try:
                found = subprocess.run(["pgrep", "-g", shell], capture_output=True, text=True)
            except OSError:
                return
            left = [pid for pid in found.stdout.split() if pid != shell]
            if not left:
                return
            for pid in left:
                try:
                    os.kill(int(pid), signal.SIGKILL)
                except (OSError, ValueError):
                    pass

    def _run(self, command: str, timeout: Optional[float] = None) -> dict[str, Any]:
        from .cancellation import tool_stop

        stop = tool_stop.get()
        if self._proc.poll() is not None:
            # Shell exited (e.g. hard-closed after a prior command's timeout). Respawn so
            # the session self-heals rather than wedging every future command.
            self._spawn()
        if self._proc.stdin is None:
            return self._result(
                command, None, "", timed_out=False, error="shell not running"
            )

        timeout = timeout or self.default_timeout
        self._abort.clear()
        if self._at != self.cwd and os.path.isdir(self.cwd):
            # The conversation's other shell has moved on.
            self._proc.stdin.write(f"cd -- {shlex.quote(self.cwd)}\n")
        self._proc.stdin.write(self._script_key_lines())
        # Run the command, then emit a marker line with exit code + cwd.
        self._proc.stdin.write(command + "\n")
        self._proc.stdin.write(self._trailer())
        self._proc.stdin.flush()

        deadline = time.monotonic() + timeout
        interrupted = False
        timed_out = False
        aborted = False
        exit_code: Optional[int] = None
        lines = _Tail(self.max_output_chars)

        while True:
            if self._abort.is_set() or (stop is not None and stop.is_set()):
                # User Stop: reuse the deadline path this tick (interrupt-and-resync on
                # POSIX, decisive shell kill on Windows) instead of waiting out the timeout.
                aborted = True
                deadline = time.monotonic()
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                if self._is_windows:
                    # PowerShell has no reliable "interrupt one command, keep the REPL"
                    # primitive, so don't try to resync — kill the shell tree decisively.
                    # The next run() respawns in the last cwd (session continues).
                    timed_out = True
                    self._end_shell()
                    break
                if not interrupted:
                    # First deadline: interrupt the running command and keep reading
                    # until ITS marker arrives, so the stream stays in sync for the
                    # next command. SIGINT makes the command exit and the trailer
                    # printf emit the marker.
                    interrupted = True
                    timed_out = True
                    self._interrupt()
                    deadline = time.monotonic() + 3.0  # grace to resync on the marker
                    continue
                # Grace expired and still no marker: the shell is wedged, or went on to
                # the command's next step. End it with everything it started, so that
                # nothing runs on unseen and the next command doesn't desync (session
                # state is lost).
                end_group(self._proc.pid)
                try:
                    self._proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    pass
                break
            try:
                item = self._queue.get(timeout=min(remaining, 0.5))
            except queue.Empty:
                continue
            if item is None:
                break  # shell died
            if self._marker in item:
                exit_code = _parse_exit_code(item, self._marker)
                cwd = _parse_cwd(item, self._marker)
                if cwd:
                    self.cwd = self._at = cwd
                break
            lines.append(item)

        output, truncated = lines.take()
        return self._result(
            command,
            exit_code,
            output,
            timed_out=timed_out,
            truncated=truncated,
            error="interrupted by user" if aborted else None,
        )

    def _script_key_lines(self) -> str:
        """Shell lines that bring this session's variables in step with the keys saved in
        Settings. Read before every command, because the shell outlives the Settings page:
        a key saved a minute ago has to work in a conversation that started an hour ago."""
        from .. import script_keys

        if self.box is not None:
            return ""  # saved keys stay out of the closed box
        keys, had = script_keys.load(), self._script_keys
        self._script_keys = keys
        lines = []
        for name in had.keys() - keys.keys():
            lines.append(
                f"Remove-Item Env:{name} -ErrorAction SilentlyContinue"
                if self._is_windows
                else f"unset {name}"
            )
        for name, value in keys.items():
            if had.get(name) == value:
                continue
            if self._is_windows:
                quoted = value.replace("'", "''")
                lines.append(f"$env:{name} = '{quoted}'")
            else:
                lines.append(f"export {name}={shlex.quote(value)}")
        return "".join(line + "\n" for line in lines)

    def interrupt_now(self) -> None:
        """User Stop: make an in-flight foreground `run()` bail on its next read tick
        (≤0.5s). Thread-safe; a no-op when nothing is running. Background tasks are
        left alone — they're explicitly fire-and-forget."""
        self._abort.set()
        if self._boxed is not None:
            self._boxed.interrupt_now()

    # -- background tasks ---------------------------------------------------------
    def run_background(self, command: str) -> dict[str, Any]:
        self._bg_counter += 1
        task_id = f"bg-{self._bg_counter}"
        try:
            from .. import script_keys

            task = _BackgroundTask(
                task_id, command, self.cwd, {**self._env, **script_keys.load()},
                limit=self.max_output_chars,
            )
        except OSError as exc:
            return {"error": f"failed to start background task: {exc}"}
        self._bg_tasks[task_id] = task
        return {
            "task_id": task_id,
            "command": command,
            "status": "running",
            "note": "use shell_task_output to read its output, shell_task_kill to stop it",
        }

    def background_output(self, task_id: str) -> dict[str, Any]:
        task = self._bg_tasks.get(task_id)
        if task is None:
            return {"error": f"unknown task: {task_id}"}
        # Exit status first, then the buffer: a task that writes and exits between the
        # two calls would otherwise report "exited" with its last output still in the
        # pipe — and a reader that stops on "exited" never sees it.
        exit_code = task.proc.poll()
        if exit_code is not None:
            task.drain()
        output, truncated = task.read_new()
        return {
            "task_id": task_id,
            "status": "running" if exit_code is None else "exited",
            "exit_code": exit_code,
            "output": output,
            "truncated": truncated,
        }

    def background_kill(self, task_id: str) -> dict[str, Any]:
        task = self._bg_tasks.get(task_id)
        if task is None:
            return {"error": f"unknown task: {task_id}"}
        task.kill()
        try:
            task.proc.wait(timeout=5)
        except (subprocess.TimeoutExpired, OSError):
            pass
        return {
            "task_id": task_id,
            "status": "running" if task.proc.poll() is None else "killed",
            "exit_code": task.proc.poll(),
        }

    def _trailer(self) -> str:
        """Command appended after each user command. Emits one line `<marker> <exit> <cwd>`
        parsed by `_parse_exit_code` / `_parse_cwd`. Reads the exit status of the *preceding*
        command, so it must run as its own statement right after it."""
        if self._is_windows:
            # PowerShell: `$?` is the success bool; `$LASTEXITCODE` is the exit code of the
            # last native program. Success → 0; else the program's code, falling back to 1.
            return (
                f'"`n{self._marker} '
                f"$(if ($?) {{0}} else {{ if ($LASTEXITCODE) {{$LASTEXITCODE}} else {{1}} }}) "
                f'$($PWD.Path)"\n'
            )
        if self.box is not None:
            # What is left running is stopped next (end_leftovers). bash would announce that
            # in the middle of the next command's output.
            return f'_mw=$?; disown -a 2>/dev/null; printf "\\n%s %s %s\\n" "{self._marker}" "$_mw" "$PWD"\n'
        return f'printf "\\n%s %s %s\\n" "{self._marker}" "$?" "$PWD"\n'

    def _interrupt(self) -> None:
        # Interrupt the running command, not the shell itself, so the session survives; the
        # queued trailer then emits the marker and the stream resyncs.
        if self._is_windows:
            # Ctrl-Break to the child's process group (best-effort). If the marker never
            # resyncs, run()'s grace timeout hard-closes the shell.
            try:
                self._proc.send_signal(signal.CTRL_BREAK_EVENT)
            except (OSError, ValueError):
                pass
            return
        try:
            found = subprocess.run(
                ["pgrep", "-P", str(self._proc.pid)],
                capture_output=True,
                text=True,
            )
            for pid in found.stdout.split():
                try:
                    os.kill(int(pid), signal.SIGINT)
                except (ProcessLookupError, ValueError, OSError):
                    pass
        except (FileNotFoundError, OSError):
            pass

    def interrupt(self) -> None:
        self._interrupt()

    def close(self) -> None:
        if self._boxed is not None:
            self._boxed.close()
        if self.box is not None:
            end_group(self._proc.pid)
        self._end_shell()

    def _end_shell(self) -> None:
        if self._is_windows:
            # Kill the whole tree — a timed-out command may have spawned children that
            # `terminate()` (the shell only) would orphan. Then reap so `poll()` reliably
            # reports the exit, which the next run()'s respawn check depends on.
            try:
                subprocess.run(
                    ["taskkill", "/F", "/T", "/PID", str(self._proc.pid)],
                    capture_output=True,
                )
            except (OSError, subprocess.SubprocessError):
                pass
            try:
                self._proc.wait(timeout=5)
            except (subprocess.TimeoutExpired, OSError):
                pass
            return
        try:
            self._proc.terminate()
        except (ProcessLookupError, OSError):
            pass

    def _result(
        self, command, exit_code, output, *, timed_out, truncated=False, error=None
    ):
        result = {
            "command": command,
            "cwd": self.cwd,
            "exit_code": exit_code,
            "output": output,
            "timed_out": timed_out,
            "truncated": truncated,
        }
        if error:
            result["error"] = error
        return result


def _parse_exit_code(line: str, marker: str) -> Optional[int]:
    parts = line.strip().split()
    try:
        return int(parts[parts.index(marker) + 1])
    except (ValueError, IndexError):
        return None


def _parse_cwd(line: str, marker: str) -> Optional[str]:
    parts = line.strip().split()
    try:
        return " ".join(parts[parts.index(marker) + 2 :]) or None
    except (ValueError, IndexError):
        return None


_RUN_SHELL_SCHEMA = {
    "type": "function",
    "function": {
        "name": "run_shell",
        "description": (
            "Run a shell command in the persistent session (cwd and env persist across "
            "calls). Output longer than the limit keeps the END (where test/build verdicts "
            "are). Set run_in_background for long-running processes like dev servers, then "
            "poll with shell_task_output. A variable you export here stays for later commands "
            "in this conversation, and commands can read files in the person's folders; "
            "variables set in the person's own Terminal never reach this session."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "command": {
                    "type": "string",
                    "description": "The command to run.",
                },
                "description": {
                    "type": "string",
                    "description": (
                        "Short human-readable summary of what the command does (e.g. "
                        "'Install dependencies'), shown in approval prompts and logs."
                    ),
                },
                "timeout_seconds": {
                    "type": "integer",
                    "description": (
                        f"Max seconds to wait (default {int(_DEFAULT_TIMEOUT)}, "
                        f"max {int(_MAX_TIMEOUT)}). Ignored for background tasks."
                    ),
                },
                "run_in_background": {
                    "type": "boolean",
                    "description": (
                        "Run detached and return a task_id immediately instead of waiting. "
                        "Use for servers, watchers, and very long builds."
                    ),
                },
            },
            "required": ["command"],
        },
    },
}

_TASK_OUTPUT_SCHEMA = {
    "type": "function",
    "function": {
        "name": "shell_task_output",
        "description": (
            "Read NEW output (since the last read) from a background task started with "
            "run_shell run_in_background=true, plus its status and exit code."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "task_id": {
                    "type": "string",
                    "description": "The task_id returned by run_shell.",
                }
            },
            "required": ["task_id"],
        },
    },
}

_TASK_KILL_SCHEMA = {
    "type": "function",
    "function": {
        "name": "shell_task_kill",
        "description": "Stop a background task started with run_shell run_in_background=true.",
        "parameters": {
            "type": "object",
            "properties": {
                "task_id": {
                    "type": "string",
                    "description": "The task_id returned by run_shell.",
                }
            },
            "required": ["task_id"],
        },
    },
}


def shell_tools(executor: Executor) -> list:
    """Return the shell tools (`run_shell` + background-task helpers) bound to a
    persistent executor."""

    def run_shell(
        command: str,
        description: Optional[str] = None,
        timeout_seconds: Optional[int] = None,
        run_in_background: bool = False,
        outside_box: bool = False,
    ) -> dict:
        # `description` is not used here on purpose: it rides along in the call arguments
        # so approval prompts and the audit log can show intent, not just the raw command.
        # `outside_box` is for the permission check, which decides where the command runs.
        if run_in_background:
            return executor.run_background(command)
        timeout = None
        if isinstance(timeout_seconds, (int, float)) and timeout_seconds > 0:
            timeout = min(float(timeout_seconds), _MAX_TIMEOUT)
        if not tool_boxed.get():
            return executor.run(command, timeout=timeout)
        result = executor.run_boxed(command, timeout=timeout)
        note = None if result["timed_out"] else note_for(result["output"], result["exit_code"] or 0)
        return {"closed_box": True, **result, **({"note": note} if note else {})}

    def shell_task_output(task_id: str) -> dict:
        return executor.background_output(task_id)

    def shell_task_kill(task_id: str) -> dict:
        return executor.background_kill(task_id)

    wrapped_run = ai.tool(
        run_shell,
        metadata=ai.ToolMetadata(
            category="shell",
            risk_level="high",
            capabilities=["run_command"],
            requires_approval=True,
        ),
    )
    wrapped_run.__coworker_schema__ = (
        with_outside_box(_RUN_SHELL_SCHEMA) if getattr(executor, "chat_box", None) else _RUN_SHELL_SCHEMA
    )
    wrapped_output = ai.tool(
        shell_task_output,
        metadata=ai.ToolMetadata(
            category="shell",
            risk_level="low",
            capabilities=["run_command"],
            requires_approval=False,
        ),
    )
    wrapped_output.__coworker_schema__ = _TASK_OUTPUT_SCHEMA
    wrapped_kill = ai.tool(
        shell_task_kill,
        metadata=ai.ToolMetadata(
            category="shell",
            risk_level="low",
            capabilities=["run_command"],
            requires_approval=False,
        ),
    )
    wrapped_kill.__coworker_schema__ = _TASK_KILL_SCHEMA
    return [wrapped_run, wrapped_output, wrapped_kill]
