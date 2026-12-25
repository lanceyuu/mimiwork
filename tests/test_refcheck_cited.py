"""The text of a manuscript against its own list: cited but not listed, listed but not cited."""

from __future__ import annotations

import json
import re

import pytest
from test_refcheck_run import lookups

from coworker.refcheck import check_file
from coworker.refcheck.cited import compare
from coworker.refcheck.reading import Entry

docx = pytest.importorskip("docx")


def entry(text, surname, year):
    return Entry(id=text[:6], first=0, last=0, text=text, title=None, surname=surname, year=year, doi=None, has_doi_pattern=False)


GO = entry("Go, E., & Sundar, S. S. (2019). Humanizing chatbots.", "Go", 2019)
CROLIC = entry("Crolic, C., Thomaz, F., Hadi, R., & Stephen, A. T. (2022). Blame the bot.", "Crolic", 2022)
ARAUJO = entry("Araújo, T. (2018). Living up to the hype.", "Araújo", 2018)


def test_both_directions_are_compared():
    out = compare([GO, ARAUJO], "Cues matter (Go & Sundar, 2019). They resist it (Longoni et al., 2019).", "apa")
    assert out == {"cited_not_listed": ["Longoni et al., 2019"], "listed_not_cited": [ARAUJO.text]}


@pytest.mark.parametrize("text", [
    "Crolic, Thomaz, Hadi, and Stephen (2022) agree with Go and Sundar's (2019) view.",  # all authors named
    "See Go (2017, 2019) and Crolic et al. (2022).",
    "(Crolic et al., 2022; Go & Sundar, 2019a)",
    "GO AND SUNDAR (2019) and Crolic et al. 2022",
])
def test_the_usual_ways_to_cite_are_understood(text):
    listed = [GO, CROLIC]
    out = compare(listed, text, "apa")
    assert out["listed_not_cited"] == []
    assert [c for c in out["cited_not_listed"] if "2017" not in c] == []


def test_a_wrong_year_in_the_text_names_the_year_of_the_list():
    out = compare([GO, CROLIC], "(Go & Sundar, 2018; Crolic et al., 2022)", "apa")
    assert out["cited_not_listed"] == ["Go & Sundar, 2018 (the list has 2019)"]


def test_accents_dates_and_organisations_are_no_false_alarms():
    who = entry("World Health Organization. (2020). Report.", "World Health Organization", 2020)
    zhang = entry("张伟. (2019). 研究.", "张伟", 2019)
    out = compare([ARAUJO, who, zhang], "Araujo (2018), WHO (2020) and 张伟等（2019）met in March 2021 and May (2021).", "apa")
    assert out == {"cited_not_listed": [], "listed_not_cited": []}


@pytest.mark.parametrize("style, text", [("ieee", "Cues matter [1]."), ("other", "Cues matter [1].")])
def test_numbered_citations_are_not_compared(style, text):
    assert compare([GO, CROLIC], text, style) is None


def test_a_word_file_is_compared_with_its_tables_and_footnotes_but_not_with_its_own_list(tmp_path):
    document = docx.Document()
    document.add_paragraph("Cues matter (Go & Sundar, 2019).")
    document.add_table(1, 1).cell(0, 0).text = "Araújo (2018)"
    document.add_paragraph("References")
    for e in (ARAUJO, CROLIC, GO):
        document.add_paragraph(e.text)
    document.save(tmp_path / "paper.docx")

    def read(system, user):
        rows = re.findall(r"\[(\d+)\] (.+)", user)
        return json.dumps({"style": "apa", "entries": [
            {"first": int(k), "last": int(k), "text": t, "title": t.split("). ")[1], "surname": t.split(",")[0],
             "year": re.search(r"\d{4}", t)[0], "doi": None} for k, t in rows]})

    result = check_file(tmp_path / "paper.docx", complete=read, lookups=lookups(), cache_dir=tmp_path / "cache")
    assert result["cited"] == {"cited_not_listed": [], "listed_not_cited": [CROLIC.text]}
