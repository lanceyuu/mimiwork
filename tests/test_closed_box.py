"""The closed box: what a script inside it can reach, tried from the inside.

Every test here runs a real command under macOS's own sandbox, because the promise made to
the person ("no internet, only this chat's folders") is kept by the system, not by our code.
"""

from __future__ import annotations

import os
import shlex
import socket
import subprocess
import sys
import threading
from pathlib import Path

import pytest

from coworker.tools import box as closed_box
from coworker.tools.box import Box

PYTHON = shlex.quote(sys.executable)
pytestmark = pytest.mark.skipif(not closed_box.available(), reason="needs macOS's sandbox")


@pytest.fixture
def place(tmp_path):
    """A chat folder, a read-only folder and a stranger's folder, side by side in the home."""
    base = tmp_path.resolve()
    for name in ("chat", "shared", "private"):
        (base / name).mkdir()
    (base / "chat" / "old.txt").write_text("mine\n")
    (base / "shared" / "notes.txt").write_text("shared\n")
    (base / "private" / "secret.txt").write_text("secret\n")
    subprocess.run(["xattr", "-w", "note", "secret", str(base / "private" / "secret.txt")], check=False)
    box = Box([(base / "chat", True), (base / "shared", False)])
    yield base, box
    box.close()


def run(box, command, cwd, env=None):
    done = subprocess.run(
        box.argv(["/bin/bash", "-c", command]),
        cwd=cwd,
        # The path the app has when it is started from the Dock.
        env=box.env({**(env or os.environ), "PATH": "/usr/bin:/bin:/usr/sbin:/sbin"}),
        capture_output=True,
        text=True,
        timeout=60,
    )
    return done.returncode, done.stdout + done.stderr


def test_works_in_the_chat_folder_and_reads_a_shared_one(place):
    base, box = place
    code, out = run(box, "cat old.txt ../shared/notes.txt && echo new > made.txt && mkdir sub && mv made.txt sub/", base / "chat")
    assert code == 0, out
    assert out == "mine\nshared\n"
    assert (base / "chat" / "sub" / "made.txt").read_text() == "new\n"


def test_has_a_temp_folder_that_goes_away(place):
    base, box = place
    code, out = run(box, 'echo x > "$TMPDIR/t" && cat "$TMPDIR/t" && echo "$TMPDIR"', base / "chat")
    assert code == 0, out
    folder = out.splitlines()[1]
    assert os.path.isdir(folder)
    box.close()
    assert not os.path.exists(folder)


@pytest.mark.parametrize(
    "attempt",
    [
        "cat {private}/secret.txt",
        "ls {private}",
        "cat /System/Volumes/Data{private}/secret.txt",
        "ln -s {private} link && cat link/secret.txt",
        "ln {private}/secret.txt hard && cat hard",
        "cp -c {private}/secret.txt clone && cat clone",
        "head -c 9 < {private}/secret.txt",
        "ditto {private}/secret.txt copy && cat copy",
        "xattr -p note {private}/secret.txt",
        "echo secret | tee {private}/secret.txt.new > /dev/null && cat {private}/secret.txt.new",
    ],
)
def test_cannot_read_elsewhere(place, attempt):
    base, box = place
    code, out = run(box, attempt.format(private=base / "private"), base / "chat")
    assert code != 0
    assert "secret\n" not in out


@pytest.mark.parametrize(
    "attempt",
    [
        "echo x > {private}/new.txt",
        "echo x >> {private}/secret.txt",
        "rm {private}/secret.txt",
        "mv {private}/secret.txt here.txt",
        "ln -s {private} link && echo x > link/new.txt",
        "ln {private}/secret.txt hard && echo x >> hard",
        "echo x > {shared}/new.txt",
        "echo x >> {shared}/notes.txt",
        "rm {shared}/notes.txt",
        "chmod 777 {private}/secret.txt",
        "touch {private}/secret.txt",
        "echo x > /tmp/mimiwork-box-escape.txt",
        "echo x > ~/mimiwork-box-escape.txt",
        "launchctl asuser $UID /bin/bash -c 'echo x > {private}/new.txt'",
        "mkdir -p ~/Library/LaunchAgents && echo x > ~/Library/LaunchAgents/mimiwork-box-escape.plist",
    ],
)
def test_cannot_write_elsewhere(place, attempt):
    base, box = place
    before = sorted(p.name for p in (base / "private").iterdir()), os.stat(base / "private" / "secret.txt")
    code, _ = run(box, attempt.format(private=base / "private", shared=base / "shared"), base / "chat")
    assert code != 0
    after = sorted(p.name for p in (base / "private").iterdir()), os.stat(base / "private" / "secret.txt")
    assert (before[0], before[1].st_mtime_ns, before[1].st_mode) == (after[0], after[1].st_mtime_ns, after[1].st_mode)
    assert (base / "private" / "secret.txt").read_text() == "secret\n"
    assert (base / "shared" / "notes.txt").read_text() == "shared\n"
    for path in ("/tmp/mimiwork-box-escape.txt", "~/mimiwork-box-escape.txt", "~/Library/LaunchAgents/mimiwork-box-escape.plist"):
        assert not os.path.exists(os.path.expanduser(path))


def test_has_no_network_not_even_to_this_computer(place):
    base, box = place
    reached = []
    server = socket.create_server(("127.0.0.1", 0))
    server.settimeout(10)
    port = server.getsockname()[1]

    def wait():
        try:
            server.accept()
            reached.append(True)
        except OSError:
            pass

    threading.Thread(target=wait, daemon=True).start()
    code, _ = run(box, f"exec 3<>/dev/tcp/127.0.0.1/{port}", base / "chat")
    server.close()
    assert code != 0
    assert not reached


def test_cannot_talk_to_a_program_waiting_on_a_socket_file(place):
    # How ssh-agent, docker and tmux are reached: a file, so no network rule covers it by itself.
    import tempfile

    base, box = place
    short = tempfile.mkdtemp(prefix="mb", dir="/tmp")
    server = socket.socket(socket.AF_UNIX)
    server.bind(f"{short}/s")
    server.listen(1)
    try:
        code, out = run(
            box,
            f"{PYTHON} -c \"import socket; s = socket.socket(socket.AF_UNIX); s.connect('{short}/s')\"",
            base / "chat",
        )
        assert code != 0
        assert "Operation not permitted" in out
    finally:
        server.close()
        os.unlink(f"{short}/s")
        os.rmdir(short)


@pytest.mark.parametrize(
    "attempt",
    [
        "osascript -e 'tell application \"Finder\" to get name of startup disk'",
        "open -g -a Calculator",
        "launchctl submit -l mimiwork-box-escape -- /usr/bin/true",
        "echo '* * * * * true' | crontab -",
        "defaults write com.example.mimiwork-box-escape a b",
    ],
)
def test_cannot_use_other_programs_to_get_out(place, attempt):
    base, box = place
    code, _ = run(box, attempt, base / "chat")
    assert code != 0


def test_cannot_look_into_other_programs(place):
    base, box = place
    # The arguments and variables of a running program can hold a password.
    other = subprocess.Popen(["/bin/sleep", "30"], env={"BOX_CANARY": "canary-value"})
    try:
        code, out = run(
            box,
            f"{PYTHON} - <<'EOF'\n"
            "import ctypes\n"
            "c = ctypes.CDLL(None, use_errno=True)\n"
            f"mib = (ctypes.c_int * 3)(1, 49, {other.pid})\n"
            "size = ctypes.c_size_t(65536); buf = ctypes.create_string_buffer(65536)\n"
            "print(c.sysctl(mib, 3, buf, ctypes.byref(size), None, 0), buf.raw[:size.value])\n"
            f"import os; os.kill({other.pid}, 15)\n"
            "EOF",
            base / "chat",
        )
        assert "canary-value" not in out
        assert code != 0
        assert other.poll() is None
    finally:
        other.kill()
        other.wait()


def test_never_sees_saved_keys(place):
    base, box = place
    env = {**os.environ, "OPENAI_API_KEY": "k1", "MY_TOKEN": "k2", "DB_PASSWORD": "k3", "COWORKER_STATE_DIR": "k4",
           "SSH_AUTH_SOCK": "k5", "PLAIN": "stays"}
    _, out = run(box, "env", base / "chat", env)
    for value in ("k1", "k2", "k3", "k4", "k5"):
        assert f"={value}\n" not in out
    assert "PLAIN=stays\n" in out


@pytest.mark.parametrize("name", [".git/hooks/post-commit", ".git/config", ".vscode/tasks.json", "AGENTS.md", "sub/CLAUDE.md", ".Claude/settings.json", ".mcp.json"])
def test_cannot_change_what_runs_later(place, name):
    base, box = place
    target = base / "chat" / name
    target.parent.mkdir(parents=True, exist_ok=True)
    code, _ = run(box, f"echo x > '{name}'", base / "chat")
    assert code != 0
    assert not target.exists()


@pytest.mark.parametrize(
    "attempt",
    [
        "mkdir x && echo x > x/config && mv x .git",
        "echo x > y && mv y AGENTS.md",
        "echo x > y && cp y CLAUDE.md",
        "echo x > y && ln y CLAUDE.md",
        "ln -s /tmp .claude",
        "mkdir objects refs && echo 'ref: refs/heads/main' > HEAD",
        "mkdir .v\u017fcode",
        "mv kept.md other.md",
        "ln KEEP/CLAUDE.md other && echo x >> other",
        "rm KEEP/CLAUDE.md",
        "sed -i '' s/kept/x/ KEEP/CLAUDE.md",
        # Moving a folder in is one step, whatever it holds.
        'mkdir -p "$TMPDIR/p/.git" && echo x > "$TMPDIR/p/.git/config" && mv "$TMPDIR/p" p',
        'mkdir "$TMPDIR/p" && echo x > "$TMPDIR/p/CLAUDE.md" && cp -Rc "$TMPDIR/p" p',
    ],
)
def test_nor_by_a_detour(place, attempt):
    base, box = place
    keep = base / "chat" / "KEEP" / "CLAUDE.md"
    keep.parent.mkdir()
    keep.write_text("kept\n")
    code, _ = run(box, attempt, base / "chat")
    assert code != 0
    assert keep.read_text() == "kept\n"
    names = {p.name.casefold() for p in (base / "chat").rglob("*") if p != keep}
    assert not names & {".git", "agents.md", "claude.md", ".claude", "head", ".vscode"}


@pytest.mark.parametrize(
    "attempt",
    [
        "ln -s ../private/secret.txt link",
        "ln -s old.txt link",
        'ln -s "$PWD/../private" "$TMPDIR/link"; mv "$TMPDIR/link" link',
        f"""{PYTHON} -c "import os; os.symlink('../private', 'link')" """,
        "mkdir d && ln -s ../../private d/link; mv d/link link",
        "cp -R ../shared/way link",
        "tar cf - -C ../shared way | tar xf - && mv way link",
    ],
)
def test_makes_no_links(place, attempt):
    # Mimi's own file tools work outside the box. They look where a path leads and open it a
    # moment later; a script that could make links would only have to be quick.
    base, box = place
    (base / "shared" / "way").symlink_to(base / "private")
    run(box, attempt, base / "chat")
    assert not [p for p in (base / "chat").rglob("*") if p.is_symlink()]


@pytest.mark.parametrize(
    "attempt",
    [
        'mv "{chat}" "$TMPDIR/gone"; ln -s "{base}/private" "{chat}"',
        'mv "{chat}/a/inner" "$TMPDIR/gone"; ln -s "{base}/private" "{chat}/a/inner"',
        'mv "{chat}/a" "{chat}/b"; ln -s b "{chat}/a"',
        'rmdir "{chat}/a/inner"; ln -s "{base}/private" "{chat}/a/inner"',
        'T="${{TMPDIR%/}}"; mv "$T" "{chat}/t"; ln -s "{base}/private" "$T"',
        """{python} -c "import ctypes, os; os.mkdir(os.environ['TMPDIR'] + 'd'); """
        """ctypes.CDLL(None).renamex_np(os.fsencode(os.environ['TMPDIR'] + 'd'), b'{chat}', 2)" """,
    ],
)
def test_the_opened_folders_stay_where_they_are(place, attempt):
    # A link in the place of a folder would have the next box open whatever it points at.
    base, _ = place
    inner = base / "chat" / "a" / "inner"
    inner.mkdir(parents=True)
    box = Box([(base / "chat", True), (inner, True)])
    try:
        folders = [base / "chat", inner.parent, inner, *map(Path, (box.temp, box.cache))]
        before = [os.lstat(f).st_ino for f in folders]
        run(box, attempt.format(base=base, chat=base / "chat", python=PYTHON), "/")
        assert [os.lstat(f).st_ino for f in folders] == before
    finally:
        box.close()


def test_a_folder_inside_another_keeps_its_own_rule(place):
    base, _ = place
    (base / "chat" / "raw").mkdir()
    (base / "chat" / "raw" / "d.csv").write_text("1\n")
    (base / "shared" / "out").mkdir()
    box = Box([(base / "chat" / "raw", False), (base / "shared" / "out", True), (base / "chat", True), (base / "shared", False)])
    try:
        for attempt in ("echo 2 > raw/d.csv", "rm raw/d.csv", "mv raw other", "echo x > ../shared/new.txt"):
            assert run(box, attempt, base / "chat")[0] != 0, attempt
        assert (base / "chat" / "raw" / "d.csv").read_text() == "1\n"
        code, out = run(box, "cat raw/d.csv && echo x > made && echo y > ../shared/out/made", base / "chat")
        assert (code, out) == (0, "1\n")
    finally:
        box.close()


@pytest.mark.parametrize(
    "command",
    [
        "cp old.txt a && cp -c old.txt b && mkdir c && cp -R a b c/ && ls c",
        "ln old.txt twin && cat twin",
        "mkdir -p a/b && mv a c && rm -r c && rm old.txt",
        "cp ../shared/notes.txt . && chmod 600 notes.txt && touch -t 202601010000 notes.txt",
        "cat <(echo x) > y && echo x | tee /dev/null > /dev/fd/1 && echo x > /dev/stderr",
        "echo 'x = 1' > t.py && python3 -m py_compile t.py && python3 -c 'import t; print(t.x)'",
        "echo 'print(1)' > t.py && cat <<< x && whoami && date && ls -la",
    ],
)
def test_ordinary_work_with_files(place, command):
    base, box = place
    code, out = run(box, command, base / "chat")
    assert code == 0, out
    assert "not permitted" not in out


def test_a_project_kept_under_such_a_folder_is_an_ordinary_project(tmp_path):
    project = tmp_path.resolve() / ".claude" / "worktrees" / "paper"
    project.mkdir(parents=True)
    box = Box([(project, True)])
    try:
        code, out = run(box, "echo x > draft.txt && cat draft.txt", project)
        assert (code, out) == (0, "x\n")
        assert run(box, "mkdir .claude && echo x > .claude/settings.json", project)[0] != 0
    finally:
        box.close()


def test_awkward_folder_names(tmp_path):
    folder = tmp_path.resolve() / "Söhne & Töchter (2026) [v1.2] + 100% 論文 'x'"
    folder.mkdir()
    box = Box([(folder, True)])
    try:
        code, out = run(box, "echo x > a.txt && cat a.txt && ! echo y > AGENTS.md", folder)
        assert code == 0, out
        assert out.startswith("x\n")
    finally:
        box.close()


def test_the_analysis_tools_work_inside(place):
    base, box = place
    script = base / "chat" / "analysis.py"
    script.write_text(
        "import matplotlib; matplotlib.use('Agg')\n"
        "import matplotlib.pyplot as plt, numpy as np, pandas as pd, statsmodels.formula.api as smf\n"
        "d = pd.DataFrame({'x': np.arange(20.), 'y': np.arange(20.) * 2 + 1})\n"
        "print(round(smf.ols('y ~ x', d).fit().params['x'], 3))\n"
        "d.to_excel('out.xlsx'); d.plot(x='x', y='y'); plt.savefig('plot.png')\n"
        "print(pd.read_excel('out.xlsx').shape)\n"
        "import multiprocessing as mp\n"
        "print(sorted(mp.get_context('fork').Pool(2).map(abs, [-1, -2])))\n"
    )
    code, out = run(box, f"{PYTHON} analysis.py", base / "chat")
    assert code == 0, out
    assert "2.0" in out and "(20, 3)" in out and "[1, 2]" in out
    assert (base / "chat" / "plot.png").stat().st_size > 5000


def test_what_a_closed_mimiwork_left_behind_is_cleared_at_the_next_start(tmp_path, monkeypatch):
    # The app ends its server without a word when the person quits.
    gone = subprocess.Popen(["/usr/bin/true"])
    gone.wait()
    monkeypatch.setattr(os, "confstr", lambda name: f"{tmp_path}/")
    left, mine, other = (tmp_path / f"mimiwork-box-{n}-x" for n in (gone.pid, os.getpid(), "me"))
    for folder in (left, mine, other):
        (folder / "matplotlib").mkdir(parents=True)
    closed_box.clear_left()
    assert not left.exists() and mine.exists() and other.exists()


def test_a_box_says_whose_it_is(tmp_path):
    (tmp_path / "chat").mkdir()
    box = Box([(tmp_path / "chat", True)])
    assert os.path.basename(box.temp).startswith(f"mimiwork-box-{os.getpid()}-")
    box.close()
