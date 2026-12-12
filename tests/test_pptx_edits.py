"""Revisions must keep a teaching deck editable and leave the original intact."""

import io
from zipfile import ZipFile

import pytest

from coworker.agents.base import AgentContext
from coworker.roots import RootDir
from coworker.tools.office import pptx_tools

pptx = pytest.importorskip("pptx")


@pytest.fixture
def lesson(tmp_path):
    from PIL import Image
    from pptx.dml.color import RGBColor
    from pptx.util import Inches

    source_dir = tmp_path / "course"
    destination = tmp_path / "output"
    source_dir.mkdir()
    destination.mkdir()
    source = source_dir / "quiz.pptx"
    deck = pptx.Presentation()
    slide = deck.slides.add_slide(deck.slide_layouts[5])
    paragraph = slide.shapes.title.text_frame.paragraphs[0]
    for text in ("Use ", "5", "%", " for the quiz"):
        run = paragraph.add_run()
        run.text = text
        run.font.name = "Public Sans"
        run.font.bold = text == "5"
        if text == " for the quiz":
            run.hyperlink.address = "https://example.invalid/quiz"
    slide.notes_slide.notes_text_frame.text = "At 5%, discuss self-selection."
    shape = slide.shapes.add_table(1, 3, 0, Inches(2), Inches(5), Inches(1))
    for cell, value in zip(shape.table.rows[0].cells, ("5%", "5%", "0.031")):
        cell.text = value
        cell.fill.solid()
        cell.fill.fore_color.rgb = RGBColor.from_string("DAF2EB")
    slide.shapes.add_group_shape([shape])
    image = io.BytesIO()
    Image.new("RGB", (4, 4), "blue").save(image, format="PNG")
    slide.shapes.add_picture(image, 0, Inches(4))
    deck.slides.add_slide(deck.slide_layouts[5]).shapes.title.text = "Use 5% for the quiz"
    deck.save(source)
    with ZipFile(source, "a") as package:
        # A normal save by the presentation library would drop this unrecognized member.
        package.writestr("customXml/teaching.xml", b"<credit>Course staff</credit>")
    context = AgentContext(workspace=destination, roots=[RootDir(destination, writable=True), RootDir(source_dir)])
    return source, destination, {tool.__name__: tool for tool in pptx_tools(context)}


def test_the_new_copy_preserves_other_parts_and_changes_only_the_requested_text(lesson):
    source, folder, tools = lesson
    original = source.read_bytes()
    read = tools["read_presentation"]
    first = read(str(source))["slides"][0]
    result = tools["edit_presentation"]("next.pptx", str(source), [
        {"slide": first["index"] + 1, "old": "Use 5%", "new": "Use 10%"},
        {"slide": 1, "scope": "table", "old": "5%", "new": "10%", "occurrence": 2},
        {"slide": 1, "scope": "notes", "old": "At 5%", "new": "At 10% & 1%"},
    ])
    assert result["path"] == "next.pptx" and result["replacements"] == 3
    assert result["slides_edited"] == [1]
    assert source.read_bytes() == original
    output = folder / "next.pptx"
    with ZipFile(source) as before, ZipFile(output) as after:
        assert before.namelist() == after.namelist()
        assert {k for k in before.namelist() if before.read(k) != after.read(k)} == {
            "ppt/slides/slide1.xml", "ppt/notesSlides/notesSlide1.xml"
        }
    first, second = read("next.pptx")["slides"]
    assert first["title"] == "Use 10% for the quiz"
    assert first["tables"][0]["rows"] == [["5%", "10%", "0.031"]]
    assert first["notes"] == "At 10% & 1%, discuss self-selection."
    assert second["title"] == "Use 5% for the quiz"
    slide = pptx.Presentation(output).slides[0]
    runs = slide.shapes.title.text_frame.paragraphs[0].runs
    assert runs[1].text == "10" and runs[1].font.bold and runs[1].font.name == "Public Sans"
    assert runs[3].hyperlink.address == "https://example.invalid/quiz"
    table = slide.shapes[1].shapes[0].table
    assert str(table.cell(0, 1).fill.fore_color.rgb) == "DAF2EB"


def test_repeated_matches_require_an_explicit_choice_and_a_failed_batch_publishes_nothing(lesson):
    source, folder, tools = lesson
    edit = tools["edit_presentation"]
    change = {"slide": 1, "scope": "table", "old": "5%", "new": "1%"}
    assert "all_matches" in edit("new.pptx", str(source), [change])["error"]
    assert "error" in edit("new.pptx", str(source), [
        dict(change, all_matches=True), dict(change, old="never present"),
    ])
    assert not list(folder.iterdir())
    result = edit("new.pptx", str(source), [dict(change, all_matches=True)])
    assert result["replacements"] == 2
    first = tools["read_presentation"]("new.pptx")["slides"][0]
    assert first["tables"][0]["rows"] == [["1%", "1%", "0.031"]]
    assert first["title"] == "Use 5% for the quiz"


def test_slide_numbers_follow_presentation_order_even_after_reordering(lesson):
    source, folder, tools = lesson
    deck = pptx.Presentation(source)
    ids = deck._element.sldIdLst
    ids.insert(0, ids[1])
    deck.save(source)
    result = tools["edit_presentation"]("changed.pptx", str(source), [
        {"slide": 1, "old": "5%", "new": "1%"},
    ])
    assert result["slides_edited"] == [1]
    with ZipFile(source) as before, ZipFile(folder / "changed.pptx") as after:
        assert {k for k in before.namelist() if before.read(k) != after.read(k)} == {"ppt/slides/slide2.xml"}
    assert tools["read_presentation"]("changed.pptx")["slides"][0]["title"] == "Use 1% for the quiz"


def test_only_a_new_destination_under_an_active_writable_grant_can_receive_the_copy(lesson):
    source, folder, tools = lesson
    edit = tools["edit_presentation"]
    change = [{"slide": 2, "old": "5%", "new": "1%"}]
    original = source.read_bytes()
    existing = folder / "prior.pptx"
    existing.write_bytes(original)
    for path in ("../escape.pptx", str(source), str(source.parent / "new.pptx"), "prior.pptx", "new.txt"):
        assert "error" in edit(path, str(source), change)
    assert "error" in edit("new.pptx", "../escape.pptx", change)
    assert "error" in edit("prior.pptx", "prior.pptx", change)
    assert source.read_bytes() == existing.read_bytes() == original
    assert list(folder.iterdir()) == [existing]


@pytest.mark.parametrize("changes", [
    {"slide": 0}, {"slide": True}, {"scope": "missing"}, {"old": ""}, {"new": "line\nbreak"},
    {"all_matches": "true"}, {"occurrence": 0}, {"scope": "notes", "slide": 2},
    {"occurrence": 1, "all_matches": True},
])
def test_an_invalid_edit_cannot_create_a_partial_copy(lesson, changes):
    source, folder, tools = lesson
    edit = {"slide": 1, "old": "5%", "new": "1%", **changes}
    assert "error" in tools["edit_presentation"]("new.pptx", str(source), [edit])
    assert not list(folder.iterdir())
