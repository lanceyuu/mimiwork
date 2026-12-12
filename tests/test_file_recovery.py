"""File recovery: every offered Undo has a complete pre-write copy."""

from __future__ import annotations

import os
import shutil

import pytest
from fastapi.testclient import TestClient

from coworker.providers import ToolCall
from coworker.recovery import RecoverySession
from coworker.server import SessionManager, create_app


def _session(tmp_path):
    root = tmp_path / "work"
    root.mkdir()
    recovery = RecoverySession(tmp_path / "state", "session-1", lambda: str(root))
    return root, recovery


def test_a_modified_file_returns_to_its_pre_turn_contents(tmp_path):
    root, recovery = _session(tmp_path)
    report = root / "report.docx"
    report.write_bytes(b"original office package")

    recovery.begin_turn()
    write = recovery.capture("edit_document", {"path": "report.docx"})
    report.write_bytes(b"changed")
    recovery.finish(write)

    point = recovery.list()[0]
    assert point["files"] == [
        {"path": str(report), "name": "report.docx", "action": "modified"}
    ]
    result = recovery.restore(point["id"])

    assert result["ok"] is True
    assert report.read_bytes() == b"original office package"
    assert recovery.list()[0]["restored_at"] is not None


def test_a_file_created_during_the_turn_is_removed_by_undo(tmp_path):
    root, recovery = _session(tmp_path)
    created = root / "brief.txt"

    recovery.begin_turn()
    write = recovery.capture("write_file", {"path": "brief.txt", "content": "finished"})
    created.write_text("finished", encoding="utf-8")
    recovery.finish(write)

    point = recovery.list()[0]
    result = recovery.restore(point["id"])

    assert result["ok"] is True
    assert not created.exists()
    assert result["removed"] == [str(created)]


def test_repeated_writes_in_one_turn_keep_the_first_version(tmp_path):
    root, recovery = _session(tmp_path)
    note = root / "note.md"
    note.write_text("before", encoding="utf-8")

    recovery.begin_turn()
    write = recovery.capture("write_file", {"path": "note.md"})
    note.write_text("middle", encoding="utf-8")
    recovery.finish(write)
    write = recovery.capture("replace_in_file", {"path": "note.md"})
    note.write_text("after", encoding="utf-8")
    recovery.finish(write)

    point = recovery.list()[0]
    assert len(point["files"]) == 1
    assert recovery.restore(point["id"])["ok"] is True
    assert note.read_text(encoding="utf-8") == "before"


def test_patch_targets_are_all_captured_before_the_patch_runs(tmp_path):
    root, recovery = _session(tmp_path)
    (root / "old.txt").write_text("old", encoding="utf-8")

    recovery.begin_turn()
    recovery.capture(
        "apply_patch",
        {
            "patch": "*** Begin Patch\n*** Update File: old.txt\n@@\n-old\n+new\n*** Add File: new.txt\n+new\n*** End Patch"
        },
    )

    files = {row["name"]: row["action"] for row in recovery.list()[0]["files"]}
    assert files == {"old.txt": "modified", "new.txt": "created"}


def test_a_target_outside_the_granted_folder_never_gets_snapshotted(tmp_path):
    _root, recovery = _session(tmp_path)
    recovery.begin_turn()

    with pytest.raises(ValueError, match="escapes"):
        recovery.capture("write_file", {"path": "../outside.txt"})

    assert recovery.list() == []


def test_the_rest_api_lists_and_restores_a_session_recovery_point(tmp_path):
    manager = SessionManager(workspace=tmp_path, data_dir=tmp_path / "state")
    engine = manager.get_engine("session-api")
    assert engine is not None and engine.file_recovery is not None
    note = tmp_path / "note.txt"
    note.write_text("before", encoding="utf-8")
    engine.file_recovery.begin_turn()
    _, status = engine._execute_tool_sync(
        ToolCall(id="first", name="write_file", arguments={"path": "note.txt", "content": "after"})
    )
    assert status == "ok" and note.read_text() == "after"
    client = TestClient(create_app(manager))

    point = client.get("/v1/sessions/session-api/recovery").json()["recovery_points"][0]
    result = client.post(
        f"/v1/sessions/session-api/recovery/{point['id']}/restore"
    ).json()

    assert result["ok"] is True
    assert note.read_text(encoding="utf-8") == "before"


def test_undo_keeps_edits_made_in_word_after_mimi_finished(tmp_path):
    docx = pytest.importorskip("docx")
    manager = SessionManager(workspace=tmp_path, data_dir=tmp_path / "state")
    engine = manager.get_engine("paper", workspace=str(tmp_path))
    report = tmp_path / "report.docx"
    original = docx.Document()
    original.add_paragraph("Before")
    original.save(report)
    engine.file_recovery.begin_turn()
    _, status = engine._execute_tool_sync(
        ToolCall(
            id="report",
            name="write_document",
            arguments={"path": report.name, "blocks": [{"type": "paragraph", "text": "Mimi"}]},
        )
    )
    assert status == "ok"
    edited = docx.Document(report)
    assert edited.paragraphs[0].text == "Mimi"
    edited.add_paragraph("My revision")
    edited.save(report)
    latest = report.read_bytes()

    client = TestClient(create_app(manager))
    url = "/v1/sessions/paper/recovery"
    point = client.get(url).json()["recovery_points"][0]
    result = client.post(f"{url}/{point['id']}/restore").json()
    assert result["ok"] is False
    assert "report.docx" in result["error"] and "changed" in result["error"]
    assert report.read_bytes() == latest
    assert client.get(url).json()["recovery_points"][0]["restored_at"] is None


@pytest.mark.parametrize("before,after,later", [
    (None, b"draft", b"edits"),
    (b"original", b"draft", None),
    (b"original", None, b"replacement"),
])
def test_undo_preserves_later_edits_removals_and_replacements_after_restart(
    tmp_path, before, after, later
):
    root, recovery = _session(tmp_path)
    file = root / "notes.txt"
    if before is not None:
        file.write_bytes(before)
    write = recovery.capture("write_file" if after is not None else "delete_file", {"path": file.name})
    if after is None:
        file.unlink()
    else:
        file.write_bytes(after)
    recovery.finish(write)
    if later is None:
        file.unlink()
    else:
        file.write_bytes(later)

    reopened = RecoverySession(tmp_path / "state", "session-1", lambda: str(root))
    assert not reopened.restore(reopened.list()[0]["id"])["ok"]
    assert (file.read_bytes() if file.exists() else None) == later


def test_undo_can_restore_a_deleted_file_if_nothing_replaced_it(tmp_path):
    root, recovery = _session(tmp_path)
    file = root / "notes.txt"
    file.write_bytes(b"original")
    write = recovery.capture("delete_file", {"path": file.name})
    file.unlink()
    recovery.finish(write)
    assert recovery.restore(recovery.list()[0]["id"])["ok"]
    assert file.read_bytes() == b"original"


def test_a_conflict_in_one_file_preserves_every_file_in_the_turn(tmp_path):
    root, recovery = _session(tmp_path)
    a, b = root / "a.txt", root / "b.txt"
    a.write_bytes(b"first")
    write = recovery.capture("apply_patch", {"patch": "*** Update File: a.txt\n*** Add File: b.txt\n"})
    a.write_bytes(b"second")
    b.write_bytes(b"new")
    recovery.finish(write)
    b.write_bytes(b"mine")

    # Finishing an unrelated tool must not adopt my version as Mimi's output.
    write = recovery.capture("write_file", {"path": "c.txt"})
    (root / "c.txt").write_bytes(b"third")
    recovery.finish(write)
    result = recovery.restore(recovery.list()[0]["id"])
    assert not result["ok"] and "b.txt" in result["error"]
    assert a.read_bytes() == b"second" and b.read_bytes() == b"mine"
    assert (root / "c.txt").read_bytes() == b"third"


def test_an_unfinished_or_older_recovery_point_never_assumes_the_file_is_unchanged(tmp_path):
    root, recovery = _session(tmp_path)
    file = root / "notes.txt"
    recovery.capture("write_file", {"path": file.name})
    file.write_bytes(b"mine")
    result = recovery.restore(recovery.list()[0]["id"])
    assert not result["ok"] and "verify" in result["error"]
    assert file.read_bytes() == b"mine"


def test_saving_during_undo_preserves_the_whole_turn_and_removes_temporary_copies(tmp_path, monkeypatch):
    root, recovery = _session(tmp_path)
    for name in ("first.txt", "second.txt"):
        (root / name).write_bytes(b"before")
        write = recovery.capture("write_file", {"path": name})
        (root / name).write_bytes(b"after")
        recovery.finish(write)

    copy = shutil.copy2

    def save_during_copy(src, dst):
        copy(src, dst)
        (root / "first.txt").write_bytes(b"mine!")

    monkeypatch.setattr(shutil, "copy2", save_during_copy)
    result = recovery.restore(recovery.list()[0]["id"])
    assert not result["ok"] and "first.txt" in result["error"]
    assert {file.name: file.read_bytes() for file in root.iterdir()} == {
        "first.txt": b"mine!", "second.txt": b"after",
    }


def test_a_second_write_in_the_turn_cannot_absorb_edits_from_another_app(tmp_path):
    root, recovery = _session(tmp_path)
    file = root / "notes.txt"
    write = recovery.capture("write_file", {"path": file.name})
    file.write_bytes(b"draft")
    recovery.finish(write)
    file.write_bytes(b"edits")
    with pytest.raises(ValueError, match="changed"):
        recovery.capture("replace_in_file", {"path": file.name})
    assert not recovery.restore(recovery.list()[0]["id"])["ok"]
    assert file.read_bytes() == b"edits"


def test_retrying_a_partial_undo_only_restores_the_remaining_files(tmp_path, monkeypatch):
    root, recovery = _session(tmp_path)
    first, second = root / "first.docx", root / "second.docx"
    for file in (first, second):
        file.write_bytes(b"before")
        write = recovery.capture("write_document", {"path": file.name})
        file.write_bytes(b"after")
        recovery.finish(write)
    point = recovery.list()[0]["id"]
    replace = os.replace

    def locked_file(src, dst):
        if dst == second:
            raise PermissionError("Word has this file open")
        replace(src, dst)

    with monkeypatch.context() as patch:
        patch.setattr(os, "replace", locked_file)
        result = recovery.restore(point)
    assert not result["ok"] and "first.docx" in result["error"] and "second.docx" in result["error"]
    assert first.read_bytes() == b"before" and second.read_bytes() == b"after"

    first.write_bytes(b"my new edit")
    reopened = RecoverySession(tmp_path / "state", "session-1", lambda: str(root))
    assert [row["name"] for row in reopened.list()[0]["files"]] == ["second.docx"]
    result = reopened.restore(point)
    assert result["ok"] and result["restored"] == [str(second)]
    assert first.read_bytes() == b"my new edit" and second.read_bytes() == b"before"
    assert reopened.list()[0]["restored_at"] is not None
