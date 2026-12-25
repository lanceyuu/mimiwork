"""``run_python`` / ``reset_python`` — the analyst's working surface.

One kernel per session, started lazily (someone who never analyses anything should never pay
for an interpreter). Charts land in ``figures/`` inside the workspace and come back as paths,
so the GUI's artifact panel picks them up like any other deliverable.

Risk is EXEC, identical to ``run_shell``: executing model-written Python is exactly the same
authority as executing a shell command, and classifying it any lower would be a way around the
shell's approval prompt.
"""

from __future__ import annotations

import tempfile
import threading
from pathlib import Path
from typing import Any, Optional

import aisuite as ai

from ..box import note_for, with_outside_box
from ..context import tool_boxed
from ..office._common import decorate
from ..office.paths import context_roots, display_path
from ..registry import reports_failures
from .kernel import DEFAULT_TIMEOUT, MAX_TIMEOUT, PythonKernel
from .step_log import append_restart, append_step

_RUN_SCHEMA = {
    "type": "function",
    "function": {
        "name": "run_python",
        "description": (
            "Run Python in this session's persistent analysis kernel. Variables, imports, and "
            "loaded dataframes SURVIVE between calls, so load a dataset once and keep working "
            "on it — do not reload it every time. pandas is preloaded as `pd` and numpy as "
            "`np`; scipy, statsmodels (including its formula API), matplotlib, and pyreadstat "
            "are installed. A trailing bare expression reports its value, like a notebook cell. Any "
            "matplotlib chart left open is saved to the workspace automatically and its path "
            "returned; you do not need to call savefig. Prefer this over run_shell for data "
            "work. Requires approval, like any code execution. Each block is also saved, in "
            "order, to analysis_steps.py in the session folder so the researcher can read "
            "and re-run the analysis."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "code": {"type": "string", "description": "Python source to execute."},
                "timeout": {
                    "type": "integer",
                    "description": (
                        f"Seconds before the call is interrupted (default {int(DEFAULT_TIMEOUT)}, "
                        f"max {int(MAX_TIMEOUT)})."
                    ),
                },
            },
            "required": ["code"],
        },
    },
}

_RESET_SCHEMA = {
    "type": "function",
    "function": {
        "name": "reset_python",
        "description": (
            "Clear the Python analysis kernel: every variable and loaded dataframe is "
            "discarded and a fresh namespace starts. Use when state has become confusing or "
            "memory needs releasing."
        ),
        "parameters": {"type": "object", "properties": {}},
    },
}


_OTHER_SESSION = (
    "This ran in a different Python session from the last call: one of the two ran outside the closed "
    "box, or this chat's folders changed. They share no variables or loaded data, so load again what "
    "you need."
)


_fonts_listed = False  # once per start of MimiWork


def list_fonts_outside(box: Any) -> Optional[threading.Thread]:
    """matplotlib lists this computer's fonts at the first chart, which takes ten seconds,
    and keeps the list. One made in the box goes away with it, and a list that a script may
    have written is not for the next chat. So MimiWork has its own made, in the background."""
    global _fonts_listed
    known = {p.name for p in Path.home().glob(".matplotlib/fontlist-*.json")}
    made = {p.name for p in Path(box.temp).glob("matplotlib/fontlist-*.json")}
    if _fonts_listed or not made - known:
        return None
    _fonts_listed = True

    def make() -> None:
        with tempfile.TemporaryDirectory() as folder:
            kernel = PythonKernel(folder)
            try:
                kernel.run("import matplotlib.font_manager")
            except (RuntimeError, OSError):
                pass  # the next chat lists them again
            finally:
                kernel.close()

    thread = threading.Thread(target=make, daemon=True)
    thread.start()
    return thread


class KernelHandle:
    """Lazily-started, per-session kernel owner. Holding the handle (not the kernel) lets the
    session close it on teardown without having started one."""

    def __init__(self, workdir: Path, figures_dir: Optional[Path] = None, chat_box: Any = None) -> None:
        self.workdir = workdir
        self.figures_dir = figures_dir or workdir / "figures"
        self.chat_box = chat_box
        # Up to two, by the box they live in: a process cannot step into the box later.
        self._kernels: dict[Any, PythonKernel] = {}
        self._last: Optional[PythonKernel] = None

    def kernel(self, boxed: bool = False) -> PythonKernel:
        box = self.chat_box.box() if boxed else None
        for old in [b for b in self._kernels if b is not None and boxed and b is not box]:
            self._kernels.pop(old).close()  # the chat's folders changed
        if box not in self._kernels:
            self._kernels[box] = PythonKernel(self.workdir, figures_dir=self.figures_dir, box=box)
        kernel = self._kernels[box]
        if not kernel.alive:
            kernel.start()
        return kernel

    def moved(self, kernel: PythonKernel) -> bool:
        """Whether this is another session than the one of the last call."""
        last, self._last = self._last, kernel
        return last is not None and last is not kernel

    def reset(self) -> None:
        for kernel in self._kernels.values():
            kernel.reset()

    def close(self) -> None:
        for kernel in self._kernels.values():
            kernel.close()
        self._kernels.clear()


def _shape_result(raw: dict[str, Any], roots: Any) -> dict[str, Any]:
    """Trim the kernel's reply to what the model benefits from seeing."""
    error = raw.get("error")
    result: dict[str, Any] = {"ok": bool(raw.get("ok"))}

    for key in ("stdout", "stderr"):
        value = (raw.get(key) or "").strip()
        if value:
            result[key] = value
    if raw.get("value") is not None:
        result["value"] = raw["value"]
    if raw.get("truncated"):
        result["note"] = (
            "output was truncated; aggregate or slice the data instead of printing it whole"
        )

    figures = raw.get("figures") or []
    if figures:
        result["figures"] = [display_path(Path(p), roots) for p in figures]
        # Absolute paths for the engine to show a vision model: without seeing the chart it
        # cannot catch an empty plot or unreadable labels before calling it done.
        result["_images"] = [str(p) for p in figures]

    if error:
        result["error"] = error.get("message") or "execution failed"
        result["error_kind"] = error.get("kind") or "exception"
        if error.get("traceback"):
            result["traceback"] = error["traceback"]
        if error.get("state_lost"):
            # Load-bearing: without this the model keeps referring to variables that no
            # longer exist and reports results it never computed.
            result["state_lost"] = True
            result["note"] = (
                "the kernel restarted — every variable and loaded dataset is gone; "
                "reload the data before continuing"
            )
    return result


def python_tools(context: Any) -> list:
    roots = context_roots(context)
    workspace = getattr(context, "workspace", None)
    if workspace is None:
        return []
    chat_box = getattr(context, "chat_box", None)
    handle = KernelHandle(Path(workspace), chat_box=chat_box)
    # Expose the handle so the session can shut the kernel down on teardown (the manager's
    # interrupt hooks own this the same way they own the shell executor's kill).
    context.python_kernel = handle

    def run_python(
        code: str, timeout: int = int(DEFAULT_TIMEOUT), outside_box: bool = False
    ) -> dict[str, Any]:
        # `outside_box` is for the permission check, which decides where the code runs.
        if not isinstance(code, str) or not code.strip():
            return {"error": "code is required"}
        boxed = tool_boxed.get()
        try:
            kernel = handle.kernel(boxed)
            raw = kernel.run(code, timeout=float(timeout or DEFAULT_TIMEOUT))
        except (RuntimeError, OSError, ValueError) as exc:
            # Nothing ran, so there is nothing to log.
            return {"error": f"the analysis kernel could not start: {exc}"}
        if boxed:
            if raw.get("figures"):
                list_fonts_outside(kernel.box)
            # What it calls a chart is opened by MimiWork itself, so it has to be this chat's.
            raw["figures"] = [p for p in raw.get("figures") or [] if chat_box.holds(p)]
        result = _shape_result(raw, roots)
        notes = [result.get("note")]
        if handle.moved(kernel) and not result.get("state_lost"):
            notes.append(_OTHER_SESSION)
        if boxed:
            result = {"closed_box": True, **result}
            if result.get("error_kind") not in ("timeout", "interrupted"):
                said = " ".join(str(result.get(k) or "") for k in ("stdout", "stderr", "error", "traceback"))
                notes.append(note_for(said, 0 if result["ok"] else 1))
        if any(notes):
            result["note"] = " ".join(n for n in notes if n)
        logged = append_step(Path(workspace), code, failed="error" in result)
        if logged is not None:
            # Named in the result so the artifacts list picks it up: in a granted folder only
            # paths a tool names are listed (manager._touched_paths).
            result["files"] = [display_path(logged, roots)]
            # setdefault: the warning that the kernel restarted matters more.
            result.setdefault("note", (
                f"Every step you ran is saved in {logged.name}, which stays in this chat's "
                "folder: name that file in your closing answer."
            ))
        if result.get("state_lost"):
            append_restart(Path(workspace))
        return result

    def reset_python() -> dict[str, Any]:
        try:
            handle.reset()
        except (RuntimeError, OSError) as exc:
            return {"error": f"the analysis kernel could not restart: {exc}"}
        append_restart(Path(workspace))
        return {"ok": True, "note": "the Python kernel is empty; reload any data you need"}

    run_python.__name__ = "run_python"
    run_python.__doc__ = _RUN_SCHEMA["function"]["description"]
    run_python.__aisuite_tool_metadata__ = ai.ToolMetadata(
        name="run_python",
        category="analysis",
        risk_level="high",
        capabilities=["execute"],
        requires_approval=True,
    )
    run_python.__coworker_schema__ = with_outside_box(_RUN_SCHEMA) if chat_box else _RUN_SCHEMA

    return [
        reports_failures(run_python),
        decorate(
            reset_python,
            name="reset_python",
            schema=_RESET_SCHEMA,
            risk="low",
            capabilities=["execute"],
        ),
    ]
