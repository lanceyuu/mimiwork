"""``run_r`` — hand statistics to R when R is the right tool.

Script-file only, never ``Rscript -e "<inline code>"``. That matches the instruction the
knowledge-work prompts already carry ("NEVER inline a multi-line script in a shell command"),
and it has two concrete payoffs: the approval prompt the user sees stays a short filename
instead of a wall of code, and the script survives on disk as part of the deliverable — a
reviewer can re-run the analysis, which is the whole point of using R for it.
"""

from __future__ import annotations

import os
import shutil
import subprocess
from typing import Any

import aisuite as ai

from ..box import note_for, with_outside_box
from ..cancellation import run_until_stopped
from ..context import tool_boxed
from ..office._common import MAX_TEXT_CHARS, clip
from ..office.paths import PathError, context_roots, display_path, resolve_write
from ..registry import reports_failures

DEFAULT_TIMEOUT = 300
MAX_TIMEOUT = 900

_SCHEMA = {
    "type": "function",
    "function": {
        "name": "run_r",
        "description": (
            "Run an R script with Rscript. Write the script to a file first (with "
            "write_file), then run it by path — the script stays reviewable and re-runnable "
            "as part of the deliverable. Use R for the models and tests it does best (lme4, "
            "lavaan, survey, ggplot2); use run_python for general data wrangling. Requires "
            "approval, like any code execution."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "script": {
                    "type": "string",
                    "description": "Path to the .R script to run, relative to the workspace.",
                },
                "args": {
                    "type": "array",
                    "description": "Arguments passed to the script (read via commandArgs()).",
                    "items": {"type": "string"},
                },
                "timeout": {
                    "type": "integer",
                    "description": f"Seconds before the run is killed (default {DEFAULT_TIMEOUT}).",
                },
            },
            "required": ["script"],
        },
    },
}


def rscript_path() -> str:
    """The Rscript executable, or "" when R is not installed."""
    return shutil.which("Rscript") or ""


def r_tools(context: Any) -> list:
    roots = context_roots(context)
    workspace = getattr(context, "workspace", None)
    chat_box = getattr(context, "chat_box", None)

    def run_r(
        script: str, args: Any = None, timeout: int = DEFAULT_TIMEOUT, outside_box: bool = False
    ) -> dict[str, Any]:
        # `outside_box` is for the permission check, which decides where the script runs.
        boxed = tool_boxed.get()
        executable = rscript_path()
        if not executable:
            return {
                "error": (
                    "Rscript is not installed or not on PATH. Install R from "
                    "https://cran.r-project.org (or `brew install r`), then retry. Use "
                    "run_python if the analysis does not specifically need R."
                )
            }
        try:
            # resolve_write, not resolve_read: a script runs with the session's authority, so
            # it must live somewhere the session actually owns, not in a read-only folder.
            target = resolve_write(script, roots)
        except PathError as exc:
            return {"error": str(exc)}
        if not target.is_file():
            return {"error": f"no such script: {script} (write it with write_file first)"}
        if target.suffix.lower() not in {".r", ".rscript"}:
            return {"error": f"expected an .R script, got {target.suffix or 'no extension'}"}

        limit = timeout if isinstance(timeout, int) and timeout > 0 else DEFAULT_TIMEOUT
        limit = min(limit, MAX_TIMEOUT)
        argv = [executable, "--vanilla", str(target)]
        argv += [str(a) for a in (args or [])]

        cwd = str(workspace) if workspace else str(target.parent)
        try:
            box = chat_box.box() if boxed else None
            completed = run_until_stopped(
                box.argv(argv) if box else argv,
                cwd=cwd,
                timeout=limit,
                env=box.env(os.environ) if box else None,
            )
        except InterruptedError as exc:
            return {"error": str(exc)}
        except subprocess.TimeoutExpired:
            return {
                "error": f"the R script exceeded {limit}s and was stopped",
                "error_kind": "timeout",
            }
        except (OSError, ValueError) as exc:
            return {"error": f"could not run Rscript: {exc}"}

        result: dict[str, Any] = {
            **({"closed_box": True} if boxed else {}),
            "script": display_path(target, roots),
            "exit_code": completed.returncode,
            "ok": completed.returncode == 0,
        }
        stdout = (completed.stdout or "").strip()
        stderr = (completed.stderr or "").strip()
        if stdout:
            result["stdout"] = clip(stdout, MAX_TEXT_CHARS)
        if stderr:
            # R writes messages, warnings, and progress to stderr even on success, so this is
            # not by itself a failure signal — exit_code is.
            result["stderr"] = clip(stderr, MAX_TEXT_CHARS)
        if completed.returncode != 0:
            result["error"] = f"the R script failed with exit code {completed.returncode}"
        note = note_for(stdout + stderr, abs(completed.returncode)) if boxed else None
        if note:
            result["note"] = note
        return result

    run_r.__name__ = "run_r"
    run_r.__doc__ = _SCHEMA["function"]["description"]
    run_r.__aisuite_tool_metadata__ = ai.ToolMetadata(
        name="run_r",
        category="analysis",
        risk_level="high",
        capabilities=["execute"],
        requires_approval=True,
    )
    run_r.__coworker_schema__ = with_outside_box(_SCHEMA) if chat_box else _SCHEMA
    return [reports_failures(run_r)]
