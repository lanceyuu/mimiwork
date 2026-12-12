"""Deliverable self-check — reopen what a tool just wrote and say what's wrong with it.

Deterministic and cheap (no model call). Called by the file-producing tools right after
they save (`write_document`, `write_presentation`, `write_workbook`) and by the engine
for `write_file` text deliverables. Findings ride back on the tool result under
``verification`` so the model fixes them in the SAME turn instead of announcing a
finished deliverable that is empty, unparsable, or still full of placeholders.

Never raises and never blocks: a checker that can't run (optional dependency missing)
simply reports nothing.
"""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any, Optional

# Placeholder tokens a model leaves behind when it "finishes" a draft it didn't finish.
_PLACEHOLDERS = re.compile(
    r"\[(?:insert|add|your|placeholder|tbd|tbc|todo|to be )[^\]]{0,60}\]"
    r"|\blorem ipsum\b"
    r"|<<[^>]{1,60}>>",
    re.IGNORECASE,
)
# Bare markers only count in SHOUTING case — "todo-list app" is prose, "TODO" is a stub.
_MARKERS = re.compile(r"\bTODO\b|\bTBD\b|\bTBC\b|\bXXX\b")
TEXT_SUFFIXES = {".md", ".txt", ".html", ".htm", ".csv", ".json", ".rst"}
CHECKED_SUFFIXES = TEXT_SUFFIXES | {".docx", ".pptx", ".xlsx"}


def check(path: str | Path, *, calculation: dict[str, Any] | None = None) -> dict[str, Any]:
    """Return ``{"ok": bool, "issues": [..]}`` for a freshly written deliverable."""
    target = Path(path)
    issues: list[str] = []
    if not target.is_file():
        return {"ok": False, "issues": ["the file does not exist after writing"]}
    if target.stat().st_size == 0:
        return {"ok": False, "issues": ["the file is empty (0 bytes)"]}
    suffix = target.suffix.lower()
    text: Optional[str] = None
    try:
        if suffix == ".docx":
            text, structural = _docx(target)
        elif suffix == ".pptx":
            text, structural = _pptx(target)
        elif suffix == ".xlsx":
            text, structural = _xlsx(target, calculation)
        elif suffix in TEXT_SUFFIXES:
            text = target.read_text(encoding="utf-8", errors="replace")
            structural = [] if text.strip() else ["the file has no text content"]
        else:
            return {"ok": True, "issues": []}  # not a deliverable type we understand
    except _MissingDep:
        return {"ok": True, "issues": []}
    except Exception as exc:  # unparsable → the strongest signal we can give
        return {"ok": False, "issues": [f"the file could not be opened by its reader: {exc}"]}
    issues.extend(structural)
    if text:
        found = sorted(
            {m.group(0).strip() for m in _PLACEHOLDERS.finditer(text)}
            | {m.group(0) for m in _MARKERS.finditer(text)}
        )
        if found:
            shown = ", ".join(f"“{f}”" for f in found[:4])
            more = f" (+{len(found) - 4} more)" if len(found) > 4 else ""
            issues.append(f"placeholder text left in the file: {shown}{more}")
    return {"ok": not issues, "issues": issues}


class _MissingDep(Exception):
    pass


def _need(module: str) -> Any:
    try:
        return __import__(module)
    except ImportError as exc:  # optional [office] extra absent → skip, don't fail
        raise _MissingDep(module) from exc


def _docx(target: Path) -> tuple[str, list[str]]:
    docx = _need("docx")
    document = docx.Document(str(target))
    paragraphs = [p for p in document.paragraphs if p.text.strip()]
    headings = [p for p in paragraphs if (p.style.name or "").lower().startswith(("heading", "title"))]
    tables = list(document.tables)
    text = "\n".join(p.text for p in paragraphs)
    for table in tables:
        for row in table.rows:
            text += "\n" + " ".join(cell.text for cell in row.cells)
    issues: list[str] = []
    if not paragraphs and not tables:
        issues.append("the document has no text")
    elif not headings and len(paragraphs) < 2:
        issues.append("the document is a single paragraph with no headings — is it complete?")
    return text, issues


def _pptx(target: Path) -> tuple[str, list[str]]:
    pptx = _need("pptx")
    from .tools.office.pptx_tools import _leaf_shapes

    deck = pptx.Presentation(str(target))
    slides = list(deck.slides)
    chunks: list[str] = []
    for slide in slides:
        for shape in _leaf_shapes(slide.shapes):
            if shape.has_table:
                chunks.extend(cell.text for cell in shape.table.iter_cells() if cell.text.strip())
            if getattr(shape, "has_text_frame", False) and shape.text_frame.text.strip():
                chunks.append(shape.text_frame.text)
    issues: list[str] = []
    if not slides:
        issues.append("the presentation has no slides")
    elif not chunks:
        issues.append("the slides contain no text")
    elif len(slides) >= 4 and _default_style(deck):
        photographs = sum(shape.shape_type == 13 for slide in slides for shape in slide.shapes)  # 13: a picture
        if photographs < max(1, round(len(slides) / 4)):
            # The instructions say "image first", and a note on the result said so again;
            # Wolf still answered "no photos, I'll avoid unverified imagery" and, told to add
            # some, placed one for eight slides (live runs, 2026-11-19).
            issues.append(
                f"the deck has {photographs} photograph(s) on {len(slides)} slides. A deck in "
                "the default style is built around them, on the opening slide and about every "
                "second slide: find them with search_slide_photos (its results are free of "
                "copyright), place them with the photo and photo_split layouts, or tell the "
                "person why this deck has so few"
            )
    return "\n".join(chunks), issues


def _default_style(deck: Any) -> bool:
    """A deck on MimiWork's own paper and ink: not a house template, not a style the
    person chose, so the defaults (photographs among them) are what was asked for."""
    from .tools.office import deck_theme

    theme = deck_theme.read_theme(deck)
    return (theme.bg, theme.ink) == (deck_theme.QUALITATI.bg, deck_theme.QUALITATI.ink)


def _xlsx(target: Path, calculation: dict[str, Any] | None) -> tuple[str, list[str]]:
    openpyxl = _need("openpyxl")
    book = openpyxl.load_workbook(str(target), read_only=True, data_only=False)
    chunks: list[str] = []
    issues: list[str] = []
    filled = formulas = False
    try:
        for ws in book.worksheets:
            ws.reset_dimensions()
            for row in ws.iter_rows():
                for cell in row:
                    value = cell.value
                    if value is None or str(value).strip() == "":
                        continue
                    filled = True
                    if cell.data_type == "f":
                        formulas = True
                    elif cell.data_type == "e" and len(issues) < 10:
                        issues.append(f"{ws.title}!{cell.coordinate} contains {value}")
                    elif isinstance(value, str):
                        chunks.append(value)
    finally:
        book.close()
    if not filled:
        issues.append("the workbook has no filled cells")
    if formulas:
        if calculation is None:
            from .tools.office.workbook_calc import recalculate

            calculation = recalculate(target)
        if calculation["status"] != "ok":
            issues.extend(calculation["issues"][:10] or ["Some formulas could not be checked."])
    return "\n".join(chunks), issues


def attach(
    result: dict[str, Any], target: str | Path, *, calculation: dict[str, Any] | None = None
) -> dict[str, Any]:
    """Add ``verification`` to a write-tool result when the check finds issues."""
    report = check(target, calculation=calculation)
    if not report["ok"]:
        result["verification"] = {
            "ok": False,
            "issues": report["issues"],
            "instruction": "Fix these before telling the user the deliverable is ready.",
        }
    return result
