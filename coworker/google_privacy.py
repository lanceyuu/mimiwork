"""Google task data uses the OS-backed vault, separate from account grants."""

from __future__ import annotations

import base64
import re

from . import google_grants

_PREFIX = "mw-google-v1:"
_GOOGLE_CONNECTORS = frozenset({"gmail", "google_drive"})


def is_google_tool(name: str) -> bool:
    # Drive and Gmail have their own tool namespaces. Do not include IMAP.
    return isinstance(name, str) and name.startswith(("gmail_", "drive_"))


def google_history(messages: list[dict]) -> bool:
    """Recognize saved, forked and resumed chats, including pre-encryption ones."""
    for message in messages:
        if not isinstance(message, dict):
            continue
        if message.get("_google_protected"):
            return True
        if message.get("role") == "tool" and is_google_tool(message.get("name")):
            return True
        for key in ("source", "_display"):
            meta = message.get(key)
            if isinstance(meta, dict) and meta.get("connector") in _GOOGLE_CONNECTORS:
                return True
        for call in message.get("tool_calls") or ():
            if isinstance(call, dict):
                fn = call.get("function") or call
                if isinstance(fn, dict) and is_google_tool(fn.get("name")):
                    return True
    return False


def is_sealed(text: str) -> bool:
    return isinstance(text, str) and text.startswith(_PREFIX)


def seal_text(context: str, text: str) -> str:
    """Bind the ciphertext to its purpose and owning session."""
    try:
        protected = google_grants._crypt("history:" + context, text.encode(), encrypt=True)
        return _PREFIX + base64.b64encode(protected).decode("ascii")
    except Exception:
        raise google_grants.VaultUnavailable() from None


def open_text(context: str, text: str) -> str:
    if not is_sealed(text):
        return text
    try:
        protected = base64.b64decode(text[len(_PREFIX):], validate=True)
        return google_grants._crypt("history:" + context, protected, encrypt=False).decode()
    except Exception:
        raise google_grants.VaultUnavailable() from None


def google_task(text: str, tools: list[str]) -> bool:
    """Start explicit Google requests locally too. Tool dispatch is the hard boundary."""
    if not re.search(
        r"\b(read|search|open|check|find|summari[sz]e|send|list|draft|look up|show|scan|fetch|pull|"
        r"lire|lis|cherche|trouve|résume|recherche|les|søk|finn|vis)\b|查找|搜索|阅读|读取|总结|起草|发送",
        text, re.I,
    ):
        return False
    return (
        any(name.startswith("gmail_") for name in tools)
        and bool(re.search(r"(?<![a-z0-9_@])gmail(?![a-z0-9_]|\.com)|谷歌邮箱", text, re.I))
    ) or (
        any(name.startswith("drive_") for name in tools)
        and bool(re.search(r"google\s*drive\b|谷歌云端硬盘|Google 云盘|Google ドライブ", text, re.I))
    )


def allowed_tool(name: str) -> bool:
    from .connectors.tool_defs import connector_for_tool

    return connector_for_tool(name) in _GOOGLE_CONNECTORS
