"""Verify the Office tool contract from a granted source through the delivered file."""

import pytest

from coworker.agents.base import AgentContext
from coworker.deliverable_check import check
from coworker.permissions import Mode, PermissionEngine
from coworker.recovery import RecoverySession
from coworker.risk import RiskClass, classify
from coworker.roots import RootDir
from coworker.tools.office import office_tools
from coworker.tools.registry import FAILED, RecoveryPolicy, ToolRegistry


@pytest.fixture
def office(tmp_path):
    output, source = tmp_path / "output", tmp_path / "source"
    output.mkdir()
    source.mkdir()
    ctx = AgentContext(workspace=output, roots=[RootDir(output, writable=True), RootDir(source)])
    tools = ToolRegistry()
    tools.register_all(office_tools(ctx))
    return ctx, tools


@pytest.fixture
def sheets(office):
    pytest.importorskip("openpyxl")
    _, tools = office
    return {name: tools.get(name).func for name in tools.names() if name.endswith("_workbook")}


def test_a_valid_but_short_sum_fails_an_independent_total_then_a_copy_passes(office, sheets):
    import openpyxl

    ctx, _ = office
    source = ctx.roots[1].path / "counts.xlsx"
    wb = openpyxl.Workbook()
    tab = wb.active
    tab.title = "Site totals"
    for row in [["Sessions", "Mean"], [6], [8], [4], ["=SUM(A2:A3)", "=A5/3"]]:
        tab.append(row)
    tab["B5"].number_format = "0.00"
    wb.save(source)
    before = source.read_bytes()
    expected = [
        {"sheet": tab.title, "cell": "a5", "value": 18},
        {"sheet": tab.title, "cell": "B5", "value": 6},
    ]
    recalc = sheets["recalculate_workbook"]
    report = recalc(str(source), expected=expected)
    assert not report["ok"] and not report["cached"]
    assert report["checks"][0]["expected"] == 18 and report["checks"][0]["actual"] == 14
    assert not report["checks"][0]["match"] and "Site totals!A5" in report["issues"][0]

    result = sheets["edit_workbook"](
        "revision.xlsx", source=str(source), sheet=tab.title,
        cells=[{"cell": "A5", "value": "=SUM(A2:A4)"}],
    )
    assert result["calculation"]["ok"] and result["calculation"]["cached"]
    assert "verification" not in result and check(ctx.workspace / "revision.xlsx")["ok"]
    assert sheets["read_workbook"]("revision.xlsx")["rows"][-1] == [18, 6]
    saved = openpyxl.load_workbook(ctx.workspace / "revision.xlsx").active
    assert saved["B5"].value == "=A5/3" and saved["B5"].number_format == "0.00"
    assert recalc("revision.xlsx", expected=expected)["ok"]
    assert source.read_bytes() == before


def test_a_failed_copy_cannot_replace_existing_data_or_cross_folder_grants(office, sheets):
    ctx, _ = office
    sheets["write_workbook"]("kept.xlsx", rows=[["Original"]])
    target = ctx.workspace / "kept.xlsx"
    before = target.read_bytes()
    source = ctx.roots[1].path / "input.xlsx"
    source.write_bytes(before)
    outside = ctx.workspace.parent / "outside.xlsx"
    outside.write_bytes(before)
    edit = sheets["edit_workbook"]
    cells = [{"cell": "A1", "value": "Changed"}]
    for dest, original in [
        (target, source), (source, target), (outside, source), ("new.xlsx", outside),
    ]:
        assert edit(str(dest), cells=cells, source=str(original))[FAILED]
    assert sheets["recalculate_workbook"](str(outside))[FAILED]
    assert target.read_bytes() == source.read_bytes() == outside.read_bytes() == before
    assert not (ctx.workspace / "new.xlsx").exists()


def test_invalid_cells_abort_the_whole_revision_before_publishing(office, sheets):
    ctx, _ = office
    sheets["write_workbook"]("kept.xlsx", rows=[["Original"]])
    for cell in ("A1:B2", "B", "XFE1", "A1048577"):
        result = sheets["edit_workbook"]("revision.xlsx", source="kept.xlsx", cells=[
            {"cell": "A1", "value": "Change"}, {"cell": cell, "value": 2},
        ])
        assert result[FAILED] and not (ctx.workspace / "revision.xlsx").exists()
    assert sheets["read_workbook"]("kept.xlsx")["header"] == ["Original"]


def test_invalid_numbers_cannot_silently_replace_a_cell_with_a_blank(office, sheets):
    ctx, _ = office
    sheets["write_workbook"]("counts.xlsx", rows=[[15]])
    saved = ctx.workspace / "counts.xlsx"
    original = saved.read_bytes()
    for bad in (float("nan"), float("-inf"), 10 ** 350):
        assert sheets["write_workbook"](saved.name, rows=[[bad]])[FAILED]
        assert sheets["edit_workbook"](saved.name, cells=[{"cell": "A1", "value": bad}])[FAILED]
        assert saved.read_bytes() == original


def test_expected_results_must_identify_formula_cells_and_keep_value_types(sheets):
    sheets["write_workbook"]("types.xlsx", rows=[[1, "=A1", '=IF(A1=1,"",A1)', "=A1=1"]])
    recalc = sheets["recalculate_workbook"]
    wanted = [{"sheet": "Sheet1", "cell": ref, "value": val} for ref, val in [
        ("A1", 1), ("B1", True), ("C1", ""), ("D1", True),
    ]]
    result = recalc("types.xlsx", expected=wanted)
    assert not result["ok"]
    assert [c["match"] for c in result["checks"]] == [False, False, True, True]
    assert "Sheet1!A1" in result["issues"][0]
    for bad in (None, float("nan"), float("inf"), 10 ** 350):
        assert recalc("types.xlsx", expected=[dict(wanted[1], value=bad)])[FAILED]
    assert recalc("types.xlsx", expected=wanted * 13)[FAILED]
    assert recalc("types.xlsx", expected=[{"cell": "B1", "value": 1}])[FAILED]
    for offset in (-1, True, "0"):
        assert recalc("types.xlsx", start=offset)[FAILED]


def test_paging_uses_saved_sheet_titles_and_checks_values_beyond_the_visible_page(sheets):
    name = "Monthly counts and validation checks"
    saved = sheets["write_workbook"]("counts.xlsx", sheets=[
        {"name": name, "rows": [[i, f"=A{i + 1}*2"] for i in range(50)]},
        {"name": "Totals", "rows": [["=5+7"]]},
    ], header=False)
    assert saved["sheets"] == [name[:31], "Totals"]
    recalc = sheets["recalculate_workbook"]
    first = recalc("counts.xlsx", expected=[{"sheet": "Totals", "cell": "A1", "value": 13}])
    assert first["formula_results"] == 51 and first["next_start"] == 50
    assert len(first["values"][name[:31]]) == 50 and "Totals" not in first["values"]
    assert not first["ok"] and first["checks"][0]["actual"] == 12
    last = recalc("counts.xlsx", start=first["next_start"])
    assert last["values"] == {"Totals": {"A1": 12}} and last["next_start"] is None


@pytest.mark.parametrize("formula, marker", [("=1/0", "#DIV/0!"), ("=INDIRECT(A1)", "Sheet1!B2")])
def test_unverified_formulas_remain_visible_to_the_writer_and_the_final_check(office, sheets, formula, marker):
    ctx, _ = office
    saved = sheets["write_workbook"]("issues.xlsx", rows=[["Name", "Value"], ["[insert name]", formula]])
    assert not saved["calculation"]["ok"]
    final = check(ctx.workspace / "issues.xlsx")
    for report in (saved["verification"], final):
        assert not report["ok"]
        assert any(marker in issue for issue in report["issues"])
        assert any("[insert name]" in issue for issue in report["issues"])


def test_literal_spreadsheet_errors_are_reported_even_without_formulas(office, sheets):
    ctx, _ = office
    saved = sheets["write_workbook"]("input.xlsx", rows=[["Count"], ["#REF!"]])
    assert any("Sheet1!A2" in issue for issue in saved["verification"]["issues"])
    assert any("#REF!" in issue for issue in check(ctx.workspace / "input.xlsx")["issues"])


def test_only_the_new_presentation_is_in_the_undo_point_for_a_table_edit(tmp_path, office):
    pptx = pytest.importorskip("pptx")
    ctx, tools = office
    deck = pptx.Presentation()
    slide = deck.slides.add_slide(deck.slide_layouts[6])
    table = slide.shapes.add_table(1, 1, 0, 0, 1000000, 1000000)
    table.table.cell(0, 0).text = "[insert rate]"
    slide.shapes.add_group_shape([table])
    original = ctx.roots[1].path / "table.pptx"
    deck.save(original)
    before = original.read_bytes()
    assert any("[insert rate]" in i for i in check(original)["issues"])
    edit = "edit_presentation"
    meta = tools.get(edit).metadata
    args = {"source": str(original), "path": "revised.pptx", "edits": [
        {"slide": 1, "scope": "table", "old": "[insert rate]", "new": "75%"},
    ]}
    permissions = PermissionEngine(ctx.workspace, mode=Mode.ACCEPT_EDITS, roots=ctx.roots)
    assert classify(edit, meta) is RiskClass.WRITE_LOCAL
    assert tools.get(edit).recovery_policy is RecoveryPolicy.NON_REPLAYABLE
    assert permissions.evaluate(edit, args, meta).allowed
    assert not permissions.evaluate(edit, dict(args, path=str(original)), meta).allowed
    assert classify("recalculate_workbook", tools.get("recalculate_workbook").metadata) is RiskClass.READ
    assert tools.get("recalculate_workbook").recovery_policy is RecoveryPolicy.REPLAY_SAFE

    recovery = RecoverySession(tmp_path / "state", "test", lambda: ctx.roots)
    recovery.begin_turn()
    write = recovery.capture(edit, args)
    saved = tools.execute(edit, args)
    recovery.finish(write)
    copy = ctx.workspace / args["path"]
    assert "verification" not in saved and check(copy)["ok"]
    point, = recovery.list()
    assert [f["name"] for f in point["files"]] == [copy.name]
    assert recovery.restore(point["id"])["ok"] and not copy.exists()
    assert original.read_bytes() == before
