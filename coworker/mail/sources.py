"""Private, user-selected reference material for a reply. Nothing here sends mail."""

from __future__ import annotations

import io
import re
import zipfile
from datetime import datetime, timezone
from typing import Any

import httpx

from ..connectors import accounts, drive_oauth, slack_directory, slack_oauth
from ..connectors.browser_oauth import SignInError

_DRIVE = "https://www.googleapis.com/drive/v3/files"
_FOLDER = "application/vnd.google-apps.folder"
_NATIVE = {"application/vnd.google-apps." + kind for kind in ("document", "presentation", "spreadsheet")}
_FIELDS = "id,name,mimeType,modifiedTime,version,size"
_MAX = 10 * 1024 * 1024


class SourceError(ValueError):
    """Only locally composed messages may be shown in Mail."""


def _id(value: Any) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,200}", value):
        raise SourceError("Choose a source from the list.")
    return value


def _drive(store, account: str, suffix: str, params: dict, *, binary=False):
    if not isinstance(account, str) or not account.strip():
        raise SourceError("Choose a Drive account.")
    aid, _, profile = accounts.resolve(store, "google_drive", account)
    if aid != account or not profile or not profile.get("access_token") or not profile.get("enabled", True):
        raise SourceError("Reconnect this Google Drive account in Connectors.")
    rejected = ""
    for _ in range(2):
        token = drive_oauth.access_token(store, aid, profile, rejected=rejected)
        with httpx.stream("GET", _DRIVE + suffix, params=params,
                          headers={"Authorization": f"Bearer {token}"}, timeout=15) as result:
            if result.status_code == 401 and not rejected and profile.get("mode") == "browser":
                rejected = token
                continue
            if result.status_code != 200:
                raise SourceError("Drive could not open this item. Check access and try again.")
            data = bytearray()
            for chunk in result.iter_bytes(chunk_size=65536):
                data.extend(chunk)
                if len(data) > _MAX:
                    raise SourceError("Choose a file smaller than 10 MB.")
            if binary:
                return bytes(data)
            import json
            return json.loads(data)
    raise SourceError("Reconnect Google Drive in Connectors.")


def _file(account: str, meta: dict) -> dict:
    name = re.sub(r'[\x00-\x1f\x7f/\\]', "_", meta["name"])[:180].strip()
    if meta["mimeType"] in _NATIVE:
        name += ".pdf"
    return {"account": account, "id": _id(meta["id"]), "version": str(meta["version"]),
            "name": name, "modified": meta["modifiedTime"]}


def validate_file(item: Any) -> dict:
    if (not isinstance(item, dict) or set(item) != {"account", "id", "version", "name", "modified"}
            or any(not isinstance(v, str) or not v.strip() or len(v) > 320 or re.search(r"[\x00-\x1f]", v)
                   for v in item.values())):
        raise SourceError("Choose the Drive attachment again.")
    _id(item["id"])
    return item


def _metadata(store, item):
    validate_file(item)
    meta = _drive(store, item["account"], "/" + item["id"], {"fields": _FIELDS + ",trashed"})
    if meta.get("trashed") or _file(item["account"], meta) != item or meta["mimeType"] == _FOLDER:
        raise SourceError("The Drive file changed. Choose it again and review the new version.")
    if int(meta.get("size", 0)) > _MAX:
        raise SourceError("Choose a file smaller than 10 MB.")
    return meta["mimeType"]


def _download(store, item, *, text: bool):
    mime = _metadata(store, item)
    path = "/" + item["id"]
    if mime in _NATIVE:
        mime = ("text/csv" if mime.endswith("spreadsheet") else "text/plain") if text else "application/pdf"
        path += "/export"
        params = {"mimeType": mime}
    else:
        params = {"alt": "media"}
    data = _drive(store, item["account"], path, params, binary=True)
    # A revision between the review, download and delivery must require a new review.
    _metadata(store, item)
    return data, mime


def attach_reviewed(store, msg, item):
    try:
        data, mime = _download(store, item, text=False)
        if not re.fullmatch(r"[\w.+-]+/[\w.+-]+", mime):
            mime = "application/octet-stream"
        main, sub = mime.split("/")
        msg.add_attachment(data, maintype=main, subtype=sub, filename=item["name"])
    except SourceError:
        raise
    except Exception:
        raise SourceError("Could not attach the reviewed Drive file. Reconnect or choose it again.") from None


def _excerpt(data: bytes, mime: str, name: str) -> str:
    if mime.startswith("text/") or mime in {"application/json", "application/xml"}:
        return data[:32000].decode("utf-8-sig", "replace")[:8000]
    if mime == "application/pdf":
        from pypdf import PdfReader
        doc = PdfReader(io.BytesIO(data))
        return "\n".join(doc.pages[i].extract_text()[:8000] for i in range(min(8, len(doc.pages))))[:8000]
    if name.lower().endswith((".docx", ".pptx")):
        from lxml import etree

        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            parts = [n for n in archive.namelist() if re.fullmatch(r"word/document.xml|ppt/slides/slide\d+.xml", n)]
            parts.sort(key=lambda n: int(re.sub(r"\D", "", n) or 0))
            out = []
            for part in parts[:12]:
                if archive.getinfo(part).file_size > _MAX:
                    break
                root = etree.fromstring(archive.read(part), etree.XMLParser(resolve_entities=False, no_network=True))
                out.append(" ".join(root.itertext())[:8000])
                if sum(map(len, out)) >= 8000:
                    break
            return "\n".join(out)[:8000]
    return ""


def _slack(store, body):
    profile = store.get("slack:default") or {}
    if not profile.get("enabled", True):
        raise SourceError("Enable Slack in Connectors.")
    if profile.get("mode") == "browser":
        # A reconnection during refresh can change both the token and its workspace.
        profile = slack_oauth.user_profile(store, require_history=body["action"] == "history")
        token = profile["access_token"]
    else:
        token = profile.get("bot_token")
    team = str(profile.get("team_id") or "default")
    if not token:
        raise SourceError("Connect Slack first.")
    if body["action"] == "channels":
        result = slack_directory.channels_for_token(team, token, str(body.get("query", ""))[:100], 60)
        if not result.get("ok"):
            raise SourceError("Could not list Slack channels. Check your connection.")
        return {"team": team, "channels": result["channels"]}
    channel = _id(body.get("channel"))
    if body.get("team") != team or not re.fullmatch(r"[CG][A-Z0-9]{2,}", channel):
        raise SourceError("Choose a channel in the connected Slack workspace.")
    result = httpx.get(slack_directory._api_base() + "conversations.history",
                       headers={"Authorization": f"Bearer {token}"}, params={"channel": channel, "limit": 15},
                       timeout=12)
    if result.status_code == 429:
        raise SourceError("Slack is limiting requests. Try again in a minute.")
    history = result.json()
    if history.get("error") == "missing_scope":
        raise SourceError("Reconnect Slack with channel history enabled to read messages.")
    if not history.get("ok"):
        raise SourceError("Slack could not read this channel. Check channel membership.")
    messages = []
    for row in history.get("messages", [])[:15]:
        ts = str(row.get("ts", ""))
        if not re.fullmatch(r"\d{1,11}\.\d{1,7}", ts) or not row.get("text"):
            continue
        messages.append({"text": row["text"][:1500], "ts": ts,
                         "date": datetime.fromtimestamp(float(ts), timezone.utc).isoformat()})
    return {"messages": messages}


def lookup(store, body: dict) -> dict:
    try:
        action = body.get("action")
        if action == "connections":
            drives = []
            if (store.get("google_drive:default") or {}).get("enabled", True):
                drives = [a for a, p in accounts.list_accounts(store, "google_drive")
                          if p.get("enabled", True) and p.get("access_token")]
            slack = store.get("slack:default") or {}
            return {"ok": True, "drives": drives, "slack": bool(slack.get("enabled", True)
                    and (slack.get("access_token") or slack.get("bot_token")))}
        if action in ("channels", "history"):
            return {"ok": True, **_slack(store, body)}
        if action == "files":
            account = body.get("drive")
            folder = _id(body.get("folder") or "root")
            q = str(body.get("query") or "").strip()[:140].replace("\\", "\\\\").replace("'", "\\'")
            condition = f"name contains '{q}'" if q else f"'{folder}' in parents"
            if q and folder != "root":
                condition += f" and '{folder}' in parents"
            result = _drive(store, account, "", {"q": condition + " and trashed=false", "orderBy": "modifiedTime desc",
                                                  "fields": f"files({_FIELDS})", "pageSize": 40})
            return {"ok": True, "files": [{**_file(account, row), "folder": row["mimeType"] == _FOLDER}
                                            for row in result["files"]]}
        if action == "excerpt":
            # Older desktop clients mix all selected excerpts into the writing
            # prompt. Give them no Drive data for that operation.
            if body.get("preview_only") is not True:
                raise SourceError("Update MimiWork to preview a Drive file privately.")
            item = body.get("file")
            data, mime = _download(store, item, text=True)
            return {"ok": True, "excerpt": _excerpt(data, mime, item["name"]).strip()}
        raise SourceError("Choose a source.")
    except (SignInError, SourceError) as exc:
        return {"ok": False, "error": str(exc)}
    except Exception:
        return {"ok": False, "error": "Could not read the selected source. Check the connection and try again."}
