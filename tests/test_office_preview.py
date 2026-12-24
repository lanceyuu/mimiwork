"""Word and PowerPoint read back as a preview you can point at (owner ask 2026-09-02)."""

from __future__ import annotations

import struct
import zlib

import pytest

from coworker.office_preview import add_word_comment, docx_to_html, pptx_to_html


def _png_1x1() -> bytes:
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    raw = zlib.compress(b"\x00\xff\x00\x00")
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)) + chunk(b"IDAT", raw) + chunk(b"IEND", b"")


@pytest.fixture()
def docx_path(tmp_path):
    from docx import Document

    doc = Document()
    doc.add_heading("Findings", level=1)
    p = doc.add_paragraph("The sample ")
    p.add_run("consisted").bold = True
    p.add_run(" of 24 interviews & 2 groups.")
    doc.add_paragraph("First theme", style="List Bullet")
    doc.add_paragraph("Second theme", style="List Bullet")
    t = doc.add_table(rows=2, cols=2)
    t.cell(0, 0).text, t.cell(0, 1).text = "Code", "Count"
    t.cell(1, 0).text, t.cell(1, 1).text = "Trust", "12"
    png = tmp_path / "dot.png"
    png.write_bytes(_png_1x1())
    doc.add_picture(str(png))
    path = tmp_path / "report.docx"
    doc.save(str(path))
    return path


def test_a_word_file_reads_back_in_order_with_paragraph_indexes(docx_path):
    r = docx_to_html(docx_path)
    h = r["html"]
    assert '<h1 data-p="0">Findings</h1>' in h
    assert "<p data-p=\"1\">The sample <b>consisted</b> of 24 interviews &amp; 2 groups.</p>" in h
    assert "<ul>" in h and '<li data-p="2">First theme</li>' in h and '<li data-p="3">Second theme</li>' in h
    assert "<table><tr><th>Code</th><th>Count</th></tr><tr><td>Trust</td><td>12</td></tr></table>" in h
    assert '<img src="data:image/png;base64,' in h
    assert r["paragraphs"] >= 5


def test_a_comment_lands_on_the_paragraph_as_a_real_word_comment(docx_path):
    from docx import Document

    info = add_word_comment(docx_path, 1, "Say how they were recruited.", author="Shubin Yu")
    assert info["comments"] == 1
    doc = Document(str(docx_path))
    comments = list(doc.comments)
    assert comments[0].text == "Say how they were recruited."
    assert comments[0].author == "Shubin Yu" and comments[0].initials == "SY"
    with pytest.raises(ValueError):
        add_word_comment(docx_path, 99, "nowhere")


def test_slides_read_back_one_card_each_with_notes(tmp_path):
    from pptx import Presentation

    prs = Presentation()
    s = prs.slides.add_slide(prs.slide_layouts[1])
    s.shapes.title.text = "Method"
    s.placeholders[1].text_frame.text = "24 interviews"
    s.placeholders[1].text_frame.add_paragraph().text = "2 focus groups"
    s.notes_slide.notes_text_frame.text = "Mention the pilot."
    prs.slides.add_slide(prs.slide_layouts[5]).shapes.title.text = "Results"
    path = tmp_path / "deck.pptx"
    prs.save(str(path))

    r = pptx_to_html(path)
    assert r["slides"] == 2
    assert '<section class="slide" data-slide="1">' in r["html"]
    assert "<h2>Method</h2>" in r["html"] and "<p>24 interviews</p>" in r["html"]
    assert "Notes: Mention the pilot." in r["html"]
    assert 'data-slide="2"' in r["html"] and "<h2>Results</h2>" in r["html"]


def test_the_session_reader_serves_them_and_refuses_comments_elsewhere(tmp_path, monkeypatch, docx_path):
    from helpers import CapturingProvider

    from coworker.server.manager import SessionManager

    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    m = SessionManager(workspace=tmp_path, data_dir=tmp_path / "data", provider=CapturingProvider())
    engine = m.get_engine("s1", agent="cowork")
    assert engine is not None
    got = m.read_artifact("s1", docx_path.name)
    assert got["kind"] == "docx" and "Findings" in got["content"] and got["paragraphs"] >= 5
    assert m.comment_artifact("s1", docx_path.name, 0, "Title needs a date", author="")["ok"]
    assert not m.comment_artifact("s1", docx_path.name, 0, "   ")["ok"]
    assert not m.comment_artifact("s1", "nope.txt", 0, "x")["ok"]


def test_a_word_comment_cannot_modify_a_read_only_reference(tmp_path, docx_path):
    from helpers import CapturingProvider

    from coworker.server.manager import SessionManager

    folder = tmp_path / "References"
    folder.mkdir()
    path = docx_path.rename(folder / docx_path.name)
    before = path.read_bytes()
    manager = SessionManager(data_dir=tmp_path / "data", provider=CapturingProvider())
    manager.set_scratch_base(str(tmp_path / "scratch"))
    assert manager.prepare_starter_folder("first", str(folder), writable=False)["ok"]
    assert manager.read_artifact("first", str(path))["kind"] == "docx"
    result = manager.comment_artifact("first", str(path), 0, "Add context")
    assert not result["ok"] and "read-only" in result["error"]
    assert path.read_bytes() == before


def test_a_comment_on_a_moved_preview_never_falls_through_to_another_folder(tmp_path, docx_path):
    from helpers import CapturingProvider

    from coworker.server.manager import SessionManager

    primary = tmp_path / "primary"
    secondary = tmp_path / "secondary"
    primary.mkdir()
    secondary.mkdir()
    original = docx_path.rename(primary / docx_path.name)
    other = secondary / original.name
    before = original.read_bytes()
    other.write_bytes(before)
    manager = SessionManager(data_dir=tmp_path / "data", provider=CapturingProvider())
    assert manager.prepare_starter_folder("first", str(primary), writable=True)["ok"]
    assert manager.add_root("first", str(secondary), writable=True)["ok"]

    preview = manager.read_artifact("first", original.name)
    assert preview["path"] == original.name
    assert preview["abs_path"] == str(original.resolve())
    original.rename(primary / "renamed.docx")
    # A fresh relative lookup would now pick the wrong document.
    assert manager.read_artifact("first", original.name)["abs_path"] == str(other.resolve())
    result = manager.comment_artifact("first", preview["abs_path"], 0, "For the original")
    assert not result["ok"] and "moved" in result["error"]
    assert other.read_bytes() == before


def _tracked(path):
    """Add a tracked insertion, a tracked deletion and a comment to `path` in place —
    python-docx writes none of them itself, so the XML is built by hand the way Word
    writes it."""
    from docx import Document
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    doc = Document(str(path))
    p = doc.paragraphs[1]  # "The sample consisted of 24 interviews & 2 groups."
    ins = OxmlElement("w:ins")
    ins.set(qn("w:author"), "Mimi")
    ins.set(qn("w:date"), "2026-09-04T09:00:00Z")
    r = OxmlElement("w:r")
    t = OxmlElement("w:t")
    t.text = " and three diaries"
    r.append(t)
    ins.append(r)
    p._p.append(ins)
    dl = OxmlElement("w:del")
    dl.set(qn("w:author"), "Reviewer 2")
    r2 = OxmlElement("w:r")
    dt = OxmlElement("w:delText")
    dt.text = " (preliminary)"
    r2.append(dt)
    dl.append(r2)
    p._p.append(dl)
    doc.add_comment(p.runs[1:2], text="Say how they were recruited.", author="Shubin", initials="SY")
    doc.save(str(path))


def test_tracked_changes_and_comments_show_as_word_shows_them(docx_path):
    _tracked(docx_path)
    got = docx_to_html(docx_path)
    html = got["html"]
    assert got["changes"] == {"insertions": 1, "deletions": 1, "comments": 1}
    # The insertion is there, marked and attributed; python-docx alone would drop it.
    assert '<ins class="doc-ins" title="Inserted by Mimi, 2026-09-04"> and three diaries</ins>' in html
    # The deletion is still readable, struck through — not silently accepted.
    assert '<del class="doc-del" title="Deleted by Reviewer 2"> (preliminary)</del>' in html
    # The comment sits where it was made, numbered, with its text on hover.
    assert '<sup class="doc-comment" data-comment="0" title="Shubin: Say how they were recruited.">1</sup>' in html
    assert html.index("consisted</b>") < html.index('class="doc-comment"') < html.index("<ins")
    # A legend up top says what the reader is looking at.
    assert html.startswith('<div class="doc-changes">')
    assert "Track changes: 1 insertion, 1 deletion · 1 comment" in html


def test_a_clean_document_has_no_legend(docx_path):
    got = docx_to_html(docx_path)
    assert got["changes"] == {"insertions": 0, "deletions": 0, "comments": 0}
    assert "doc-changes" not in got["html"]


@pytest.mark.parametrize("ext,anchor", [("docx", "Paragraph"), ("pptx", "Slide")])
def test_numbered_feedback_asks_for_verifiable_changes_in_the_same_turn(tmp_path, monkeypatch, ext, anchor):
    from fastapi.testclient import TestClient
    from helpers import CapturingProvider

    from coworker.server import SessionManager, create_app

    provider = CapturingProvider()
    manager = SessionManager(workspace=tmp_path, data_dir=tmp_path / "data", provider=provider)
    monkeypatch.setattr(manager, "_maybe_autotitle", lambda *args: None)
    request = (
        f"Feedback on `original.{ext}`:\n1. Update the total\n\n"
        "Keep the original. Link the revised copy and tell me what changed for each comment."
    )
    with TestClient(create_app(manager)) as client:
        with client.websocket_connect("/ws/session/review") as ws:
            assert ws.receive_json()["type"] == "ready"
            ws.send_json({"type": "user_message", "text": request})
            while (event := ws.receive_json())["type"] != "turn_done":
                if event["type"] == "turn_start":
                    assert event["data"]["display"] == request
    asked = [m["content"] for call in provider.calls for m in call if m["role"] == "user"]
    assert len(asked) == 1
    assert request in asked[0] and f"1. {anchor} 4," in asked[0] and "2. Question," in asked[0]
    user = next(m for m in manager.session_messages("review") if m["role"] == "user")
    assert user["_display"] == request


def test_only_the_office_review_requests_get_location_instructions():
    from coworker.office_preview import revision_instructions

    text = (
        'Please revise the file "Annual report.docx".\n\nChanges I want:\nCorrect the total.\n\n'
        'Keep the original and save a revised copy. Check the requested changes and give me a link to the revised file.'
    )
    assert "Paragraph" in revision_instructions(text)
    assert not revision_instructions(text.replace(".docx", ".txt"))
    assert not revision_instructions(text.replace("give me a link", "tell me"))
    assert not revision_instructions("Feedback on `deck.pptx`:\n1. Describe it")


def test_names_and_comments_in_a_word_file_cannot_add_markup(tmp_path):
    """Authors and comment text sit inside attributes, where a quote would end them."""
    from html.parser import HTMLParser

    from docx import Document
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    hostile = 'x" onmouseover="probe()" y=\'"><img src=x onerror=probe()>'
    doc = Document()
    p = doc.add_paragraph("Body ")
    for tag, text_tag in (("w:ins", "w:t"), ("w:del", "w:delText")):
        change, run, text = (OxmlElement(t) for t in (tag, "w:r", text_tag))
        change.set(qn("w:author"), hostile)
        text.text = "changed"
        run.append(text)
        change.append(run)
        p._p.append(change)
    doc.add_comment(p.runs, text=hostile, author=hostile, initials="X")
    path = tmp_path / "hostile.docx"
    doc.save(str(path))

    seen: list[tuple[str, set[str]]] = []

    class Tags(HTMLParser):
        def handle_starttag(self, tag, attrs):
            seen.append((tag, {k for k, _ in attrs}))

    Tags().feed(docx_to_html(path)["html"])
    assert {"ins", "del", "sup"} <= {tag for tag, _ in seen}
    assert "img" not in {tag for tag, _ in seen}
    assert set().union(*(names for _, names in seen)) <= {"class", "title", "data-p", "data-comment"}
