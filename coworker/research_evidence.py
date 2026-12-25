"""Flag specific references and journal figures missing from this turn's sources.

A match only means the detail occurred in a source. Deciding whether a paper
actually supports an interpretation still requires reading the paper.
"""

from __future__ import annotations

import re
from typing import Any
from urllib.parse import urlsplit

from .scholarly import normalise_doi

# Only compact identifiers survive a read. Never index a whole result as JSON:
# search tools echo the question, and a failed lookup can echo the requested DOI.
# In "[10.1/x](https://doi.org/10.1/x)" the first one ends where the link's text does.
_LINK = re.compile(r"""(?:https?://|\b10\.\d{4,9}/)(?:(?!\]\()[^\s<>"'“”])+""", re.I)
_NAME = r"[^\W\d_][\w'’\-]{0,55}"
_CITATION = re.compile(
    rf"\b(?P<first>{_NAME})(?:\s+et\s+al\.?|\s+(?:&|and)\s+(?P<second>{_NAME}))?"
    r"(?:\s*\(\s*|,\s*|(?<=al\.)\s+)(?P<year>(?:19|20)\d{2})[a-z]?\b\)?", re.I
)
# "Castelo, Bos, and Lehmann (2019)" goes by its first name, like "Castelo et al. (2019)".
_BIG = rf"(?![a-z]){_NAME}"
_ALL_AUTHORS = re.compile(
    rf"\b(?!(?:However|Similarly|Likewise|Moreover|Recently|Finally|Later|Also|See)\b)({_BIG})"
    rf"(?:,\s+{_BIG}){{1,20}},?\s+(?:&|and)\s+{_BIG}(?=\s*[(,]\s*(?:19|20)\d{{2}})"
)
# A reference list turns the name around: "Go, E., & Sundar, S. S. (2019)."
_AUTHOR = re.compile(rf"({_NAME}),\s?(?:[^\W\d_]\.[\s\-]?)+")
_ENTRY = re.compile(rf"^[^\w\n]{{0,8}}(?:\d{{1,3}}[^\w\n]{{1,4}})?(?=(?:{_NAME} ){{0,3}}{_NAME},\s?[^\W\d_]\.)", re.M)
_YEAR = re.compile(r"\(((?:19|20)\d{2})")
_SINCE = re.compile(r"\bsince\s+((?:19|20)\d{2})\b", re.I)
_METRIC = re.compile(
    r"(?P<label>\bacceptance rate\b|\bimpact factor\b|录用率|接受率|影响因子)"
    r"(?:\s*(?:is|was|of|为|是|=|:|：|about|approximately)){0,3}\s*"
    r"(?P<value>\d{1,6}(?:\.\d+)?)(?P<percent>\s*[%％])?(?![\d.]\d)", re.I
)
_RATE_FIRST = re.compile(r"(?<![\d.])(\d{1,6}(?:\.\d+)?)\s*[%％]\s*(?:acceptance rate\b|录用率|接受率)", re.I)
_DAYS = re.compile(
    r"\bfirst decision\s+(?:(?:in|takes?|within|is|of|after)\s+)?"
    r"(\d{1,4}|one|two|three|four|five|six|seven|eight|nine|ten)\s+days?\b", re.I
)
_NUMBERS = "zero one two three four five six seven eight nine ten".split()
_CAVEAT = re.compile(
    r"\b(?:unverified|unconfirmed|unsupported|unsubstantiated|unreliable|unknown|no evidence|"
    r"no source|source needed|not verified|not confirmed|not supported|not established|"
    r"cannot (?:verify|confirm|find)|could not (?:verify|confirm|find)|"
    r"haven.t verified|can.t (?:verify|confirm)|i (?:think|guess)|does not (?:support|establish)|"
    r"no (?:evidence|study) supports|lack(?:s)? evidence)\b|无法核实|未核实|没有依据", re.I
)
_SENTENCE = re.compile(r"\n|[;。；！？]|(?<=[.!?])\s+(?!\(\d{4})")
_MAX_KEYS = 4096


def _identifier(raw: str) -> str:
    value = raw.rstrip(".,;:!?]*`。，")
    unmatched = value.count(")") - value.count("(")
    if unmatched > 0 and value.endswith(")"):
        value = value[:max(len(value) - unmatched, len(value.rstrip(")")))]
    if value.startswith("10."):
        return normalise_doi(value) or ""
    try:
        url = urlsplit(value)
        if not url.hostname or url.username is not None:
            return ""
        if url.hostname in ("doi.org", "dx.doi.org"):
            return normalise_doi(url.path.lstrip("/")) or ""
        return url._replace(netloc=url.netloc.lower(), path=url.path or "/", fragment="").geturl()
    except ValueError:
        return ""


def _details(text: str):
    """Match identifiers exactly and keep numeric values attached to their own labels."""
    for sentence in _SENTENCE.split(text.replace("**", "")):
        if not sentence or _CAVEAT.search(sentence):
            continue
        for match in _LINK.finditer(sentence):
            raw = match.group()
            key = _identifier(raw)
            if key:
                yield key, raw.rstrip(".,;:`")
        # A URL can itself contain a fabricated claim in the query string.
        sentence = _ALL_AUTHORS.sub(r"\1 et al.", _LINK.sub("", sentence))
        for match in _CITATION.finditer(sentence):
            first, second, year = match.groups()
            yield (first.casefold(), (second or "").casefold(), year), match.group()
        for match in _SINCE.finditer(sentence):
            yield ("since", match[1]), match.group()
        for match in _METRIC.finditer(sentence):
            label = "impact" if match["label"].lower() in {"impact factor", "影响因子"} else "acceptance"
            yield (label, float(match["value"]), bool(match["percent"])), match.group()
        for match in _RATE_FIRST.finditer(sentence):
            yield ("acceptance", float(match[1]), True), match.group()
        for match in _DAYS.finditer(sentence):
            n = match[1].lower()
            yield ("first decision", int(n) if n.isdigit() else _NUMBERS.index(n)), match.group()


def _listed(text: str):
    """The author-year keys of the entries of a printed reference list."""
    for entry in _ENTRY.finditer(text):
        head = text[entry.end() : entry.end() + 400]
        year = _YEAR.search(head)
        names = _AUTHOR.findall(head[: year.start()]) if year else []
        # Anything but names in between is a sentence, not an entry.
        if names and not re.search(r"\w\w[\w ]*,|\w{3}", _AUTHOR.sub("", head[: year.start()]).replace("et al", "")):
            for second in ("", *names[1:2]):
                yield names[0].casefold(), second.casefold(), year[1]


def _rows(items: Any):
    if isinstance(items, list):
        yield from (row for row in items[:2000] if isinstance(row, dict))


def _file_passages(name: str, data: dict):
    if name in {"read_file", "read_file_lines"}:
        yield data.get("content")
    elif name in {"grep", "search_files", "read_pdf", "kb_search"}:
        for row in _rows(data.get("matches") or data.get("pages") or data.get("results")):
            yield row.get("text") or row.get("content")
    elif name in {"read_document", "read_presentation", "read_workbook"}:
        yield data.get("text")
        for block in _rows(data.get("blocks") or data.get("slides") or [data]):
            for field in ("text", "title", "notes"):
                yield block.get(field)
            if isinstance(block.get("bullets"), list):
                yield from block["bullets"]
            for table in _rows(block.get("tables") or [block]):
                for row in table.get("rows") if isinstance(table.get("rows"), list) else []:
                    if isinstance(row, list):
                        yield " ".join(str(cell) for cell in row[:100] if cell is not None)


class ResearchEvidence:
    def __init__(self):
        self.keys: set = set()
        self.retracted: set = set()
        self.pages: dict[str, set] = {}

    def _add_text(self, text: Any) -> None:
        if isinstance(text, str):
            self.keys.update(_listed(text[:120_000]))
            for key, _ in _details(text[:120_000]):
                self.keys.add(key)
                if len(self.keys) >= _MAX_KEYS:
                    break

    def _paper(self, paper: dict, retracted: bool = False) -> None:
        keys = set()
        doi = normalise_doi(paper.get("doi"))
        if doi:
            keys.add(doi)
        names = paper.get("authors")
        if isinstance(names, list) and names and paper.get("year"):
            authors = [a.split()[-1].casefold() for a in names[:2] if isinstance(a, str) and a.strip()]
            if authors:
                year = str(paper["year"])
                keys.add((authors[0], "", year))
                if len(authors) == 2:
                    keys.add((*authors, year))
        if retracted or paper.get("is_retracted"):
            self.retracted.update(keys)
        self.keys.update(keys)
        self._add_text(paper.get("free_to_read"))
        self._add_text(paper.get("abstract"))

    def observe(self, name: str, result: Any) -> None:
        if len(self.keys) >= _MAX_KEYS:
            return
        if name == "read_file" and isinstance(result, str):
            self._add_text(result)
            return
        if name == "search_files" and isinstance(result, list):
            result = {"matches": result}
        if not isinstance(result, dict) or result.get("error") or result.get("ok") is False:
            return
        if name == "find_papers":
            for paper in _rows(result.get("papers")):
                self._paper(paper)
        elif name == "cite_paper":
            record = result.get("record") or {}
            if isinstance(record, dict) and (record or result.get("reference") or result.get("bibtex")):
                self._paper({"doi": result.get("doi"), **record},
                            result.get("retraction") in ("retracted", "partly_retracted"))
                self._add_text(result.get("reference"))
                self._add_text(result.get("bibtex"))
        elif name in {"check_references", "export_references"}:
            # They show that the user's file names these works, not that a printed DOI is right.
            printed = ResearchEvidence()
            for row in _rows(result.get("problems")):
                printed._add_text(row.get("entry"))
                self._add_text(row.get("record"))
            for line in [*(result.get("cited_not_listed") or []), *(result.get("listed_not_cited") or [])]:
                printed._add_text(line)
            self.keys.update(key for key in printed.keys if isinstance(key, tuple))
        elif name == "web_search":
            # A result can substantiate a link. Its snippet cannot establish a policy.
            for row in _rows(result.get("results")):
                self._add_text(row.get("url"))
        elif name in {"web_fetch", "browser_snapshot", "browser_get_text", "browser_read_url"}:
            if isinstance(result.get("text"), str) and result["text"].strip():
                url = _identifier(result["url"]) if isinstance(result.get("url"), str) else ""
                if url:
                    self.keys.add(url)
                for key, _ in _details(result["text"][:120_000]):
                    self.keys.add(key)
                    if url:
                        self.pages.setdefault(url, set()).add(key)
                    if len(self.keys) >= _MAX_KEYS:
                        break
            for row in _rows(result.get("links")):
                self._add_text(row.get("url"))
        else:
            for passage in _file_passages(name, result):
                self._add_text(passage)
                if len(self.keys) >= _MAX_KEYS:
                    break

    def unmatched(self, answer: str) -> list[str]:
        problems = []
        for line in answer.splitlines():
            # A fact on page B cannot substantiate the same number attributed to page A.
            pages = {url for m in _LINK.finditer(line) if (url := _identifier(m.group())) in self.pages}
            for key, phrase in _details(line):
                if key in self.retracted and not re.search(r"\bretract(?:ed|ion)\b|撤稿", line, re.I):
                    phrase = f"{phrase} (retracted paper)"
                elif isinstance(key, tuple) and key[0] in {"acceptance", "impact", "first decision", "since"} and pages:
                    if any(key in self.pages[page] for page in pages):
                        continue
                elif key in self.keys:
                    continue
                if phrase not in problems:
                    problems.append(phrase[:160])
                if len(problems) == 3:
                    return problems
        return problems
