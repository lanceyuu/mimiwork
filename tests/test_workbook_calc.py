"""Recalculation covers safe local formulas and leaves unsupported files intact."""

import datetime
from zipfile import ZipFile

import pytest

from coworker.tools.office import workbook_calc
from coworker.tools.office.workbook_calc import recalculate

openpyxl = pytest.importorskip("openpyxl")


def _workbook(tmp_path, rows):
    book = openpyxl.Workbook()
    book.active.title = "Data"
    for row in rows:
        book.active.append(row)
    path = tmp_path / "input.xlsx"
    book.save(path)
    return path


def test_recalculation_distinguishes_a_missing_cohort_rate_from_division_by_zero(tmp_path):
    path = _workbook(tmp_path, [
        ["Cohort", "Invited", "Finished", "Rate"],
        ["East", 40, 20, "=C2/B2"],
        ["North", 60, 48, "=C3/B3"],
        ["West", 0, 0, "=C4/B4"],
        ["South", 100, 82, "=C5/B5"],
        ["Total", "=SUM(B2:B5)", "=SUM(C2:C4)", "=C6/B6"],
    ])
    original = path.read_bytes()
    broken = recalculate(path)
    assert broken["status"] == "errors"
    assert any("Data!D4" in issue and "#DIV/0!" in issue for issue in broken["issues"])
    assert broken["values"]["Data"]["D6"] == 0.34
    assert path.read_bytes() == original and not broken["cached"]

    book = openpyxl.load_workbook(path)
    book.active["D4"] = '=IF(B4=0,"",C4/B4)'
    book.active["C6"] = "=SUM(C2:C5)"
    book.active["D6"].number_format = "0.0%"
    book.save(path)
    checked = recalculate(path, cache=True)
    assert checked["status"] == "ok" and checked["cached"]
    assert checked["values"]["Data"] == {
        "D2": 0.5, "D3": 0.8, "D4": "", "D5": 0.82, "B6": 200, "C6": 150, "D6": 0.75
    }
    assert openpyxl.load_workbook(path, data_only=True).active["D6"].value == 0.75
    saved = openpyxl.load_workbook(path).active
    assert saved["D6"].value == "=C6/B6"
    assert saved["D6"].number_format == "0.0%"
    assert saved["D4"].value == '=IF(B4=0,"",C4/B4)'


def test_cached_values_never_supply_the_answer_to_another_calculation(tmp_path):
    path = _workbook(tmp_path, [[20, "=A1+1"]])
    assert recalculate(path, cache=True)["cached"]
    # Leave an obsolete cache behind, as an editor in manual mode might.
    changed = tmp_path / "changed.xlsx"
    with ZipFile(path) as src, ZipFile(changed, "w") as dest:
        for info in src.infolist():
            data = src.read(info)
            if info.filename == "xl/worksheets/sheet1.xml":
                data = data.replace(b"<v>20</v>", b"<v>50</v>")
            dest.writestr(info, data)
    assert openpyxl.load_workbook(changed, data_only=True).active["B1"].value == 21
    assert recalculate(changed)["values"]["Data"]["B1"] == 51


def test_cross_sheet_formulas_preserve_labels_styles_charts_and_other_parts(tmp_path):
    from openpyxl.chart import BarChart, Reference

    book = openpyxl.Workbook()
    summary = book.active
    summary.title = "Overview"
    data = book.create_sheet("Sam's Data")
    data.append(["Label", "Value"])
    for n in (2, 4, 6):
        data.append(["Data", n])
    summary["A1"] = "=SUM('Sam''s Data'!$B$2:$B$4)"
    summary["A2"] = "=IF(A1>=12,TRUE,FALSE)"
    summary["A3"] = '=IFERROR(0/0,"Checked & ready")'
    chart = BarChart()
    chart.add_data(Reference(data, min_col=2, min_row=2, max_row=4))
    summary.add_chart(chart, "D2")
    path = tmp_path / "chart.xlsx"
    book.save(path)
    with ZipFile(path) as original:
        parts = {p: original.read(p) for p in original.namelist() if p != "xl/worksheets/sheet1.xml"}
    result = recalculate(path, cache=True)
    assert result["status"] == "ok" and result["cached"]
    with ZipFile(path) as edited:
        assert all(edited.read(p) == content for p, content in parts.items())
    output = openpyxl.load_workbook(path, data_only=True)
    assert output.active["A1"].value == 12
    assert output.active["A2"].value is True
    assert output.active["A3"].value == "Checked & ready"


def test_referenced_text_and_blanks_do_not_become_numbers_in_aggregates(tmp_path):
    path = _workbook(tmp_path, [
        ["Text", "=SUM(A1:A5)", "=AVERAGE(A1:A5)"],
        [3, "=COUNT(A1:A5)", "=MAX(A1:A5)-MIN(A1:A5)"],
        [True, "=ROUND(-2.555,2)", "=-(2+3)*2+50%"],
        [None, '=IF(A4="",1,0)', '=IF(A2<>0,3/A2,1/0)'],
        [9, "=A4", "=1+2*3"],
    ])
    result = recalculate(path)
    assert result["status"] == "ok"
    assert result["values"]["Data"] == {
        "B1": 12, "C1": 6, "B2": 2, "C2": 6, "B3": -2.56, "C3": -9.5,
        "B4": 1, "C4": 1, "B5": 0, "C5": 7,
    }


def test_error_values_propagate_to_dependents_and_keep_their_type(tmp_path):
    path = _workbook(tmp_path, [["=1/0", "=A1+1", "=IFERROR(B1,42)", "=COUNT(A1:C1)", '="#N/A"']])
    result = recalculate(path, cache=True)
    assert result["status"] == "errors" and len(result["issues"]) == 2
    assert result["values"]["Data"]["C1"] == 42 and result["values"]["Data"]["D1"] == 1
    sheet = openpyxl.load_workbook(path, data_only=True).active
    assert sheet["B1"].data_type == "e" and sheet["B1"].value == "#DIV/0!"
    assert sheet["E1"].data_type == "s" and sheet["E1"].value == "#N/A"


@pytest.mark.parametrize("formula", [
    "=C1", "=SUM(A1:A1048576)", "=INDIRECT(A1)", "='[external.xlsx]Data'!A1",
    '=IF(TRUE,1,WEBSERVICE("https://example.invalid/"))', "=A1:A2", "=SUM(1,2", "=A1^2",
    "=A0", "=IFERROR(UNKNOWN(A1),0)", "=A1+",
])
def test_unsupported_or_circular_formulas_cannot_produce_a_partial_pass(tmp_path, formula):
    path = _workbook(tmp_path, [[3, "=1+1", formula]])
    original = path.read_bytes()
    result = recalculate(path, cache=True)
    assert result["status"] == "unsupported" and "Data!C1" in result["issues"][0]
    assert not result["values"] and not result["cached"]
    assert path.read_bytes() == original


def test_excessive_range_visits_and_dependency_cycles_are_bounded(tmp_path, monkeypatch):
    path = _workbook(tmp_path, [[1, "=SUM(A1:A5)", "=SUM(A1:A5)"]])
    monkeypatch.setattr(workbook_calc, "_MAX_VISITS", 9)
    assert recalculate(path)["status"] == "unsupported"
    path = _workbook(tmp_path, [["=B1", "=C1", "=IFERROR(A1,0)"]])
    result = recalculate(path)
    assert result["status"] == "unsupported" and "circular" in result["issues"][0]


def test_plain_rows_need_no_formula_engine_and_dates_require_excel(tmp_path):
    path = _workbook(tmp_path, [[1234, "Data", datetime.date(2026, 4, 1)]])
    before = path.read_bytes()
    result = recalculate(path, cache=True)
    assert result["status"] == "none" and result["issues"] == []
    assert not result["cached"] and path.read_bytes() == before
    path = _workbook(tmp_path, [[datetime.date(2026, 4, 1), "=A1+1"]])
    assert recalculate(path)["status"] == "unsupported"


def test_workbooks_with_active_parts_are_left_untouched(tmp_path):
    path = _workbook(tmp_path, [["=1+1"]])
    with ZipFile(path, "a") as archive:
        archive.writestr("xl/vbaProject.bin", b"test fixture")
    original = path.read_bytes()
    assert recalculate(path, cache=True)["status"] == "unsupported"
    assert path.read_bytes() == original


def test_a_failed_cache_save_leaves_the_original_intact(tmp_path, monkeypatch):
    path = _workbook(tmp_path, [["=1+1"]])
    original = path.read_bytes()

    def fail(*args):
        raise OSError("No write access")

    monkeypatch.setattr(workbook_calc.os, "replace", fail)
    result = recalculate(path, cache=True)
    assert result["status"] == "failed" and not result["cached"]
    assert path.read_bytes() == original


def _change_dimensions(path, dimensions):
    changed = path.with_name("stale.xlsx")
    with ZipFile(path) as src, ZipFile(changed, "w") as dest:
        for info in src.infolist():
            data = src.read(info)
            if info.filename == "xl/worksheets/sheet1.xml":
                assert b'<dimension ref="A1:C2"/>' in data
                data = data.replace(b'<dimension ref="A1:C2"/>', dimensions)
            dest.writestr(info, data)
    return changed


@pytest.mark.parametrize("dimensions", [
    b'<dimension ref="A1:A1"/>', b'<dimension ref="A1:XFD1048576"/>', b"",
])
def test_real_rows_and_columns_override_stale_or_missing_dimensions(tmp_path, dimensions):
    original = _workbook(tmp_path, [["=B1+1", 20, "=0/0"], ["=B1*2"]])
    path = _change_dimensions(original, dimensions)
    result = recalculate(path)
    assert result["status"] == "errors"
    assert result["values"]["Data"] == {"A1": 21, "C1": "#DIV/0!", "A2": 40}
    assert "Data!C1" in result["issues"][0]


def test_empty_row_gaps_count_towards_the_limit_even_with_stale_dimensions(tmp_path, monkeypatch):
    book = openpyxl.Workbook()
    book.active["A1"] = "=B5+1"
    book.active["B5"] = 20
    book.active["A1000"] = "=1+1"
    path = tmp_path / "sparse.xlsx"
    book.save(path)
    monkeypatch.setattr(workbook_calc, "_MAX_CELLS", 100)
    assert recalculate(path)["status"] == "unsupported"


@pytest.mark.parametrize("part", [
    "xl/externalLinks/externalLink1.xml", "xl/vbaProject.bin", "xl/macrosheets/sheet1.xml",
    "xl/connections.xml", "xl/queryTables/queryTable1.xml", "_xmlsignatures/sig1.xml",
])
def test_validation_refuses_unsupported_parts_before_editing(tmp_path, part):
    path = _workbook(tmp_path, [["=1+1"]])
    workbook_calc.validate_package(path)
    with ZipFile(path, "a") as archive:
        archive.writestr(part, b"test fixture")
    with pytest.raises(ValueError):
        workbook_calc.validate_package(path)
    assert recalculate(path)["status"] == "unsupported"


def test_invalid_archives_cannot_be_edited_or_recalculated(tmp_path):
    path = tmp_path / "invalid.xlsx"
    path.write_text("invalid")
    with pytest.raises(ValueError):
        workbook_calc.validate_package(path)
    assert recalculate(path)["status"] == "failed"


def test_a_chart_before_the_data_tabs_does_not_shift_results(tmp_path):
    from openpyxl.chart import BarChart, Reference

    book = openpyxl.Workbook()
    summary = book.active
    summary.title = "Summary"
    summary["A1"] = "=SUM(Inputs!A1:A2)"
    chart_page = book.create_chartsheet(title="Plot", index=0)
    data = book.create_sheet(title="Inputs")
    data.append([10])
    data.append([15])
    data.append(["=AVERAGE(A1:A2)"])
    chart = BarChart()
    chart.add_data(Reference(data, min_col=1, min_row=1, max_row=2))
    chart_page.add_chart(chart)
    path = tmp_path / "plot.xlsx"
    book.save(path)
    result = recalculate(path, cache=True)
    assert result["status"] == "ok" and result["cached"]
    assert result["values"] == {"Summary": {"A1": 25}, "Inputs": {"A3": 12.5}}
    saved = openpyxl.load_workbook(path, data_only=True)
    assert saved["Summary"]["A1"].value == 25 and saved["Inputs"]["A3"].value == 12.5


def test_binary_roundoff_does_not_change_the_branch_of_a_decimal_comparison(tmp_path):
    path = _workbook(tmp_path, [
        ["=IF(0.1+0.2=0.3,1,2)", "=IF(0.1+0.2>0.3,7,9)"],
        ["=0.1+0.2", "=A2<>0.3", "=A2>=0.3", "=A2<=0.3", "=0.3<A2"],
        ["=1.00000000000001>1", "=0.00000000000001>0", "=-0.1-0.2=-0.3"],
    ])
    result = recalculate(path)
    assert result["status"] == "ok"
    values = result["values"]["Data"]
    assert values["A1"] == 1 and values["B1"] == 9
    assert [values[k] for k in ("B2", "C2", "D2", "E2")] == [False, True, True, False]
    assert all(values[k] is True for k in ("A3", "B3", "C3"))


def test_count_ignores_scalar_errors_and_other_aggregates_propagate_them(tmp_path):
    path = _workbook(tmp_path, [["=COUNT(1/0,2)", "=COUNT(#N/A,1,2)", "=SUM(1/0,2)"]])
    result = recalculate(path)
    assert result["values"]["Data"] == {"A1": 1, "B1": 2, "C1": "#DIV/0!"}
    assert len(result["issues"]) == 1 and "Data!C1" in result["issues"][0]
