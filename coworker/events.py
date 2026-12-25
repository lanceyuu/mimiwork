"""Event model — the contract between the turn engine and any surface (TUI/GUI/IDE).

No token streaming in v1, so granularity is per-message/per-tool. Streaming later adds
`assistant_delta` / `tool_output_delta` without changing the rest.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum
from typing import Any


class EventType(str, Enum):
    TURN_START = "turn_start"
    ASSISTANT_DELTA = "assistant_delta"
    REASONING_DELTA = "reasoning_delta"  # model thinking text (display-only, never replayed)
    ASSISTANT_MESSAGE = "assistant_message"
    TOOL_PROPOSED = "tool_proposed"
    PERMISSION_REQUIRED = "permission_required"
    DIRECTORY_REQUESTED = "directory_requested"  # agent asks the user to grant a folder
    QUESTION_REQUESTED = (
        "question_requested"  # agent asks the user a free-text/multiple-choice question
    )
    PLAN_PROPOSED = (
        "plan_proposed"  # agent presents a plan for approval (plan mode exit)
    )
    TOOL_STARTED = "tool_started"
    TOOL_FINISHED = "tool_finished"
    TOOL_PROGRESS = "tool_progress"  # a running tool's latest line (display-only, never stored)
    ITERATION_END = "iteration_end"
    TURN_END = "turn_end"
    ERROR = "error"
    INTERRUPTED = "interrupted"
    COMPACTING = "compacting"  # compaction started — surfaces show a transient signal
    COMPACTED = "compacted"  # outbound history was compacted (summary or trim)
    NOTICE = "notice"  # transient, display-only line (model retry, wrap-up nudge)


@dataclass
class Event:
    type: EventType
    data: dict[str, Any] = field(default_factory=dict)


@dataclass
class TurnOutcome:
    """Only an explicit completion means success. A stream can end without one."""

    failure: str | None = "The run ended without finishing."
    # The model service was out of reach, which passes: the same run can go on later.
    outage: bool = False

    def observe(self, event: Event) -> None:
        if event.type is EventType.ERROR:
            self.failure = event.data.get("error") or "The run failed."
            self.outage = bool(event.data.get("outage"))
        elif event.type is EventType.INTERRUPTED:
            self.failure = "The run was stopped before it finished."
        elif event.type is EventType.TURN_END:
            status = event.data.get("status")
            self.failure = None if status == "completed" else _RUN_STOP_REASONS.get(
                status, "The run ended without finishing."
            )


_RUN_STOP_REASONS = {
    "missing_artifact": "Mimi could not find a linked file in this chat’s folders.",
    "refused": "Mimi declined the request.",
    "max_iterations_exceeded": "The run used up its step budget before it finished.",
    "repetition_stop": "The run stopped because it kept repeating the same step.",
    "tool_failure_stop": "The run stopped after its tools failed several times in a row.",
}
