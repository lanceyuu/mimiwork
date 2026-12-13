"""Email (IMAP/SMTP) connector tools — app-password auth, stdlib only.

One connector covers Gmail, iCloud, Fastmail, and custom IMAP servers: the user enters
an address + app password and servers are inferred from the address domain (advanced
fields override). Credentials are read from the SecretStore at execution time and never
enter prompts. All mailbox reads are non-destructive (read-only SELECT / PEEK fetches,
so the user's unread flags never flip) and v1 ships no delete/move/flag tools. Sending,
saving a draft and attachment download require approval. A draft goes into Drafts with
IMAP APPEND and never touches SMTP, so the user can review and send it from their own
mail app. After SMTP accepts a message, a copy is filed in Sent the same way, because
most hosts (Namecheap Private Email, iCloud, cPanel) do not do that themselves and an
empty Sent folder read as a failed send. The copy is best-effort: once SMTP has
accepted the message the result is "ok" whatever happens to the copy, so a filing
error can never tempt a retry into double-sending.
"""

from __future__ import annotations

import email as email_lib
import imaplib
import mimetypes
import re
import smtplib
import ssl
import time
from dataclasses import dataclass
from email.errors import HeaderParseError
from email.header import decode_header
from email.message import EmailMessage
from email.utils import formataddr, make_msgid
from pathlib import Path
from typing import Any, Callable, Optional

import aisuite as ai

from ..roots import RootDir
from ..secrets import SecretStore

_TIMEOUT = 30.0
_BODY_CHAR_LIMIT = 20_000
_MAX_SEARCH_RESULTS = 25
_MAX_FOLDERS = 50


# -- presets -------------------------------------------------------------------
@dataclass(frozen=True)
class EmailServers:
    imap_host: str
    imap_port: int = 993
    smtp_host: str = ""
    smtp_port: int = 587  # 587 → STARTTLS, 465 → implicit TLS


_PRESETS: dict[str, EmailServers] = {
    "gmail.com": EmailServers("imap.gmail.com", 993, "smtp.gmail.com", 587),
    "googlemail.com": EmailServers("imap.gmail.com", 993, "smtp.gmail.com", 587),
    "icloud.com": EmailServers("imap.mail.me.com", 993, "smtp.mail.me.com", 587),
    "me.com": EmailServers("imap.mail.me.com", 993, "smtp.mail.me.com", 587),
    "mac.com": EmailServers("imap.mail.me.com", 993, "smtp.mail.me.com", 587),
    "fastmail.com": EmailServers("imap.fastmail.com", 993, "smtp.fastmail.com", 465),
}


def resolve_servers(profile: dict[str, Any]) -> tuple[Optional[EmailServers], str]:
    """Servers for a profile: explicit advanced fields win, then the domain preset."""
    address = str(profile.get("address") or "").strip()
    domain = address.rsplit("@", 1)[-1].lower() if "@" in address else ""
    preset = _PRESETS.get(domain)

    def _port(key: str, fallback: int) -> int:
        raw = str(profile.get(key) or "").strip()
        try:
            return int(raw) if raw else fallback
        except ValueError:
            return fallback

    imap_host = str(profile.get("imap_host") or "").strip() or (
        preset.imap_host if preset else ""
    )
    smtp_host = str(profile.get("smtp_host") or "").strip() or (
        preset.smtp_host if preset else ""
    )
    if not imap_host or not smtp_host:
        return None, (
            f"no server preset for '{domain or address}' — fill in the IMAP and SMTP "
            "host fields in the connector settings"
        )
    return (
        EmailServers(
            imap_host=imap_host,
            imap_port=_port("imap_port", preset.imap_port if preset else 993),
            smtp_host=smtp_host,
            smtp_port=_port("smtp_port", preset.smtp_port if preset else 587),
        ),
        "",
    )


def _is_gmail(servers: EmailServers) -> bool:
    return servers.imap_host.endswith(".gmail.com")


# These file SMTP submissions into Sent on the server; a second copy would duplicate it.
_SERVER_FILES_SENT = (".gmail.com", ".office365.com", ".outlook.com")
_SENT_NAMES = ("Sent", "Sent Items", "Sent Messages", "INBOX.Sent", "Sent Mail")
_DRAFTS_NAMES = ("Drafts", "INBOX.Drafts", "Draft")


def _auth_hint(servers: EmailServers) -> str:
    if _is_gmail(servers):
        return (
            " For Gmail, check that 2-Step Verification is on and that this is an app "
            "password from myaccount.google.com/apppasswords — not your account password."
        )
    return " Check the address and app password in the connector settings."


# -- connections ----------------------------------------------------------------
def _default_imap_factory(host: str, port: int) -> imaplib.IMAP4_SSL:
    return imaplib.IMAP4_SSL(host, port, timeout=_TIMEOUT)


def _default_smtp_factory(host: str, port: int) -> smtplib.SMTP:
    if port == 465:
        return smtplib.SMTP_SSL(
            host, port, timeout=_TIMEOUT, context=ssl.create_default_context()
        )
    smtp = smtplib.SMTP(host, port, timeout=_TIMEOUT)
    smtp.starttls(context=ssl.create_default_context())
    return smtp


def _imap_login(profile, servers, factory) -> imaplib.IMAP4:
    imap = factory(servers.imap_host, servers.imap_port)
    imap.login(profile["address"], profile["app_password"])
    return imap


def _smtp_login(profile, servers, factory) -> smtplib.SMTP:
    smtp = factory(servers.smtp_host, servers.smtp_port)
    smtp.login(profile["address"], profile["app_password"])
    return smtp


# -- MIME helpers ----------------------------------------------------------------
def decode_mime_header(raw: Any) -> str:
    if not raw:
        return ""
    try:
        pieces = decode_header(str(raw))
    except HeaderParseError:
        # A header that says it is encoded and is not. It is shown as it came: one broken
        # subject must not stop a message being listed, read or answered.
        return str(raw)
    parts = []
    for part, charset in pieces:
        if isinstance(part, bytes):
            try:
                parts.append(part.decode(charset or "utf-8", errors="replace"))
            except LookupError:  # bogus charset label in the wild
                parts.append(part.decode("utf-8", errors="replace"))
        else:
            parts.append(part)
    return "".join(parts)


def _strip_html(html: str) -> str:
    text = re.sub(r"<(br|/p|/div|/tr)\s*/?>", "\n", html, flags=re.IGNORECASE)
    text = re.sub(
        r"<(script|style)[^>]*>.*?</\1>", "", text, flags=re.IGNORECASE | re.DOTALL
    )
    text = re.sub(r"<[^>]+>", "", text)
    for entity, char in (
        ("&nbsp;", " "),
        ("&amp;", "&"),
        ("&lt;", "<"),
        ("&gt;", ">"),
        ("&quot;", '"'),
        ("&#39;", "'"),
    ):
        text = text.replace(entity, char)
    return re.sub(r"\n{3,}", "\n\n", text).strip()


def _decode_payload(part: email_lib.message.Message) -> str:
    payload = part.get_payload(decode=True)
    if not payload:
        return ""
    charset = part.get_content_charset() or "utf-8"
    try:
        return payload.decode(charset, errors="replace")
    except LookupError:
        return payload.decode("utf-8", errors="replace")


def extract_text_body(msg: email_lib.message.Message) -> str:
    """Best text rendering of a message: prefer text/plain, fall back to stripped HTML."""
    candidates = msg.walk() if msg.is_multipart() else [msg]
    plain, html = "", ""
    for part in candidates:
        if "attachment" in str(part.get("Content-Disposition", "")):
            continue
        ctype = part.get_content_type()
        if ctype == "text/plain" and not plain:
            plain = _decode_payload(part)
        elif ctype == "text/html" and not html:
            html = _decode_payload(part)
    text = plain or _strip_html(html)
    if len(text) > _BODY_CHAR_LIMIT:
        text = text[:_BODY_CHAR_LIMIT] + "\n…[truncated]"
    return text


def list_attachment_parts(
    msg: email_lib.message.Message,
) -> list[tuple[str, email_lib.message.Message]]:
    out = []
    if not msg.is_multipart():
        return out
    for part in msg.walk():
        disposition = str(part.get("Content-Disposition", ""))
        filename = part.get_filename()
        if "attachment" not in disposition and not (
            filename and "inline" in disposition
        ):
            continue
        if filename:
            # A long name is folded over two header lines; the line break is not part of it.
            out.append((" ".join(decode_mime_header(filename).split()), part))
    return out


def closest_attachment(wanted: str, names: list[str]) -> Optional[str]:
    """The attachment a slightly wrong name means, or None when that would be a guess.

    A model does not always copy a rare character exactly ('许祦治' for '许祺治'), and a
    retry copies it wrongly again. One name must be clearly closest: two near misses
    ('report-1.pdf', 'report-2.pdf') are left for the model to choose between."""
    import difflib
    import unicodedata

    def plain(name: str) -> str:
        return " ".join(unicodedata.normalize("NFC", name).casefold().split())

    target = plain(wanted)
    for name in names:
        if plain(name) == target:
            return name
    scored = sorted(
        ((difflib.SequenceMatcher(None, target, plain(name)).ratio(), name) for name in names),
        reverse=True,
    )
    if scored and scored[0][0] >= 0.8 and (len(scored) == 1 or scored[0][0] - scored[1][0] >= 0.05):
        return scored[0][1]
    return None


# -- IMAP query building -----------------------------------------------------------
def _quote(value: str) -> str:
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'


_DATE_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")
_MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split()


def _imap_date(value: str) -> Optional[str]:
    m = _DATE_RE.match(value.strip())
    if not m:
        return None
    year, month, day = int(m.group(1)), int(m.group(2)), int(m.group(3))
    if not 1 <= month <= 12:
        return None
    return f"{day:02d}-{_MONTHS[month - 1]}-{year}"


def build_search_criteria(
    *,
    from_address: str = "",
    to_address: str = "",
    subject: str = "",
    text: str = "",
    since: str = "",
    before: str = "",
    unread_only: bool = False,
) -> tuple[Optional[bytes], str]:
    """An IMAP SEARCH criteria string (as bytes, UTF-8) or an error message."""
    parts: list[str] = []
    for key, value in (
        ("FROM", from_address),
        ("TO", to_address),
        ("SUBJECT", subject),
        ("TEXT", text),
    ):
        if value and value.strip():
            parts.append(f"{key} {_quote(value.strip())}")
    for key, value in (("SINCE", since), ("BEFORE", before)):
        if value and value.strip():
            date = _imap_date(value)
            if date is None:
                return None, f"invalid {key.lower()} date {value!r}; use YYYY-MM-DD"
            parts.append(f"{key} {date}")
    if unread_only:
        parts.append("UNSEEN")
    criteria = " ".join(parts) if parts else "ALL"
    if criteria.isascii():
        return criteria.encode("ascii"), ""
    # Non-ASCII terms ride as UTF-8 with an explicit CHARSET (Gmail/iCloud accept this).
    return b"CHARSET UTF-8 " + criteria.encode("utf-8"), ""


_LIST_RE = re.compile(rb'\((?P<flags>[^)]*)\)\s+"(?P<delim>[^"]*)"\s+(?P<name>.+)$')


def _parse_list_line(line: bytes) -> Optional[str]:
    m = _LIST_RE.match(line)
    if not m:
        return None
    name = m.group("name").strip()
    if name.startswith(b'"') and name.endswith(b'"'):
        name = name[1:-1].replace(b'\\"', b'"')
    if rb"\Noselect" in m.group("flags"):
        return None
    try:
        return name.decode("utf-8")
    except UnicodeDecodeError:
        return name.decode("latin-1")


def _find_folder(
    imap: imaplib.IMAP4, flag: bytes, conventional: tuple[str, ...]
) -> Optional[str]:
    """The folder carrying an RFC 6154 flag, else the first conventionally named one."""
    status, lines = imap.list()
    if status != "OK":
        return None
    names = []
    for line in lines or []:
        m = _LIST_RE.match(line) if isinstance(line, bytes) else None
        name = _parse_list_line(line) if m else None
        if name is None:
            continue
        if flag in m.group("flags"):
            return name
        names.append(name)
    return next((n for n in conventional if n in names), None)


def _select_readonly(imap: imaplib.IMAP4, folder: str) -> Optional[str]:
    status, _ = imap.select(_quote(folder), readonly=True)
    if status != "OK":
        return f"cannot open folder {folder!r}"
    return None


def _fetch_message(
    imap: imaplib.IMAP4, uid: str
) -> Optional[email_lib.message.Message]:
    status, data = imap.uid("FETCH", uid, "(BODY.PEEK[])")
    if status != "OK" or not data or not isinstance(data[0], tuple):
        return None
    return email_lib.message_from_bytes(data[0][1])


def _safe_filename(name: str) -> str:
    name = Path(name.replace("\\", "/")).name  # strip any path components
    name = re.sub(r'[\x00-\x1f<>:"|?*]', "_", name).strip(". ")
    return name or "attachment"


# -- tool metadata plumbing (same shape as the sibling connector modules) -----------
def _meta(name: str, *, approval: bool, capabilities: list[str]):
    return ai.ToolMetadata(
        name=name,
        category="connector",
        risk_level="medium" if approval else "low",
        capabilities=capabilities,
        requires_approval=approval,
    )


_MAIL_WRITES = {"email_send", "email_save_draft", "email_download_attachment"}


def _schema(
    name: str, description: str, properties: dict[str, Any], required: list[str]
) -> dict[str, Any]:
    return {
        "type": "function",
        "function": {
            "name": name,
            "description": description,
            "parameters": {
                "type": "object",
                "properties": {
                    **properties,
                    "account": {
                        "type": "string",
                        "description": (
                            "Mailbox address for approval. Get the default address from email_list_folders if needed."
                            if name in _MAIL_WRITES else
                            "Mailbox address. Use the same account for every step. Omit for the default mailbox."
                        ),
                    },
                },
                "required": required + (["account"] if name in _MAIL_WRITES else []),
            },
        },
    }


def _attach(
    fn: Callable[..., Any],
    schema: dict[str, Any],
    *,
    approval: bool,
    caps: list[str],
):
    from .tool_defs import approval_for_tool

    name = schema["function"]["name"]
    # §36: the tool registry's read/write kind wins for registered tools — reads never gate.
    approval = approval_for_tool(name, default=approval)
    fn.__name__ = name
    fn.__coworker_schema__ = schema
    fn.__aisuite_tool_metadata__ = _meta(name, approval=approval, capabilities=caps)
    fn.__doc__ = schema["function"]["description"]
    return fn


# -- shared by the agent's tools and the Mail section --------------------------------
_NOT_CONNECTED = "email is not connected; connect it in Connectors (the account row at the bottom left, then Connectors, then Email (IMAP))"


def email_profile(secrets: SecretStore, account: str = "") -> dict[str, Any]:
    """An explicit mailbox must never fall back to another one after a disconnect."""
    key = str(account or "").strip().lower()
    if key:
        profile = secrets.get("email:account:" + key)
        if profile is not None:
            return profile if profile.get("address", "").strip().lower() == key else {}
    default = secrets.get("email:default") or {}
    if default.get("address"):
        # A single-account installation before its first migration.
        return default if not key or default["address"].strip().lower() == key else {}
    if key:
        return {}
    key = default.get("default_account", "")
    return email_profile(secrets, key) if key else {}


def load_profile(
    secrets: SecretStore, account: str = "",
) -> tuple[Optional[dict[str, Any]], Optional[EmailServers], Optional[dict[str, Any]]]:
    """(profile, servers, error) — error is a tool-result dict."""
    profile = email_profile(secrets, account)
    if not profile.get("address") or not profile.get("app_password"):
        return None, None, {"error": _NOT_CONNECTED}
    servers, err = resolve_servers(profile)
    if servers is None:
        return None, None, {"error": err}
    return profile, servers, None


def open_imap(profile, servers, imap_factory):
    """(imap, error) — error is a tool-result dict."""
    try:
        return _imap_login(profile, servers, imap_factory), None
    except Exception as exc:
        return None, {"error": f"IMAP login failed: {exc}.{_auth_hint(servers)}"}


def _logout(imap) -> None:
    try:
        imap.logout()
    except Exception:
        pass


def _one_line(value: Any) -> str:
    """A header value without its folding. A long header arrives split over several
    lines, and a header set with a line break in it is refused."""
    return " ".join(str(value or "").split())


def _reply_headers_from_server(profile, servers, uid: str, folder: str, imap_factory):
    """(headers, error): what a reply needs from the message it answers."""
    imap, err = open_imap(profile, servers, imap_factory)
    if err:
        return None, err
    try:
        sel_err = _select_readonly(imap, folder)
        if sel_err:
            return None, {"error": sel_err}
        status, data = imap.uid(
            "FETCH",
            str(uid),
            "(BODY.PEEK[HEADER.FIELDS (MESSAGE-ID REFERENCES SUBJECT)])",
        )
        if status != "OK" or not data or not isinstance(data[0], tuple):
            return None, {"error": f"reply target {uid} not found in {folder}"}
        orig = email_lib.message_from_bytes(data[0][1])
        return {
            "message_id": _one_line(orig.get("Message-ID")),
            "references": _one_line(orig.get("References")),
            "subject": decode_mime_header(orig.get("Subject", "")),
        }, None
    except Exception as exc:
        return None, {"error": str(exc)}
    finally:
        _logout(imap)


def compose_message(
    profile: dict[str, Any],
    servers: EmailServers,
    *,
    to: str,
    subject: str,
    body: str,
    cc: str = "",
    bcc: str = "",
    reply_to_uid: str = "",
    reply_to_folder: str = "INBOX",
    reply_headers: Optional[dict[str, str]] = None,
    attachments: Optional[list[str]] = None,
    roots: Optional[list[RootDir]] = None,
    imap_factory: Callable[[str, int], imaplib.IMAP4] = _default_imap_factory,
) -> EmailMessage | dict[str, Any]:
    """The finished message, or a tool-result error dict.

    A reply takes its threading from `reply_headers` when given (`message_id`,
    `references`, `subject`), else looks them up by uid and folder. Mail hands the headers
    over, because the message it answers may have been moved since it was read.
    """
    msg = EmailMessage()
    display = str(profile.get("display_name") or "").strip()
    msg["From"] = (
        formataddr((display, profile["address"])) if display else profile["address"]
    )
    msg["To"] = to
    if cc:
        msg["Cc"] = cc
    if bcc:
        msg["Bcc"] = bcc
    msg["Message-ID"] = make_msgid(domain=profile["address"].rsplit("@", 1)[-1])

    final_subject = subject
    if reply_headers is None and reply_to_uid:
        reply_headers, err = _reply_headers_from_server(
            profile, servers, reply_to_uid, reply_to_folder, imap_factory
        )
        if err:
            return err
    if reply_headers:
        orig_id = _one_line(reply_headers.get("message_id"))
        if orig_id:
            msg["In-Reply-To"] = orig_id
            refs = _one_line(reply_headers.get("references"))
            msg["References"] = f"{refs} {orig_id}".strip()
        if not subject:
            orig_subject = _one_line(reply_headers.get("subject"))
            final_subject = (
                orig_subject
                if orig_subject.lower().startswith("re:")
                else f"Re: {orig_subject}"
            )
    msg["Subject"] = final_subject
    msg.set_content(body)

    allowed_roots = [r.path for r in (roots or [])]
    for raw_path in attachments or []:
        path = Path(str(raw_path)).expanduser().resolve()
        if not any(path.is_relative_to(root) for root in allowed_roots):
            return {
                "error": f"attachment {raw_path} is outside the session's directories"
            }
        if not path.is_file():
            return {"error": f"attachment not found: {raw_path}"}
        ctype = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        maintype, subtype = ctype.split("/", 1)
        msg.add_attachment(
            path.read_bytes(),
            maintype=maintype,
            subtype=subtype,
            filename=path.name,
        )
    return msg


def send_message(
    profile: dict[str, Any],
    servers: EmailServers,
    msg: EmailMessage,
    *,
    imap_factory: Callable[[str, int], imaplib.IMAP4] = _default_imap_factory,
    smtp_factory: Callable[[str, int], smtplib.SMTP] = _default_smtp_factory,
) -> dict[str, Any]:
    """Send a composed message and file its Sent copy where the host does not."""
    try:
        smtp = _smtp_login(profile, servers, smtp_factory)
    except Exception as exc:
        return {"error": f"SMTP login failed: {exc}.{_auth_hint(servers)}"}
    try:
        smtp.send_message(msg)
    except Exception as exc:
        return {"error": f"send failed: {exc}"}
    finally:
        try:
            smtp.quit()
        except Exception:
            pass
    result = {"ok": True, "message_id": msg["Message-ID"], "subject": msg["Subject"]}
    if servers.imap_host.endswith(_SERVER_FILES_SENT):
        return result
    imap, err = open_imap(profile, servers, imap_factory)
    if err:
        result["sent_copy"] = "delivered, but no copy was filed in Sent"
        return result
    try:
        folder = _find_folder(imap, rb"\Sent", _SENT_NAMES)
        if folder is None:
            result["sent_copy"] = "delivered, but the mailbox has no Sent folder"
        else:
            status, _ = imap.append(
                _quote(folder),
                r"(\Seen)",
                imaplib.Time2Internaldate(time.time()),
                msg.as_bytes(),
            )
            result["sent_copy"] = (
                f"filed in {folder}"
                if status == "OK"
                else f"delivered, but filing a copy in {folder} failed"
            )
    except Exception as exc:
        result["sent_copy"] = f"delivered, but filing a copy in Sent failed: {exc}"
    finally:
        _logout(imap)
    return result


def save_draft(
    profile: dict[str, Any],
    servers: EmailServers,
    msg: EmailMessage,
    *,
    imap_factory: Callable[[str, int], imaplib.IMAP4] = _default_imap_factory,
) -> dict[str, Any]:
    """File a composed message in the mailbox's Drafts folder. Nothing is sent."""
    imap, err = open_imap(profile, servers, imap_factory)
    if err:
        return err
    try:
        folder = _find_folder(imap, rb"\Drafts", _DRAFTS_NAMES)
        if folder is None:
            return {"error": "the mailbox has no Drafts folder"}
        status, _ = imap.append(
            _quote(folder),
            r"(\Draft \Seen)",
            imaplib.Time2Internaldate(time.time()),
            msg.as_bytes(),
        )
    except Exception as exc:
        return {"error": f"saving the draft failed: {exc}"}
    finally:
        _logout(imap)
    if status != "OK":
        return {"error": f"saving the draft in {folder} failed"}
    return {"ok": True, "folder": folder, "subject": msg["Subject"]}


# -- the tools ----------------------------------------------------------------------
def make_email_tools(
    secrets: SecretStore,
    *,
    roots: Optional[list[RootDir]] = None,
    imap_factory: Callable[[str, int], imaplib.IMAP4] = _default_imap_factory,
    smtp_factory: Callable[[str, int], smtplib.SMTP] = _default_smtp_factory,
) -> list[Callable[..., Any]]:
    def _write_profile(account: str):
        # The approval must name the exact sender. A pending call from an older
        # client may omit it, so never re-resolve a mutable default at execution.
        if not str(account or "").strip() and not (secrets.get("email:default") or {}).get("address"):
            return None, None, {"error": "Choose the mailbox address for this action."}
        return load_profile(secrets, account)

    def _connect_imap(account: str, *, write: bool = False):
        """(imap, profile, servers, error) — error is a tool-result dict."""
        profile, servers, err = _write_profile(account) if write else load_profile(secrets, account)
        if err:
            return None, None, None, err
        imap, err = open_imap(profile, servers, imap_factory)
        if err:
            return None, None, None, err
        return imap, profile, servers, None

    def email_list_folders(account: str = "") -> dict[str, Any]:
        imap, profile, _, err = _connect_imap(account)
        if err:
            return err
        try:
            status, lines = imap.list()
            if status != "OK":
                return {"error": "could not list folders"}
            folders = []
            for line in lines[:_MAX_FOLDERS]:
                name = _parse_list_line(line) if isinstance(line, bytes) else None
                if name is None:
                    continue
                entry: dict[str, Any] = {"name": name}
                try:
                    st, data = imap.status(_quote(name), "(MESSAGES)")
                    if st == "OK" and data and data[0]:
                        m = re.search(rb"MESSAGES\s+(\d+)", data[0])
                        if m:
                            entry["messages"] = int(m.group(1))
                except Exception:
                    pass
                folders.append(entry)
            return {"ok": True, "account": profile["address"], "folders": folders}
        except Exception as exc:
            return {"error": str(exc)}
        finally:
            _logout(imap)

    def email_search(
        folder: str = "INBOX",
        from_address: str = "",
        to_address: str = "",
        subject: str = "",
        text: str = "",
        since: str = "",
        before: str = "",
        unread_only: bool = False,
        max_results: int = 10,
        account: str = "",
    ) -> dict[str, Any]:
        criteria, crit_err = build_search_criteria(
            from_address=from_address,
            to_address=to_address,
            subject=subject,
            text=text,
            since=since,
            before=before,
            unread_only=bool(unread_only),
        )
        if criteria is None:
            return {"error": crit_err}
        imap, profile, _, err = _connect_imap(account)
        if err:
            return err
        try:
            sel_err = _select_readonly(imap, folder)
            if sel_err:
                return {"error": sel_err}
            status, data = imap.uid("SEARCH", criteria)
            if status != "OK":
                return {"error": "search failed"}
            uids = (data[0] or b"").split()
            limit = max(1, min(int(max_results or 10), _MAX_SEARCH_RESULTS))
            newest = list(reversed(uids[-limit:]))  # UIDs ascend → newest last
            messages = []
            for uid in newest:
                status, fetched = imap.uid(
                    "FETCH",
                    uid.decode(),
                    "(BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE)] FLAGS BODYSTRUCTURE)",
                )
                if status != "OK" or not fetched:
                    continue
                header_bytes = b""
                meta_bytes = b""
                for item in fetched:
                    if isinstance(item, tuple):
                        meta_bytes += item[0]
                        header_bytes += item[1]
                    elif isinstance(item, bytes):
                        meta_bytes += item
                headers = email_lib.message_from_bytes(header_bytes)
                messages.append(
                    {
                        "uid": uid.decode(),
                        "date": decode_mime_header(headers.get("Date", "")),
                        "from": decode_mime_header(headers.get("From", "")),
                        "to": decode_mime_header(headers.get("To", "")),
                        "subject": decode_mime_header(headers.get("Subject", "")),
                        "unread": b"\\Seen" not in meta_bytes,
                        "has_attachments": b'"ATTACHMENT"' in meta_bytes.upper(),
                    }
                )
            return {
                "ok": True,
                "account": profile["address"],
                "folder": folder,
                "total_matches": len(uids),
                "messages": messages,
            }
        except Exception as exc:
            return {"error": str(exc)}
        finally:
            _logout(imap)

    def email_read(uid: str, folder: str = "INBOX", account: str = "") -> dict[str, Any]:
        imap, profile, _, err = _connect_imap(account)
        if err:
            return err
        try:
            sel_err = _select_readonly(imap, folder)
            if sel_err:
                return {"error": sel_err}
            msg = _fetch_message(imap, str(uid))
            if msg is None:
                return {"error": f"message {uid} not found in {folder}"}
            attachments = [
                {
                    "filename": name,
                    "content_type": part.get_content_type(),
                    "size": len(part.get_payload(decode=True) or b""),
                }
                for name, part in list_attachment_parts(msg)
            ]
            return {
                "ok": True,
                "account": profile["address"],
                "uid": str(uid),
                "folder": folder,
                "from": decode_mime_header(msg.get("From", "")),
                "to": decode_mime_header(msg.get("To", "")),
                "cc": decode_mime_header(msg.get("Cc", "")),
                "date": decode_mime_header(msg.get("Date", "")),
                "subject": decode_mime_header(msg.get("Subject", "")),
                "body": extract_text_body(msg),
                "attachments": attachments,
            }
        except Exception as exc:
            return {"error": str(exc)}
        finally:
            _logout(imap)

    def email_download_attachment(
        uid: str, filename: str, folder: str = "INBOX", account: str = ""
    ) -> dict[str, Any]:
        scratch = roots[0] if roots else None
        if scratch is None or not scratch.writable:
            return {
                "error": "no writable session directory to save the attachment into"
            }
        imap, profile, _, err = _connect_imap(account, write=True)
        if err:
            return err
        try:
            sel_err = _select_readonly(imap, folder)
            if sel_err:
                return {"error": sel_err}
            msg = _fetch_message(imap, str(uid))
            if msg is None:
                return {"error": f"message {uid} not found in {folder}"}
            parts = list_attachment_parts(msg)
            meant = closest_attachment(filename, [name for name, _ in parts])
            for name, part in parts:
                if name == meant:
                    payload = part.get_payload(decode=True) or b""
                    target = scratch.path / _safe_filename(name)
                    counter = 1
                    while target.exists():
                        target = (
                            scratch.path
                            / f"{target.stem.rstrip('-0123456789') or 'attachment'}-{counter}{target.suffix}"
                        )
                        counter += 1
                    target.write_bytes(payload)
                    return {"ok": True, "account": profile["address"], "path": str(target), "size": len(payload), "name": name}
            available = [n for n, _ in parts]
            return {
                "error": f"no attachment named {filename!r}; message has {available}"
            }
        except Exception as exc:
            return {"error": str(exc)}
        finally:
            _logout(imap)

    def email_send(
        to: str,
        subject: str,
        body: str,
        cc: str = "",
        bcc: str = "",
        reply_to_uid: str = "",
        reply_to_folder: str = "INBOX",
        attachments: Optional[list[str]] = None,
        account: str = "",
    ) -> dict[str, Any]:
        profile, servers, err = _write_profile(account)
        if err:
            return err
        msg = compose_message(
            profile,
            servers,
            to=to,
            subject=subject,
            body=body,
            cc=cc,
            bcc=bcc,
            reply_to_uid=reply_to_uid,
            reply_to_folder=reply_to_folder,
            attachments=attachments,
            roots=roots,
            imap_factory=imap_factory,
        )
        if isinstance(msg, dict):
            return msg
        result = send_message(
            profile, servers, msg, imap_factory=imap_factory, smtp_factory=smtp_factory
        )
        return {"account": profile["address"], **result} if result.get("ok") else result

    def email_save_draft(
        to: str,
        subject: str,
        body: str,
        cc: str = "",
        bcc: str = "",
        reply_to_uid: str = "",
        reply_to_folder: str = "INBOX",
        attachments: Optional[list[str]] = None,
        account: str = "",
    ) -> dict[str, Any]:
        profile, servers, err = _write_profile(account)
        if err:
            return err
        msg = compose_message(
            profile,
            servers,
            to=to,
            subject=subject,
            body=body,
            cc=cc,
            bcc=bcc,
            reply_to_uid=reply_to_uid,
            reply_to_folder=reply_to_folder,
            attachments=attachments,
            roots=roots,
            imap_factory=imap_factory,
        )
        if isinstance(msg, dict):
            return msg
        result = save_draft(profile, servers, msg, imap_factory=imap_factory)
        return {"account": profile["address"], **result} if result.get("ok") else result

    return [
        _attach(
            email_list_folders,
            _schema(
                "email_list_folders",
                "List the connected mailbox's folders and message counts.",
                {},
                [],
            ),
            approval=False,
            caps=["email", "read"],
        ),
        _attach(
            email_search,
            _schema(
                "email_search",
                "Search the connected mailbox. Returns newest-first envelopes (uid, date, "
                "from, to, subject, unread, has_attachments). Never marks messages read.",
                {
                    "folder": {
                        "type": "string",
                        "description": "Mailbox folder, default INBOX.",
                    },
                    "from_address": {"type": "string", "description": "Match sender."},
                    "to_address": {"type": "string", "description": "Match recipient."},
                    "subject": {
                        "type": "string",
                        "description": "Match subject substring.",
                    },
                    "text": {
                        "type": "string",
                        "description": "Match anywhere in the message.",
                    },
                    "since": {
                        "type": "string",
                        "description": "On/after this date, YYYY-MM-DD.",
                    },
                    "before": {
                        "type": "string",
                        "description": "Before this date, YYYY-MM-DD.",
                    },
                    "unread_only": {"type": "boolean"},
                    "max_results": {
                        "type": "integer",
                        "description": "Default 10, max 25.",
                    },
                },
                [],
            ),
            approval=False,
            caps=["email", "read"],
        ),
        _attach(
            email_read,
            _schema(
                "email_read",
                "Read one email by uid: headers, text body, and attachment names/sizes "
                "(use email_download_attachment to save one). Never marks messages read.",
                {
                    "uid": {"type": "string", "description": "UID from email_search."},
                    "folder": {
                        "type": "string",
                        "description": "Folder the uid lives in, default INBOX.",
                    },
                },
                ["uid"],
            ),
            approval=False,
            caps=["email", "read"],
        ),
        _attach(
            email_download_attachment,
            _schema(
                "email_download_attachment",
                "Save one attachment from an email into the session's primary directory "
                "and return the saved path. Requires user approval.",
                {
                    "uid": {"type": "string", "description": "UID from email_search."},
                    "filename": {
                        "type": "string",
                        "description": "Attachment filename as listed by email_read.",
                    },
                    "folder": {
                        "type": "string",
                        "description": "Folder the uid lives in, default INBOX.",
                    },
                },
                ["uid", "filename"],
            ),
            approval=True,
            caps=["email", "read"],
        ),
        _attach(
            email_send,
            _schema(
                "email_send",
                "Send an email from the connected account. Requires user approval. To reply "
                "to a message pass reply_to_uid (threading headers and Re: subject are set "
                "automatically; leave subject empty to reuse the original).",
                {
                    "to": {
                        "type": "string",
                        "description": "Recipient address(es), comma-separated.",
                    },
                    "subject": {"type": "string"},
                    "body": {"type": "string", "description": "Plain-text body."},
                    "cc": {"type": "string"},
                    "bcc": {"type": "string"},
                    "reply_to_uid": {
                        "type": "string",
                        "description": "UID of the message being replied to.",
                    },
                    "reply_to_folder": {
                        "type": "string",
                        "description": "Folder of reply_to_uid, default INBOX.",
                    },
                    "attachments": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "Paths within the session's directories to attach.",
                    },
                },
                ["to", "subject", "body"],
            ),
            approval=True,
            caps=["email", "write"],
        ),
        _attach(
            email_save_draft,
            _schema(
                "email_save_draft",
                "Save an email in the connected mailbox's Drafts folder without sending "
                "it, so the user can review and send it from their own mail app. Same "
                "fields as email_send, including reply_to_uid. Requires user approval.",
                {
                    "to": {
                        "type": "string",
                        "description": "Recipient address(es), comma-separated.",
                    },
                    "subject": {"type": "string"},
                    "body": {"type": "string", "description": "Plain-text body."},
                    "cc": {"type": "string"},
                    "bcc": {"type": "string"},
                    "reply_to_uid": {
                        "type": "string",
                        "description": "UID of the message being replied to.",
                    },
                    "reply_to_folder": {
                        "type": "string",
                        "description": "Folder of reply_to_uid, default INBOX.",
                    },
                    "attachments": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "Paths within the session's directories to attach.",
                    },
                },
                ["to", "subject", "body"],
            ),
            approval=True,
            caps=["email", "write"],
        ),
    ]


def validate_email_account(creds: dict[str, Any]) -> tuple[bool, str, str]:
    """Connect-time check: IMAP login + INBOX open and SMTP login must both pass.

    Returns (ok, identity, error). Used by the connector descriptor so a mailbox with
    IMAP disabled (common on org-managed accounts) fails in the wizard with an
    actionable message instead of at first tool call.
    """
    servers, err = resolve_servers(creds)
    if servers is None:
        return False, "", err
    address = str(creds.get("address") or "")
    inbox_count = ""
    try:
        imap = _default_imap_factory(servers.imap_host, servers.imap_port)
        try:
            imap.login(address, creds.get("app_password", ""))
            status, data = imap.select('"INBOX"', readonly=True)
            if status == "OK" and data and data[0]:
                inbox_count = data[0].decode(errors="replace")
        finally:
            try:
                imap.logout()
            except Exception:
                pass
    except Exception as exc:
        return False, "", f"IMAP check failed: {exc}.{_auth_hint(servers)}"
    try:
        smtp = _default_smtp_factory(servers.smtp_host, servers.smtp_port)
        try:
            smtp.login(address, creds.get("app_password", ""))
        finally:
            try:
                smtp.quit()
            except Exception:
                pass
    except Exception as exc:
        return False, "", f"SMTP check failed: {exc}.{_auth_hint(servers)}"
    identity = address + (f" · INBOX: {inbox_count} messages" if inbox_count else "")
    return True, identity, ""
