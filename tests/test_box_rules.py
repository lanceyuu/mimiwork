"""When a script may run in the closed box without a question, and when the person is asked."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

from coworker.permissions import Mode, PermissionEngine
from coworker.tools import box as closed_box
from coworker.tools.box import ChatBox, note_for

pytestmark = pytest.mark.skipif(sys.platform != "darwin", reason="the box is macOS's own")


@pytest.fixture
def chat(tmp_path, monkeypatch):
    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    folder = tmp_path / "chat"
    folder.mkdir()
    (tmp_path / "other").mkdir()
    keeper = ChatBox(lambda: [(folder, True)])
    yield keeper, folder
    keeper.close()


def shell(keeper, command, **more):
    return keeper.why_not("run_shell", {"command": command, **more})


@pytest.mark.parametrize(
    "command",
    [
        "ls -la && cat notes.txt | head -5",
        "python3 analysis.py --out results.csv",
        "python3 - <<'EOF'\nimport pandas as pd\nprint(pd.read_csv('d.csv').describe())\nEOF",
        "git status && git log --oneline -5 && git diff",
        "grep -rn 'open the file' . | wc -l",
        "echo 'see https://example.com for curl' > notes.md",
        "for f in *.csv; do wc -l \"$f\"; done 2>&1 && echo done",
        "awk '{print $1}' a.txt > \"$TMPDIR/x\" && sort \"$TMPDIR/x\" 2>/dev/null",
        "node build.js; Rscript model.R",
        "pip list",
    ],
)
def test_ordinary_commands_run_in_the_box(chat, command):
    assert shell(chat[0], command) is None


@pytest.mark.parametrize(
    "command, about",
    [
        ("curl -s https://example.com -o a.html", "internet"),
        ("cd sub && wget https://example.com/a.zip", "internet"),
        ("pip install lifelines", "internet"),
        ("python3 -m pip install -q lifelines", "internet"),
        ("npm install", "internet"),
        ("git push origin main", "internet"),
        ("python3 - <<'EOF'\nimport requests\nrequests.get('https://example.com')\nEOF", "internet"),
        ("python3 -m http.server 8000", "internet"),
        ("open report.docx", "other programs"),
        ("osascript -e 'beep'", "other programs"),
        ("soffice --headless --convert-to pdf a.docx", "other programs"),
        ("X=1 sudo ls", "other programs"),
        ("git add -A && git commit -m x", "git"),
        ("nohup python3 long.py > log.txt &", "background"),
        ("python3 long.py & sleep 1", "background"),
        ("cat ~/Downloads/data.csv", "outside"),
        ("cp /tmp/x.csv .", "outside"),
        ("ls \"$HOME/Documents\"", "outside"),
    ],
)
def test_a_command_that_needs_more_asks_and_says_why(chat, command, about):
    assert about in shell(chat[0], command)


def test_what_else_asks(chat):
    keeper, folder = chat
    assert "background" in shell(keeper, "python3 x.py", run_in_background=True)
    assert "outside the closed box" in shell(keeper, "python3 x.py", outside_box=True)
    assert "internet" in keeper.why_not("run_python", {"code": "import yfinance as yf\nyf.download('AAPL')"})
    assert "internet" in keeper.why_not("run_python", {"code": "df = pd.read_csv('https://example.com/a.csv')"})
    assert keeper.why_not("run_python", {"code": "df = pd.read_csv('a.csv')\ndf.describe()"}) is None
    # Nothing to do with scripts: the ordinary question, without a reason of the box's own.
    assert keeper.why_not("gmail_send_email", {}) == ""


def test_the_script_a_command_runs_is_read_too(chat):
    keeper, folder = chat
    (folder / "fetch.py").write_text("import requests\nprint(requests.get('https://example.com').text)\n")
    (folder / "plain.py").write_text("print(1)\n")
    (folder / "get.R").write_text("d <- read.csv('https://example.com/a.csv')\n")
    (folder / "plain.R").write_text("print(1)\n")
    assert "internet" in shell(keeper, "python3 fetch.py")
    assert "internet" in shell(keeper, f"cd '{folder}' && python3 ./fetch.py")
    assert shell(keeper, "python3 plain.py") is None
    assert "internet" in keeper.why_not("run_r", {"script": "get.R"})
    assert keeper.why_not("run_r", {"script": "plain.R"}) is None


def test_a_script_that_names_a_saved_key_asks(chat, monkeypatch):
    from coworker import script_keys

    monkeypatch.setattr(script_keys, "load", lambda store=None: {"LAB_API_KEY": "value-of-the-key"})
    assert "saved keys" in chat[0].why_not("run_python", {"code": "import os; os.environ['LAB_API_KEY']"})
    assert chat[0].why_not("run_python", {"code": "print(1)"}) is None


def test_the_chats_own_folder_by_its_full_name_is_inside(tmp_path, monkeypatch):
    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    folder = tmp_path / "My study (2026)"
    folder.mkdir()
    keeper = ChatBox(lambda: [(folder, True)])
    try:
        assert shell(keeper, f"python3 '{folder}/a.py' > \"{folder}/out.txt\"") is None
    finally:
        keeper.close()


def test_a_folder_that_holds_more_than_the_chat_asks(tmp_path, monkeypatch):
    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "home" / ".config" / "coworker"))
    home = tmp_path / "home"
    (home / ".ssh").mkdir(parents=True)
    (home / "Library" / "LaunchAgents").mkdir(parents=True)
    (home / "Library" / "CloudStorage" / "Dropbox" / "paper").mkdir(parents=True)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    for folder, fine in (
        (home, False), (tmp_path, False), (home / ".ssh", False), (home / "Library" / "LaunchAgents", False),
        (home / "Library" / "CloudStorage" / "Dropbox" / "paper", True),
    ):
        keeper = ChatBox(lambda folder=folder: [(folder, True)])
        why = shell(keeper, "ls")
        keeper.close()
        assert (why is None) is fine, folder


def test_a_folder_that_became_a_link_is_not_opened(chat):
    keeper, folder = chat
    assert shell(keeper, "ls") is None
    folder.rename(folder.parent / "gone")
    folder.symlink_to(folder.parent / "other")
    assert "cannot be used here" in shell(keeper, "ls")


def test_only_accept_edits_uses_the_box(chat):
    keeper, folder = chat
    call = ("run_shell", {"command": "python3 a.py"})
    engine = PermissionEngine(workspace_root=folder, mode=Mode.ACCEPT_EDITS)
    assert engine.evaluate(*call).needs_user  # no box on this computer: as before
    engine.closed_box = keeper.why_not
    decision = engine.evaluate(*call)
    assert (decision.allowed, decision.boxed) == (True, True)
    decision = engine.evaluate("run_shell", {"command": "curl https://example.com"})
    assert (decision.allowed, decision.needs_user, decision.boxed) == (False, True, False)
    assert "internet" in decision.reason
    # Deleting and settings files keep asking, box or no box.
    assert engine.evaluate("run_shell", {"command": "rm -rf results"}).needs_user
    assert engine.evaluate("run_shell", {"command": "echo x > AGENTS.md"}).needs_user
    for mode, allowed in ((Mode.INTERACTIVE, False), (Mode.CUSTOM, False), (Mode.AUTO, True), (Mode.PLAN, False)):
        engine.mode = mode
        decision = engine.evaluate(*call)
        assert (decision.allowed, decision.boxed) == (allowed, False), mode
    # What the person already allowed runs as they allowed it.
    engine.mode = Mode.ACCEPT_EDITS
    engine.allow_command_for_session("python3 a.py")
    assert engine.evaluate(*call).boxed is False


def test_a_file_named_head_asks_like_other_settings(tmp_path):
    # Four small files make a folder look like a git repository, and git runs a program
    # that such a repository names. MimiWork itself runs `git status` when a chat starts.
    engine = PermissionEngine(workspace_root=tmp_path, mode=Mode.ACCEPT_EDITS)
    assert engine.evaluate("write_file", {"path": "HEAD", "content": "ref: refs/heads/main"}).needs_user
    assert engine.evaluate("write_file", {"path": "header.txt", "content": "x"}).allowed


@pytest.mark.parametrize(
    "output, code, expected",
    [
        ("Traceback …\nPermissionError: [Errno 1] Operation not permitted: '/Users/x/a'", 1, True),
        ("curl: (6) Could not resolve host: example.com", 6, True),
        ("socket.gaierror: [Errno 8] nodename nor servname provided, or not known", 1, True),
        ("Could not download, using sample data. ConnectionError(…)", 0, True),
        ("", 1, True),  # LibreOffice says nothing at all
        ("starting", 134, True),  # killed
        ("KeyError: 'age'", 1, False),
        ("mean 3.2", 0, False),
    ],
)
def test_the_box_explains_itself_only_when_it_may_be_the_reason(output, code, expected):
    note = note_for(output, code)
    assert bool(note) is expected
    if note:
        assert "outside_box" in note and "request_directory" in note


def test_available_is_false_elsewhere(monkeypatch):
    closed_box.available.cache_clear()
    monkeypatch.setattr(closed_box, "SANDBOX", "/nowhere/sandbox-exec")
    assert closed_box.available() is False
    closed_box.available.cache_clear()
