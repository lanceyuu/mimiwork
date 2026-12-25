"""The closed box: a script runs under macOS's own sandbox, so Mimi need not ask first.

Inside it a script reads and changes this chat's folders and nothing else: no internet, not
even this computer's own servers, no other programs, no saved keys, no other files of the
person. The system keeps that promise for the script and everything it starts, whatever the
script does. ``ChatBox.why_not`` does read the text of a script, only to save a try that is
bound to fail; what it misses, the box still stops.

`sandbox-exec` is the tool Claude Code, Codex and Chrome use for the same purpose. Windows
and Linux have no equivalent that works without setting it up, so there Mimi asks as before.
"""

from __future__ import annotations

import copy
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
from functools import lru_cache
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping, Optional

SANDBOX = "/usr/bin/sandbox-exec"

# Programs and what they need to start. Of /Library only the parts that hold programs and
# fonts: other apps keep licences and settings in the rest of it.
_PROGRAMS = (
    "/usr", "/bin", "/sbin", "/opt", "/Applications", "/System",
    *(f"/Library/{n}" for n in ("Frameworks", "Fonts", "Java", "Developer", "TeX", "Apple", "Python", "Perl", "Ruby")),
    "/private/etc", "/private/var/select", "/private/var/db/timezone", "/private/var/db/dyld",
    "/private/var/db/xcode_select_link", "/dev/fd",
    # Without the record that Xcode's licence was accepted, Apple's python3 and git stop.
    "/Library/Preferences/com.apple.dt.Xcode.plist",
)
# Programs people install for themselves. Folders that also keep sign-ins (~/.npmrc,
# ~/.config, ~/.docker, ~/.cargo) are left out.
_OWN_PROGRAMS = (
    ".pyenv", ".local/bin", ".local/lib", ".local/share/uv", ".nvm", ".volta", "miniconda3", "anaconda3",
    "miniforge3", "mambaforge", "opt/anaconda3", "opt/miniconda3", "R", "Library/R", "Library/Python",
    "Library/Fonts", "Library/Caches/com.apple.python",
)
# The person's disk under its second name, and the databases Homebrew's servers keep.
_NOT_PROGRAMS = ("/System/Volumes/Data", "/System/Volumes/VM", "/opt/homebrew/var", "/usr/local/var")
# POSIX semaphores and shared memory have no folder, only names. Python's multiprocessing,
# joblib and OpenMP make these; OpenMP aborts the program when it cannot.
_SHARED = ("/psm_", "/mp-", "/loky", "/__KMP")

# <unistd.h>: the folders macOS gives a program for its temporary files.
_TEMP, _CACHE = 65537, 65538
_FOLDER = "mimiwork-box-"  # the box's own in both, followed by the process that made it

_SECRET_NAME = re.compile(r"KEY|TOKEN|SECRET|PASS|CREDENTIAL|AUTH|COOKIE|^(COWORKER|OPENWORKER|MIMIWORK)_", re.I)
_SIGN_IN_URL = re.compile(r"://[^/\s:@]+:[^/\s@]+@")


def real_path(path: str | Path) -> str:
    """The path as the system itself writes it: links followed, capitals as on the disk.
    The sandbox compares against that and nothing else."""
    import fcntl  # not on Windows, which has no box

    fd = os.open(path, os.O_RDONLY)
    try:
        return os.fsdecode(fcntl.fcntl(fd, fcntl.F_GETPATH, b"\0" * 1024).rstrip(b"\0"))
    finally:
        os.close(fd)


def _any_case(name: str) -> str:
    """A pattern for this file name as the disk compares it: capitals make no difference,
    and neither do the two letters that Unicode counts as an s and a k."""
    twins = {"s": "(s|S|\u017f)", "k": "(k|K|\u212a)"}
    return "".join(twins.get(c) or (f"[{c}{c.upper()}]" if c.isalpha() else "\\" + c) for c in name.lower())


def _protected(folder: str) -> str:
    """What stays closed inside a folder that may be changed: files that decide what runs
    later, outside the box. Counted from the folder, so a project that itself lives under
    such a folder (.claude/worktrees/…) is an ordinary project."""
    from ..permissions import CONTROL_DIRS, CONTROL_FILES

    start = "".join(c if c.isalnum() or c in "/ _-" or not c.isascii() else "\\" + c for c in folder)
    dirs = "|".join(_any_case(n) for n in sorted(CONTROL_DIRS))
    files = "|".join(_any_case(n) for n in sorted(CONTROL_FILES | {"head"}))
    return f'(regex #"^{start}(/.*)?/({dirs})(/|$)") (regex #"^{start}(/.*)?/({files})$")'


def _fixed(folders: list[str], changes: list[str]) -> list[str]:
    """The folders themselves, and the way to one that lies inside another. With one of them
    moved and a link in its place, the next box would open what the link points at."""
    ways = [
        str(way)
        for folder in folders
        for way in Path(folder).parents
        if any(way.is_relative_to(c) for c in changes)
    ]
    return sorted({*folders, *ways})


class Box:
    """One closed box: the folders it opens, and a temp folder of its own.

    Raises ValueError for a folder that cannot be closed off, such as the home folder: what
    is written there decides what runs next time the person logs in."""

    def __init__(self, folders: Iterable[tuple[str | Path, bool]]) -> None:
        self.folders = [(real_path(p), bool(writable)) for p, writable in folders]
        for folder, _ in self.folders:
            _check_folder(folder)
        self.temp = real_path(tempfile.mkdtemp(prefix=f"{_FOLDER}{os.getpid()}-", dir=os.confstr(_TEMP)))
        self.cache = os.path.join(real_path(os.confstr(_CACHE)), os.path.basename(self.temp))
        os.mkdir(self.cache, 0o700)
        home, own = str(Path.home()), _own_files()
        paths = {f"P{i}": p for i, p in enumerate([*_PROGRAMS, *(f"{home}/{p}" for p in _OWN_PROGRAMS), *own])}
        own_two = {"TEMP": self.temp, "CACHE": self.cache}
        # The deeper folder comes later, so that its own rule counts.
        chats = {f"F{i}": f for i, f in enumerate(sorted(self.folders, key=lambda f: len(f[0])))}
        changes = [*own_two.values(), *(p for p, writable in self.folders if writable)]
        fixed = {f"S{i}": p for i, p in enumerate(_fixed([*own_two.values(), *(p for p, _ in self.folders)], changes))}

        def under(names: Iterable[str]) -> str:
            return " ".join(f'(subpath (param "{n}"))' for n in names)

        rules = [
            "(version 1)",
            "(deny default)",
            "(allow process-exec process-fork)",
            # "Deny default" leaves these open, for old profiles (checked on macOS 26.6 by
            # asking the system about every kind of permission it knows). Reading a
            # program's arguments and variables, which can hold a password, takes both the
            # first of them and the sysctl.
            "(deny process-info* file-link file-clone mach-bootstrap mach-cross-domain-lookup"
            " necp-client-open nvram* darwin-notification-post)",
            "(allow signal process-info* (target same-sandbox))",
            '(allow sysctl-read) (deny sysctl-read (sysctl-name-prefix "kern.procargs"))',
            # Who the person at this computer is: their name, and where their temp folder is.
            '(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo")'
            ' (global-name "com.apple.system.opendirectoryd.membership"))',
            "(allow ipc-posix-sem* ipc-posix-shm* " + " ".join(f'(ipc-posix-name-prefix "{n}")' for n in _SHARED) + ")",
            # Names, sizes and dates of files, never what is in them.
            "(allow file-read-metadata)",
            f'(allow file-read* (literal "/") {under([*paths, *chats])})',
            "(deny file-read* " + " ".join(f'(subpath "{p}")' for p in _NOT_PROGRAMS) + ")",
            '(allow file-read* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom"))',
            '(allow file-write-data (literal "/dev/null") (literal "/dev/zero") (subpath "/dev/fd"))',
            f"(allow file-read* file-write* file-link file-clone {under(own_two)})",
            *(
                f"({'allow' if writable else 'deny'} file-write* file-link file-clone {under([name])})"
                for name, (_, writable) in chats.items()
            ),
            # In its temp folder too: a folder made there moves in as one piece.
            *(f"(deny file-write* file-link {_protected(p)})" for p in changes),
            "(deny file-write-create file-write-unlink " + " ".join(f'(literal (param "{n}"))' for n in fixed) + ")",
            # Mimi's own file tools look where a path leads and open it a moment later. With
            # no new links, nothing can lead them out of the chat's folders in between.
            "(deny file-write-create (vnode-type SYMLINK))",
        ]
        self._bring_lists()
        names = {**paths, **{k: p for k, (p, _) in chats.items()}, **own_two, **fixed}
        self._defines = [arg for k, v in names.items() for arg in ("-D", f"{k}={v}")]
        self._profile = "\n".join(rules)

    def argv(self, command: list[str]) -> list[str]:
        return [SANDBOX, *self._defines, "-p", self._profile, *command]

    def env(self, env: Mapping[str, str]) -> dict[str, str]:
        """These variables without anything that looks like a key or a password, and with
        the places where programs keep their own files moved to the box's temp folder."""
        kept = {k: v for k, v in env.items() if not _SECRET_NAME.search(k) and not _SIGN_IN_URL.search(v)}
        return {
            **kept,
            "TMPDIR": self.temp + "/",
            # Apple's python3 keeps compiled scripts in the user's Library, which the box closes.
            "PYTHONPYCACHEPREFIX": f"{self.temp}/pycache",
            "MPLCONFIGDIR": f"{self.temp}/matplotlib",
            "XDG_CACHE_HOME": f"{self.temp}/cache",
            "XDG_CONFIG_HOME": f"{self.temp}/config",
            # git stops with an error at a settings file it may not read.
            "GIT_CONFIG_GLOBAL": "/dev/null",
            # The same for programs that ask the system for a temp folder: mktemp, sips,
            # and Apple's python3 and git, which keep a list of where they are in it.
            "DIRHELPER_USER_DIR_SUFFIX": os.path.basename(self.temp),
        }

    def _bring_lists(self) -> None:
        """Two lists that take seconds to make again: matplotlib's of the fonts on this
        computer, and the one of where Apple's python3 and git are. The box gets copies;
        whoever changes the second one chooses what `git` runs from then on."""
        fonts = Path(self.temp, "matplotlib")
        fonts.mkdir()
        for known in [*Path.home().glob(".matplotlib/fontlist-*.json"), Path(os.confstr(_TEMP), "xcrun_db")]:
            if known.is_file():
                shutil.copyfile(known, (fonts if known.suffix else Path(self.temp)) / known.name)

    def close(self) -> None:
        for folder in (self.temp, self.cache):
            shutil.rmtree(folder, ignore_errors=True)


def _own_files() -> list[str]:
    """The Python that runs MimiWork and MimiWork's own code: the analysis kernel is both."""
    package = Path(__file__).resolve().parents[1]
    places = {sys.prefix, sys.base_prefix, os.path.dirname(os.path.realpath(sys.executable)), str(package)}
    if getattr(sys, "frozen", False):
        places.add(getattr(sys, "_MEIPASS", sys.prefix))
    return sorted(os.path.realpath(p) for p in places)


def _check_folder(folder: str) -> None:
    from ..secrets import state_dir

    path, home, state = Path(folder), Path.home().resolve(), state_dir().resolve()
    if any(c == '"' or not c.isprintable() for c in folder):
        raise ValueError("the folder's name has a character that cannot be used here")
    if home.is_relative_to(path) or state.is_relative_to(path) or path.is_relative_to(state):
        raise ValueError("the folder holds more than this chat's files")
    if any(path.is_relative_to(p) for p in _PROGRAMS):
        raise ValueError("the folder holds programs")
    inside = path.relative_to(home).parts if path.is_relative_to(home) else ()
    # A synced drive lives in ~/Library too, and is an ordinary folder.
    if inside and (
        (inside[0].startswith(".") and inside[0] != ".cache")
        or (inside[0] == "Library" and inside[1:2] not in (("CloudStorage",), ("Mobile Documents",)))
    ):
        raise ValueError("the folder holds the settings of other programs")


def clear_left() -> None:
    """Remove the folders of boxes whose MimiWork is gone. When the person quits the app, its
    server is ended without a chance to do so itself."""
    for base in (_TEMP, _CACHE):
        for folder in Path(os.confstr(base)).glob(_FOLDER + "*-*"):
            try:
                os.kill(int(folder.name.split("-")[2]), 0)
            except ProcessLookupError:
                shutil.rmtree(folder, ignore_errors=True)
            except (ValueError, OSError):
                continue


@lru_cache(maxsize=1)
def available() -> bool:
    """Whether this computer can close the box, found out by closing one."""
    if sys.platform != "darwin" or not os.path.exists(SANDBOX):
        return False
    clear_left()  # once per start is enough
    with tempfile.TemporaryDirectory() as folder:
        inside = Path(folder, "in")
        inside.mkdir()
        box = Box([(inside, True)])
        try:
            done = subprocess.run(
                box.argv(["/bin/sh", "-c", "echo x > ok && ! echo x > ../out"]),
                cwd=inside, env=box.env({}), capture_output=True, timeout=20,
            )
        except (OSError, subprocess.SubprocessError):
            return False
        finally:
            box.close()
        return done.returncode == 0 and (inside / "ok").exists() and not Path(folder, "out").exists()


# -- when a script may run in it ------------------------------------------------------

_INTERNET = "It needs the internet, which the closed box does not have."
_OTHERS = "It uses other programs on this computer, which the closed box keeps out."
_GIT = "It changes the project's git records, which stay protected in the closed box."
_BACKGROUND = "It keeps running in the background."
_OUTSIDE = "It uses a place outside this chat's folders."
_KEYS = "It uses one of your saved keys."
_ASKED = "Mimi asks to run this outside the closed box, with everything on this computer in reach."

# Where a command starts: after a line, a pipe or a word that takes a command.
_AT = r"(?:^|[;&|\n(`]|\b(?:then|do|else|xargs|time|env|exec|command|sudo)\s)\s*(?:\w+=\S*\s+)*(?:/\S*/)?"
_COMMANDS = (
    (re.compile(r"(?<![&|>])&(?![&>])|\b(?:nohup|disown|setsid)\b"), _BACKGROUND),
    (re.compile(_AT + r"git\s+(?:-[cC]\s+\S+\s+)*(?:push|pull|fetch|clone|ls-remote|submodule)\b"), _INTERNET),
    (re.compile(
        _AT + r"git\s+(?:-[cC]\s+\S+\s+)*(?:add|commit|checkout|switch|reset|restore|stash|merge|rebase|cherry-pick"
        r"|revert|init|config|tag|rm|mv|clean|apply|am|worktree|gc)\b"), _GIT),
    (re.compile(
        _AT + r"(?:curl|wget|ssh|scp|sftp|ftp|telnet|nc|ping|dig|nslookup|whois|gh|aws|gcloud|az|vercel|netlify|heroku"
        r"|kubectl|docker|podman|npx|bunx|uvx|brew|yt-dlp|rclone|ollama|claude|codex|gemini|opencode|cursor-agent"
        r"|uvicorn|gunicorn|streamlit|jupyter|vite)\b"), _INTERNET),
    (re.compile(
        r"\b(?:pip3?|pipx|uv|conda|mamba|poetry|npm|pnpm|yarn|bun|gem|cargo|go)\s+(?:pip\s+)?"
        r"(?:install|i|ci|add|sync|update|upgrade|download|create|publish|get|fetch|(?:run\s+)?(?:dev|start|serve))\b"
        r"|-m\s+http\.server|\bflask\s+run"), _INTERNET),
    (re.compile(
        _AT + r"(?:sudo|open|osascript|screencapture|shortcuts|say|pbcopy|pbpaste|launchctl|defaults|crontab|at|mdfind"
        r"|mdls|kill|killall|pkill|pgrep|ps|lsof|top|soffice|libreoffice|xcodebuild|diskutil|hdiutil|security|codesign"
        r"|installer|networksetup|scutil|tmutil|caffeinate|qlmanage)\b"), _OTHERS),
)
_ONLINE_CODE = re.compile(
    r"^\s*(?:import|from)\s+(?:requests|httpx|aiohttp|urllib3|yfinance|openai|anthropic|selenium|playwright|scholarly"
    r"|arxiv|wikipedia|tweepy|praw|gspread|boto3|huggingface_hub|pandas_datareader|wbdata|fredapi|paramiko|smtplib"
    r"|imaplib|ftplib|websockets?|webbrowser)\b"
    r"|\burllib\.request\b|\burlopen\(|\burlretrieve\(|\bfetch\(\s*[\"'`]https?:|\bread[._]\w+\(\s*[rf]?[\"']https?:"
    r"|\b(?:download\.file|install\.packages|url)\(|\b(?:library|require)\((?:httr2?|curl|rvest|WDI|quantmod|googlesheets4?)\)"
    r"|\bhttr2?::",
    re.M,
)
_FAR = r"(?:~|\$HOME|\$\{HOME\}|/(?:Users|Volumes|tmp|private|var))/"
_PLACE = re.compile(rf"([\"'])({_FAR}[^\"'\n]*)\1|(?<![\w.:/~\"'-])({_FAR}(?:\\.|[^\s\"'`;|&<>()\\])*)")
_SCRIPT = re.compile(r"([\"'])([^\"'\n]+\.(?:py|r|js|mjs|cjs|ts|sh|rb|pl))\1|([^\s\"';|&<>()]+\.(?:py|r|js|mjs|cjs|ts|sh|rb|pl))\b", re.I)
_CD = re.compile(r"\bcd\s+(?:([\"'])([^\"'\n]+)\1|([^\s;|&]+))")
_READ_LIMIT = 1_000_000

NOTE = (
    "This ran in the closed box: no internet, no other apps, no saved keys, no new symbolic links, and only this chat's folders "
    "(temporary files go in $TMPDIR, not /tmp). If that is why it failed, call it again with outside_box=true; "
    "the person is asked first. For files in another folder use request_directory. Never fill the gap with "
    "made-up data."
)
_SIGNS = re.compile(
    r"not permitted|PermissionError|\bEPERM\b|could ?n[o']t resolve|nodename nor servname|name resolution|getaddrinfo"
    r"|network is (?:unreachable|down)|URLError|ConnectionError|failed to establish|couldn't connect|connection refused",
    re.I,
)
_OUTSIDE_BOX = {
    "type": "boolean",
    "description": (
        "Set true only after the closed box stopped a run that needs the internet, another program or a "
        "saved key. The person is asked first."
    ),
}


def with_outside_box(schema: dict[str, Any]) -> dict[str, Any]:
    """This tool's schema with the way out of the box, for a conversation that has one."""
    schema = copy.deepcopy(schema)
    schema["function"]["parameters"]["properties"]["outside_box"] = _OUTSIDE_BOX
    return schema


def note_for(output: str, code: int) -> Optional[str]:
    """What to tell the agent when the box may be why a run failed, or worked with less: it
    says so, or it fails without a word or is killed, as programs are that cannot do without
    something. ``code`` is the exit code."""
    return NOTE if _SIGNS.search(output) or code >= 128 or (code and not output.strip()) else None


class ChatBox:
    """One chat's closed box, made when it is first needed and again when the chat's
    folders change. A process cannot be let into another folder later on."""

    def __init__(self, folders: Callable[[], Iterable[tuple[str | Path, bool]]]) -> None:
        self._folders = folders
        self._box: Optional[Box] = None
        self._lock = threading.Lock()

    def box(self) -> Box:
        with self._lock:
            folders = []
            for p, writable in self._folders():
                # A chat keeps its folders with all links followed, so one that leads
                # through a link now is not the folder the person chose.
                if os.path.realpath(p) != os.path.normpath(p):
                    raise ValueError("the folder was replaced by a link")
                folders.append((real_path(p), bool(writable)))
            if self._box is None or self._box.folders != folders:
                if self._box is not None:
                    self._box.close()
                self._box = None
                self._box = Box(folders)
            return self._box

    def holds(self, path: str | Path) -> bool:
        """Whether this is one of the chat's folders or inside one, links followed."""
        try:
            real = real_path(path)
            return any(Path(real).is_relative_to(real_path(p)) for p, _ in self._folders())
        except OSError:
            return False

    def close(self) -> None:
        with self._lock:
            if self._box is not None:
                self._box.close()
            self._box = None

    def why_not(self, tool: str, arguments: Mapping[str, Any], cwd: Optional[str] = None) -> Optional[str]:
        """None when this call can run in the box; otherwise why the person is asked, for
        the card, or "" when the box has nothing to do with this tool."""
        if tool not in ("run_shell", "run_python", "run_r"):
            return ""
        if arguments.get("outside_box"):
            return _ASKED
        if arguments.get("run_in_background"):
            return _BACKGROUND
        try:
            folders = [Path(p) for p, _ in self.box().folders]
        except (OSError, ValueError) as exc:
            return f"The closed box cannot be used here: {exc}."
        text = str(arguments.get({"run_shell": "command", "run_python": "code"}.get(tool, "script")) or "")
        if tool == "run_r":
            text = f"Rscript '{text}'"
        return _why_not(text, tool != "run_python", folders, cwd)


def _why_not(text: str, shell: bool, folders: list[Path], cwd: Optional[str]) -> Optional[str]:
    from .. import script_keys
    from ..permissions import _shell_syntax

    texts = [text]
    if shell:
        read = _shell_syntax(text)
        syntax = read[0] if read else text
        for pattern, why in _COMMANDS:
            if pattern.search(syntax):
                return why
        texts += _scripts(text, folders, cwd)
    if any(_ONLINE_CODE.search(t) for t in texts):
        return _INTERNET
    keys = script_keys.load()
    if any(re.search(rf"\b{re.escape(name)}\b", t) for name in keys for t in texts):
        return _KEYS
    near = [*folders, *(Path.home() / p for p in _OWN_PROGRAMS)]
    for t in texts:
        for _, quoted, bare in _PLACE.findall(t):
            place = re.sub(r"\$HOME|\$\{HOME\}", str(Path.home()), quoted or re.sub(r"\\(.)", r"\1", bare))
            real = Path(os.path.realpath(os.path.expanduser(place)))
            if not any(real.is_relative_to(p) for p in near):
                return _OUTSIDE
    return None


def _scripts(command: str, folders: list[Path], cwd: Optional[str]) -> list[str]:
    """The text of the scripts in the chat's folders that this command names."""
    here = Path(cwd) if cwd else folders[0]
    starts = [here, *folders, *(here / os.path.expanduser(quoted or bare) for _, quoted, bare in _CD.findall(command))]
    found = []
    for _, quoted, bare in _SCRIPT.findall(command):
        for start in starts:
            path = Path(os.path.realpath(start / os.path.expanduser(quoted or bare)))
            try:
                if any(path.is_relative_to(p) for p in folders) and path.is_file() and path.stat().st_size < _READ_LIMIT:
                    found.append(path.read_text(encoding="utf-8", errors="replace"))
                    break
            except OSError:
                continue
    return found
