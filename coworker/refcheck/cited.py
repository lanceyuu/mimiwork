"""The citations in the text against the reference list, in both directions."""

from __future__ import annotations

import calendar
import re
from typing import Any, Iterable, Optional

from ..research_evidence import _CITATION
from .matching import norm

# These cite by number, or by page: there is no author and year in the text to compare.
_NO_YEAR_IN_TEXT = {"ieee", "american-medical-association", "nature", "modern-language-association"}
_MONTHS = {m.casefold() for m in (*calendar.month_name, *calendar.month_abbr) if m}
_CJK = re.compile(r"[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]")
# From a name to its year. APA's sixth edition names up to five authors in between.
_REACH = 120


def _has(name: str, text: str) -> bool:
    """Both in the `norm` form. Chinese, Japanese and Korean put no spaces around a name."""
    return bool(name) and (name in text if _CJK.search(name) else f" {name} " in f" {text} ")


def _names(entry: Any) -> list[str]:
    name = norm(entry.surname)
    words = name.split()
    # An organisation is often cited by its initials.
    return [name, "".join(w[0] for w in words)] if len(words) > 2 else [name]


def _cited(entry: Any, body: str) -> bool:
    for n in _names(entry):
        around = "" if _CJK.search(n) else r"\b"
        for hit in re.finditer(around + re.escape(n) + around, body):
            if entry.year is None or str(entry.year) in body[hit.end() : hit.end() + _REACH]:
                return True
    return False


def compare(entries: Iterable[Any], body: str, style: str) -> Optional[dict[str, list[str]]]:
    """What the text cites and the list lacks, and the reverse. None when the text does not
    cite by author and year, so there is nothing to say."""
    entries = [e for e in entries if e.surname]
    if style in _NO_YEAR_IN_TEXT or not entries:
        return None
    plain = norm(body)
    missing = [e.text for e in entries if not _cited(e, plain)]
    if len(missing) == len(entries):
        return None  # numbered after all, or the text could not be read
    listed = [(norm(e.text), _names(e), e.year) for e in entries]
    unlisted: dict[str, None] = {}
    for m in _CITATION.finditer(body):
        first = re.sub(r"['’]s$", "", m["first"])
        if first[:1].islower() or first.casefold() in _MONTHS:
            continue
        # Any author will do: "Thomaz, Hadi, and Stephen (2022)" is read from "Hadi" on.
        name = norm(first)
        years = {year for text, names, year in listed if _has(name, text) or name in names}
        if int(m["year"]) in years:
            continue
        shown = " ".join(m.group().rstrip(")").split())
        shown += ")" if "(" in shown else ""
        years.discard(None)
        if years:
            shown += f" (the list has {', '.join(str(y) for y in sorted(years))})"
        unlisted.setdefault(shown)
    return {"cited_not_listed": list(unlisted), "listed_not_cited": missing}
