"""Project and transcript pages for the approved QualiTaTi read tools.

The server returns whole lists. Page a stable view locally and reject stale cursors
so corrections or scope changes between reads cannot silently skip a passage.
"""

from __future__ import annotations

import hashlib
import json
import re
from collections import Counter
from typing import Any

_PAGE_SIZE = 50
_PAGE_CHARS = 40_000  # JSON-encoded, including escapes, below the engine's spill threshold
_REPLIES = {"user", "participant", "human", "interviewee"}
_PROMPTS = {"assistant", "interviewer", "moderator", "ai"}
_BAD_CURSOR = {"error": "The page no longer matches this source. Restart with an empty cursor."}


def valid_id(value: Any) -> bool:
    return isinstance(value, str) and bool(re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", value))


def _snapshot(source: str, scope: str, rows: list) -> str:
    data = json.dumps([source, scope, rows], sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(data.encode("utf-8", errors="surrogatepass")).hexdigest()[:20]


def _position(cursor: str, snapshot: str) -> tuple[int, int] | None:
    if not cursor:
        return 0, 0
    if not isinstance(cursor, str):
        return None
    match = re.fullmatch(r"([0-9a-f]{20}):([0-9]{1,10}):([0-9]{1,10})", cursor)
    if not match or match[1] != snapshot:
        return None
    return int(match[2]), int(match[3])


def _source(info: dict) -> str:
    if not info.get("status"):
        return "unverified"
    if info.get("is_synthetic") is True:
        return "synthetic"
    if info.get("is_synthetic") is not False:
        return "unverified"
    if info["status"] != "completed":
        return "incomplete"
    if info.get("has_transcript") is False:
        return "no_transcript"
    if info.get("has_participant_response") is False:
        return "no_participant_response"
    return "research"


def interview_page(project_uuid: str, data: Any, scope: str, cursor: str) -> dict:
    live = scope == "live"
    rows = data if live else (data.get("interviews") if isinstance(data, dict) else None)
    if not isinstance(rows, list):
        return {"error": "The project interview list is unavailable."}

    selected = []
    excluded = Counter()
    seen = set()
    for row in rows:
        uid = (row.get("interview_uuid") or row.get("uuid")) if isinstance(row, dict) else None
        if not valid_id(uid) or uid in seen:
            return {"error": "The interview list contains missing or duplicate references."}
        seen.add(uid)
        source = "live" if live else _source(row)
        if source != scope:
            excluded[source] += 1
            continue
        # A session list never needs raw answers, outside participant IDs, or names.
        selected.append({
            "interview_uuid": uid,
            "interview_order_id": row.get("interview_order_id"),
            "created_at": row.get("created_at"),
            "status": row.get("status"),
            "is_synthetic": row.get("is_synthetic"),
            "has_participant_response": row.get("has_participant_response"),
        })

    selected.sort(key=lambda row: (row["created_at"] or "", row["interview_uuid"]))
    snapshot = _snapshot(project_uuid, scope, selected)
    pos = _position(cursor, snapshot)
    if pos is None or pos[1] or (cursor and pos[0] >= len(selected)):
        return _BAD_CURSOR
    start = pos[0]
    page = selected[start:start + _PAGE_SIZE]
    if live:
        # Live activity changes independently of session identity on every poll.
        activity = {row.get("interview_uuid") or row["uuid"]: row for row in rows}
        for item in page:
            row = activity[item["interview_uuid"]]
            item.update(message_count=row.get("message_count"), elapsed_seconds=row.get("elapsed_seconds"))
    stop = start + len(page)
    return {
        "project_uuid": project_uuid, "scope": scope, "interviews": page,
        "total_sessions": len(rows), "matching_sessions": len(selected),
        "excluded_sessions": dict(excluded), "first_index": start, "returned": len(page),
        "partial": bool(start or stop < len(selected)),
        "next_cursor": f"{snapshot}:{stop}:0" if stop < len(selected) else None,
        "coverage": (
            "Session index only. No transcripts reviewed. Count sessions separately from people. "
            "Verify replies in each selected transcript. Only research sessions can support human findings."
        ),
    }


def _turns(messages: list, synthetic: bool) -> list[dict]:
    result = []
    moderator = None
    for index, message in enumerate(messages):
        row = message if isinstance(message, dict) else {}
        role = str(row.get("role") or row.get("speaker") or row.get("type") or "").lower()
        text = row.get("content") or row.get("text") or row.get("message") or ""
        turn = {"turn_index": index}
        if row.get("type") == "stimulus":
            turn.update(speaker="stimulus", stimulus_id=row.get("stimulus_id"), timestamp=row.get("timestamp"))
        elif role in _PROMPTS:
            turn.update(speaker="moderator")
            moderator = index
        elif role in _REPLIES:
            turn.update(speaker="simulated" if synthetic else "participant", moderator_turn_index=moderator)
        else:
            # Keep source numbering intact without exposing internal system instructions.
            turn.update(speaker="unattributed", withheld=True)
            text = ""
        turn["content"] = text if isinstance(text, str) else ""
        result.append(turn)
    return result


def _fragment(turn: dict, offset: int) -> dict:
    """Keep a single very long answer readable without losing its tail, including CJK."""
    text = turn["content"]
    low, high = offset + 1, min(len(text), offset + _PAGE_CHARS)
    while low < high:
        middle = (low + high + 1) // 2
        if len(json.dumps(text[offset:middle])) > _PAGE_CHARS - 512:
            high = middle - 1
        else:
            low = middle
    return {**turn, "content": text[offset:low], "char_start": offset, "char_end": low, "total_chars": len(text)}


def transcript_page(uid: str, data: Any, scope: str, cursor: str, turn_index: int) -> dict:
    info = data.get("interview_info") if isinstance(data, dict) else None
    if not isinstance(info, dict) or info.get("interview_uuid") != uid:
        return {"error": "QualiTaTi could not verify the interview identity."}
    source = _source(info)
    if source == "unverified":
        return {"error": "QualiTaTi could not verify the interview status or synthetic origin.", "source": source}
    if source != scope:
        return {"error": "This interview is outside the requested source group.", "source": source}
    messages = data.get("messages")
    if isinstance(messages, str):
        try:
            messages = json.loads(messages)
        except ValueError:
            messages = None
    if not isinstance(messages, list):
        return {"error": "No structured transcript is available."}
    turns = _turns(messages, source == "synthetic")
    if source == "research" and not any(
        t["speaker"] == "participant" and t["content"].strip() for t in turns
    ):
        return {"error": "No participant reply is available.", "source": "no_participant_response"}

    snapshot = _snapshot(uid, scope, turns)
    pos = _position(cursor, snapshot) if cursor else (turn_index, 0)
    if pos is None or (cursor and pos[0] >= len(turns)):
        return _BAD_CURSOR
    start, offset = pos
    if start and start >= len(turns):
        return {"error": "The requested turn is outside this transcript.", "total_turns": len(turns)}
    if offset and offset >= len(turns[start]["content"]):
        return _BAD_CURSOR

    page = []
    stop, char = start, offset
    budget = _PAGE_CHARS
    while stop < len(turns) and len(page) < _PAGE_SIZE:
        turn = turns[stop]
        size = len(json.dumps(turn)) + 2
        if char or size > budget:
            if page:
                break
            turn = _fragment(turn, char)
            page.append(turn)
            char = turn["char_end"]
            if char < turn["total_chars"]:
                break
            stop, char = stop + 1, 0
            break
        page.append(turn)
        budget -= size
        stop += 1

    # Carry the actual eliciting prompt across page breaks. It is context only and
    # does not consume another source turn or count as a participant statement.
    context = None
    for turn in page:
        prompt = turn.get("moderator_turn_index")
        if prompt is not None and prompt < start:
            prior = turns[prompt]
            context = {**prior, "content": prior["content"][:1000], "truncated": len(prior["content"]) > 1000}
            break
    return {
        "interview_uuid": uid, "status": info["status"], "scope": source,
        "is_synthetic": info["is_synthetic"], "eligible_for_human_findings": source == "research",
        "total_turns": len(turns), "first_index": start, "returned": len(page),
        "partial": bool(start or offset or stop < len(turns)),
        "next_cursor": f"{snapshot}:{stop}:{char}" if stop < len(turns) else None,
        "conversation": {"preceding_moderator": context, "messages": page},
        "coverage": (
            "Only this page was returned. Mark the report partial until every selected session and page is reviewed. "
            "Trace each claim to the interview and turn_index. Separate spontaneous replies from prompted reactions, "
            "denials, missing evidence and later corrections. Explain any exception and what remains uncertain."
        ),
    }
