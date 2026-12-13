"""Chat-only Mimi routing. Only concrete tiers go to the gateway."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

from .qualitati import SITES

AUTO_LABELS = {
    "qualitati:mimi-auto": "Mimi Auto",
    "qualitati_cn:mimi-auto": "Mimi Auto (质见中国)",
}
FREE = ("mimi-puppy", "mimi-hound")
PAID = ("mimi-wolf", "mimi-werewolf")
WEEKLY_MODELS = {s["provider"] + ":" + tier for s in SITES.values() for tier in PAID}
_TIERS = FREE + PAID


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
    weekly_models: tuple[str, ...] = ()
    weekly_exhausted: bool = False

    @classmethod
    def for_turn(
        cls, selection: str, available: list[str], allow_credits: bool, weekly_models: tuple[str, ...] = (),
    ) -> AutoRoute:
        prefix = selection.split(":")[0] + ":"
        # Intersect with explicit tiers even when a client supplies a custom model ID.
        tiers = _TIERS if allow_credits is True else FREE + tuple(t for t in PAID if t in weekly_models)
        return cls(tuple(prefix + tier for tier in tiers if prefix + tier in available), weekly_models=weekly_models)

    def initial(self, content: Any) -> tuple[str, str]:
        level, reason = _difficulty(content)
        # A hidden tier should never silently substitute a more expensive one.
        eligible = [m for m in self.choices if m.partition(":")[2] in _TIERS[:level + 1]]
        chosen = eligible[-1] if eligible else self.choices[0]
        if level >= 2 and chosen.partition(":")[2] in FREE:
            reason = "within the daily allowance"
        return chosen, reason

    def fall_back_to_free(self, current: str, *, weekly: bool = False) -> str | None:
        """Prefer Hound. Puppy shares the allowance, so never retry a free-tier refusal."""
        if current not in self.choices or current.partition(":")[2] not in PAID:
            return None
        free = tuple(m for m in self.choices if m.partition(":")[2] in FREE)
        if not free:
            return None
        # A later verification nudge or network retry must stay free too.
        self.choices = free
        self.weekly_exhausted = weekly
        self.paid_exhausted = not weekly
        return free[-1]

    def correction(self, current: str, last: dict[str, Any]) -> tuple[str, str] | None:
        # A verification pass on a weekly Wolf task cannot also consume a
        # Werewolf task or change the turn from free to paid.
        if current.partition(":")[2] in self.weekly_models:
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
