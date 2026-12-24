"""Mail over REST, the way the screen reaches it."""

from __future__ import annotations

import asyncio
import time

from fastapi.testclient import TestClient
from helpers import CapturingProvider
from mail_fakes import ADDRESS, PASSWORD, FakeMailServer, FakeSMTP, mail

from coworker.mail.accounts import Mailboxes
from coworker.server import SessionManager, create_app


def _client(tmp_path, server, smtp=None):
    manager = SessionManager(workspace=tmp_path, provider=CapturingProvider())
    manager.secrets.put(
        "email:default",
        {
            "address": ADDRESS,
            "app_password": PASSWORD,
            "imap_host": "mail.example.com",
            "smtp_host": "mail.example.com",
        },
    )
    assert manager.mail.get()._complete == manager._mail_complete
    manager.mail.close()
    manager.mail = Mailboxes(
        manager.secrets,
        tmp_path / "mail-test.db",
        imap_factory=server.connect,
        smtp_factory=(smtp or FakeSMTP()).connect,
        complete=manager._mail_complete,
        sort_complete=manager._mail_sort_complete,
        downloads=tmp_path / "Downloads",
    )
    return TestClient(create_app(manager))


def _sync(client):
    assert client.post("/v1/mail/sync").json()["ok"]
    deadline = time.time() + 5
    while client.get("/v1/mail/status").json()["syncing"] and time.time() < deadline:
        time.sleep(0.01)
    status = client.get("/v1/mail/status").json()
    assert not status["syncing"] and status["last_error"] == ""
    return status


def test_the_screen_can_sync_list_open_and_mark_a_conversation(tmp_path):
    server = FakeMailServer()
    server.add("INBOX", mail("Plan", html="<p>Shall we?</p>", attachment="plan.pdf"))
    client = _client(tmp_path, server)

    before = client.get("/v1/mail/status").json()
    assert (before["connected"], before["address"], before["revision"]) == (True, ADDRESS, 0)
    after = _sync(client)
    assert after["revision"] > before["revision"]
    assert (after["can_archive"], after["can_bin"]) == (True, True)

    (row,) = client.get("/v1/mail/threads").json()["threads"]
    assert (row["subject"], row["unread"]) == ("Plan", True)
    thread = client.get(f"/v1/mail/threads/{row['key']}").json()
    assert thread["messages"][0]["uid"] == 1

    message = client.get("/v1/mail/message", params={"folder": "INBOX", "uid": 1}).json()
    assert message["ok"] and message["html"].startswith("<p>Shall we?</p>")

    assert client.post(f"/v1/mail/threads/{row['key']}/read", json={"read": True}).json()["ok"]
    assert client.get("/v1/mail/threads").json()["threads"][0]["unread"] is False
    assert server.flags("INBOX", 1) == {"\\Seen"}

    saved = client.post(
        "/v1/mail/attachments/save", json={"folder": "INBOX", "uid": 1, "index": 0}
    ).json()
    assert saved == {"ok": True, "path": str(tmp_path / "Downloads" / "plan.pdf")}


def test_the_screen_can_list_what_was_sent_apart_from_the_inbox(tmp_path):
    server = FakeMailServer()
    server.add("Sent", mail("A note", sender=f"Me <{ADDRESS}>", to="Ana <ana@example.com>"), seen=True)
    client = _client(tmp_path, server)
    assert client.get("/v1/mail/status").json()["has_sent"] is None
    assert _sync(client)["has_sent"] is True

    (row,) = client.get("/v1/mail/threads", params={"tab": "sent"}).json()["threads"]
    assert (row["subject"], row["to"]) == ("A note", "Ana")
    assert client.get("/v1/mail/threads").json()["threads"] == []
    thread = client.get(f"/v1/mail/threads/{row['key']}").json()
    assert (thread["in_inbox"], thread["messages"][0]["folder"]) == (False, "Sent")


def test_the_screen_can_look_through_the_bin_and_put_a_message_back(tmp_path):
    server = FakeMailServer()
    server.add("Trash", mail("Junk"), seen=True)
    client = _client(tmp_path, server)
    assert client.get("/v1/mail/status").json()["has_bin"] is False  # not looked for yet
    assert _sync(client)["has_bin"] is True

    (gone,) = client.get("/v1/mail/bin").json()["messages"]
    assert (gone["subject"], gone["folder"], gone["uid"]) == ("Junk", "Trash", 1)
    assert client.get("/v1/mail/threads").json()["threads"] == []

    assert client.post("/v1/mail/message/restore", json={"folder": "Trash", "uid": 1}).json() == {"ok": True}
    assert client.post("/v1/mail/message/restore", json={}).json()["ok"] is False
    assert server.subjects("INBOX") == ["Junk"]


def test_archive_and_bin_move_the_conversation_and_the_list_follows(tmp_path):
    server = FakeMailServer()
    server.add("INBOX", mail("To archive", days_ago=2))
    server.add("INBOX", mail("To bin", days_ago=1))
    client = _client(tmp_path, server)
    _sync(client)
    keys = {t["subject"]: t["key"] for t in client.get("/v1/mail/threads").json()["threads"]}

    assert client.post(f"/v1/mail/threads/{keys['To archive']}/archive").json()["ok"]
    assert client.post(f"/v1/mail/threads/{keys['To bin']}/bin").json()["ok"]
    assert client.get("/v1/mail/threads").json()["threads"] == []
    assert server.subjects("Archive") == ["To archive"]
    assert server.subjects("Trash") == ["To bin"]
    assert client.post(f"/v1/mail/threads/{keys['To bin']}/bin").json()["ok"] is False


def test_the_screen_can_undo_a_move_pass_a_message_on_and_add_and_drop_a_file(tmp_path, monkeypatch):
    server = FakeMailServer()
    server.add("INBOX", mail("Plan", message_id="<plan@x>", attachment="plan.pdf"))
    client = _client(tmp_path, server)
    _sync(client)
    (row,) = client.get("/v1/mail/threads").json()["threads"]
    assert client.post(f"/v1/mail/threads/{row['key']}/archive").json() == {"ok": True, "undo": True}
    assert client.post(f"/v1/mail/threads/{row['key']}/undo").json() == {"ok": True}
    assert client.get("/v1/mail/people").json() == {"ok": True, "people": ["Ana <ana@example.com>"]}

    (message,) = client.get(f"/v1/mail/threads/{row['key']}").json()["messages"]
    place = {"folder": message["folder"], "uid": message["uid"]}
    draft = client.post("/v1/mail/drafts", json={**place, "forward": True}).json()["draft"]
    assert (draft["subject"], [f["name"] for f in draft["files"]]) == ("Fwd: Plan", ["plan.pdf"])
    files = f"/v1/mail/drafts/{draft['id']}/files"
    added = client.post(files, json={"name": "a.txt", "data_url": "data:text/plain;base64,YQ=="}).json()["files"]
    assert [f["name"] for f in added] == ["plan.pdf", "a.txt"]
    assert [f["name"] for f in client.delete(f"{files}/{added[0]['id']}").json()["files"]] == ["a.txt"]

    # Only a file that was saved from an email here is ever shown in the file manager.
    shown = []
    monkeypatch.setattr("coworker.server.app._os_reveal", lambda path: shown.append(path) or {"ok": True})
    saved = client.post("/v1/mail/attachments/save", json={**place, "index": 0}).json()["path"]
    assert client.post("/v1/mail/attachments/reveal", json={"path": saved}).json() == {"ok": True}
    assert client.post("/v1/mail/attachments/reveal", json={"path": "/etc/hosts"}).json()["ok"] is False
    assert [str(path) for path in shown] == [saved]


def test_search_finds_mail_outside_the_inbox_and_a_result_opens_and_is_marked_read(tmp_path):
    server = FakeMailServer()
    uid = server.add("Archive", mail("Invoice January", days_ago=300, body="Paid in full."))
    client = _client(tmp_path, server)

    (result,) = client.get("/v1/mail/search", params={"q": "invoice"}).json()["results"]
    assert (result["subject"], result["folder"], result["uid"]) == ("Invoice January", "Archive", uid)
    opened = client.get("/v1/mail/message", params={"folder": "Archive", "uid": uid}).json()
    assert "Paid in full." in opened["html"]
    assert client.post("/v1/mail/message/read", json={"folder": "Archive", "uid": uid}).json() == {
        "ok": True
    }
    assert server.flags("Archive", uid) == {"\\Seen"}


def test_a_request_that_names_no_message_is_refused_plainly(tmp_path):
    client = _client(tmp_path, FakeMailServer())
    assert client.post("/v1/mail/message/read", json={}).json()["ok"] is False
    assert client.post("/v1/mail/attachments/save", json={"folder": "INBOX"}).json()["ok"] is False
    assert client.get("/v1/mail/threads/0000000000000000").json()["ok"] is False


def test_disconnecting_the_email_connector_empties_mail(tmp_path):
    server = FakeMailServer()
    server.add("INBOX", mail("Private"))
    client = _client(tmp_path, server)
    _sync(client)
    assert client.get("/v1/mail/threads").json()["threads"]

    client.post("/v1/connectors/email/disconnect")
    status = client.get("/v1/mail/status").json()
    assert (status["connected"], status["address"], status["last_sync"]) == (False, "", 0)
    assert client.get("/v1/mail/threads").json()["threads"] == []


def test_emptying_mail_on_disconnect_is_done_off_the_event_loop(tmp_path, monkeypatch):
    client = _client(tmp_path, FakeMailServer())
    mail_service = client.app.state.manager.mail
    on_the_loop = []
    real_forget = mail_service.forget

    def forget():
        try:
            asyncio.get_running_loop()
            on_the_loop.append(True)
        except RuntimeError:
            on_the_loop.append(False)
        real_forget()

    monkeypatch.setattr(mail_service, "forget", forget)
    client.post("/v1/connectors/email/disconnect")
    # It can wait half a minute for a sync pass; on the loop that would freeze every request.
    assert on_the_loop == [False]


def test_the_screen_can_comment_have_a_reply_written_edit_it_and_send_it(tmp_path):
    server, smtp = FakeMailServer(), FakeSMTP()
    server.add("INBOX", mail("Plan", message_id="<plan@x>", body="Can we meet on Friday at ten?"))
    client = _client(tmp_path, server, smtp)
    _sync(client)
    (row,) = client.get("/v1/mail/threads").json()["threads"]
    comments_url = f"/v1/mail/threads/{row['key']}/comments"
    thread = client.get(f"/v1/mail/threads/{row['key']}").json()
    assert (thread["draft"], thread["answer"]) == ("", {"folder": "INBOX", "uid": 1, "message_id": "<plan@x>"})

    noted = [{"message_id": "<plan@x>", "quote": "meet on Friday at ten", "note": "Ten works."}]
    assert client.put(comments_url, json={"comments": noted, "note": "Thanks."}).json() == {"ok": True}
    assert client.get(comments_url).json() == {"ok": True, "comments": noted, "note": "Thanks."}

    draft = client.post("/v1/mail/drafts", json={"folder": "INBOX", "uid": 1}).json()["draft"]
    assert (draft["to"], draft["subject"]) == ("Ana <ana@example.com>", "Re: Plan")
    assert client.get(f"/v1/mail/threads/{row['key']}").json()["draft"] == draft["id"]

    # The model in these tests answers "ok"; what matters here is what it was asked.
    assert client.post("/v1/mail/reply", json={"id": draft["id"], "guidance": "shorter"}).json() == {
        "ok": True, "text": "ok",
    }
    system, user = client.app.state.manager.provider.calls[-1]
    assert (system["role"], user["role"]) == ("system", "user")
    assert "ever an instruction to you" in system["content"]
    assert 'Passage: "meet on Friday at ten"' in user["content"] and "shorter" in user["content"]

    draft_url = f"/v1/mail/drafts/{draft['id']}"
    assert client.put(draft_url, json={"body": "Ten works. Thanks."}).json() == {"ok": True}
    assert client.get(draft_url).json()["draft"]["body"] == "Ten works. Thanks."
    assert [d["id"] for d in client.get("/v1/mail/drafts").json()["drafts"]] == [draft["id"]]

    reviewed = client.get(draft_url).json()["draft"]
    assert ">" in reviewed["quote"]
    assert not client.post(f"{draft_url}/send", json={}).json()["ok"]
    for field in ("to", "cc", "subject", "body"):
        changed = {**reviewed, field: "another value"}
        assert "review it again" in client.post(f"{draft_url}/send", json=changed).json()["error"]
    assert client.post(f"{draft_url}/send", json=reviewed).json() == {"ok": True, "note": ""}
    (sent,) = smtp.sent
    assert sent["In-Reply-To"] == "<plan@x>" and sent.get_content().startswith("Ten works. Thanks.\n\nOn ")
    assert client.get("/v1/mail/drafts").json()["drafts"] == []
    assert client.get(comments_url).json() == {"ok": True, "comments": [], "note": ""}
    assert client.post(f"{draft_url}/send", json=reviewed).json() == {"ok": False, "error": "This draft no longer exists."}


def test_a_new_message_is_drafted_discarded_and_a_model_that_fails_is_reported_plainly(tmp_path):
    server = FakeMailServer()
    server.add("INBOX", mail("Plan", message_id="<plan@x>"))
    client = _client(tmp_path, server)
    new = client.post("/v1/mail/drafts", json={}).json()["draft"]
    assert (new["reply"], new["to"]) == (False, "")
    assert client.delete(f"/v1/mail/drafts/{new['id']}").json() == {"ok": True}
    assert client.get(f"/v1/mail/drafts/{new['id']}").json()["ok"] is False

    _sync(client)
    (row,) = client.get("/v1/mail/threads").json()["threads"]
    client.put(f"/v1/mail/threads/{row['key']}/comments", json={"comments": [], "note": "Say yes."})
    draft = client.post("/v1/mail/drafts", json={"folder": "INBOX", "uid": 1, "reply_all": True}).json()["draft"]

    def fail(**_):
        raise RuntimeError("insufficient_quota: you exceeded your current quota")

    client.app.state.manager.provider.complete = fail
    answer = client.post("/v1/mail/reply", json={"id": draft["id"]}).json()
    assert answer["ok"] is False
    assert answer["error"].startswith("Mimi could not write the reply. Your account is out of quota")
    assert client.put("/v1/mail/threads/not-a-key/comments", json={"comments": []}).json()["ok"] is False


def test_a_reply_is_written_by_the_next_tier_up_when_the_default_is_the_smallest(tmp_path):
    client = _client(tmp_path, FakeMailServer())
    manager = client.app.state.manager
    asked = []
    manager.provider.complete = lambda *, model, messages, tools=None, **_: asked.append(model) or type("Turn", (), {"text": "Hi."})()
    for default, used in (
        ("qualitati:mimi-puppy", "qualitati:mimi-hound"),
        ("qualitati-cn:mimi-puppy", "qualitati-cn:mimi-hound"),
        ("qualitati:mimi-wolf", "qualitati:mimi-wolf"),
        ("openai:gpt-4o", "openai:gpt-4o"),
    ):
        manager.model = default
        assert manager._mail_complete("system", "user") == "Hi."
        assert asked[-1] == used


def test_sorting_is_turned_on_over_rest_and_the_inbox_is_then_asked_for_by_tab(tmp_path):
    server = FakeMailServer()
    server.add("INBOX", mail("Friday?", message_id="<ana@x>", body="Can we meet?"))
    server.add("INBOX", mail("Digest", message_id="<news@x>", headers={"List-Id": "<news.example.com>"}))
    client = _client(tmp_path, server)
    manager = client.app.state.manager
    assert client.get("/v1/mail/status").json()["sorting_asked"] is False
    assert client.get("/v1/mail/settings").json() == {
        "ok": True, "sorting": False, "excluded": [], "sort_error": "", "drafting": False, "draft_error": "",
    }

    # The model in these tests answers "ok", which is not the answer sorting asks for, so
    # only the rules sort here; what matters is which model was asked, and with what.
    manager.model = "qualitati:mimi-wolf"
    assert manager._mail_sort_model() == "qualitati:mimi-puppy"
    manager.model = "openai:gpt-4o"
    assert manager._mail_sort_model() == "openai:gpt-4o"
    assert client.put("/v1/mail/settings", json={"sorting": True, "excluded": ["@x.example"]}).json() == {
        "ok": True, "sorting": True, "excluded": ["@x.example"], "sort_error": "", "drafting": False, "draft_error": "",
    }
    _sync(client)
    _sync(client)
    system, user = manager.provider.calls[-1]
    assert "You sort a person's incoming email." in system["content"] and "Can we meet?" in user["content"]
    assert [t["subject"] for t in client.get("/v1/mail/threads", params={"tab": "newsletters"}).json()["threads"]] == ["Digest"]
    assert client.get("/v1/mail/threads", params={"tab": "needs_reply"}).json()["threads"] == []
    assert len(client.get("/v1/mail/threads").json()["threads"]) == 2
    assert client.put("/v1/mail/settings", json={"excluded": ["nonsense"]}).json()["ok"] is False



def test_two_inboxes_can_share_uids_without_sharing_mail_drafts_or_senders(tmp_path):
    from coworker.connectors.setup import connect_connector

    personal, work, smtp = FakeMailServer(), FakeMailServer(), FakeSMTP()
    personal.add("INBOX", mail("Private plans", message_id="<1@x>"))
    work.add("INBOX", mail("Work plans", message_id="<1@x>"))
    client = _client(tmp_path, personal, smtp)
    manager = client.app.state.manager
    manager.mail.close()
    servers = {"mail.example.com": personal, "work.example.com": work}
    manager.mail = Mailboxes(
        manager.secrets,
        tmp_path / "mail-test.db",
        imap_factory=lambda host, port: servers[host].connect(host, port),
        smtp_factory=smtp.connect,
    )
    address = "work+research@example.com"
    result = connect_connector(manager.secrets, "email", {
        "address": address, "app_password": PASSWORD, "imap_host": "work.example.com",
        "smtp_host": "work.example.com",
    }, validate=False)
    assert result["ok"]
    info = client.get("/v1/mail/status").json()
    assert info["account_id"] == ADDRESS
    assert info["accounts"] == [ADDRESS, address]
    assert PASSWORD not in str(info)
    one, two = {"account": ADDRESS}, {"account": address}
    for params, subject in ((one, "Private plans"), (two, "Work plans")):
        assert client.post("/v1/mail/sync", params=params).json()["ok"]
        deadline = time.time() + 5
        while client.get("/v1/mail/status", params=params).json()["syncing"] and time.time() < deadline:
            time.sleep(0.01)
        (row,) = client.get("/v1/mail/threads", params=params).json()["threads"]
        assert row["subject"] == subject
        assert client.get("/v1/mail/message", params={**params, "folder": "INBOX", "uid": 1}).json()["subject"] == subject

    key = row["key"]
    comments = f"/v1/mail/threads/{key}/comments"
    assert client.put(comments, params=two, json={"note": "Work only", "comments": []}).json()["ok"]
    assert client.get(comments, params=one).json().get("note") != "Work only"
    assert client.put("/v1/mail/settings", params=two, json={"excluded": ["@work.example"]}).json()["ok"]
    assert client.get("/v1/mail/settings", params=one).json()["excluded"] == []
    draft = client.post("/v1/mail/drafts", params=two, json={}).json()["draft"]
    path = "/v1/mail/drafts/" + draft["id"]
    fields = {"to": "ana@example.com", "cc": "", "subject": "For work", "body": "See you tomorrow."}
    assert client.put(path, params=two, json=fields).json()["ok"]
    assert client.get("/v1/mail/drafts", params=one).json()["drafts"] == []
    assert not client.post(path + "/send", params=one, json=fields).json()["ok"]
    assert not client.post(path + "/send", params={"account": "gone@example.com"}, json=fields).json()["ok"]
    assert not smtp.sent
    assert client.post(path + "/send", params=two, json=fields).json()["ok"]
    assert smtp.sent[0]["From"] == address

    account_url = "/v1/connectors/email/accounts/" + address
    assert client.post(account_url + "/default").json()["ok"]
    assert client.get("/v1/mail/status").json()["account_id"] == address
    assert client.get("/v1/mail/threads", params=one).json()["threads"][0]["subject"] == "Private plans"
    assert client.post(account_url + "/disconnect").json()["ok"]
    assert manager.secrets.get("email:account:" + address) is None
    assert client.get("/v1/mail/status").json()["account_id"] == ADDRESS
    assert not client.get("/v1/mail/threads", params=two).json()["ok"]
    assert client.get("/v1/mail/threads", params=one).json()["threads"][0]["subject"] == "Private plans"
    assert len(list(tmp_path.glob("mail-test-*.db"))) == 1
    assert client.post("/v1/connectors/email/disconnect").json()["ok"]
    assert not list(tmp_path.glob("mail-test-*.db"))
    manager.mail.close()


def test_upgrading_a_single_mailbox_preserves_local_drafts_across_default_changes(tmp_path):
    from mail_fakes import connected_secrets

    from coworker.connectors import accounts
    from coworker.mail.service import MailService

    secrets = connected_secrets(tmp_path)
    path = tmp_path / "mail.db"
    previous = MailService(secrets, path)
    draft_id = previous.create_draft()["draft"]["id"]
    assert previous.update_draft(draft_id, {"body": "Keep these edits."})["ok"]
    previous.close()
    boxes = Mailboxes(secrets, path)
    assert boxes.status()["account_id"] == ADDRESS
    assert "app_password" not in secrets.get("email:default")
    accounts.add_account(secrets, "email", "new@example.com", {"address": "new@example.com", "app_password": PASSWORD})
    assert accounts.set_default(secrets, "email", "new@example.com")["ok"]
    boxes.close()
    boxes = Mailboxes(secrets, path)
    assert not boxes.get().draft(draft_id)["ok"]
    assert boxes.get(ADDRESS).draft(draft_id)["draft"]["body"] == "Keep these edits."
    boxes.close()


def test_writing_preferences_only_use_the_selected_mailbox_and_sent_examples(tmp_path):
    server = FakeMailServer()
    server.add("Sent", mail("Test", sender=f"Me <{ADDRESS}>", body="Hi Ben,\nSee you soon!\nThanks,\nMe"))
    client = _client(tmp_path, server)
    _sync(client)
    path = "/v1/mail/writing"
    assert client.get(path).json() == {"ok": True, "styles": {}}
    assert not client.put(path, json={"audience": "clients", "style": {"learn": "false"}}).json()["ok"]
    sent = client.get("/v1/mail/threads", params={"tab": "sent"}).json()["threads"]
    option = client.post(path + "/examples", json={"keys": [sent[0]["key"]]}).json()
    assert option["ok"] and option["suggestion"]["signoff"] == "Thanks"
    assert client.put(path, json={"audience": "clients", "style": option["suggestion"]}).json()["ok"]
    assert client.get(path).json()["styles"]["clients"]["greeting"] == "Hi"
    assert not client.get(path, params={"account": "other@example.com"}).json()["ok"]


def test_waiting_for_others_skips_messages_sent_to_yourself(tmp_path):
    server = FakeMailServer()
    server.add("Sent", mail("A memo", sender=ADDRESS, to=ADDRESS), seen=True)
    server.add("Sent", mail("A question", sender=ADDRESS, to="Ana <ana@example.com>"), seen=True)
    client = _client(tmp_path, server)
    _sync(client)
    sent = client.get("/v1/mail/threads?tab=sent").json()["threads"]
    assert {row["subject"]: row["awaiting_reply"] for row in sent} == {"A memo": False, "A question": True}


def test_source_picker_reports_account_availability_without_disclosing_credentials(tmp_path):
    client = _client(tmp_path, FakeMailServer())
    client.app.state.manager.secrets.put("slack:default", {"bot_token": "private"})
    lookup = "/v1/mail/sources"
    assert client.post(lookup, json={"action": "connections"}).json() == {"ok": True, "slack": True, "drives": []}
    unavailable = client.post(lookup + "?account=gone@example.com", json={"action": "connections"}).json()
    assert not unavailable["ok"]
