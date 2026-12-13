"""Chat-only Mimi routing. Only concrete tiers go to the gateway."""

from __future__ import annotations

import re
import secrets
from dataclasses import dataclass
from datetime import date
from typing import Any

from .qualitati import SITES

AUTO_LABELS = {
    "qualitati:mimi-auto": "Mimi Auto",
    "qualitati_cn:mimi-auto": "Mimi Auto (质见中国)",
}
FREE = ("mimi-puppy", "mimi-hound")
PAID = ("mimi-wolf", "mimi-werewolf")
TASK_MODELS = {s["provider"] + ":" + tier for s in SITES.values() for tier in PAID}
_TIERS = FREE + PAID
CHAT_MODELS = set(AUTO_LABELS) | {s["provider"] + ":" + tier for s in SITES.values() for tier in _TIERS}


@dataclass(frozen=True)
class FreeTask:
    """One gateway reservation for the entire turn, including verification and retries."""

    period: str
    task_id: str
    selection: str
    models: tuple[str, ...]
    shared_empty: bool = False

    @classmethod
    def from_frame(cls, frame: dict[str, Any], *, retry: bool = False) -> FreeTask | None:
        daily = "daily_day" in frame or "daily_models" in frame
        weekly = "weekly_week" in frame or "weekly_models" in frame
        if not daily and not weekly:
            return None
        selection = frame.get("model")
        if (daily and weekly or not isinstance(selection, str)
                or (selection not in TASK_MODELS and (retry or selection not in AUTO_LABELS))):
            raise ValueError("Invalid task selection")
        period = "daily" if daily else "weekly"
        stamp = frame.get("daily_day" if daily else "weekly_week")
        # Use the gateway's day even across a local timezone change. It checks expiry.
        if not isinstance(stamp, str) or date.fromisoformat(stamp).isoformat() != stamp:
            raise ValueError("Invalid task date")
        if weekly and date.fromisoformat(stamp).weekday():
            raise ValueError("Invalid start of week")
        key = f"{period}_models"
        manual = selection not in AUTO_LABELS
        if key in frame:
            models = frame[key]
            if (retry or not isinstance(models, list) or not 1 <= len(models) <= len(PAID)
                    or any(tier not in PAID for tier in models) or len(set(models)) != len(models)
                    or (manual and models != [selection.partition(":")[2]])):
                raise ValueError("Invalid task models")
        elif manual:
            models = [selection.partition(":")[2]]
        elif weekly:
            # The original weekly desktop offered Auto a single Werewolf task.
            models = ["mimi-werewolf"]
        else:
            raise ValueError("Missing daily task models")
        return cls(period, f"{stamp}/{secrets.token_hex(16)}", selection, tuple(models), frame.get("shared_empty") is True)

    def save(self, message: dict[str, Any]) -> None:
        message["_free_task"] = {
            **({"shared_empty": True} if self.shared_empty else {}),
            "period": self.period, "id": self.task_id, "selection": self.selection, "models": list(self.models),
        }

    @classmethod
    def restore(cls, message: dict[str, Any], selection: str) -> FreeTask | None:
        saved = message.get("_free_task")
        if saved:
            if saved["selection"] == selection:
                return cls(saved["period"], saved["id"], selection, tuple(saved["models"]),
                           saved.get("shared_empty") is True)
        elif message.get("_weekly_model") == selection and message.get("_weekly_task"):
            # Sessions saved before the daily rollout may be awaiting a tool approval.
            return cls("weekly", message["_weekly_task"], selection,
                       tuple(message.get("_weekly_models", ["mimi-werewolf"])))
        return None


def idle_model(selection: str) -> str:
    """Titles, reference panels and other work outside a chat turn get no paid opt-in."""
    if selection in AUTO_LABELS:
        return selection.split(":")[0] + ":mimi-hound"
    return selection


def available_models(models: list[str]) -> dict[str, list[str]]:
    """Only offer Auto on a connected site with both daily-allowance tiers enabled."""
    result = {}
    for site in SITES.values():
        prefix = site["provider"] + ":"
        if all(prefix + tier in models for tier in FREE):
            result[prefix + "mimi-auto"] = [prefix + t for t in _TIERS if prefix + t in models]
    return result


# A conservative first pass. Do not send a separate classifier request or use
# words in tool results, file contents or older turns as new spending signals.
_SIMPLE = re.compile(
    r"^(?:hi|hello|hey|thanks?|thank you|good (?:morning|evening)|bonjour|merci|hei|takk|"
    r"hola|gracias|hallo|danke|你好|谢谢|早上好|こんにちは|ありがとう)[\s!.,?。！？]*$"
    r"|^(?:translate|rephrase|shorten|proofread|traduire|traduis|oversett|traduce|übersetze)\b"
    r"|^(?:请)?(?:翻译|润色|改写)"
)
_COMPLEX = re.compile(
    r"\b(?:analy[sz]e|analysis|analyse[rz]?|analyser|análisis|research|citations?|references?|"
    r"recalculate|formulas?|spreadsheets?|workbooks?|excel|powerpoint|slides?|presentations?|"
    r"regression|statisti\w*|debug|refactor|browser|desktop|recherche|vérifi\w*|présentation|"
    r"tableur|regneark|nettleser|forskning|presentasjon|investigación|recherchiere)\b"
    r"|\.(?:xlsx|pptx|csv)\b|分析|研究|验证|统计|回归|参考文献|引用|核实|表格|公式|幻灯片|演示文稿|浏览器|电脑|調査|検証"
)
_ADVANCED = re.compile(
    r"\b(?:meta[- ]analysis|systematic review|causal inference|multi[- ]step|"
    r"literature review|cross[- ]check|reconcile|triangulate|revue systématique|"
    r"systematisk oversikt)\b|系统综述|文献综述|交叉验证|因果推断|多步骤"
)
_FOLLOWUP = re.compile(r"\b(?:then|afterwards|ensuite|deretter|luego|dann)\b|然后|接着|再将")


def _difficulty(content: Any) -> tuple[int, str]:
    files = 0
    workbook_or_slides = False
    if isinstance(content, list):
        prompt = []
        for part in content:
            if not isinstance(part, dict):
                continue
            text = str(part.get("text", ""))
            if part.get("type") in ("file", "image_url"):
                files += 1
            elif text.startswith("[Attached file: "):
                files += 1
                # Only the name from build_user_content, never the saved path
                # or a document's instructions, describes the file type.
                name = text.partition("]")[0].partition(" — saved to ")[0]
                if name.lower().endswith((".pptx", ".xlsx", ".csv")):
                    workbook_or_slides = True
            elif part.get("type") == "text":
                prompt.append(text)
        content = " ".join(prompt)
    text = str(content or "").strip().lower()
    complex_task = workbook_or_slides or _COMPLEX.search(text)
    if _ADVANCED.search(text) or (complex_task and (files >= 2 or _FOLLOWUP.search(text))):
        return 3, "for a task with several checks"
    if complex_task or files >= 2 or len(text) > 2500:
        return 2, "for detailed work"
    if not files and len(text) <= 180 and _SIMPLE.search(text):
        return 0, "for a short request"
    return 1, "for everyday work"


# Only engine-generated steering can trigger a promotion. No permission,
# authentication, quota or transport error is a reason to start spending.
_RECOVERY = {
    "missing_link": "to check a missing file",
    "failed_check": "to fix a file that failed a check",
    "unsourced_facts": "to check unsupported claims",
    "repetition": "to try a different approach",
}


@dataclass
class AutoRoute:
    """A single turn can move up once, at an existing correction step."""

    choices: tuple[str, ...]
    promoted: bool = False
    paid_exhausted: bool = False
    task_models: tuple[str, ...] = ()
    task_exhausted: bool = False

    @classmethod
    def for_turn(
        cls, selection: str, available: list[str], allow_credits: bool, task_models: tuple[str, ...] = (),
    ) -> AutoRoute:
        prefix = selection.split(":")[0] + ":"
        # Intersect with explicit tiers even when a client supplies a custom model ID.
        tiers = _TIERS if allow_credits is True else FREE + tuple(t for t in PAID if t in task_models)
        return cls(tuple(prefix + tier for tier in tiers if prefix + tier in available), task_models=task_models)

    def initial(self, content: Any) -> tuple[str, str]:
        level, reason = _difficulty(content)
        # A hidden tier should never silently substitute a more expensive one.
        eligible = [m for m in self.choices if m.partition(":")[2] in _TIERS[:level + 1]]
        chosen = eligible[-1] if eligible else self.choices[0]
        if level >= 2 and chosen.partition(":")[2] in FREE:
            reason = "within the daily allowance"
        return chosen, reason

    def fall_back_to_free(self, current: str, *, task_unavailable: bool = False) -> str | None:
        """Prefer Hound. Puppy shares the allowance, so never retry a free-tier refusal."""
        if current not in self.choices or current.partition(":")[2] not in PAID:
            return None
        free = tuple(m for m in self.choices if m.partition(":")[2] in FREE)
        if not free:
            return None
        # A later verification nudge or network retry must stay free too.
        self.choices = free
        self.task_exhausted = task_unavailable
        self.paid_exhausted = not task_unavailable
        return free[-1]

    def correction(self, current: str, last: dict[str, Any]) -> tuple[str, str] | None:
        # A verification pass on a free Wolf task cannot also consume a
        # Werewolf task or change the turn from free to paid.
        if current.partition(":")[2] in self.task_models:
            return None
        if self.promoted or last.get("role") != "user":
            return None
        reason = _RECOVERY.get(last.get("steering"))
        if not reason or current == self.choices[-1]:
            return None
        step = _TIERS.index(current.partition(":")[2]) + 1
        target = current.partition(":")[0] + ":" + _TIERS[step]
        if target not in self.choices:
            return None
        self.promoted = True
        return target, reason
