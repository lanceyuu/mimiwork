"""Edit text in a copy of the original PowerPoint package, keeping unrelated parts intact."""

from __future__ import annotations

import os
import re
import tempfile
from pathlib import Path
from zipfile import BadZipFile, ZipFile

from ._common import require

_TABLE = ".//a:tbl/a:tr/a:tc/a:txBody/a:p"
_PARAGRAPHS = {
    "slide": ".//p:sp/p:txBody/a:p | " + _TABLE,
    "table": _TABLE,
    "notes": './/p:sp[p:nvSpPr/p:nvPr/p:ph[@type="body"]]/p:txBody/a:p',
}


def _runs(part, scope):
    from pptx.oxml.ns import qn

    # A line break or live field (e.g. the slide number) separates editable spans.
    for paragraph in part._element.xpath(_PARAGRAPHS[scope]):
        group = []
        for child in paragraph:
            node = child.find(qn("a:t")) if child.tag == qn("a:r") else None
            if node is not None:
                if node.text:
                    group.append(node)
            elif group:
                yield group
                group = []
        if group:
            yield group


def _replace(nodes, start, old, new):
    # Keep common text in its original runs, including any hyperlink and styling.
    prefix = len(os.path.commonprefix((old, new)))
    suffix = len(os.path.commonprefix((old[prefix:][::-1], new[prefix:][::-1])))
    first, last = start + prefix, start + len(old) - suffix
    change = new[prefix:len(new) - suffix]
    pos = 0
    for node in nodes:
        text = node.text or ""
        end = pos + len(text)
        if first == last:
            # At a run boundary an insertion belongs to the matched text.
            if pos <= first < end or (prefix and first == end):
                node.text = text[:first - pos] + change + text[first - pos:]
                return
        elif pos < last and end > first:
            # Divide a replacement across the affected styled runs in their old proportions.
            lo, hi = max(first, pos), min(last, end)
            left = (lo - first) * len(change) // (last - first)
            right = (hi - first) * len(change) // (last - first)
            node.text = text[:lo - pos] + change[left:right] + text[hi - pos:]
        pos = end
        if first != last and pos >= last:
            break


def _apply(deck, edits):
    # Presentation.slides renames parts by ordinal. A reordered deck may still
    # refer to slide7.xml as its first slide, so use the original relationships.
    ids = deck._element.sldIdLst
    if ids is None:
        raise ValueError("This presentation has no slides to edit.")
    changed = {}
    slides = set()
    count = 0
    for i, edit in enumerate(edits, 1):
        if not isinstance(edit, dict) or set(edit) - {"slide", "scope", "old", "new", "all_matches", "occurrence"}:
            raise ValueError(f"Edit {i} must specify slide, old, new and only the documented options.")
        number = edit.get("slide")
        if type(number) is not int or not 1 <= number <= len(ids):
            raise ValueError(f"Edit {i} needs a slide number between 1 and {len(ids)}.")
        old, new = edit.get("old"), edit.get("new")
        if not isinstance(old, str) or not old or not isinstance(new, str) or old == new:
            raise ValueError(f"Edit {i} needs nonempty old text and different new text.")
        if any(c in old or c in new for c in ("\n", "\r", "\t")):
            raise ValueError(f"Edit {i} must be within one line. Use separate edits for separate lines.")
        scope = edit.get("scope", "slide")
        occurrence, all_matches = edit.get("occurrence"), edit.get("all_matches", False)
        if not isinstance(scope, str) or scope not in _PARAGRAPHS:
            raise ValueError(f"Edit {i} needs slide, table or notes as its scope.")
        if not isinstance(all_matches, bool) or (
            occurrence is not None and (type(occurrence) is not int or occurrence < 1 or all_matches)
        ):
            raise ValueError(f"Edit {i} can select one occurrence starting at 1 or set all_matches to true.")
        part = deck.part.related_part(ids[number - 1].rId)
        if scope == "notes":
            if not part.has_notes_slide:
                raise ValueError(f"Slide {number} has no speaker notes to edit.")
            part = part.notes_slide.part
        matches = [
            (group, match.start())
            for group in _runs(part, scope)
            for match in re.finditer(re.escape(old), "".join(node.text for node in group))
        ]
        if not matches or (occurrence and occurrence > len(matches)):
            raise ValueError(
                f"Edit {i} could not find that match on slide {number} ({scope}). "
                "Check the exact text with read_presentation."
            )
        if occurrence:
            matches = [matches[occurrence - 1]]
        elif len(matches) > 1 and not all_matches:
            raise ValueError(
                f"Edit {i} matched {len(matches)} places on slide {number} ({scope}). "
                "Specify a longer phrase, choose an occurrence or set all_matches to true."
            )
        for group, start in reversed(matches):
            _replace(group, start, old, new)
        changed[str(part.partname).lstrip("/")] = part
        slides.add(number)
        count += len(matches)
    return changed, sorted(slides), count


def edit_copy(source: Path, target: Path, edits: list) -> dict:
    pptx = require("pptx", "python-pptx")
    if source.suffix.lower() != ".pptx" or target.suffix.lower() != ".pptx":
        raise ValueError("Choose .pptx files for both the original and the new copy.")
    if source == target or target.exists():
        raise ValueError("Choose a new path for the edited copy. Existing files are kept intact.")
    if not isinstance(edits, list) or not edits:
        raise ValueError("Provide at least one text edit.")
    if not source.is_file():
        raise FileNotFoundError(source.name)

    try:
        with source.open("rb") as stream, ZipFile(stream) as package:
            names = package.namelist()
            if len(names) != len(set(names)) or any(n.startswith("_xmlsignatures/") for n in names):
                raise ValueError("Choose an unsigned presentation without duplicate parts.")
            deck = pptx.Presentation(stream)
            changed, slides, count = _apply(deck, edits)
            if not changed.keys() <= set(names):
                raise ValueError("The presentation has missing slide parts.")
            target.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=target.parent, prefix=".mimi-edit-") as work:
                staged = Path(work) / "edited.pptx"
                # python-pptx's normal save can drop package members it doesn't understand.
                with ZipFile(staged, "w") as out:
                    out.comment = package.comment
                    for entry in package.infolist():
                        part = changed.get(entry.filename)
                        out.writestr(entry, part.blob if part is not None else package.read(entry))
                pptx.Presentation(staged)
                # Publish only a complete, readable copy. Never replace a concurrently arrived file.
                os.link(staged, target)
    except (BadZipFile, KeyError, AttributeError, SyntaxError, RuntimeError) as exc:
        raise ValueError("Could not read the slide structure. Try a valid, unencrypted .pptx file.") from exc
    return {"slides_edited": slides, "replacements": count, "bytes": target.stat().st_size}
