"""Only synthetic Gmail responses reach the message decoder."""

import base64
import json

import pytest

from coworker.connectors import integration_tools as tools
from coworker.secrets import SecretStore


def _part(text, mime="text/plain", charset="utf-8"):
    raw = text.encode(charset)
    return {
        "mimeType": mime,
        "headers": [{"name": "Content-Type", "value": f'{mime}; charset="{charset}"'}],
        "body": {"size": len(raw), "data": base64.urlsafe_b64encode(raw).decode().rstrip("=")},
    }


@pytest.fixture
def read(monkeypatch):
    store = SecretStore()
    tool = next(t for t in tools.make_integration_tools(store) if t.__name__ == "gmail_get_message")

    def get(payload):
        response = {
            "id": "m1",
            "threadId": "thread1",
            "labelIds": ["DRAFT"],
            "snippet": "Greeting",
            "payload": payload,
        }

        def request(*args, **kwargs):
            assert kwargs["params"] == {"format": "full"}
            return "test@example.com", "token", {"ok": True, "data": response}

        monkeypatch.setattr(tools, "_gmail_request", request)
        return tool("m1")

    return get


def test_a_draft_is_readable_without_a_decoding_tool_and_keeps_gmail_metadata(read):
    payload = _part("Réunion à 10 h, entrée ouest. 😸")
    payload["headers"].append({"name": "Subject", "value": "Appointment"})
    result = read(payload)
    data = result["data"]
    assert result["account"] == "test@example.com"
    assert data["body_text"] == "Réunion à 10 h, entrée ouest. 😸"
    assert data["id"] == "m1" and data["threadId"] == "thread1"
    assert data["labelIds"] == ["DRAFT"]
    assert data["payload"]["headers"] == payload["headers"]
    assert data["payload"]["body"] == {"size": payload["body"]["size"]}
    assert payload["body"]["data"] not in json.dumps(result)


def test_nested_alternatives_prefer_plain_text_and_skip_inlined_and_remote_attachments(read):
    html = _part("<p>other version</p>", "text/html")
    plain = _part("Café déjà prêt", charset="iso-8859-1")
    attached = _part("private attachment")
    disposition = {**attached, "headers": [{"name": "content-disposition", "value": "AtTaChMeNt"}]}
    remote = {**attached, "body": {**attached["body"], "attachmentId": "skip"}}
    payload = {
        "mimeType": "multipart/mixed",
        "parts": [
            {"mimeType": "multipart/alternative", "parts": [html, plain]},
            {**attached, "filename": "report.txt"},
            disposition,
            remote,
            {"mimeType": "message/rfc822", "parts": [attached]},
            _part("Signed, Test"),
        ],
    }
    data = read(payload)["data"]
    assert data["body_text"] == "Café déjà prêt\n\nSigned, Test"
    assert data["payload"]["parts"][1]["filename"] == "report.txt"
    assert data["payload"]["parts"][3]["body"]["attachmentId"] == "skip"
    assert "private attachment" not in json.dumps(data)
    for part in (attached, plain, html):
        assert part["body"]["data"] not in json.dumps(data)


def test_html_only_messages_are_rendered_as_text_without_remote_assets_or_scripts(read):
    html = _part(
        '<script>secret()</script><p>A &amp; B</p><img src="https://invalid.example/">', "text/html"
    )
    assert read(html)["data"]["body_text"] == "A & B"


def test_invalid_base64_or_charsets_do_not_break_the_rest_of_the_message(read):
    part = _part("Tromsø")
    part["headers"][0]["value"] = "text/plain; charset=not-a-charset"
    payload = {
        "mimeType": "multipart/mixed",
        "parts": [
            None,
            {"body": 4},
            {"body": {"data": "!!bad!!"}},
            {"body": {"data": [1]}},
            part,
        ],
    }
    data = read(payload)["data"]
    assert data["body_text"] == "Tromsø"
    assert "!!bad!!" not in json.dumps(data)


def test_oversized_and_deeply_nested_mime_content_stays_bounded(read):
    data = read(_part("a" * 250_000))["data"]
    assert data["body_text"] == "a" * tools._BODY_CHAR_LIMIT
    assert data["body_truncated"]
    assert len(json.dumps(data)) < 22_000
    payload = _part("out of reach")
    for _ in range(25):
        payload = {"mimeType": "multipart/mixed", "parts": [payload]}
    data = read(payload)["data"]
    assert data["body_truncated"] and not data["body_text"]


def test_filtered_mail_is_never_passed_to_the_text_decoder(read, monkeypatch):
    monkeypatch.setattr(
        tools, "_gmail_filters", lambda _: {"labels": [], "senders": ["hidden@example.com"]}
    )
    monkeypatch.setattr(
        tools, "_gmail_readable_message", lambda _: pytest.fail("hidden message decoded")
    )
    message = _part("private text")
    message["headers"].append({"name": "From", "value": "hidden@example.com"})
    result = read(message)
    assert result["error"] == "HTTP 404"
    assert "data" not in result
