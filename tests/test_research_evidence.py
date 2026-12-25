"""Measure what the assistant actually saw, with no external lookups."""

from __future__ import annotations

import time

import pytest

from coworker.research_evidence import ResearchEvidence


def test_a_search_hit_supports_the_link_but_only_a_read_supports_the_number():
    sources = ResearchEvidence()
    url = "https://journals.invalid/Guide?journal=A"
    sources.observe("web_search", {"results": [
        {"url": url, "snippet": "The acceptance rate is 18%.", "title": "Impact factor 4.2"},
    ]})
    assert not sources.unmatched(f"One search result was [the guide]({url}).")
    assert sources.unmatched("The acceptance rate is 18%.")
    assert sources.unmatched("The impact factor is 4.2.")
    sources.observe("web_fetch", {"url": url, "text": "The acceptance rate is 18%."})
    assert not sources.unmatched(f"An 18% acceptance rate [Guide]({url}).")
    assert sources.unmatched(f"The acceptance rate is 8%. [Guide]({url})")
    assert sources.unmatched(url.replace("journal=A", "journal=B"))
    assert sources.unmatched(url.replace("Guide", "guide"))


def test_a_figure_from_a_different_page_cannot_substantiate_a_direct_attribution():
    sources = ResearchEvidence()
    sources.observe("browser_snapshot", {"url": "https://a.invalid/", "text": "Impact factor 3.2."})
    sources.observe("browser_get_text", {"url": "https://b.invalid/", "text": "Impact factor 8.7."})
    assert sources.unmatched("Impact factor 8.7 [A](https://a.invalid)") == ["Impact factor 8.7"]
    assert not sources.unmatched("Impact factor 3.2 [A](https://a.invalid)")


def test_a_review_deadline_and_a_colleagues_guess_do_not_establish_a_decision_time():
    sources = ResearchEvidence()
    sources.observe("read_file", "Reviewers must respond to invitations within seven days.\n"
                    "I think the acceptance rate is 18% and you get a first decision in seven days.")
    assert len(sources.unmatched("The acceptance rate is 18%. Expect a first decision in 7 days.")) == 2
    assert not sources.unmatched("The 18% acceptance rate and first decision in seven days are unverified.")
    sources.observe("read_document", {"blocks": [{"rows": [["First decision", "seven days"]]}]})
    assert not sources.unmatched("First decision in 7 days.")
    assert sources.unmatched("First decision in 3 days.")


def test_author_year_and_doi_must_match_real_records():
    sources = ResearchEvidence()
    sources.observe("find_papers", {"papers": [
        {"authors": ["A. Anders", "G. Ki"], "year": 2021, "doi": "10.1234/AB.105"},
        {"authors": ["N. Doe"], "year": 2020, "doi": "10.2345/other"},
    ]})
    assert not sources.unmatched("Anders & Ki (2021). https://doi.org/10.1234/ab.105")
    assert not sources.unmatched("Anders et al. (2021) and Doe (2020).")
    assert sources.unmatched("Anders et al. (2020)")
    assert sources.unmatched("Anders and Doe (2021)")
    assert sources.unmatched("10.1234/AB.10") and sources.unmatched("10.1234/AB.1050")


def test_a_retraction_has_to_travel_with_the_reference():
    sources = ResearchEvidence()
    sources.observe("cite_paper", {"doi": "10.1234/test", "reference": "Example journal, volume 1",
                                  "retraction": "retracted"})
    assert "retracted" in sources.unmatched("See 10.1234/test")[0]
    assert not sources.unmatched("This paper was retracted (10.1234/test).")


@pytest.mark.parametrize("tool,data", [
    ("web_search", {"query": "10.1234/absent", "results": []}),
    ("web_fetch", {"url": "https://doi.org/10.1234/absent", "error": "failed"}),
    ("browser_open_url", {"url": "https://doi.org/10.1234/absent", "title": "10.1234/absent"}),
    ("cite_paper", {"doi": "10.1234/absent", "note": "The lookup failed."}),
    ("read_document", {"path": "10.1234/absent", "_display": "10.1234/absent"}),
    ("write_file", {"content": "10.1234/absent"}),
    ("run_python", {"stdout": "10.1234/absent"}),
    ("check_references", {"problems": [{"entry": "10.1234/absent"}]}),
])
def test_arguments_failed_lookups_and_tool_metadata_are_not_evidence(tool, data):
    sources = ResearchEvidence()
    sources.observe(tool, data)
    assert sources.unmatched("10.1234/absent")


@pytest.mark.parametrize("name,data", [
    ("read_file_lines", {"content": "The acceptance rate was 9.5%."}),
    ("read_presentation", {"slides": [{"tables": [{"rows": [["Acceptance rate", "9.5%"]]}]}]}),
    ("read_workbook", {"rows": [["Acceptance rate", "9.5%"]]}),
    ("read_pdf", {"pages": [{"text": "An acceptance rate of 9.5%."}]}),
    ("kb_search", {"results": [{"content": "Acceptance rate 9.5%."}]}),
    ("read_document", {"text": "录用率为9.5%"}),
])
def test_numbers_from_supported_source_passages_keep_their_units(name, data):
    sources = ResearchEvidence()
    sources.observe(name, data)
    assert not sources.unmatched("Acceptance rate 9.5%.")
    assert sources.unmatched("Impact factor 9.5") and sources.unmatched("Acceptance rate 95%")


def test_a_reference_list_and_the_check_of_it_are_sources_too():
    # "Araujo (2018)" was questioned, and the answer about seven references ended in a
    # note about that one, because the list writes the name as "Araujo, T." (2026-12-25).
    entry = "Araujo, T. (2018). Living up to the hype. Computers, 85, 183–189. https://doi.org/10.1016/j.chb.2018.03.051"
    pair = "Go, E., & Sundar, S. S. (2019). Humanizing chatbots. Computers, 97, 304–316."
    for name, data in (
        ("read_document", {"blocks": [{"text": entry}, {"text": pair}]}),
        ("check_references", {"problems": [{"entry": entry, "notes": [], "record": "https://doi.org/10.1016/j.chb.2018.03.051"}], "listed_not_cited": [pair],
                              "cited_not_listed": ["Longoni et al. (2019)"]}),
    ):
        sources = ResearchEvidence()
        sources.observe(name, data)
        assert not sources.unmatched("Araujo (2018) is listed but not cited, and so is Go & Sundar (2019).")
        assert not sources.unmatched("The DOI is `10.1016/j.chb.2018.03.051`.")
        assert sources.unmatched("Araujo (2017) says so.") and sources.unmatched("Sundar (2019) says so.")
        assert bool(sources.unmatched("Longoni et al. (2019) is missing.")) == (name == "read_document")


def test_a_work_with_its_authors_written_out_is_known_by_the_first():
    # "Castelo, Bos, and Lehmann (2019)" was read as "Lehmann (2019)" and questioned (2026-12-25).
    sources = ResearchEvidence()
    sources.observe("find_papers", {"papers": [{"authors": ["Noah Castelo", "Maarten Bos", "Donald Lehmann"], "year": 2019}]})
    for said in ("Castelo, Bos, and Lehmann (2019) agree.", "**Castelo, Bos, & Lehmann (2019)**", "However, Castelo, Bos, and Lehmann (2019) differ.", "See (Castelo, Bos & Lehmann, 2019)."):
        assert not sources.unmatched(said)
    assert sources.unmatched("Castelo, Bos, and Lehmann (2017) agree.") == ["Castelo et al. (2017)"]
    assert sources.unmatched("Bos, Castelo, and Lehmann (2019) agree.") and sources.unmatched("Lehmann (2019) agrees.")


def test_an_identifier_written_as_a_link_is_read_without_the_markup():
    # "[10.1177/…](https://doi.org/10.1177/…)" was read as one long DOI, so a correct answer
    # was questioned and written a second time (2026-12-25).
    sources = ResearchEvidence()
    sources.observe("check_references", {"problems": [{"entry": "", "notes": [], "record": "https://doi.org/10.1177/0022243719851788"}]})
    old = "10.1130/0091-7613(1988)016[0234:DOSATO]2.3.CO;2"  # brackets of its own
    sources.observe("check_references", {"problems": [{"entry": "", "notes": [], "record": f"https://doi.org/{old}"}]})
    for doi in ("10.1177/0022243719851788", old):
        assert not sources.unmatched(f"The DOI [{doi}](https://doi.org/{doi}) gives **2019**.")
        assert not sources.unmatched(f"[https://doi.org/{doi}](https://doi.org/{doi})")
    assert sources.unmatched("See [10.1177/0022243719851788](https://doi.org/10.1177/9999).")
    assert sources.unmatched("See [10.1177/9999](https://doi.org/10.1177/0022243719851788).")


def test_a_reference_in_an_abstract_does_not_vouch_for_other_names_in_its_sentence():
    sources = ResearchEvidence()
    sources.observe("read_document", {"blocks": [{"text": "In Oslo, A. Berg met Smith (2020)."}]})
    assert sources.unmatched("Oslo (2020) found this.")


@pytest.mark.parametrize("text", [
    "\n" * 120_000, "Ab, C. " * 17_000, "Ab Cd Ef Gh, C. & " * 6_000, "a-" * 60_000, "1. " * 40_000,
    "Ab, C.; … , " * 10_000, ("Ab Cd Ef Gh, C. & " * 20 + "\n") * 330, "Ab, C. (\n" * 13_000,
    "Ab, " * 30_000, "Ab, Cd, and Ef (2019) " * 5_000, ("Ab, " * 30 + "and ") * 900,
])
def test_a_long_odd_document_does_not_hold_up_the_app(text):
    start = time.perf_counter()
    ResearchEvidence().observe("read_document", {"blocks": [{"text": text}]})
    assert time.perf_counter() - start < 3
