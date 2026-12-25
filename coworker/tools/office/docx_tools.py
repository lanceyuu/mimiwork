"""Word documents — read, write, and edit .docx deliverables.

The model cannot emit valid OOXML, but it emits structured JSON reliably, so writing goes
through a small document IR (``heading`` / ``paragraph`` / ``bullet`` / ``table`` /
``page_break``) rather than raw markup.

Reading mirrors ``tools/files.py``: blocks are **numbered** so the model can cite "block 12"
and then edit exactly that block. ``edit_document`` mutates paragraphs in place through
python-docx, so styles, headers, numbering, and everything the model never saw survive the
edit — the failure mode of "rewrite the whole file" is losing all of it.
"""

from __future__ import annotations

import re
from typing import Any, Optional

from ... import deliverable_check
from ._common import MAX_TEXT_CHARS, clip, decorate, guard, require
from .paths import context_roots, display_path, resolve_read, resolve_write

_DEFAULT_LIMIT = 200
# A single page must fit below the tool spill threshold even as escaped Unicode.
_CELL_PAGE = 4096

_BLOCK_SHAPE = {
    "type": "object",
    "properties": {
        "type": {
            "type": "string",
            "enum": ["heading", "paragraph", "bullet", "numbered", "table", "page_break"],
            "description": "Block kind.",
        },
        "text": {"type": "string", "description": "Text for non-table blocks."},
        "level": {
            "type": "integer",
            "description": "Heading level 1-9 (heading blocks only; default 1).",
        },
        "rows": {
            "type": "array",
            "description": "Table blocks only: a list of rows, each a list of cell strings.",
            "items": {"type": "array", "items": {"type": "string"}},
        },
        "header": {
            "type": "boolean",
            "description": "Table blocks only: style the first row as a header (default true).",
        },
    },
    "required": ["type"],
}

_WRITE_SCHEMA = {
    "type": "function",
    "function": {
        "name": "write_document",
        "description": (
            "Create or overwrite a Word (.docx) document from structured blocks. Use this for "
            "any Word deliverable — do NOT write a script to do it. Pass append=true to add "
            "blocks to an existing document instead of replacing it."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "path": {
                    "type": "string",
                    "description": "Destination .docx path, relative to the workspace.",
                },
                "blocks": {
                    "type": "array",
                    "description": "Document content, in order.",
                    "items": _BLOCK_SHAPE,
                },
                "append": {
                    "type": "boolean",
                    "description": "Append to an existing document (default false = overwrite).",
                },
            },
            "required": ["path", "blocks"],
        },
    },
}

_READ_SCHEMA = {
    "type": "function",
    "function": {
        "name": "read_document",
        "description": (
            "Read a Word (.docx) document as numbered blocks (headings, paragraphs, bullets, "
            "tables). Use the returned block index with edit_document. Pass start for more "
            "blocks. For long table cells, pass each next_cells entry as cell to continue "
            "reading its text. Read-only."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "The .docx file to read."},
                "start": {
                    "type": "integer",
                    "description": "First block index to return, 0-based (default 0).",
                },
                "limit": {
                    "type": "integer",
                    "description": f"How many blocks (default {_DEFAULT_LIMIT}).",
                },
                "cell": {
                    "type": "object",
                    "description": "Read only one table cell from a character offset. All indices start at zero.",
                    "properties": {
                        key: {"type": "integer", "minimum": 0}
                        for key in ("block", "row", "column", "offset")
                    },
                    "required": ["block", "row", "column", "offset"],
                },
                "revisions": {
                    "type": "boolean",
                    "description": (
                        "Also list pending tracked changes (author, deleted/inserted text) "
                        "under `revisions`."
                    ),
                },
            },
            "required": ["path"],
        },
    },
}

_REVISE_SCHEMA = {
    "type": "function",
    "function": {
        "name": "revise_document",
        "description": (
            "Revise text blocks of an existing Word document as TRACKED CHANGES (Word's "
            "Review ▸ Track Changes): the old text stays as a deletion and the new text is an "
            "insertion, both attributed to Mimi, so the user accepts or rejects each change in "
            "Word. Use this for documents the user wrote or that others will review; use "
            "edit_document only for direct, silent edits to your own drafts. Read the document "
            "first to get block indexes. The result lists every change as before → after with "
            "your reason — repeat that list to the user in plain language."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "The .docx file to revise."},
                "edits": {
                    "type": "array",
                    "description": "Revisions to apply.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "index": {
                                "type": "integer",
                                "description": "Block index from read_document.",
                            },
                            "text": {
                                "type": "string",
                                "description": "The replacement text for the whole block.",
                            },
                            "reason": {
                                "type": "string",
                                "description": (
                                    "One plain-language sentence on why (e.g. 'tightened the "
                                    "claim to what the data supports')."
                                ),
                            },
                        },
                        "required": ["index", "text"],
                    },
                },
            },
            "required": ["path", "edits"],
        },
    },
}

_EDIT_SCHEMA = {
    "type": "function",
    "function": {
        "name": "edit_document",
        "description": (
            "Replace the text of specific blocks in an existing Word document, in place. "
            "Styles, headers, and the rest of the document are preserved. Read the document "
            "first to get block indexes."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "The .docx file to edit."},
                "edits": {
                    "type": "array",
                    "description": "Replacements to apply.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "index": {
                                "type": "integer",
                                "description": "Block index from read_document.",
                            },
                            "text": {"type": "string", "description": "Replacement text."},
                        },
                        "required": ["index", "text"],
                    },
                },
            },
            "required": ["path", "edits"],
        },
    },
}


def _style_of(paragraph: Any) -> tuple[str, int]:
    """Map a python-docx paragraph style back onto the IR (kind, heading level)."""
    name = (getattr(paragraph.style, "name", "") or "").strip()
    if name.startswith("Heading"):
        tail = name.replace("Heading", "").strip()
        return "heading", int(tail) if tail.isdigit() else 1
    if name.startswith("List Bullet"):
        return "bullet", 0
    if name.startswith("List Number"):
        return "numbered", 0
    return "paragraph", 0


def _add_block(document: Any, block: Any) -> None:
    if not isinstance(block, dict):
        raise ValueError(f"each block must be an object, got {type(block).__name__}")
    kind = str(block.get("type") or "paragraph").lower()
    text = str(block.get("text") or "")

    if kind == "heading":
        level = block.get("level", 1)
        level = level if isinstance(level, int) and 1 <= level <= 9 else 1
        document.add_heading(text, level=level)
    elif kind == "paragraph":
        document.add_paragraph(text)
    elif kind == "bullet":
        document.add_paragraph(text, style="List Bullet")
    elif kind == "numbered":
        document.add_paragraph(text, style="List Number")
    elif kind == "page_break":
        document.add_page_break()
    elif kind == "table":
        rows = block.get("rows") or []
        if not rows:
            raise ValueError("a table block needs a non-empty 'rows' list")
        width = max(len(r) for r in rows)
        table = document.add_table(rows=len(rows), cols=width)
        table.style = "Table Grid"
        for r, row in enumerate(rows):
            for c in range(width):
                value = row[c] if c < len(row) else ""
                table.cell(r, c).text = "" if value is None else str(value)
        if block.get("header", True) and rows:
            for cell in table.rows[0].cells:
                for para in cell.paragraphs:
                    for run in para.runs:
                        run.bold = True
    else:
        raise ValueError(
            f"unknown block type {kind!r}; expected one of: heading, paragraph, bullet, "
            "numbered, table, page_break"
        )


# -- tracked changes (WordprocessingML revisions) ---------------------------------------------
# A revision is marked word by word: the words that stay are left alone, a changed word
# becomes <w:del> (its w:t → w:delText) followed by <w:ins> carrying the formatting of the
# run it replaces — what a person's Track Changes produces. Word, LibreOffice and Pages all
# render these as review marks with accept/reject. Ids must be unique per document.
_REV_AUTHOR = "Mimi"


def _revision_stamp() -> str:
    import datetime as _dt

    return _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _para_text(para: Any) -> str:
    """The paragraph's ACCEPTED text: every w:t under it (runs inside <w:ins> included),
    never w:delText. python-docx's `.text` reads direct runs only, so a revised paragraph
    would otherwise read as empty and vanish from the block index."""
    from docx.oxml.ns import qn

    return "".join((t.text or "") for t in para._element.iter(qn("w:t")))


def _indexed_blocks(document: Any) -> list[Any]:
    """The block index space read_document exposes: non-empty paragraphs + tables (None)."""
    indexed: list[Any] = []
    paragraphs = {p._element: p for p in document.paragraphs}
    tables = {t._element: t for t in document.tables}
    for child in document.element.body.iterchildren():
        if child in paragraphs:
            para = paragraphs[child]
            if _para_text(para).strip():
                indexed.append(para)
        elif child in tables:
            indexed.append(None)
    return indexed


def _next_revision_id(document: Any) -> int:
    from docx.oxml.ns import qn

    highest = 0
    # Word numbers formatting changes from the same pool as insertions and deletions.
    for tag in ("w:ins", "w:del", "w:rPrChange", "w:pPrChange"):
        for el in document.element.body.iter(qn(tag)):
            try:
                highest = max(highest, int(el.get(qn("w:id")) or 0))
            except ValueError:
                continue
    return highest + 1


# A word (or a punctuation mark) with the spaces after it, so a space never counts as
# "unchanged" between two changed words and splits one edit into confetti.
_TOKEN = re.compile(r"\w+\s*|[^\w\s]\s*|\s+")


def _word_ops(old: str, new: str) -> Optional[list[tuple[str, int, int, int, int]]]:
    """difflib opcodes over words, mapped back to character offsets. None when the two
    texts share no word — a rewritten paragraph reads better as one replacement."""
    from difflib import SequenceMatcher

    a, b = _TOKEN.findall(old), _TOKEN.findall(new)
    raw = SequenceMatcher(None, a, b, autojunk=False).get_opcodes()
    # A single kept word between two changes is folded into one change: "the" surviving
    # in the middle of a rewritten clause is noise to a reviewer, not information. So are
    # two or three of them when far more changed on both sides, up to the end of a sentence.
    def noise(before: list, kept: list, after: Any) -> bool:
        n = kept[2] - kept[1]
        changed = sum(max(op[2] - op[1], op[4] - op[3]) for op in (before, after))
        return n == 1 or (n <= 3 and changed >= 4 * n and not re.search(r"[.!?。！？]", "".join(a[kept[1] : kept[2]])))

    ops: list[list] = []
    for op in raw:
        tag, i1, i2, j1, j2 = op
        if ops and tag != "equal" and ops[-1][0] == "equal" and len(ops) >= 2 and ops[-2][0] != "equal" and noise(ops[-2], ops[-1], op):
            ops.pop()
            prev = ops.pop()
            ops.append(["replace", prev[1], i2, prev[3], j2])
        elif ops and tag != "equal" and ops[-1][0] != "equal":
            prev = ops.pop()
            ops.append(["replace", prev[1], i2, prev[3], j2])
        else:
            ops.append(list(op))
    if not any(
        tag == "equal" and any(re.search(r"\w", a[k]) for k in range(i1, i2))
        for tag, i1, i2, _, _ in ops
    ):
        return None
    pa = [0]
    for tok in a:
        pa.append(pa[-1] + len(tok))
    pb = [0]
    for tok in b:
        pb.append(pb[-1] + len(tok))
    return [(tag, pa[i1], pa[i2], pb[j1], pb[j2]) for tag, i1, i2, j1, j2 in ops]


def _revision(tag: str, rev_id: int, stamp: str) -> Any:
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    el = OxmlElement(tag)
    el.set(qn("w:id"), str(rev_id))
    el.set(qn("w:author"), _REV_AUTHOR)
    el.set(qn("w:date"), stamp)
    return el


def _text_run(text: str, rpr: Any) -> Any:
    import copy

    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    run = OxmlElement("w:r")
    if rpr is not None:
        run.append(copy.deepcopy(rpr))
    t = OxmlElement("w:t")
    t.set(qn("xml:space"), "preserve")
    t.text = text
    run.append(t)
    return run


def _live_runs(p: Any) -> list[Any]:
    from docx.oxml.ns import qn

    # Live runs = direct children plus runs inside earlier <w:ins> (a second revision of the
    # same paragraph revises the previously inserted text); runs already under <w:del> stay.
    return [
        r
        for r in p.iter(qn("w:r"))
        if r.getparent() is p or r.getparent().tag == qn("w:ins")
    ]


def word_level_ok(para: Any, new_text: str) -> bool:
    """Whether _track_replacement marks only the changed words, keeping each run's
    formatting, instead of replacing the paragraph whole."""
    # ponytail: entries with links, tabs or symbols are suggestion-only until
    # _track_replacement splits runs inside w:hyperlink, w:smartTag, w:fldSimple and
    # w:customXml, and keeps tabs.
    from docx.oxml.ns import qn

    runs = _live_runs(para._element)
    # Only runs made of text can be split at a word. Anything else in a run (a tab, a
    # break, a picture, a field), or text outside the live runs (a hyperlink), means the
    # paragraph is replaced whole.
    if not runs or not all(child.tag in (qn("w:rPr"), qn("w:t")) for r in runs for child in r):
        return False
    old_text = "".join((t.text or "") for r in runs for t in r.findall(qn("w:t")))
    return old_text == _para_text(para) and _word_ops(old_text, new_text) is not None


def _track_replacement(para: Any, new_text: str, *, rev_id: int, stamp: str) -> int:
    """Mark how the paragraph's text differs from `new_text` as tracked changes, word by
    word. Returns the next free revision id."""
    import copy

    from docx.oxml.ns import qn

    p = para._element
    runs = _live_runs(p)
    old_text = "".join((t.text or "") for r in runs for t in r.findall(qn("w:t")))
    ops = _word_ops(old_text, new_text) if word_level_ok(para, new_text) else None
    if ops is None:
        ops = [("replace", 0, len(old_text), 0, len(new_text))] if runs else [
            ("insert", 0, 0, 0, len(new_text))
        ]
    # Which run each character of the old text came from.
    spans: list[tuple[int, int, Any]] = []
    pos = 0
    for r in runs:
        n = sum(len(t.text or "") for t in r.findall(qn("w:t")))
        spans.append((pos, pos + n, r))
        pos += n

    def rpr_at(i: int) -> Any:
        # The formatting of the run a new word lands in: the run holding the character
        # before it, else the first run.
        for a, b, r in spans:
            if a <= max(i - 1, 0) < b or (a == b == i):
                return r.find(qn("w:rPr"))
        return runs[0].find(qn("w:rPr")) if runs else None

    def top(r: Any) -> Any:
        return r if r.getparent() is p else r.getparent()

    # Each piece goes right before the run it came from, so what sits between the runs
    # (an earlier <w:del>, a bookmark) keeps its place; inserted words follow the piece
    # placed last. `last` is that piece.
    last: Optional[Any] = None

    def place(el: Any, source: Any = None) -> None:
        nonlocal last
        if source is not None:
            top(source).addprevious(el)
        elif last is not None:
            last.addnext(el)
        elif runs:
            top(runs[0]).addprevious(el)
        else:
            p.append(el)
        last = el

    def pieces(a: int, b: int, deleted: bool) -> list[tuple[Any, Any]]:
        nonlocal rev_id
        out: list[tuple[Any, Any]] = []
        for s, e, r in spans:
            lo, hi = max(a, s), min(b, e)
            if lo >= hi:
                continue
            frag = _text_run(old_text[lo:hi], r.find(qn("w:rPr")))
            if deleted:
                frag.find(qn("w:t")).tag = qn("w:delText")
            elif r.getparent().tag == qn("w:ins"):
                # A word kept from an earlier insertion stays an insertion.
                keep = copy.deepcopy(r.getparent())
                # Each piece of a split insertion is a revision of its own, and the
                # format wants every revision's id unique in the document.
                keep.set(qn("w:id"), str(rev_id))
                rev_id += 1
                for child in list(keep):
                    keep.remove(child)
                keep.append(frag)
                frag = keep
            out.append((frag, r))
        return out

    for tag, i1, i2, j1, j2 in ops:
        if tag == "equal":
            for frag, r in pieces(i1, i2, deleted=False):
                place(frag, r)
            continue
        if tag in ("delete", "replace") and i2 > i1:
            deletion = None
            for frag, r in pieces(i1, i2, deleted=True):
                earlier = r.getparent() if r.getparent().tag == qn("w:ins") else None
                # Taking back our own pending words leaves no trace, as in Word: struck
                # through they would pass for the author's and stay after "Reject all".
                if earlier is not None and earlier.get(qn("w:author")) == _REV_AUTHOR:
                    continue
                if deletion is None or earlier is not None:
                    deletion = _revision("w:del", rev_id, stamp)
                    rev_id += 1
                    if earlier is None:
                        place(deletion, r)
                    else:  # somebody else's suggestion, struck but still theirs
                        theirs = copy.deepcopy(earlier)
                        for child in list(theirs):
                            theirs.remove(child)
                        theirs.set(qn("w:id"), str(rev_id))
                        rev_id += 1
                        theirs.append(deletion)
                        place(theirs, r)
                deletion.append(frag)
                if earlier is not None:
                    deletion = None
        if tag in ("insert", "replace") and j2 > j1:
            insertion = _revision("w:ins", rev_id, stamp)
            rev_id += 1
            insertion.append(_text_run(new_text[j1:j2], rpr_at(i1)))
            place(insertion)

    # Drop the old runs (and any earlier <w:ins> they emptied).
    for r in runs:
        parent = r.getparent()
        parent.remove(r)
        if parent is not p and len(parent) == 0:
            parent.getparent().remove(parent)
    return rev_id


def _list_revisions(document: Any) -> list[dict[str, Any]]:
    """Pending tracked changes, in read_document's index space: {index, author, deleted, inserted}."""
    from docx.oxml.ns import qn

    def pieces(p: Any, change: str, text: str) -> str:
        """Apart where unchanged words stand between them: run together, correct markup reads
        as if the changes overlapped."""
        found, apart = [""], False
        for el in p:
            if el.tag == qn(change):
                words = "".join(t.text or "" for t in el.iter(qn(text)))
                if apart and found[-1]:
                    found.append("")
                found[-1] += words
                apart = False
            elif el.tag == qn("w:r"):
                apart = True
        return " … ".join(piece.strip() for piece in found) if len(found) > 1 else found[0]

    out: list[dict[str, Any]] = []
    for index, para in enumerate(_indexed_blocks(document)):
        if para is None:
            continue
        p = para._element
        dels = p.findall(qn("w:del"))
        inss = p.findall(qn("w:ins"))
        if not dels and not inss:
            continue
        deleted, inserted = pieces(p, "w:del", "w:delText"), pieces(p, "w:ins", "w:t")
        author = next(
            (el.get(qn("w:author")) for el in (dels + inss) if el.get(qn("w:author"))),
            "",
        )
        out.append(
            {
                "index": index,
                "author": author,
                "deleted": clip(deleted, 400),
                "inserted": clip(inserted, 400),
            }
        )
    return out


def apply_tracked_revisions(target: Any, edits: list) -> dict[str, Any]:
    """Write `edits` ({index, text, reason}) into the .docx at `target` as tracked changes.
    The one writer behind revise_document and the References panel's Write button."""
    docx = require("docx", "python-docx")
    if not isinstance(edits, list) or not edits:
        raise ValueError("'edits' must be a non-empty list")
    document = docx.Document(str(target))
    indexed = _indexed_blocks(document)
    next_id = _next_revision_id(document)
    stamp = _revision_stamp()
    changes: list[dict[str, Any]] = []
    for edit in edits:
        if not isinstance(edit, dict):
            raise ValueError("each edit must be an object with 'index' and 'text'")
        index = edit.get("index")
        if not isinstance(index, int) or not 0 <= index < len(indexed):
            raise ValueError(
                f"block index {index!r} is out of range (document has {len(indexed)} blocks)"
            )
        para = indexed[index]
        if para is None:
            raise ValueError(f"block {index} is a table; revise_document only revises text blocks")
        before = _para_text(para)
        after = str(edit.get("text") or "")
        if before == after:
            continue  # nothing to track
        next_id = _track_replacement(para, after, rev_id=next_id, stamp=stamp)
        changes.append(
            {
                "index": index,
                "before": clip(before, 400),
                "after": clip(after, 400),
                "reason": str(edit.get("reason") or "").strip(),
            }
        )
    document.save(str(target))
    return {"applied": len(changes), "changes": changes}


def docx_tools(context: Any) -> list:
    roots = context_roots(context)

    @guard
    def write_document(path: str, blocks: list, append: bool = False) -> dict[str, Any]:
        docx = require("docx", "python-docx")
        target = resolve_write(path, roots)
        if not isinstance(blocks, list):
            raise ValueError("'blocks' must be a list of block objects")

        if append and target.is_file():
            document = docx.Document(str(target))
        else:
            document = docx.Document()
        for block in blocks:
            _add_block(document, block)

        target.parent.mkdir(parents=True, exist_ok=True)
        document.save(str(target))
        return deliverable_check.attach({
            "path": display_path(target, roots),
            "blocks_written": len(blocks),
            "appended": bool(append),
            "bytes": target.stat().st_size,
        }, target)

    @guard
    def read_document(
        path: str, start: int = 0, limit: int = _DEFAULT_LIMIT, revisions: bool = False,
        cell: dict | None = None,
    ) -> dict[str, Any]:
        docx = require("docx", "python-docx")
        target = resolve_read(path, roots)
        if not target.is_file():
            raise FileNotFoundError(display_path(target, roots))

        document = docx.Document(str(target))
        if cell is not None:
            if not isinstance(cell, dict) or any(
                type(cell.get(k)) is not int or cell[k] < 0 for k in ("block", "row", "column", "offset")
            ):
                raise ValueError("Use the block, row, column and offset from next_cells.")
            # Use the same nonempty paragraph and table numbering as edit_document.
            indexed = _indexed_blocks(document)
            index = cell["block"]
            if index >= len(indexed) or indexed[index] is not None:
                raise ValueError("Choose the block index of a table.")
            table = document.tables[indexed[:index].count(None)]
            try:
                text = table.rows[cell["row"]].cells[cell["column"]].text.strip()
            except IndexError:
                raise ValueError("Choose a row and column in this table.") from None
            offset = cell["offset"]
            end = offset + _CELL_PAGE
            return {
                "path": display_path(target, roots), "cell": cell, "text": text[offset:end],
                "total_chars": len(text), "next_cells": [{**cell, "offset": end}] if end < len(text) else [],
            }
        # Walk the body in document order so a table between two paragraphs keeps its place;
        # python-docx's .paragraphs / .tables are separate sequences and lose the interleaving.
        blocks: list[dict[str, Any]] = []
        body = document.element.body
        paragraphs = {p._element: p for p in document.paragraphs}
        tables = {t._element: t for t in document.tables}
        for child in body.iterchildren():
            if child in paragraphs:
                para = paragraphs[child]
                text = _para_text(para).strip()  # accepted view of any tracked changes
                if not text:
                    continue
                kind, level = _style_of(para)
                entry: dict[str, Any] = {"type": kind, "text": clip(text, MAX_TEXT_CHARS)}
                if kind == "heading":
                    entry["level"] = level
                blocks.append(entry)
            elif child in tables:
                blocks.append({"type": "table", "table": tables[child]})

        total = len(blocks)
        begin = start if isinstance(start, int) and start > 0 else 0
        count = limit if isinstance(limit, int) and limit > 0 else _DEFAULT_LIMIT
        window = blocks[begin : begin + count]
        for offset, block in enumerate(window):
            block["index"] = begin + offset
            if block["type"] == "table":
                rows = []
                for r, row in enumerate(block.pop("table").rows):
                    values = []
                    for c, item in enumerate(row.cells):
                        text = item.text.strip()
                        values.append(text[:_CELL_PAGE])
                        if len(text) > _CELL_PAGE:
                            block.setdefault("next_cells", []).append({
                                "block": block["index"], "row": r, "column": c, "offset": _CELL_PAGE,
                            })
                    rows.append(values)
                block["rows"] = rows

        result: dict[str, Any] = {
            "path": display_path(target, roots),
            "total_blocks": total,
            "blocks": window,
        }
        if revisions:
            result["revisions"] = _list_revisions(document)
        end = begin + len(window)
        if end < total:
            result["note"] = (
                f"showing blocks {begin}-{end - 1} of {total}; "
                f"call again with start={end} to continue"
            )
        return result

    @guard
    def edit_document(path: str, edits: list) -> dict[str, Any]:
        docx = require("docx", "python-docx")
        from docx.oxml.ns import qn

        target = resolve_write(path, roots)
        if not target.is_file():
            raise FileNotFoundError(display_path(target, roots))
        if not isinstance(edits, list) or not edits:
            raise ValueError("'edits' must be a non-empty list")

        document = docx.Document(str(target))
        # The very numbering read_document shows. Counting here with para.text skipped a
        # paragraph that was tracked as a whole, and each later edit hit its neighbour.
        indexed = _indexed_blocks(document)
        applied, tracked = 0, []
        for edit in edits:
            if not isinstance(edit, dict):
                raise ValueError("each edit must be an object with 'index' and 'text'")
            index = edit.get("index")
            if not isinstance(index, int) or not 0 <= index < len(indexed):
                raise ValueError(
                    f"block index {index!r} is out of range (document has {len(indexed)} blocks)"
                )
            para = indexed[index]
            if para is None:
                raise ValueError(f"block {index} is a table; edit_document only edits text blocks")
            text = str(edit.get("text") or "")
            if any(para._element.find(qn(tag)) is not None for tag in ("w:ins", "w:del")):
                # Overwriting would mix the new text with the pending changes and lose what
                # the author wrote, which they can still get back by rejecting them.
                _track_replacement(para, text, rev_id=_next_revision_id(document), stamp=_revision_stamp())
                tracked.append(index)
            elif para.runs:
                # Write into the first run so its formatting (font, bold, size) is kept, and
                # empty the rest, a link's text too: para.runs does not list it.
                first = para.runs[0]
                first.text = text
                own = set(first._element.iter(qn("w:t")))
                for extra in para.runs[1:]:
                    extra.text = ""
                for t in para._element.iter(qn("w:t")):
                    if t not in own:
                        t.text = ""
            else:
                para.text = text
            applied += 1

        document.save(str(target))
        out: dict[str, Any] = {"path": display_path(target, roots), "edited": applied}
        if tracked:
            out["tracked"] = tracked
            out["note"] = "The blocks under 'tracked' already had tracked changes, so these edits are tracked too."
        return out

    @guard
    def revise_document(path: str, edits: list) -> dict[str, Any]:
        require("docx", "python-docx")
        target = resolve_write(path, roots)
        if not target.is_file():
            raise FileNotFoundError(display_path(target, roots))
        result = apply_tracked_revisions(target, edits)
        return {
            "path": display_path(target, roots),
            **result,
            "note": "Nothing was changed: these paragraphs already read exactly like that." if not result["applied"] else (
                "Changes are tracked — the user accepts or rejects them in Word "
                "(Review ▸ Track Changes). Tell the user what changed and why, in plain language."
            ),
        }

    return [
        decorate(
            write_document,
            name="write_document",
            schema=_WRITE_SCHEMA,
            risk="medium",
            capabilities=["write"],
        ),
        decorate(read_document, name="read_document", schema=_READ_SCHEMA),
        decorate(
            edit_document,
            name="edit_document",
            schema=_EDIT_SCHEMA,
            risk="medium",
            capabilities=["write"],
        ),
        decorate(
            revise_document,
            name="revise_document",
            schema=_REVISE_SCHEMA,
            risk="medium",
            capabilities=["write"],
        ),
    ]
