"""Email (IMAP/SMTP) connector tools — fakes only, no network, no real mailbox."""

from __future__ import annotations

from email.message import EmailMessage

from coworker.connectors.email_tools import (
    build_search_criteria,
    compose_message,
    decode_mime_header,
    extract_text_body,
    load_profile,
    make_email_tools,
    resolve_servers,
    send_message,
)
from coworker.roots import RootDir
from coworker.secrets import SecretStore


# -- fakes ----------------------------------------------------------------------
class FakeIMAP:
    """Records commands; serves canned messages keyed by uid."""

    def __init__(self, messages: dict[str, EmailMessage] | None = None):
        self.messages = messages or {}
        self.commands: list[tuple] = []
        self.logged_in = None
        self.selected = None

    def login(self, user, password):
        self.logged_in = (user, password)
        return "OK", [b"Logged in"]

    def select(self, folder, readonly=False):
        self.commands.append(("select", folder, readonly))
        self.selected = folder
        return "OK", [b"42"]

    def list(self):
        return "OK", [
            b'(\\HasNoChildren) "/" "INBOX"',
            b'(\\HasNoChildren) "/" "[Gmail]/Sent Mail"',
            b'(\\Noselect \\HasChildren) "/" "[Gmail]"',
        ]

    def status(self, folder, what):
        return "OK", [folder.encode() + b" (MESSAGES 7)"]

    def uid(self, command, *args):
        self.commands.append(("uid", command) + args)
        if command == "SEARCH":
            uids = b" ".join(uid.encode() for uid in sorted(self.messages, key=int))
            return "OK", [uids]
        if command == "FETCH":
            uid, spec = args[0], args[1]
            uid = uid.decode() if isinstance(uid, bytes) else uid
            msg = self.messages.get(uid)
            if msg is None:
                return "OK", [None]
            raw = msg.as_bytes()
            if "HEADER.FIELDS" in spec:
                wanted = spec.split("(")[2].rstrip(")]")
                fields = []
                for name in wanted.split():
                    value = msg.get(name)
                    if value:
                        fields.append(f"{name}: {value}".encode())
                raw = b"\r\n".join(fields) + b"\r\n\r\n"
            meta = f"1 (UID {uid} FLAGS (\\Seen)".encode()
            if "BODYSTRUCTURE" in spec:
                meta += b' BODYSTRUCTURE ("ATTACHMENT" ("FILENAME" "x"))'
            return "OK", [(meta, raw), b")"]
        raise AssertionError(f"unexpected uid command {command}")

    def append(self, folder, flags, date_time, message):
        self.commands.append(("append", folder, flags))
        self.appended = message
        return "OK", [b"APPEND completed"]

    def logout(self):
        return "BYE", []


class FakeSMTP:
    def __init__(self):
        self.logged_in = None
        self.sent: list[EmailMessage] = []

    def login(self, user, password):
        self.logged_in = (user, password)

    def send_message(self, msg):
        self.sent.append(msg)

    def quit(self):
        pass


def _connected_secrets(tmp_path, **extra) -> SecretStore:
    secrets = SecretStore(tmp_path / "secrets.json")
    secrets.put(
        "email:default",
        {"address": "user@gmail.com", "app_password": "abcd efgh", **extra},
    )
    return secrets


def _tools(secrets, *, imap=None, smtp=None, roots=None):
    by_name = {}
    for tool in make_email_tools(
        secrets,
        roots=roots,
        imap_factory=lambda h, p: imap if imap is not None else FakeIMAP(),
        smtp_factory=lambda h, p: smtp if smtp is not None else FakeSMTP(),
    ):
        by_name[tool.__name__] = tool
    return by_name


def _multipart_message() -> EmailMessage:
    msg = EmailMessage()
    msg["From"] = "Ana <ana@example.com>"
    msg["To"] = "user@gmail.com"
    msg["Subject"] = "Quarterly report"
    msg["Date"] = "Mon, 09 Jun 2026 10:00:00 +0000"
    msg["Message-ID"] = "<orig-123@example.com>"
    msg.set_content("Plain body here.")
    msg.add_alternative("<p>HTML body</p>", subtype="html")
    msg.add_attachment(
        b"%PDF-fake", maintype="application", subtype="pdf", filename="report.pdf"
    )
    return msg


# -- presets ----------------------------------------------------------------------
def test_resolve_servers_gmail_preset():
    servers, err = resolve_servers({"address": "x@gmail.com", "app_password": "p"})
    assert err == ""
    assert servers.imap_host == "imap.gmail.com" and servers.imap_port == 993
    assert servers.smtp_host == "smtp.gmail.com" and servers.smtp_port == 587


def test_resolve_servers_advanced_fields_override_preset():
    servers, _ = resolve_servers(
        {
            "address": "x@gmail.com",
            "imap_host": "mail.corp.io",
            "imap_port": "1993",
            "smtp_host": "smtp.corp.io",
            "smtp_port": "465",
        }
    )
    assert (servers.imap_host, servers.imap_port) == ("mail.corp.io", 1993)
    assert (servers.smtp_host, servers.smtp_port) == ("smtp.corp.io", 465)


def test_resolve_servers_unknown_domain_needs_hosts():
    servers, err = resolve_servers({"address": "x@unknown.example"})
    assert servers is None
    assert "IMAP and SMTP host" in err


# -- search criteria ----------------------------------------------------------------
def test_criteria_default_is_all():
    criteria, err = build_search_criteria()
    assert criteria == b"ALL" and err == ""


def test_criteria_quoting_dates_and_unseen():
    criteria, _ = build_search_criteria(
        from_address='a "b" c@x.io',
        subject="hi",
        since="2026-01-05",
        before="2026-02-01",
        unread_only=True,
    )
    text = criteria.decode()
    assert 'FROM "a \\"b\\" c@x.io"' in text
    assert 'SUBJECT "hi"' in text
    assert "SINCE 05-Jan-2026" in text and "BEFORE 01-Feb-2026" in text
    assert text.endswith("UNSEEN")


def test_criteria_bad_date_is_rejected():
    criteria, err = build_search_criteria(since="last week")
    assert criteria is None and "YYYY-MM-DD" in err


def test_criteria_non_ascii_gets_utf8_charset():
    criteria, _ = build_search_criteria(subject="日本語")
    assert criteria.startswith(b"CHARSET UTF-8 ")
    assert "日本語".encode("utf-8") in criteria


# -- MIME helpers ----------------------------------------------------------------
def test_decode_mime_header_rfc2047():
    assert decode_mime_header("=?utf-8?b?44GT44KT44Gr44Gh44Gv?=") == "こんにちは"
    assert decode_mime_header("plain") == "plain"
    assert decode_mime_header(None) == ""


def test_a_header_that_says_it_is_encoded_and_is_not_is_shown_as_it_came():
    # Real mail carries these. Raising here stopped the message being listed at all.
    assert decode_mime_header("=?utf-8?b?A?=") == "=?utf-8?b?A?="
    assert decode_mime_header("Re: =?utf-8?b?A?= plan") == "Re: =?utf-8?b?A?= plan"


def test_extract_text_body_prefers_plain():
    assert extract_text_body(_multipart_message()).strip() == "Plain body here."


def test_extract_text_body_html_fallback_and_truncation():
    msg = EmailMessage()
    msg.set_content("<p>Hello <b>world</b></p>", subtype="html")
    assert extract_text_body(msg) == "Hello world"
    long = EmailMessage()
    long.set_content("x" * 30_000)
    assert extract_text_body(long).endswith("…[truncated]")
    assert len(extract_text_body(long)) < 30_000


# -- tools -------------------------------------------------------------------------
def test_tools_error_when_not_connected(tmp_path):
    tools = _tools(SecretStore(tmp_path / "secrets.json"))
    for name in ("email_list_folders", "email_search", "email_read"):
        result = tools[name](**({"uid": "1"} if name == "email_read" else {}))
        assert "not connected" in result["error"]


def test_list_folders_skips_noselect(tmp_path):
    imap = FakeIMAP()
    tools = _tools(_connected_secrets(tmp_path), imap=imap)
    result = tools["email_list_folders"]()
    names = [f["name"] for f in result["folders"]]
    assert names == ["INBOX", "[Gmail]/Sent Mail"]
    assert all(f["messages"] == 7 for f in result["folders"])
    assert imap.logged_in == ("user@gmail.com", "abcd efgh")


def test_search_returns_newest_first_envelopes(tmp_path):
    imap = FakeIMAP({"1": _multipart_message(), "2": _multipart_message()})
    tools = _tools(_connected_secrets(tmp_path), imap=imap)
    result = tools["email_search"](subject="report", max_results=5)
    assert result["ok"] and result["total_matches"] == 2
    assert [m["uid"] for m in result["messages"]] == ["2", "1"]
    first = result["messages"][0]
    assert first["subject"] == "Quarterly report"
    assert first["has_attachments"] is True
    # reads are PEEK + readonly select — never marks anything
    assert all(sel[2] is True for sel in imap.commands if sel[0] == "select")


def test_read_returns_body_and_attachment_list(tmp_path):
    imap = FakeIMAP({"7": _multipart_message()})
    tools = _tools(_connected_secrets(tmp_path), imap=imap)
    result = tools["email_read"](uid="7")
    assert result["body"].strip() == "Plain body here."
    assert result["attachments"] == [
        {"filename": "report.pdf", "content_type": "application/pdf", "size": 9}
    ]


def test_download_attachment_saves_into_scratch_only(tmp_path):
    imap = FakeIMAP({"7": _multipart_message()})
    secrets = _connected_secrets(tmp_path)
    scratch = tmp_path / "scratch"
    scratch.mkdir()

    no_roots = _tools(secrets, imap=imap)
    assert (
        "no writable"
        in no_roots["email_download_attachment"](uid="7", filename="report.pdf")[
            "error"
        ]
    )

    imap2 = FakeIMAP({"7": _multipart_message()})
    tools = _tools(secrets, imap=imap2, roots=[RootDir(path=scratch, writable=True)])
    result = tools["email_download_attachment"](uid="7", filename="report.pdf")
    assert result["ok"]
    saved = scratch / "report.pdf"
    assert saved.read_bytes() == b"%PDF-fake"
    assert result["path"] == str(saved)

    missing = tools["email_download_attachment"](uid="7", filename="nope.pdf")
    assert "no attachment named" in missing["error"]


def test_send_sets_identity_and_requires_no_imap(tmp_path):
    smtp = FakeSMTP()
    secrets = _connected_secrets(tmp_path, display_name="Rohit")
    tools = _tools(secrets, smtp=smtp)
    result = tools["email_send"](to="ana@example.com", subject="Hi", body="Hello")
    assert result["ok"]
    sent = smtp.sent[0]
    assert sent["From"] == "Rohit <user@gmail.com>"
    assert sent["To"] == "ana@example.com"
    assert sent["Message-ID"].endswith("@gmail.com>")
    assert smtp.logged_in == ("user@gmail.com", "abcd efgh")


def test_send_reply_threads_and_reuses_subject(tmp_path):
    imap = FakeIMAP({"7": _multipart_message()})
    smtp = FakeSMTP()
    tools = _tools(_connected_secrets(tmp_path), imap=imap, smtp=smtp)
    result = tools["email_send"](
        to="ana@example.com", subject="", body="re!", reply_to_uid="7"
    )
    assert result["ok"] and result["subject"] == "Re: Quarterly report"
    sent = smtp.sent[0]
    assert sent["In-Reply-To"] == "<orig-123@example.com>"
    assert "<orig-123@example.com>" in sent["References"]
    assert sent["Subject"] == "Re: Quarterly report"


class PrivateEmailIMAP(FakeIMAP):
    """A Namecheap-style host: Sent is flagged by RFC 6154 under a plain name."""

    def list(self):
        return "OK", [
            b'(\\HasNoChildren) "/" "INBOX"',
            b'(\\HasNoChildren \\Sent) "/" "Sent"',
            b'(\\HasNoChildren \\Drafts) "/" "Drafts"',
            b'(\\HasNoChildren \\Trash) "/" "Trash"',
        ]


def _private_email_secrets(tmp_path) -> SecretStore:
    secrets = SecretStore(tmp_path / "secrets.json")
    secrets.put(
        "email:default",
        {
            "address": "contact@qualitati.com",
            "app_password": "pw",
            "imap_host": "mail.privateemail.com",
            "smtp_host": "mail.privateemail.com",
            "smtp_port": "465",
        },
    )
    return secrets


def test_a_sent_message_is_filed_in_sent_where_the_host_does_not_do_it(tmp_path):
    imap, smtp = PrivateEmailIMAP(), FakeSMTP()
    tools = _tools(_private_email_secrets(tmp_path), imap=imap, smtp=smtp)
    result = tools["email_send"](
        to="ana@example.com", subject="Hi", body="Hello", bcc="boss@example.com"
    )
    assert result["ok"] and result["sent_copy"] == "filed in Sent"
    assert ("append", '"Sent"', "(\\Seen)") in imap.commands
    assert b"Bcc: boss@example.com" in imap.appended  # the sender's record keeps it


def test_gmail_is_not_given_a_duplicate_sent_copy(tmp_path):
    imap = FakeIMAP()
    tools = _tools(_connected_secrets(tmp_path), imap=imap, smtp=FakeSMTP())
    result = tools["email_send"](to="ana@example.com", subject="Hi", body="Hello")
    assert result["ok"] and "sent_copy" not in result
    assert not any(c[0] == "append" for c in imap.commands)


def test_a_failed_sent_copy_still_reports_the_delivery(tmp_path):
    class BrokenAppend(PrivateEmailIMAP):
        def append(self, *args):
            raise OSError("connection reset")

    tools = _tools(
        _private_email_secrets(tmp_path), imap=BrokenAppend(), smtp=FakeSMTP()
    )
    result = tools["email_send"](to="ana@example.com", subject="Hi", body="Hello")
    assert result["ok"]
    assert result["sent_copy"].startswith("delivered, but filing a copy")


def test_a_draft_is_saved_in_drafts_and_nothing_is_sent(tmp_path):
    imap, smtp = PrivateEmailIMAP(), FakeSMTP()
    tools = _tools(_private_email_secrets(tmp_path), imap=imap, smtp=smtp)
    result = tools["email_save_draft"](
        to="ana@example.com", subject="Hi", body="Hello", bcc="boss@example.com"
    )
    assert result == {"ok": True, "account": "contact@qualitati.com", "folder": "Drafts", "subject": "Hi"}
    assert ("append", '"Drafts"', "(\\Draft \\Seen)") in imap.commands
    assert b"To: ana@example.com" in imap.appended
    assert b"Bcc: boss@example.com" in imap.appended
    assert not smtp.sent and smtp.logged_in is None


def test_a_reply_draft_keeps_the_thread(tmp_path):
    imap = PrivateEmailIMAP({"7": _multipart_message()})
    tools = _tools(_private_email_secrets(tmp_path), imap=imap, smtp=FakeSMTP())
    result = tools["email_save_draft"](
        to="ana@example.com", subject="", body="re!", reply_to_uid="7"
    )
    assert result["ok"] and result["subject"] == "Re: Quarterly report"
    assert b"In-Reply-To: <orig-123@example.com>" in imap.appended


def test_a_mailbox_without_drafts_says_so_instead_of_saving_elsewhere(tmp_path):
    imap = FakeIMAP()  # INBOX and Sent Mail only
    tools = _tools(_connected_secrets(tmp_path), imap=imap, smtp=FakeSMTP())
    result = tools["email_save_draft"](to="a@b.c", subject="s", body="b")
    assert result == {"error": "the mailbox has no Drafts folder"}
    assert not any(c[0] == "append" for c in imap.commands)


def test_send_attachment_must_live_inside_roots(tmp_path):
    smtp = FakeSMTP()
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    (scratch / "ok.txt").write_text("fine")
    outside = tmp_path / "outside.txt"
    outside.write_text("nope")
    tools = _tools(
        _connected_secrets(tmp_path),
        smtp=smtp,
        roots=[RootDir(path=scratch, writable=True)],
    )
    denied = tools["email_send"](
        to="a@b.c", subject="s", body="b", attachments=[str(outside)]
    )
    assert "outside the session" in denied["error"] and not smtp.sent

    ok = tools["email_send"](
        to="a@b.c", subject="s", body="b", attachments=[str(scratch / "ok.txt")]
    )
    assert ok["ok"]
    assert [p.get_filename() for p in smtp.sent[0].iter_attachments()] == ["ok.txt"]


# -- metadata / wiring ----------------------------------------------------------------
def test_approval_gating(tmp_path):
    tools = _tools(_connected_secrets(tmp_path))
    gated = {
        name: fn.__aisuite_tool_metadata__.requires_approval
        for name, fn in tools.items()
    }
    assert gated == {
        "email_list_folders": False,
        "email_search": False,
        "email_read": False,
        "email_download_attachment": True,
        "email_send": True,
        "email_save_draft": True,
    }


def test_connector_registration():
    from coworker.connectors.descriptors import get_descriptor
    from coworker.connectors.tool_defs import TOOLS_BY_CONNECTOR, connector_for_tool

    descriptor = get_descriptor("email")
    assert descriptor is not None and descriptor.auth == "app_password"
    assert {t.name for t in TOOLS_BY_CONNECTOR["email"]} == {
        "email_list_folders",
        "email_search",
        "email_read",
        "email_download_attachment",
        "email_send",
        "email_save_draft",
    }
    assert connector_for_tool("email_send") == "email"


def test_make_integration_tools_includes_email(tmp_path):
    from coworker.connectors.integration_tools import make_integration_tools

    secrets = _connected_secrets(tmp_path)
    tools = make_integration_tools(
        secrets,
        enabled_connectors={"email"},
        enabled_tools={"email_search", "email_send"},
    )
    assert {t.__name__ for t in tools} == {"email_search", "email_send"}


# -- the path Mail shares with the tools ---------------------------------------------
def _no_imap(host, port):
    raise AssertionError("the original must not be looked up")


def test_a_reply_composed_from_its_headers_threads_without_looking_the_original_up(tmp_path):
    profile, servers, err = load_profile(_connected_secrets(tmp_path))
    assert err is None
    msg = compose_message(
        profile,
        servers,
        to="ana@example.com",
        subject="",
        body="re!",
        reply_headers={
            "message_id": "<orig-123@example.com>",
            "references": "<root@example.com>",
            "subject": "Quarterly report",
        },
        imap_factory=_no_imap,
    )
    assert msg["In-Reply-To"] == "<orig-123@example.com>"
    assert msg["References"] == "<root@example.com> <orig-123@example.com>"
    assert msg["Subject"] == "Re: Quarterly report"


def test_a_reply_in_a_long_thread_whose_headers_are_folded_still_threads(tmp_path):
    profile, servers, _ = load_profile(_connected_secrets(tmp_path))
    msg = compose_message(
        profile,
        servers,
        to="ana@example.com",
        subject="",
        body="re!",
        reply_headers={
            "message_id": "<c@example.com>",
            "references": "<a@example.com>\r\n <b@example.com>",
            "subject": "A long\r\n subject",
        },
        imap_factory=_no_imap,
    )
    assert msg["References"] == "<a@example.com> <b@example.com> <c@example.com>"
    assert msg["Subject"] == "Re: A long subject"


def test_a_composed_message_is_sent_and_filed_by_the_shared_path(tmp_path):
    imap, smtp = PrivateEmailIMAP(), FakeSMTP()
    profile, servers, _ = load_profile(_private_email_secrets(tmp_path))
    msg = compose_message(profile, servers, to="ana@example.com", subject="Hi", body="Hello")
    result = send_message(
        profile,
        servers,
        msg,
        imap_factory=lambda h, p: imap,
        smtp_factory=lambda h, p: smtp,
    )
    assert result["ok"] and result["sent_copy"] == "filed in Sent"
    assert smtp.sent == [msg]


def test_a_missing_connection_is_reported_in_the_tools_own_words(tmp_path):
    profile, servers, err = load_profile(SecretStore(tmp_path / "secrets.json"))
    assert profile is None and servers is None
    assert "not connected" in err["error"]


def test_an_attachment_is_found_when_one_character_of_its_name_was_copied_wrongly():
    """A model does not always copy a rare character exactly: in one real task (2026-11)
    36 downloads failed asking for '许祦治简历.pdf' when the message held '许祺治简历.pdf'."""
    from coworker.connectors.email_tools import closest_attachment

    held = ["许祺治简历.pdf", "Xuanyu_Zhao_Resume_English.pdf"]
    assert closest_attachment("许祺治简历.pdf", held) == "许祺治简历.pdf"
    assert closest_attachment("许祦治简历.pdf", held) == "许祺治简历.pdf"
    assert closest_attachment("xuanyu_zhao_resume_english.pdf ", held) == "Xuanyu_Zhao_Resume_English.pdf"
    assert closest_attachment("budget.xlsx", held) is None
    assert closest_attachment("anything.pdf", ["only.pdf"]) is None  # a guess, not a near miss
    # Two names equally close: no guess.
    assert closest_attachment("report-3.pdf", ["report-1.pdf", "report-2.pdf"]) is None


def test_an_attachment_name_folded_over_two_header_lines_is_one_line():
    import email as email_lib

    from coworker.connectors.email_tools import list_attachment_parts

    raw = (
        "From: a@example.com\r\nTo: b@example.com\r\nSubject: CV\r\nMIME-Version: 1.0\r\n"
        'Content-Type: multipart/mixed; boundary="x"\r\n\r\n'
        "--x\r\nContent-Type: text/plain\r\n\r\nhello\r\n"
        "--x\r\nContent-Type: application/pdf\r\n"
        'Content-Disposition: attachment; filename="Sales Intern_Europe_Tang\r\n Mengfei.pdf"\r\n\r\n'
        "%PDF\r\n--x--\r\n"
    )
    names = [name for name, _ in list_attachment_parts(email_lib.message_from_string(raw))]
    assert names == ["Sales Intern_Europe_Tang Mengfei.pdf"]


def test_email_approvals_stay_on_the_named_mailbox_when_the_default_changes(tmp_path):
    from coworker.connectors import accounts
    from coworker.connectors.setup import connect_connector, connector_list

    secrets = _connected_secrets(tmp_path)
    assert connect_connector(secrets, "email", {
        "address": "work@gmail.com", "app_password": "work password",
    }, validate=False)["ok"]
    email = next(row for row in connector_list(secrets) if row["name"] == "email")
    assert [row["account_id"] for row in email["accounts"]] == ["user@gmail.com", "work@gmail.com"]
    imap, smtp = FakeIMAP(), FakeSMTP()
    tools = _tools(secrets, imap=imap, smtp=smtp)
    assert tools["email_list_folders"]()["account"] == "user@gmail.com"
    assert tools["email_search"](account="work@gmail.com")["account"] == "work@gmail.com"
    assert imap.logged_in == ("work@gmail.com", "work password")
    for name in ("email_send", "email_save_draft", "email_download_attachment"):
        assert "account" in tools[name].__coworker_schema__["function"]["parameters"]["required"]
    fields = {"to": "ana@example.com", "subject": "Hi", "body": "Hello"}
    assert "error" in tools["email_send"](**fields)
    assert "error" in tools["email_save_draft"](**fields)
    assert not smtp.sent
    assert accounts.set_default(secrets, "email", "work@gmail.com")["ok"]
    assert tools["email_send"](**fields, account="user@gmail.com")["account"] == "user@gmail.com"
    assert smtp.logged_in == ("user@gmail.com", "abcd efgh")
    assert accounts.disconnect_account(secrets, "email", "user@gmail.com")["ok"]
    assert "error" in tools["email_send"](**fields, account="user@gmail.com")
    assert "error" in tools["email_search"](account="user@gmail.com")
    assert len(smtp.sent) == 1
