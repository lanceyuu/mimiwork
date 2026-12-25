"""Per-turn facts a synchronous tool may need, carried into worker threads by contextvars."""

from contextvars import ContextVar
from threading import Event
from typing import Any, Callable, Optional

# The model answering the turn ("qualitati_cn:mimi-puppy"): the QualiTaTi data tools talk
# to that model's site, so a conversation on 质见中国 reads and writes 质见中国 projects.
tool_model: ContextVar[Optional[str]] = ContextVar("tool_model", default=None)

# Where a long-running tool reports a progress line ("Running: pytest"). The engine sets it
# around a call and turns each line into a display-only TOOL_PROGRESS event; outside a turn
# it is None and the tool stays quiet.
tool_progress: ContextVar[Optional[Callable[[str], None]]] = ContextVar("tool_progress", default=None)

# Set when the user sends a priority message while a long tool is waiting (wait_for_agents):
# the tool returns early so the model reads the message, without stopping the work it watches.
tool_yield: ContextVar[Optional[Event]] = ContextVar("tool_yield", default=None)

# The event loop the turn runs on, for a serial tool that must await something living there
# (the Inbox approver and question asker of the Agents runner). None outside a serial call.
tool_loop: ContextVar[Optional[Any]] = ContextVar("tool_loop", default=None)

# True while a call that was cut off when the app closed is being carried on, so a tool that
# saves its place (run_agent_system) goes on from there instead of starting again.
tool_resumed: ContextVar[bool] = ContextVar("tool_resumed", default=False)

# True while a script runs because it can do so in the closed box (tools/box.py): the
# permission check let it through on that ground, so the tool must put it there.
tool_boxed: ContextVar[bool] = ContextVar("tool_boxed", default=False)
