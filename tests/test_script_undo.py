"""Undo for what a script changes. A script does not say which files it touches, so the chat's
folders are copied before it runs and compared afterwards."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys

import pytest

from coworker import recovery as recovery_module
from coworker.recovery import RecoverySession
from coworker.roots import RootDir

pytestmark = pytest.mark.skipif(sys.platform != "darwin", reason="needs copies that share space (APFS)")


@pytest.fixture(autouse=True)
def trash(monkeypatch):
    """What went to the Trash: folder name → its files. Never the real one."""
    found = {}

    def fake(folder):
        found[folder.name] = _tree(folder)
        shutil.rmtree(folder)

    monkeypatch.setattr(recovery_module, "send_to_trash", fake)
    return found


@pytest.fixture
def chat(tmp_path):
    root = tmp_path.resolve() / "work"
    (root / "data").mkdir(parents=True)
    (root / "report.md").write_text("report")
    (root / "data" / "a.csv").write_text("a")
    (root / "data" / "b.csv").write_text("b")
    recovery = RecoverySession(tmp_path / "state", "session", lambda: [RootDir(path=root, writable=True)])
    recovery.begin_turn()
    return root, recovery


def _run(chat, command, tool="run_shell"):
    root, recovery = chat
    write = recovery.capture(tool, {"command": command})
    subprocess.run(["/bin/bash", "-c", command], cwd=root, check=True, env={"PATH": "/usr/bin:/bin"})
    recovery.finish(write)


def _tree(root):
    return {str(p.relative_to(root)): p.read_text() for p in sorted(root.rglob("*")) if p.is_file()}


def _names(recovery):
    return sorted(f["name"] for f in recovery.list()[0]["files"]) if recovery.list() else []


@pytest.mark.parametrize("tool", ["run_shell", "run_python", "run_r"])
def test_undo_brings_back_all_that_a_script_changed_deleted_moved_or_made(chat, tool):
    root, recovery = chat
    before = _tree(root)
    _run(chat, "echo more >> report.md; rm data/b.csv; mv data moved; echo new > new.txt", tool)
    assert _tree(root) != before
    assert _names(recovery) == ["a.csv", "a.csv", "b.csv", "new.txt", "report.md"]

    result = recovery.restore(recovery.list()[0]["id"])

    assert result["ok"], result
    assert _tree(root) == before


def test_only_files_with_other_contents_are_listed_and_only_their_copies_are_kept(chat):
    root, recovery = chat
    _run(chat, "touch report.md; chmod 600 data/a.csv; echo x > data/b.csv")
    assert _names(recovery) == ["b.csv"]
    assert len([p for p in recovery.base.rglob("*") if p.is_file() and p.suffix == ".bak"]) == 1
    assert not list(recovery.base.rglob("before-*"))


def test_a_script_that_changes_nothing_leaves_no_trace(chat):
    _, recovery = chat
    _run(chat, "cat report.md")
    assert recovery.list() == [] and recovery._load() == []
    assert not [p for p in recovery.base.rglob("*") if p.is_file()]


def test_what_a_program_can_make_again_and_mimis_own_log_are_left_out(chat):
    root, recovery = chat
    _run(chat, "mkdir -p node_modules .git __pycache__ .venv; for d in node_modules .git __pycache__ .venv; do echo x > $d/f; done; "
               "echo x > .DS_Store; echo x > '~$report.docx'; echo step > analysis_steps.py; echo x > .env")
    assert _names(recovery) == [".env"]


def test_a_script_may_change_what_mimi_wrote_and_mimi_goes_on(chat):
    root, recovery = chat
    write = recovery.capture("write_file", {"path": "report.md"})
    (root / "report.md").write_text("Mimi's")
    recovery.finish(write)
    _run(chat, "echo script >> report.md")
    # Refused before: "changed since Mimi last worked on it".
    recovery.finish(recovery.capture("replace_in_file", {"path": "report.md"}))
    assert recovery.restore(recovery.list()[0]["id"])["ok"]
    assert (root / "report.md").read_text() == "report"


def test_a_file_made_and_removed_in_one_turn_is_not_listed(chat):
    _, recovery = chat
    _run(chat, "echo x > step.tmp; echo y > kept.txt")
    _run(chat, "rm step.tmp")
    assert _names(recovery) == ["kept.txt"]


def test_an_edit_the_person_made_between_two_steps_survives_undo(chat):
    root, recovery = chat
    _run(chat, "echo one > report.md; echo x > gone.txt")
    (root / "report.md").write_text("the person's own words")
    (root / "gone.txt").unlink()
    _run(chat, "echo two > report.md; echo again > gone.txt")
    assert recovery.restore(recovery.list()[0]["id"])["ok"]
    assert (root / "report.md").read_text() == "the person's own words"
    assert not (root / "gone.txt").exists()


def test_an_edit_after_the_script_still_stops_undo(chat):
    root, recovery = chat
    _run(chat, "echo one > report.md; echo x > data/a.csv")
    (root / "report.md").write_text("the person's own words")
    _run(chat, "echo y > data/b.csv")
    result = recovery.restore(recovery.list()[0]["id"])
    assert not result["ok"] and "changed since" in result["error"]
    assert (root / "data" / "a.csv").read_text() == "x\n"


def test_a_document_open_in_office_is_the_persons(chat):
    root, recovery = chat
    for name in ("thesis.docx", "table.xlsx"):
        (root / name).write_text("v1")
    (root / "~$esis.docx").write_text("lock")
    (root / "~$table.xlsx").write_text("lock")
    _run(chat, "echo saved in Word > thesis.docx; echo saved in Excel > table.xlsx; echo x > data/a.csv")
    assert _names(recovery) == ["a.csv"]


def test_links_are_not_followed_and_a_read_only_folder_is_not_copied(chat, tmp_path):
    root, _ = chat
    outside = tmp_path.resolve() / "outside"
    outside.mkdir()
    (outside / "private.txt").write_text("private")
    (root / "link").symlink_to(outside)
    (root / "file-link").symlink_to(outside / "private.txt")
    recovery = RecoverySession(
        tmp_path / "state", "other", lambda: [RootDir(path=root, writable=True), RootDir(path=outside)]
    )
    write = recovery.capture("run_shell", {"command": "x"})
    copies = [p.read_text() for p in recovery.base.rglob("before-*/*")]
    recovery.finish(write)
    assert sorted(copies) == ["a", "b", "report"]


@pytest.mark.parametrize(
    "why", ["more than 3 files", "only online", "another disk", "MimiWork's own files"]
)
def test_the_reason_when_no_copy_can_be_made(chat, tmp_path, monkeypatch, why):
    root, recovery = chat
    assert recovery.why_no_copy() == ""
    if why == "more than 3 files":
        monkeypatch.setattr(recovery_module, "_MAX_FILES", 3)
        assert recovery.why_no_copy() == ""
        (root / "one-more.txt").write_text("x")
    elif why == "only online":
        monkeypatch.setattr(recovery_module, "_ONLINE_ONLY", 0xFFFFFFFF)
        os.chflags(root / "report.md", 0x8000)  # hidden: any flag will do here
    elif why == "another disk":
        monkeypatch.setattr(recovery, "_disk", -1)
    else:
        recovery._roots = lambda: [RootDir(path=tmp_path, writable=True)]
    assert why in recovery.why_no_copy()
    with pytest.raises(ValueError, match=why):
        recovery.capture("run_python", {"code": "1"})
    assert not list(recovery.base.rglob("before-*"))


def test_a_locked_or_unreadable_file_stops_nothing(chat):
    root, recovery = chat
    os.chflags(root / "report.md", 0x2)  # Finder's "Locked"
    (root / "data" / "a.csv").chmod(0)
    try:
        _run(chat, "echo x > data/b.csv; chmod 600 data/a.csv; echo x > data/a.csv")
        # It could not be copied. Listed as new, Undo would delete the person's own file.
        assert _names(recovery) == ["b.csv"]
        assert not list(recovery.base.rglob("before-*"))
    finally:
        os.chflags(root / "report.md", 0)
        (root / "data" / "a.csv").chmod(0o600)


def test_thousands_of_new_files_are_not_listed_but_changes_are(chat, monkeypatch):
    _, recovery = chat
    monkeypatch.setattr(recovery_module, "_MAX_NEW", 5)
    _run(chat, "for i in 1 2 3 4 5 6; do echo $i > new-$i; done; echo x > report.md")
    assert _names(recovery) == ["report.md"]


def test_copies_left_by_a_crash_go_when_the_chat_is_opened_again(chat, tmp_path):
    _, recovery = chat
    recovery.capture("run_shell", {"command": "x"})
    assert list(recovery.base.rglob("before-*"))
    RecoverySession(tmp_path / "state", "session", lambda: [])
    assert not list(recovery.base.rglob("before-*"))


def test_old_copies_make_room_and_undo_says_so(chat, monkeypatch):
    root, recovery = chat
    _run(chat, "echo one > report.md")
    first = recovery.list()[0]["id"]
    os.utime(recovery.base / first, (1, 1))
    recovery.begin_turn()
    monkeypatch.setattr(recovery_module, "_MAX_KEPT", 3)
    _run(chat, "echo two > report.md")
    latest = next(p for p in recovery.list() if p["id"] != first)
    assert "missing" in recovery.restore(first)["error"] or "changed since" in recovery.restore(first)["error"]
    assert not (recovery.base / first).exists()
    assert recovery.restore(latest["id"])["ok"]
    assert (root / "report.md").read_text() == "one\n"


def test_two_scripts_at_once_go_back_to_the_first_version(chat):
    root, recovery = chat
    one = recovery.capture("run_shell", {"command": "1"})
    (root / "report.md").write_text("one")
    two = recovery.capture("run_shell", {"command": "2"})
    (root / "report.md").write_text("two")
    recovery.finish(one)
    recovery.finish(two)
    assert recovery.restore(recovery.list()[0]["id"])["ok"]
    assert (root / "report.md").read_text() == "report"


def test_a_script_that_removes_the_folder_itself(chat):
    root, recovery = chat
    before = _tree(root)
    write = recovery.capture("run_shell", {"command": "x"})
    shutil.rmtree(root / "data")
    recovery.finish(write)
    assert recovery.restore(recovery.list()[0]["id"])["ok"]
    assert _tree(root) == before


@pytest.mark.parametrize(
    "command, stays",
    [
        ("mv ../elsewhere/only-copy.txt .", "only-copy.txt"),
        ("mv ../elsewhere moved-in", "moved-in/only-copy.txt"),
        ("mv node_modules/lib.js .", "lib.js"),
        ("chflags nouchg locked.txt", "locked.txt"),
        ("chmod 700 closed", "closed/inside.txt"),
    ],
)
def test_undo_never_deletes_a_file_that_was_there_before_the_script(chat, tmp_path, command, stays):
    root, recovery = chat
    before = _tree(root)
    for path in ("../elsewhere/only-copy.txt", "node_modules/lib.js", "locked.txt", "closed/inside.txt"):
        (root / path).parent.mkdir(exist_ok=True)
        (root / path).write_text("the only copy")
    os.chflags(root / "locked.txt", 0x2)
    (root / "closed").chmod(0)
    try:
        _run(chat, f"{command}; echo x > report.md; echo x > made.txt")
        assert _names(recovery) == ["made.txt", "report.md"]
        assert recovery.restore(recovery.list()[0]["id"])["ok"]
        (root / "closed").chmod(0o700)
        assert (root / stays).read_text() == "the only copy"
        assert (root / "report.md").read_text() == before["report.md"] and not (root / "made.txt").exists()
    finally:
        (root / "closed").chmod(0o700)
        os.chflags(root / "locked.txt", 0)


def test_a_file_made_before_and_moved_twice_comes_back_once(chat):
    root, recovery = chat
    before = _tree(root)
    _run(chat, "mv data/a.csv first.csv")
    _run(chat, "mv first.csv second.csv; echo x >> second.csv")
    assert recovery.restore(recovery.list()[0]["id"])["ok"]
    assert _tree(root) == before


def test_what_undo_takes_away_goes_to_the_trash_in_one_folder(chat, trash):
    # Saved by the person while the script ran, nothing tells such a file from the script's.
    root, recovery = chat
    write = recovery.capture("write_file", {"path": "data/a.csv"})
    (root / "data" / "a.csv").write_text("Mimi's")
    recovery.finish(write)
    _run(chat, "echo script >> data/a.csv; echo more >> report.md; mkdir out; echo mine > out/notes.txt; rm data/b.csv")
    assert recovery.restore(recovery.list()[0]["id"])["ok"]
    (name, files), = trash.items()
    assert name.startswith("MimiWork Undo ")
    assert files == {"data/a.csv": "Mimi'sscript\n", "out/notes.txt": "mine\n", "report.md": "reportmore\n"}


def test_undo_without_a_trash_keeps_the_files(chat, monkeypatch):
    root, recovery = chat

    def refused(folder):
        raise OSError("no Trash here")

    monkeypatch.setattr(recovery_module, "send_to_trash", refused)
    _run(chat, "echo mine > notes.txt")
    assert recovery.restore(recovery.list()[0]["id"])["ok"]
    assert not (root / "notes.txt").exists()
    assert [p.read_text() for p in recovery.base.rglob("notes.txt")] == ["mine\n"]


def test_the_list_says_which_files_undo_removes(chat):
    _, recovery = chat
    _run(chat, "echo x > report.md; echo x > new.txt; rm data/a.csv")
    assert {f["name"]: f["action"] for f in recovery.list()[0]["files"]} == {
        "report.md": "modified", "new.txt": "created", "a.csv": "modified",
    }
