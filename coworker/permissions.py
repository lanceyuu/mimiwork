"""Permission engine — decides allow / deny / ask-user for each proposed tool call.

Modes: Plan (read-only) · Interactive (auto reads, ask on writes/commands) · Auto
(allow, still path-scoped). Refined by argument patterns (path-under-root, command
prefixes) and a session allowlist. The engine only *decides*; the turn engine routes
`needs_user` decisions to a surface for approval and records the outcome.
"""

from __future__ import annotations

import os
import re
import shlex
from dataclasses import dataclass, field
from enum import Enum
from pathlib import Path
from typing import Any, Callable, Optional

# Shell metacharacters that turn one "allowlisted" command into several. Any of these in a
# command disqualifies it from allowlist auto-run — approval is required instead. Covers
# chaining (`;` `&` `&&` `||`), pipes (`|`), redirection (`>` `<`), command substitution
# (`` ` `` `$(`), process substitution / grouping (`(`), and newlines.
_SHELL_OPERATORS = (";", "&", "|", ">", "<", "`", "$(", "(", "\n", "\r")


def _has_shell_operators(command: str) -> bool:
    return any(op in command for op in _SHELL_OPERATORS)


# Commands that destroy files or work for good. These ask EVERY time, in every mode —
# Bypass permissions included, and no allowlist or "always" grant covers them. Mimi's own
# file tools snapshot before they write; the shell has no such net, and MimiWork's users
# rarely have git (owner ask 2026-09-17).
_DESTRUCTIVE: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"(^|\s)rm\s+(-[A-Za-z]*[rRf][A-Za-z]*\b|--recursive|--force)"), "deletes files permanently (rm)"),
    (re.compile(r"(^|\s)rmdir\s"), "removes a folder"),
    (re.compile(r"(^|\s)find\s.*\s(-delete\b|-exec\s+rm\b)"), "deletes files permanently (find -delete)"),
    (re.compile(r"(^|\s)git\s+(reset\s+--hard|clean\b|checkout\s+--\s|restore\b)"), "discards changes in git for good"),
    (re.compile(r"(^|\s)git\s.*\bconfig\b.*(hookspath|fsmonitor|sshcommand|alias\.)", re.I), "changes which programs git runs"),
    (re.compile(r"(^|\s)sed\s+(-[A-Za-z]*i|--in-place)"), "rewrites a file in place (sed -i)"),
    (re.compile(r"(^|\s)(truncate|shred)\s"), "destroys a file's contents"),
    (re.compile(r"(^|\s)dd\s.*\bof="), "overwrites a file or a disk (dd)"),
    # Windows shells.
    (re.compile(r"(^|\s)(del|erase)\s+.*(/s|/q)\b|(^|\s)(rd|rmdir)\s+/s|Remove-Item\b.*-(Recurse|Force)", re.I), "deletes files permanently"),
]

# Redirections. A `>` only redirects where the shell reads it as syntax — matched against
# the whole command it fired on `grep "<title>"` and `->` in a note, and stopped Bypass
# automations on nearly every command — and it only destroys anything when the file it
# names is already there (owner ask 2026-09-27: new files run, overwrites ask). Whatever
# cannot be placed with confidence asks.
_REDIRECTION = re.compile(r"(?<![<>])>(?![>(])\|?[ \t]*(&?)([^\s|&;<>()]*)")
_HEREDOC = re.compile(r"<<-?[ \t]*(['\"]?)([A-Za-z_]\w*)\1")
# These hand quoted text or a here-document to a shell, where a `>` redirects again.
_RUNS_QUOTED_TEXT = re.compile(r"(^|[\s;&|(/])((ba|z|da|k|s)?sh|eval|powershell|pwsh|cmd)\b", re.I)
# Any mention that is not a plain `cd <folder>` — a subshell, a condition, a redefinition.
_MOVES_THE_SHELL = re.compile(r"\b(cd|pushd|popd|source)\b")
_CD = re.compile(r"\s*cd[ \t]+(\S+)\s*")
_NOT_A_FILE = ("/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty")
# In a name, these mean the shell will rewrite it or the guard did not read it as a name.
_UNKNOWABLE = set("$`*?[]{}\\'\"|&;<>()\n")
# Each quoted string stands in the syntax as one private-use character, so a quoted file
# name is still a word the redirection can point at.
_QUOTED_FROM, _QUOTED_TO = 0xE000, 0xF8FF
_UNPLACED = "writes to a file that may already exist"


# Files that decide what runs later: MimiWork's own project settings, git's hooks and
# config, editor tasks, and the instruction files and folders coding agents obey. Text the
# agent has read must not be able to rewrite them quietly, so changing one always asks.
CONTROL_DIRS = {
    ".coworker", ".git", ".vscode", ".claude", ".codex", ".cursor", ".gemini", ".opencode", ".agents",
}
# A folder with a file called HEAD and three more passes for a git repository, and git runs
# the program that such a repository names. Not in the list below, where it would match the
# command `head`.
_REPOSITORY_FILE = "head"
CONTROL_FILES = {
    "agents.md", "agents.override.md", "claude.md", "claude.local.md", "gemini.md",
    "copilot-instructions.md", ".cursorrules", ".mcp.json", "opencode.json",
}
_CONTROL_NAME = re.compile(
    r"(?:^|[\s/\\'\"=:])(?:"
    + "|".join(re.escape(n) for n in sorted(CONTROL_DIRS | CONTROL_FILES))
    + r")(?=$|[\s/\\'\";|&)])",
    re.I,
)
_CONTROL_EXCLUDED = re.compile(r"--exclude(-dir)?[= ]\S+|':[!^][^']*'")
_READS = {"cat", "head", "tail", "less", "ls", "grep", "rg", "wc", "diff", "stat", "file", "cd", "pwd", "echo", "printf", "test", "["}
_GIT_KEEPS_FILES = {"add", "commit", "diff", "status", "log", "show", "blame", "ls-files", "check-ignore"}
_WRITES_TO = re.compile(r"(?<![<>])>{1,2}(?!\()\|?[ \t]*(&?)([^\s|&;<>()]*)")
_INTERPRETER = re.compile(r"(^|[\s;&|(/])(python[\d.]*|node|ruby|perl|osascript|(ba|z|da|k)?sh|pwsh|powershell)\b", re.I)
_PATCH_FILE = re.compile(r"^(?:\*\*\* (?:Add File|Update File|Delete File|Move to): |--- |\+\+\+ )(.+?)\s*$", re.M)
_CONTROL_REASON = "{} can change what runs on this computer later — it always asks, in every mode"


def _changes_control_files(command: str) -> bool:
    """Whether a shell command that names a control file may write it. Plain reads pass.
    ponytail: matches names in the text, so a command that builds the name itself is not
    seen; outside Bypass every command already asks."""
    raw = _CONTROL_EXCLUDED.sub(" ", command)
    if not _CONTROL_NAME.search(raw):
        return False
    read = _shell_syntax(raw)
    if read is None:
        return True
    syntax, quoted = read
    if not any(_CONTROL_NAME.search(text) for text in (syntax, *quoted)):
        # Only a here-document mentions it: text for a file, unless a program runs it.
        return bool(_INTERPRETER.search(syntax))
    if _substitutes(syntax) or any(_is_file_target(*m.groups()) for m in _WRITES_TO.finditer(syntax)):
        return True
    for part in re.split(r"&&|\|\||[;|\n]", syntax):
        words = part.split()
        if not words or words[0] in _READS:
            continue
        if words[0] == "git" and len(words) > 1 and words[1] in _GIT_KEEPS_FILES and "--output" not in part:
            continue
        if words[0] == "find" and not re.search(r"\s-(exec|ok|delete|fprint)", part):
            continue
        return True
    return False


def _substitutes(text: str) -> bool:
    return "$(" in text or "`" in text


def _shell_syntax(command: str) -> Optional[tuple[str, list[str]]]:
    """The command as the shell reads it: here-document bodies dropped and every quoted
    string replaced by a stand-in for the text returned beside it. None when it cannot be
    read with confidence — a quote or here-document that never closes."""
    if any(_QUOTED_FROM <= ord(c) <= _QUOTED_TO for c in command):
        return None
    out: list[str] = []
    quoted: list[str] = []
    waiting: list[tuple[str, bool]] = []  # here-documents opened on this line

    def stand_in(text: str) -> None:
        out.append(chr(_QUOTED_FROM + len(quoted)))
        quoted.append(text)

    i, n = 0, len(command)
    while i < n:
        if len(quoted) > _QUOTED_TO - _QUOTED_FROM:
            return None
        c = command[i]
        if c == "\\":
            if command[i + 1 : i + 2] == "\n":
                out.append(" ")  # a line carried over
            else:
                stand_in(command[i : i + 2])
            i += 2
        elif c == "'":
            end = command.find("'", i + 1)
            if end < 0:
                return None
            stand_in(command[i + 1 : end])
            i = end + 1
        elif c == '"':
            end = i + 1
            while end < n and command[end] != '"':
                end += 2 if command[end] == "\\" else 1
            if end >= n:
                return None
            inner = command[i + 1 : end]
            if _substitutes(inner):  # $(…) still runs inside double quotes
                out.append(inner)
            else:
                stand_in(inner)
            i = end + 1
        elif command.startswith("<<<", i):
            out.append("<<<")
            i += 3
        elif c == "<" and (opened := _HEREDOC.match(command, i)):
            waiting.append((opened.group(2), not opened.group(1)))
            i = opened.end()
        elif c == "\n" and waiting:
            lines = command[i + 1 :].split("\n")
            at = 0
            for delimiter, expands in waiting:
                closing = next((k for k in range(at, len(lines)) if lines[k].strip() == delimiter), None)
                if closing is None:
                    return None
                body = "\n".join(lines[at:closing])
                if expands and _substitutes(body):
                    out.append("\n" + body)
                at = closing + 1
            waiting = []
            out.append("\n")
            i += 1 + sum(len(line) + 1 for line in lines[:at])
        else:
            out.append(c)
            i += 1
    return None if waiting else ("".join(out), quoted)


def _name(word: str, quoted: list[str]) -> Optional[str]:
    """The file or folder name a word stands for, or None when only the shell can know."""
    name = "".join(quoted[ord(c) - _QUOTED_FROM] if _QUOTED_FROM <= ord(c) <= _QUOTED_TO else c for c in word)
    if not name or _UNKNOWABLE & set(name):
        return None
    if "~" in name:
        # Only a bare leading ~/ is the home folder; quoted or mid-word it is a plain character.
        if not word.startswith("~/") or name.count("~") > 1:
            return None
        name = os.path.expanduser(name)
    return name


def _is_file_target(dup: str, word: str) -> bool:
    if dup and re.fullmatch(r"\d+|-", word):
        return False  # 2>&1, >&-
    return word not in _NOT_A_FILE and not word.startswith("/dev/fd/")


def _overwrite_reason(command: str, cwd: Optional[str]) -> Optional[str]:
    read = _shell_syntax(command)
    if read is None or _RUNS_QUOTED_TEXT.search(read[0]):
        found = (_is_file_target(*m.groups()) for m in _REDIRECTION.finditer(command))
        return _UNPLACED if any(found) else None
    syntax, quoted = read
    where = cwd or None
    for part in re.split(r"&&|;|\n", syntax):
        moved = _CD.fullmatch(part)
        if moved:
            to = _name(moved.group(1), quoted)
            # Joined the way the shell follows `..`: by the path's text, not through links.
            to = os.path.normpath(os.path.join(where or "", to)) if to else ""
            where = to if os.path.isabs(to) and os.path.isdir(to) else None
            continue
        if _MOVES_THE_SHELL.search(part):
            where = None
        for m in _REDIRECTION.finditer(part):
            if not _is_file_target(*m.groups()):
                continue
            name = _name(m.group(2), quoted)
            if name is None or not (where or os.path.isabs(name)):
                return _UNPLACED
            if os.path.lexists(os.path.join(where or "", name)):
                return f"writes over {os.path.basename(name)}, which already exists"
    return None


def destructive_reason(command: str, cwd: Optional[str] = None) -> Optional[str]:
    """Why this shell command must always be confirmed, or None when it is ordinary.
    `cwd` is the folder the shell stands in; without it only full paths can be placed."""
    command = command or ""
    why = next((why for pattern, why in _DESTRUCTIVE if pattern.search(command)), None)
    why = why or _overwrite_reason(command, cwd)
    if not why and _changes_control_files(command):
        return _CONTROL_REASON.format("this command changes project or agent settings, which")
    return f"this command {why} — it always asks, in every mode" if why else None

from .risk import (  # re-exported for back-compat (manager.py imports WRITE_TOOLS);
    #                       redundant aliases mark them as intentional re-exports)
    SHELL_TOOL as SHELL_TOOL,
)
from .risk import (
    WRITE_PATH_ARGUMENTS,
)
from .risk import (
    WRITE_TOOLS as WRITE_TOOLS,
)
from .risk import (
    RiskClass as RiskClass,
)
from .risk import (
    RiskOverrides as RiskOverrides,
)
from .risk import (
    classify as classify,
)
from .risk import (
    is_consequential as is_consequential,
)
from .secrets import state_dir


class Mode(str, Enum):
    DISCUSS = "discuss"  # read-only conversation: no edits, no planning workflow
    PLAN = (
        "plan"  # read-only + the planning contract (explore → propose_plan → execute)
    )
    INTERACTIVE = "interactive"  # ask for approval (Claude Code's "Default")
    ACCEPT_EDITS = "accept_edits"  # file edits inside the folder run; commands and sends ask
    AUTO = "auto"  # full access ("Bypass permissions")
    CUSTOM = "custom"  # interactive + auto-allow the config's `auto_allow` tools


# Modes whose enforcement is read-only. DISCUSS and PLAN share the same gate; they differ
# only in intent — PLAN additionally drives the agent toward a propose_plan approval.
READ_ONLY_MODES = frozenset({Mode.DISCUSS, Mode.PLAN})


@dataclass
class Decision:
    allowed: bool
    reason: str = ""
    needs_user: bool = False  # True → surface should prompt the user for approval
    # Set when a task-scoped standing rule allowed the call ("tool → target") so the
    # engine can audit the exact rule and the tool card can say so (§25).
    rule: str = ""
    # The call was allowed because it runs in the closed box (tools/box.py), so it has to.
    boxed: bool = False


def standing_rule_candidate(
    tool_name: str,
    arguments: dict[str, Any],
    metadata: Any = None,
    overrides: Optional[RiskOverrides] = None,
) -> Optional[str]:
    """The target value iff this call is eligible for a task-scoped standing rule
    (UX-DECISIONS §25): external-risk only (never exec/write-local — shell asks forever),
    the tool must declare a target argument, and the call must actually name a target.
    Returns None otherwise — ineligible calls keep parking approvals as today."""
    from .connectors.tool_defs import target_arg_for

    if classify(tool_name, metadata, overrides) is not RiskClass.EXTERNAL:
        return None
    arg = target_arg_for(tool_name)
    if arg is None:
        return None
    value = str((arguments or {}).get(arg) or "").strip()
    return value or None


@dataclass
class PermissionEngine:
    workspace_root: Path
    mode: Mode = Mode.INTERACTIVE
    allowed_commands: list[str] = field(default_factory=list)
    auto_allow_tools: set[str] = field(default_factory=set)
    session_allow_tools: set[str] = field(default_factory=set)
    session_allow_commands: set[str] = field(default_factory=set)
    # Task-scoped standing rules (§25): {tool: {allowed targets}}, seeded from the owning
    # ScheduledTask's target-shaped entries. Kept by reference and re-read every check, so a
    # rule minted mid-run ("Allow every time") applies to the run's next call too.
    task_rules: dict[str, set[str]] = field(default_factory=dict)
    # The agent system whose Run button the user just pressed. The press is the approval for
    # that system, once; asking again a second later only taught people to click through.
    run_pressed: str = ""
    # Whether a script can run in the closed box instead of asking: (tool, arguments, the
    # shell's folder) → None when it can, otherwise the reason for the question. Set only
    # where the computer has such a box.
    closed_box: Optional[Callable[[str, dict[str, Any], Optional[str]], Optional[str]]] = None
    # Which app `read_app` has to ask about, by name; None for one this conversation built
    # (see apps/tools.py). Unset, reading any app asks.
    app_to_ask_about: Optional[Callable[[Any], Optional[str]]] = None
    # User-local risk override resolver (Phase 2). None → use the base classification.
    risk_overrides: Optional[RiskOverrides] = None
    # Shared, possibly-mutable list of roots (RootDir-like / dicts). When omitted, the single
    # `workspace_root` is the sole writable root (back-compat). Kept by reference and re-read on
    # every check, so runtime add/remove of folders takes effect without rebuilding the engine.
    roots: Optional[list] = None

    def __post_init__(self) -> None:
        self.workspace_root = Path(self.workspace_root).expanduser().resolve()
        self.auto_allow_tools = set(self.auto_allow_tools)
        if self.roots is None:
            self.roots = [{"path": self.workspace_root, "writable": True}]

    def _resolved_roots(self) -> list[tuple[Path, bool]]:
        out: list[tuple[Path, bool]] = []
        for r in self.roots or []:
            if isinstance(r, dict):
                p, w = r["path"], bool(r.get("writable", False))
            elif isinstance(r, (str, Path)):
                p, w = r, True
            else:  # duck-typed RootDir-like
                p, w = r.path, bool(getattr(r, "writable", False))
            out.append((Path(p).expanduser().resolve(), w))
        return out

    def evaluate(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        metadata: Any = None,
        shell_cwd: Optional[str] = None,
    ) -> Decision:
        arguments = arguments or {}
        # A window grant selects a target. It never approves a screenshot or a
        # keystroke. A browser action can submit a form even in Full access mode.
        if tool_name.startswith("computer_") or (
            tool_name.startswith("browser_") and getattr(metadata, "requires_approval", False)
        ):
            if self.mode in READ_ONLY_MODES:
                return Decision(False, f"{self.mode.value} mode is read-only")
            return Decision(False, "requires approval", needs_user=True)
        is_connector = getattr(metadata, "category", "") == "connector"
        risk = classify(tool_name, metadata, self.risk_overrides)
        is_write = risk is RiskClass.WRITE_LOCAL
        is_shell = risk is RiskClass.EXEC
        consequential = is_consequential(risk)

        # What the user keeps in an app is private to it, except to the conversation that built it.
        # The call only carries an id, so the question names the app.
        question = "requires approval"
        if tool_name == "read_app" and self.app_to_ask_about is not None:
            app = self.app_to_ask_about(arguments.get("id"))
            if app is None:
                return Decision(True, "nothing to ask about this app")
            question = app

        # Discuss / plan modes: read-only.
        if self.mode in READ_ONLY_MODES and consequential:
            return Decision(
                False, f"{self.mode.value} mode is read-only", needs_user=False
            )

        # Path scoping for writes that name a path (all modes): must land in a writable root.
        if is_write:
            path = arguments.get(WRITE_PATH_ARGUMENTS.get(tool_name, "path"))
            if path is not None and not self._under_writable_root(path):
                return Decision(False, f"path is not in a writable directory: {path}")

        # Files that decide what runs later ask every time, whatever the mode or grants.
        if consequential or tool_name in WRITE_PATH_ARGUMENTS:
            changed = self._control_file(tool_name, arguments)
            if changed:
                return Decision(False, _CONTROL_REASON.format(changed), needs_user=True)

        # Non-consequential tools always run.
        if not consequential:
            return Decision(True, "low risk")

        # A destructive shell command is confirmed every time, whatever the mode or grants.
        if is_shell:
            why = destructive_reason(str(arguments.get("command", "")), shell_cwd)
            if why:
                return Decision(False, why, needs_user=True)

        # Full access.
        if self.mode is Mode.AUTO:
            return Decision(True, "full access")
        # Accept edits: a write already path-scoped above is what the user signed up for;
        # a command or anything leaving the machine still asks.
        if self.mode is Mode.ACCEPT_EDITS and is_write:
            return Decision(True, "edits accepted")

        # interactive / custom: allowlists.
        if is_shell:
            command = str(arguments.get("command", ""))
            if self._command_allowed(command):
                return Decision(True, "command on allowlist")
            if command and command in self.session_allow_commands:
                return Decision(True, "command allowed for session")
        if tool_name in self.session_allow_tools and not is_connector:
            return Decision(True, "tool allowed for session")

        # Task-scoped standing rules (§25): tool + exact target, owned by the automation.
        # Deliberately NOT subject to the connector exclusion above — the exact-target
        # binding is what makes auto-allowing a connector tool safe. Never for exec risk
        # (candidate extraction is external-risk-only), and additive on top of the mode:
        # read-only modes already returned before this point.
        if tool_name in self.task_rules:
            target = standing_rule_candidate(
                tool_name, arguments, metadata, self.risk_overrides
            )
            if target and target in self.task_rules[tool_name]:
                rule = f"{tool_name} → {target}"
                return Decision(True, f"allowed by standing rule: {rule}", rule=rule)

        if tool_name == "run_agent_system" and self.run_pressed and arguments.get("system") == self.run_pressed:
            self.run_pressed = ""
            return Decision(True, "approved by pressing Run")

        # Custom mode auto-approves the configured tools.
        if self.mode is Mode.CUSTOM and tool_name in self.auto_allow_tools:
            return Decision(True, "auto-allowed by config")

        # Accept edits is about this folder, and so is a script in the closed box: it can
        # change nothing else and reach nothing else.
        reason = ""
        if self.mode is Mode.ACCEPT_EDITS and not is_connector and self.closed_box is not None:
            why = self.closed_box(tool_name, arguments, shell_cwd)
            if why is None:
                return Decision(True, "runs in the closed box", boxed=True)
            reason = why

        # Otherwise: ask the user.
        return Decision(False, reason or question, needs_user=True)

    # -- session memory ---------------------------------------------------------
    def allow_tool_for_session(self, tool_name: str) -> None:
        self.session_allow_tools.add(tool_name)

    def allow_command_for_session(self, command: str) -> None:
        if command:
            self.session_allow_commands.add(command)

    # -- helpers ----------------------------------------------------------------
    def _candidate(self, path: str) -> Path:
        # Relative paths resolve against the primary (workspace_root); absolute/`~` taken as-is.
        p = Path(path).expanduser()
        return p.resolve() if p.is_absolute() else (self.workspace_root / p).resolve()

    def _control_file(self, tool_name: str, arguments: dict[str, Any]) -> Optional[str]:
        """The first control file this call would write, or None."""
        named = [arguments.get(k) for k in {WRITE_PATH_ARGUMENTS.get(tool_name, "path"), "path", "output"}]
        for text in (arguments.get("patch"), arguments.get("diff")):
            if isinstance(text, str):
                for name in _PATCH_FILE.findall(text):
                    name = name.split("\t", 1)[0]
                    named += [name, name[2:]] if name[:2] in ("a/", "b/") else [name]
        for name in named:
            if not isinstance(name, str) or not name:
                continue
            path = self._candidate(name)
            inside = [path.relative_to(r) for r, _ in self._resolved_roots() if path.is_relative_to(r)]
            # Judged from the closest folder the user granted, so a project that itself
            # lives under such a folder (.claude/worktrees/…) is still an ordinary project.
            parts = min(inside, key=lambda p: len(p.parts)).parts if inside else path.parts
            state = state_dir().resolve()
            if (
                CONTROL_DIRS & {part.casefold() for part in parts}
                or path.name.casefold() in CONTROL_FILES | {_REPOSITORY_FILE}
                or (path.is_relative_to(state) and not any(r.is_relative_to(state) for r, _ in self._resolved_roots()))
            ):
                return path.name
        return None

    def _under_root(self, path: str) -> bool:
        candidate = self._candidate(path)
        for rp, _ in self._resolved_roots():
            try:
                candidate.relative_to(rp)
                return True
            except ValueError:
                continue
        return False

    def _under_writable_root(self, path: str) -> bool:
        candidate = self._candidate(path)
        for rp, writable in self._resolved_roots():
            if not writable:
                continue
            try:
                candidate.relative_to(rp)
                return True
            except ValueError:
                continue
        return False

    def _command_allowed(self, command: str) -> bool:
        # An allowlist entry auto-runs a command WITHOUT approval, so prefix matching is
        # unsafe: `git status` would auto-approve `git status && rm -rf ~`. Reject anything
        # carrying shell operators (chaining/redirection/substitution) up front, then match
        # the parsed argv against each entry — the entry's own tokens must be an exact
        # prefix of the command's tokens (so `git status` matches `git status -s` but never
        # `git statusfoo` or a bare `git`).
        if _has_shell_operators(command):
            return False
        try:
            argv = shlex.split(command)
        except ValueError:
            return False  # unbalanced quotes etc. — treat as not-allowlisted
        if not argv:
            return False
        for allowed in self.allowed_commands:
            try:
                prefix = shlex.split(allowed)
            except ValueError:
                continue
            if prefix and argv[: len(prefix)] == prefix:
                return True
        return False
