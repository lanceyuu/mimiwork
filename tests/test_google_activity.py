"""Use generated markers so tests cover what lands on disk as well as the UI."""

import json
import sqlite3
from uuid import uuid4

import pytest

from coworker.audit import AuditStore
from coworker.spill import SpillStore


@pytest.mark.parametrize(
    ("tool", "connector"),
    [
        ("gmail_create_draft", "gmail"),
        ("gmail_get_message", "gmail"),
        ("drive_read_file", "google_drive"),
        ("other_tool", "google_drive"),
    ],
)
def test_activity_records_google_actions_without_their_inputs_or_outputs(tmp_path, tool, connector):
    marker = uuid4().hex
    path = tmp_path / "activity.db"
    store = AuditStore(path)
    sample = {
        "session_id": "mail",
        "tool": tool,
        "stage": "finished",
        "status": "ok",
        "approval": "once",
        "workspace": marker,
        "arguments": {"query": marker, "message_id": marker, "subject": marker, "to": marker},
        "result": {"url": marker},
        "result_preview": marker,
        "reason": marker,
    }
    if tool == "other_tool":
        sample["connector"] = connector
    store.append(sample)
    event, = store.list(connector=connector)
    assert event["tool"] == tool
    assert event["timestamp"] and event["approval"] == "once" and event["status"] == "ok"
    assert marker not in json.dumps(event)
    store.close()
    assert marker.encode() not in path.read_bytes()


def test_activity_keeps_only_structured_counts_and_filter_counts(tmp_path):
    store = AuditStore(tmp_path / "activity.db")
    for tool, field in (("drive_list_folder", "files"), ("gmail_search_messages", "messages")):
        store.append({
            "tool": tool,
            "result": {"data": {field: [{"id": "secret"}, {"id": "secret"}]}},
            "result_preview": "secret",
        })
    reason = "2 result(s) hidden by privacy filters"
    store.append({"tool": "gmail_search_messages", "stage": "filtered", "reason": reason})
    store.append({"tool": "gmail_search_messages", "stage": "filtered", "reason": reason + " secret"})
    bad, good, mail, files = store.list()
    assert good["reason"] == reason and not bad["reason"]
    assert mail["result_preview"] == files["result_preview"] == "2 results"
    assert "secret" not in json.dumps(store.list())
    store.close()


def test_followup_events_stay_private_across_restarts_without_hiding_other_sessions(tmp_path):
    path = tmp_path / "activity.db"
    store = AuditStore(path)
    store.append({"tool": "write_file", "session_id": "fork", "google_protected": True,
                  "arguments": {"path": "secret"}})
    store.close()
    store = AuditStore(path)
    store.append({"tool": "run_python", "session_id": "fork", "result_preview": "secret"})
    store.append({"tool": "run_python", "session_id": "other", "result_preview": "normal"})
    other, followup, first = store.list()
    assert not followup["result_preview"] and first["args"] == {}
    assert other["result_preview"] == "normal"
    store.close()
    assert b"secret" not in path.read_bytes()


def test_upgrading_clears_legacy_previews_from_the_first_google_action_forward(tmp_path):
    path = tmp_path / "activity.db"
    db = sqlite3.connect(path)
    db.execute("""CREATE TABLE audit_events (
        id INTEGER PRIMARY KEY, session_id TEXT, connector TEXT, tool TEXT, args TEXT,
        result_preview TEXT, workspace TEXT, reason TEXT, resource TEXT
    )""")
    db.executemany("INSERT INTO audit_events (session_id, tool, result_preview) VALUES (?, ?, ?)", [
        ("s", "read_file", "before"),
        ("s", "drive_read_file", "secret-drive"),
        ("other", "read_file", "unrelated"),
        ("s", "write_file", "secret-output"),
        ("", "gmail_get_message", "secret-inbox"),
        ("", "read_file", "separate"),
    ])
    db.commit()
    db.close()
    store = AuditStore(path)
    assert [row["result_preview"] for row in store.list()] == [
        "separate", "", "", "unrelated", "", "before"
    ]
    store.close()
    assert b"secret-" not in path.read_bytes()


@pytest.mark.parametrize(
    ("label", "protected"),
    [("drive_read_file", False), ("gmail_get_message", False), ("run_python", True)],
)
def test_oversized_google_results_keep_a_bounded_excerpt_without_a_file(tmp_path, label, protected):
    store = SpillStore(tmp_path / "spill", limit=3200)
    sample = "first" + "x" * 8000 + "secret" + "y" * 5000 + "last"
    result = store.maybe_spill(sample, label=label, google_protected=protected)
    assert result.startswith("first") and result.endswith("last")
    assert "narrower query" in result and "secret" not in result
    assert len(result) <= store.limit
    assert store.spilled == 0 and not store.directory.exists()
    assert store.maybe_spill("short", label=label, google_protected=protected) == "short"
