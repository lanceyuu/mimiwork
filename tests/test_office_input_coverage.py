"""Source tables can carry the evidence that changes an answer."""

import pytest

from coworker.agents.base import AgentContext
from coworker.roots import RootDir
from coworker.tools.office import docx_tools, pptx_tools
from coworker.tools.office.docx_tools import _CELL_PAGE


def _reader(factory, path, name):
    context = AgentContext(workspace=path, roots=[RootDir(path=path, writable=False)])
    return next(t for t in factory(context) if t.__name__ == name)


def test_a_long_interview_cell_keeps_the_final_correction(tmp_path):
    document = pytest.importorskip("docx").Document()
    answer = "I was planning to attend. " * 22 + "Correction, I have to decline."
    table = document.add_table(rows=1, cols=2)
    table.cell(0, 0).text = "P02"
    table.cell(0, 1).text = answer
    document.save(tmp_path / "interviews.docx")
    read = _reader(docx_tools, tmp_path, "read_document")
    block = read("interviews.docx")["blocks"][0]
    assert block["rows"] == [["P02", answer]]
    assert "next_cells" not in block


def test_long_cells_can_be_read_to_the_end_without_changing_block_numbers(tmp_path):
    document = pytest.importorskip("docx").Document()
    document.add_table(rows=1, cols=1).cell(0, 0).text = "First"
    document.add_paragraph()
    document.add_paragraph("Next")
    text = "开" * _CELL_PAGE + "b" * _CELL_PAGE + "Final answer, I can attend."
    document.add_table(rows=2, cols=2).cell(1, 1).text = text
    document.save(tmp_path / "answers.docx")
    read = _reader(docx_tools, tmp_path, "read_document")
    table = read("answers.docx", start=2, limit=1)["blocks"][0]
    first = table["next_cells"][0]
    assert first == {"block": 2, "row": 1, "column": 1, "offset": _CELL_PAGE}
    middle = read("answers.docx", cell=first)
    last = read("answers.docx", cell=middle["next_cells"][0])
    assert table["rows"][1][1] + middle["text"] + last["text"] == text
    assert last["next_cells"] == []
    for bad in ({"block": 1}, {"row": -1}, {"column": 4}, {"offset": "10"}):
        assert "error" in read("answers.docx", cell={**first, **bad})


def test_editable_slide_tables_keep_the_statistics_and_notes_even_inside_a_group(tmp_path):
    deck = pytest.importorskip("pptx").Presentation()
    slide = deck.slides.add_slide(deck.slide_layouts[5])
    slide.shapes.title.text = "Does practice help?"
    slide.notes_slide.notes_text_frame.text = "Discuss self-selection."
    rows = [["Estimate", "SE", "p"], ["0.24", "0.11", "0.031"]]
    for i in range(2):
        shape = slide.shapes.add_table(2, 3, 0, i * 1000000, 3000000, 1000000)
        shape.name = f"Model {i}"
        for r, row in enumerate(rows):
            for c, value in enumerate(row):
                shape.table.cell(r, c).text = value
        if i:
            slide.shapes.add_group_shape([shape])
    deck.save(tmp_path / "quiz.pptx")
    read = _reader(pptx_tools, tmp_path, "read_presentation")
    result = read("quiz.pptx")["slides"][0]
    assert result["tables"] == [{"name": f"Model {i}", "rows": rows} for i in range(2)]
    assert result["title"] == "Does practice help?"
    assert result["notes"] == "Discuss self-selection."


def test_writing_reader_output_cannot_silently_replace_a_table_with_an_empty_slide(tmp_path):
    deck = pytest.importorskip("pptx").Presentation()
    slide = deck.slides.add_slide(deck.slide_layouts[6])
    slide.shapes.add_table(1, 1, 0, 0, 1000000, 1000000).table.cell(0, 0).text = "0.031"
    path = tmp_path / "quiz.pptx"
    deck.save(path)
    original = path.read_bytes()
    context = AgentContext(workspace=tmp_path, roots=[RootDir(path=tmp_path, writable=True)])
    tools = {t.__name__: t for t in pptx_tools(context)}
    data = tools["read_presentation"](path.name)
    result = tools["write_presentation"](path.name, data["slides"])
    assert "table" in result["error"]
    assert path.read_bytes() == original
