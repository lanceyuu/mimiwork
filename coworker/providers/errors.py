"""Friendly translation of model access + quota failures.

The picker now defaults to brand-new flagships (GPT-5.6 Sol, Claude Fable 5), and not every
account can use them: OpenAI is still rolling GPT-5.6 out per-organization, and both vendors
reject calls once quota/credits run out. Those failures arrive as terse SDK exceptions
wrapping JSON error bodies; this maps the well-known shapes to one actionable sentence.
Anything unrecognized returns None and the caller surfaces the raw error unchanged.

Matching is on the error BODY text (error codes/types), not just HTTP status — a 404 also
means "wrong base_url" and a 429 also means "slow down", and neither of those should be
dressed up as an access problem.
"""

from __future__ import annotations

import re
from typing import Optional

# Error-body markers, verbatim from the vendors' error codes/messages:
# OpenAI: {"error": {"code": "model_not_found", "message": "The model `X` does not exist or
#   you do not have access to it."}} (404/403) and {"code": "insufficient_quota"} (429).
# Anthropic: {"type": "not_found_error", "message": "model: X"} (404),
#   {"type": "permission_error"} (403), and "credit balance is too low" (400).
_NO_ACCESS = (
    "model_not_found",
    "does not exist or you do not have access",
    "does not have access to model",
    "permission_error",
    "permission denied",
)
_NO_QUOTA = (
    "insufficient_quota",
    "exceeded your current quota",
    "credit balance is too low",
    "billing hard limit",
    # QualiTaTi gateway: a 429 that is NOT "slow down" — the day's free allowance is
    # spent, or the balance is empty. Retrying it every few seconds looked like an
    # outage to the owner ("Mimi Puppy does not work", 2026-09-04).
    "free_tier_exhausted",
    "insufficient_credits",
)


_TASK_UNAVAILABLE = {"WEEKLY_TASK_UNAVAILABLE", "DAILY_TASK_UNAVAILABLE"}
_GATEWAY_LIMITS = _TASK_UNAVAILABLE | {"INSUFFICIENT_CREDITS", "FREE_TIER_EXHAUSTED"}


def _coded_detail(data: object) -> Optional[dict]:
    if isinstance(data, dict):
        for detail in (data.get("detail"), data.get("error"), data):
            if isinstance(detail, dict) and detail.get("code"):
                return detail
    return None


def _gateway_detail(exc: Exception) -> Optional[dict]:
    """The QualiTaTi gateway's error body — {"code", "message", "used", "cap", ...} —
    when the SDK exception carries one. The OpenAI SDK formats it as
    "Error code: 429 - {python dict repr}"; other clients pass JSON. Both are read
    from the outermost balanced braces."""
    import ast
    import json

    detail = _coded_detail(getattr(exc, "body", None))
    if detail:
        return detail
    code = getattr(exc, "code", None)
    if isinstance(code, str) and code.upper() in _GATEWAY_LIMITS:
        return {"code": code}
    text = str(exc)
    start = text.find("{")
    if start < 0:
        return None
    depth, end = 0, -1
    for i in range(start, len(text)):
        if text[i] == "{":
            depth += 1
        elif text[i] == "}":
            depth -= 1
            if depth == 0:
                end = i
                break
    if end < 0:
        return None
    blob = text[start : end + 1]
    data = None
    try:
        data = json.loads(blob)
    except ValueError:
        try:
            data = ast.literal_eval(blob)
        except (ValueError, SyntaxError):
            return None
    return _coded_detail(data)


def insufficient_credits(exc: Exception) -> bool:
    """Only the account gateway knows the combined balance, including team credits."""
    return str((_gateway_detail(exc) or {}).get("code", "")).upper() == "INSUFFICIENT_CREDITS"


def task_unavailable(exc: Exception) -> bool:
    return str((_gateway_detail(exc) or {}).get("code", "")).upper() in _TASK_UNAVAILABLE


def _local_midnight_utc() -> str:
    """When the free tier resets, in the user's own clock: "at 02:00 (midnight UTC)"."""
    from datetime import datetime, timedelta, timezone

    now = datetime.now(timezone.utc)
    reset = (now + timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)
    local = reset.astimezone()
    hours = (reset - now).total_seconds() / 3600
    when = f"in about {int(round(hours))} hour{'s' if round(hours) != 1 else ''}" if hours >= 1 else "within the hour"
    return f"{when}, at {local.strftime('%H:%M')} your time (midnight UTC)"


def friendly_gateway_error(exc: Exception, *, paid_exhausted: bool = False) -> Optional[str]:
    """One actionable sentence for the QualiTaTi gateway's own refusals, or None."""
    detail = _gateway_detail(exc)
    if not detail:
        return None
    code = str(detail.get("code") or "").upper()
    if code in _TASK_UNAVAILABLE:
        return "This step is outside the free task allowance. No credits were spent. Try Mimi Hound."
    if code == "FREE_TIER_EXHAUSTED":
        used, cap = detail.get("used"), detail.get("cap")
        count = f" ({used} of {cap} requests)" if isinstance(used, int) and isinstance(cap, int) else ""
        if paid_exhausted:
            return (
                "There are too few credits for the paid model and today's free allowance "
                f"for Mimi Puppy and Mimi Hound is used up{count}. It resets {_local_midnight_utc()}. "
                "Try again after the reset or add credits."
            )
        return (
            f"Today's free allowance for Mimi Puppy and Mimi Hound is used up{count}. It "
            f"resets {_local_midnight_utc()}. Check Mimi Wolf and Werewolf in the model menu "
            "for free tasks. After those run out, choosing either model uses credits."
        )
    if code == "INSUFFICIENT_CREDITS":
        return (
            "Your QualiTaTi balance is empty — team pool, this month's points and purchased "
            "credits are all at zero. Top up at qualitati.com/recharge, or switch the model to "
            "Mimi Puppy, which is free within its daily allowance."
        )
    return None


def friendly_model_error(model: str, exc: Exception) -> Optional[str]:
    """One actionable sentence for "your account can't use this model" failures, or None."""
    from .matrix import model_labels

    text = str(exc).lower()
    status = _status(exc)
    name = model_labels().get(model, model).split(" · ")[0]  # as the model menu calls it
    no_access = (
        f"Your account doesn't have access to {name} — new models can roll out "
        "gradually or require a plan upgrade. Pick a different model, or check "
        "the provider's console for availability."
    )
    if any(marker in text for marker in _NO_QUOTA) or status == 402:
        return (
            f"Your account is out of quota for {name} — add credits or raise the limit "
            "in the provider's billing console, or pick a different model."
        )
    if any(marker in text for marker in _NO_ACCESS):
        return no_access
    # Anthropic's 404 body is just "model: <id>" under type not_found_error; require both
    # halves so unrelated 404s (bad base_url, deleted resource) keep their raw message.
    if "not_found_error" in text and f"model: {model.split(':')[-1].lower()}" in text:
        return no_access
    return None


# -- transient failures (retry-worthy) ---------------------------------------------------
# Rate limits, upstream overloads and network blips: the call can succeed a moment later,
# so the engine retries with backoff instead of ending the turn. Quota exhaustion wears a
# 429 too but is NOT transient — it stays an error the user must act on.
_TRANSIENT_STATUS = {408, 409, 425, 429, 500, 502, 503, 504, 529}
_TRANSIENT_MARKERS = (
    "rate limit",
    "rate_limit",
    "too many requests",
    "overloaded",
    "overloaded_error",
    "server_error",
    "temporarily unavailable",
    "service unavailable",
    "bad gateway",
    "gateway time",
    "timed out",
    "timeout",
    "connection reset",
    "connection error",
    "remote protocol error",
    "incomplete chunked read",
    "try again",
)
_STATUS_IN_TEXT = re.compile(
    r"(?:error\s+code\s*:\s*|status(?:_code)?[=:\s]+|via_upstream\s*\()(\d{3})",
    re.IGNORECASE,
)


def _status(exc: Exception) -> Optional[int]:
    """The HTTP status behind a provider failure, from the exception or its text."""
    status = getattr(exc, "status_code", None)
    if status is None:
        status = getattr(getattr(exc, "response", None), "status_code", None)
    if isinstance(status, int):
        return status
    found = _STATUS_IN_TEXT.search(str(exc))
    return int(found.group(1)) if found else None


def is_transient(exc: Exception) -> bool:
    """True when a provider failure looks momentary (429/5xx/timeouts/network)."""
    text = str(exc).lower()
    if any(marker in text for marker in _NO_QUOTA) or str(
        (_gateway_detail(exc) or {}).get("code", "")
    ).upper() in _GATEWAY_LIMITS:
        return False
    status = getattr(exc, "status_code", None)
    if status is None:
        response = getattr(exc, "response", None)
        status = getattr(response, "status_code", None)
    if isinstance(status, int) and status in _TRANSIENT_STATUS:
        return True
    embedded_status = _STATUS_IN_TEXT.search(text)
    if embedded_status and int(embedded_status.group(1)) in _TRANSIENT_STATUS:
        return True
    if any(marker in text for marker in _TRANSIENT_MARKERS):
        return True
    name = type(exc).__name__.lower()
    return any(k in name for k in ("timeout", "connecterror", "connectionerror", "ratelimit", "apiconnection"))


def friendly_transient_error(exc: Exception, retried: bool = False) -> Optional[str]:
    """Plain words for a temporary failure. Only a chat tries again by itself (`retried`); an
    app's question, a draft in Mail and the Test button make one call."""
    if not is_transient(exc):
        return None
    tried = "MimiWork retried automatically, but the service is still not responding. " if retried else ""
    return f"The model service is temporarily unavailable. {tried}Your work is safe. Try again in a moment."


def friendly_error(
    exc: Exception, model: str = "", *, paid_exhausted: bool = False, retried: bool = False
) -> Optional[str]:
    """What went wrong with a model call and what to do about it, or None when this file does
    not know the failure."""
    return (
        friendly_gateway_error(exc, paid_exhausted=paid_exhausted)
        or friendly_model_error(model, exc)
        or friendly_credential_error(exc)
        or friendly_transient_error(exc, retried)
    )


def retry_after_seconds(exc: Exception, cap: float = 30.0) -> Optional[float]:
    """The server's own Retry-After hint (seconds), when the exception carries a response."""
    response = getattr(exc, "response", None)
    headers = getattr(response, "headers", None)
    if not headers:
        return None
    try:
        raw = headers.get("retry-after") or headers.get("Retry-After")
    except Exception:
        return None
    if not raw:
        return None
    try:
        return min(float(raw), cap)
    except (TypeError, ValueError):
        return None


# -- a credential the gateway no longer accepts ------------------------------------------
# QualiTaTi's gateway answers a key it cannot resolve with 401 {"detail": "Invalid or
# revoked API key"}. It reaches the user as that bare sentence, which says nothing about
# what to do — and the thing to do is not obvious, because the key on disk may well be
# fine: signing in mints a NEW key, and a client cached with the old one keeps presenting
# it (owner-hit 2026-08-31, "all models are not working now").
_STALE_CREDENTIAL = (
    "invalid or revoked api key",
    "invalid api key",
    "incorrect api key provided",
    "no api key provided",
    "authentication_error",
    "invalid_api_key",
)


def is_stale_credential(exc: Exception) -> bool:
    """True when the provider rejected the key itself, not the request."""
    text = str(exc).lower()
    if not any(marker in text for marker in _STALE_CREDENTIAL):
        return False
    # Guard against a 403 that means "this model is not yours" — that is _NO_ACCESS.
    return not any(marker in text for marker in _NO_ACCESS)


def friendly_credential_error(exc: Exception) -> Optional[str]:
    """One actionable sentence for a rejected key, or None."""
    if not is_stale_credential(exc):
        return None
    return (
        "Your QualiTaTi key is no longer accepted. Open Settings → Account and press "
        "Reconnect (or sign in again) — that mints a fresh key and MimiWork picks it up "
        "straight away. A key can stop working because it was revoked on qualitati.com "
        "or replaced by signing in on another computer."
    )


# A request refused because it carries an image the serving model cannot read. Seen
# 2026-10-18 through the QualiTaTi gateway: after an image turn, switching to Mimi Hound
# failed every message with "unsupported multimodal content: image_url" (DigitalOcean
# inference). The model claims vision via the service, so the per-call capability check
# lets the image through; this is the runtime backstop for any model that lies about it.
_IMAGE_REFUSED = (
    "unsupported multimodal",
    "image_url is not supported",
    "does not support image",
    "image input is not supported",
    "images are not supported",
    "unsupported content type: image",
    "vision is not supported",
)


def is_image_refusal(exc: Exception) -> bool:
    text = str(exc).lower()
    return any(marker in text for marker in _IMAGE_REFUSED)
