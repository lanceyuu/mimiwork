"""A manuscript's reference list as a file for Zotero, EndNote or LaTeX."""

from __future__ import annotations

import pytest

from coworker import refcheck, scholarly
from coworker.risk import RiskClass, classify
from coworker.tools import references

ROWS = [
    {"text": "Go, E. (2019). Cues.", "title": "Cues", "surname": "Go", "year": 2019, "group": "verified", "codes": [],
     "record": {"doi": "10.1/go", "title": "Cues", "link": "x"}},
    {"text": "Shu, L. (2012). Signing.", "title": "Signing", "surname": "Shu", "year": 2012, "group": "retracted",
     "codes": [], "record": {"doi": "10.1/shu", "title": "Signing", "link": "x"}},
    {"text": "Hart, J. (2021). Warm {machines}.", "title": "Warm {machines}", "surname": "Hart", "year": 2021,
     "group": "not_found", "codes": [], "record": None},
]


@pytest.fixture
def export(tmp_path, monkeypatch):
    (tmp_path / "paper.docx").write_bytes(b"x")
    result = {"ok": True, "counts": {"total": 3}, "entries": ROWS, "unread": 0, "not_checked": 0}
    monkeypatch.setattr(refcheck, "check_file", lambda *a, **k: result)
    monkeypatch.setattr(scholarly, "ris", lambda doi: {
        "ok": True, "text": f"TY  - JOUR\nDO  - {doi}\nTI  - Registered\nER  -"})
    monkeypatch.setattr(scholarly, "bibtex", lambda doi: {
        "ok": True, "text": "@article{Same_2019, title={Registered}, DOI={%s}}" % doi})
    return references.make_export_references_tool(roots=str(tmp_path), provider=None, model="m")


def test_every_reference_reaches_the_file_and_the_doubtful_ones_say_so(export, tmp_path):
    out = export("paper.docx", "refs.ris")
    text = (tmp_path / "refs.ris").read_text("utf-8")
    assert text.count("TY  - ") == text.count("ER  - ") == 3
    assert "TI  - Registered" in text and "TI  - Warm {machines}" in text
    assert "N1  - RETRACTED" in text
    assert "AU  - Hart\n" in text and "PY  - 2021" in text and "Printed as: Hart, J. (2021)" in text
    assert out["saved_to"] == "refs.ris" and out["references"] == 3 and out["from_the_registry"] == 2
    assert out["check_by_hand"] == ["Hart, J. (2021). Warm {machines}."]
    assert out["retracted"] == ["Shu, L. (2012). Signing."]


def test_a_bib_file_has_a_key_of_its_own_for_each_reference(export, tmp_path):
    export("paper.docx", "refs.bib")
    text = (tmp_path / "refs.bib").read_text("utf-8")
    assert "@article{Same_2019," in text and "@article{Same_2019b," in text
    assert "title = {Warm machines}" in text and text.count("{") == text.count("}")


def test_a_registry_out_of_reach_costs_the_details_not_the_reference(export, tmp_path, monkeypatch):
    monkeypatch.setattr(scholarly, "ris", lambda doi: {"ok": False, "error": "lookup_failed"})
    out = export("paper.docx", "refs.ris")
    text = (tmp_path / "refs.ris").read_text("utf-8")
    assert text.count("ER  - ") == 3 and "DO  - 10.1/go" in text and out["from_the_registry"] == 0
    assert len(out["check_by_hand"]) == 3


def test_a_check_that_failed_falls_back_on_the_printed_doi_if_it_is_that_work(export, tmp_path, monkeypatch):
    # The lookup failed for a moment; the entry prints its DOI, and doi.org answers now.
    lost = {**ROWS[0], "group": "couldnt", "record": None, "doi": "10.1/go"}
    other = {**lost, "title": "Another work", "text": "Go, E. (2019). Another work."}
    monkeypatch.setattr(refcheck, "check_file", lambda *a, **k: {
        "ok": True, "counts": {}, "entries": [lost, other], "unread": 0, "not_checked": 0})
    monkeypatch.setattr(scholarly, "ris", lambda doi: {"ok": True, "text": "TY  - JOUR\nTI  - Cues   and  more\nER  -"})
    out = export("paper.docx", "refs.ris")
    assert out["from_the_registry"] == 1 and out["check_by_hand"] == ["Go, E. (2019). Another work."]
    assert "TI  - Cues and more\n" in (tmp_path / "refs.ris").read_text("utf-8")


def test_a_registry_that_stumbles_once_is_asked_again(export, monkeypatch):
    asked = []

    def stumbles(doi):
        asked.append(doi)
        return {"ok": False, "error": "lookup_failed"} if asked.count(doi) == 1 else {"ok": True, "text": "TY  - JOUR\nER  -"}

    monkeypatch.setattr(references, "_AGAIN_AFTER", 0)
    monkeypatch.setattr(scholarly, "ris", stumbles)
    assert export("paper.docx", "refs.ris")["from_the_registry"] == 2


def test_only_a_ris_or_bib_file_inside_the_folders_is_written(export, tmp_path):
    assert "error" in export("paper.docx", "refs.xlsx")
    assert "error" in export("paper.docx", "../refs.ris")
    assert not (tmp_path.parent / "refs.ris").exists()


def test_it_counts_as_writing_a_file():
    assert classify("export_references") is RiskClass.WRITE_LOCAL


def test_the_registry_is_asked_for_the_format_zotero_reads(monkeypatch):
    asked = []
    monkeypatch.setattr(scholarly, "_text_reply", lambda doi, accept, expect: asked.append(accept) or {"ok": True, "text": " TY  - JOUR\nER  - \n"})
    assert scholarly.ris("10.1/x") == {"ok": True, "text": "TY  - JOUR\nER  -"}
    assert asked == ["application/x-research-info-systems"]


def test_the_export_says_what_the_list_lacks_and_what_the_registry_has_otherwise(export, monkeypatch):
    # Three works cited in the text were missing from the list, and nobody was told (2026-12-25).
    row = {**ROWS[0], "group": "fix", "codes": [{"code": "edition", "params": {"years": [2019], "book": False}}]}
    result = {"ok": True, "counts": {"total": 1}, "entries": [row], "unread": 0, "not_checked": 0,
              "cited": {"cited_not_listed": ["Longoni et al. (2019)"], "listed_not_cited": []}}
    monkeypatch.setattr(refcheck, "check_file", lambda *a, **k: result)
    out = export("paper.docx", "refs.ris")
    assert out["cited_not_listed"] == ["Longoni et al. (2019)"]
    assert out["differs_from_the_print"][0]["entry"] == "Go, E. (2019). Cues."
    assert "2019" in " ".join(out["differs_from_the_print"][0]["notes"])


def test_pages_the_registry_lacks_come_from_the_printed_entry(export, monkeypatch, tmp_path):
    # Zotero got a paper without volume and pages, though the list prints them (2026-12-25).
    row = {**ROWS[0], "text": "Luo, X. (2019). Machines. Marketing Science, 38(6), 937\u2013947. https://doi.org/10.1/go", "codes": []}
    monkeypatch.setattr(refcheck, "check_file", lambda *a, **k: {"ok": True, "counts": {"total": 1}, "entries": [row], "unread": 0, "not_checked": 0})
    monkeypatch.setattr(scholarly, "ris", lambda doi: {"ok": True, "text": "TY  - JOUR\nTI  - Machines\nER  -"})
    (only,) = export("paper.docx", "refs.ris")["differs_from_the_print"]
    assert "taken from the printed entry" in only["notes"][0]
    text = (tmp_path / "refs.ris").read_text("utf-8")
    assert "VL  - 38\nIS  - 6\nSP  - 937\nEP  - 947\nER  - " in text and text.count("ER  - ") == 1
    export("paper.docx", "refs.bib")
    assert "volume={38}, number={6}, pages={937--947} }" in (tmp_path / "refs.bib").read_text("utf-8")

    row["text"] = "Luo, X. (2019). Machines. In Y. Zu (Ed.), Selling (pp. 12\u201330). Press."  # a chapter: no volume to read
    (only,) = export("paper.docx", "refs.ris")["differs_from_the_print"]
    assert "Add them" in only["notes"][0]
    monkeypatch.setattr(scholarly, "ris", lambda doi: {"ok": True, "text": "TY  - JOUR\nSP  - 937-947\nER  -"})
    assert export("paper.docx", "refs.ris")["differs_from_the_print"] == []


def test_a_long_entry_is_shown_whole(export):
    # Cut at 300 characters, a DOI lost its last digit and Mimi reported it as a fault in the
    # manuscript (2026-12-25).
    text = "Shu, L. (2012). " + "Signing at the beginning " * 14 + "https://doi.org/10.1073/pnas.1209746109"
    shown = references.summary({"counts": {}, "entries": [{**ROWS[1], "text": text}]}, "paper.docx")["problems"][0]["entry"]
    assert shown == text
    huge = references.summary({"counts": {}, "entries": [{**ROWS[1], "text": "word " * 900}]}, "paper.docx")["problems"][0]["entry"]
    assert len(huge) < 1100 and huge.endswith("\u2026")
