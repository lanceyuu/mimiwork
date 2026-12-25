"""Per-call cancellation, propagated into synchronous tool workers by contextvars."""

import os
import signal
import subprocess
import sys
import time
from contextvars import ContextVar
from threading import Event
from typing import Mapping, Optional

# A fresh event belongs to each turn. An old worker must never see a later turn's
# cleared stop flag and resume work that the user already stopped.
tool_stop: ContextVar[Event | None] = ContextVar("tool_stop", default=None)


def end_group(leader: int) -> None:
    """Stop every process of the group that this process leads, itself included."""
    try:
        os.killpg(leader, signal.SIGKILL)
    except OSError:
        pass  # none left


def run_until_stopped(
    command: list[str], *, cwd: str, timeout: float, env: Optional[Mapping[str, str]] = None
) -> subprocess.CompletedProcess:
    """``subprocess.run`` that also ends when the person presses Stop (InterruptedError).
    What the command started ends with it."""
    stop, end = tool_stop.get(), time.monotonic() + timeout
    with subprocess.Popen(
        command, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
        stderr=subprocess.PIPE, text=True, start_new_session=True,
    ) as process:
        try:
            while True:
                try:
                    out, err = process.communicate(timeout=0.25)
                    return subprocess.CompletedProcess(command, process.returncode, out, err)
                except subprocess.TimeoutExpired:
                    if stop is not None and stop.is_set():
                        raise InterruptedError("interrupted by user") from None
                    if time.monotonic() > end:
                        raise
        finally:
            if sys.platform == "win32":
                process.kill()
            else:
                end_group(process.pid)
