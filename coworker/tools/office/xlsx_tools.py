"""Excel workbooks — read, write, and edit .xlsx files.

Two failure modes drive this design.

*Context flooding*: a real workbook has more rows than a context window. ``read_workbook``
therefore windows rows exactly as ``read_file`` windows lines, reports ``total_rows``, and
tells the model how to continue. It never returns a whole sheet by default.

*Silent formula destruction*: rewriting a sheet to change one cell discards every formula,
chart, and format in it. ``edit_workbook`` writes individual cells through openpyxl and
saves, so everything it did not touch survives. ``read_workbook(formulas=True)`` shows the
formulas themselves, so the model can see what it would be standing on.
"""

from __future__ import annotations

import math
import os
import re
import tempfile
from itertools import islice
from pathlib import Path
from typing import Any

from ... import deliverable_check
from ._common import clip, decorate, guard, require
from .paths import context_roots, display_path, resolve_read, resolve_write
from .workbook_calc import recalculate, validate_package

_DEFAULT_ROWS = 100
_MAX_ROWS = 1000

_READ_SCHEMA = {
    "type": "function",
    "function": {
        "name": "read_workbook",
        "description": (
            "Read an Excel (.xlsx) sheet as rows. Returns the sheet names, the header row, and "
            "a window of data rows with total_rows so you know how much is left — pass "
            "start_row to continue. Set formulas=true to see cell formulas instead of their "
            "cached values. Caches may be stale or blank. Call recalculate_workbook to "
            "check formula results. For statistics or aggregation over a large sheet, prefer "
            "inspect_data or run_python (pandas) instead of reading every row. Read-only."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "The .xlsx file to read."},
                "sheet": {
                    "type": "string",
                    "description": "Sheet name (default: the first sheet).",
                },
                "start_row": {
                    "type": "integer",
                    "description": "First data row to return, 1-based (default 1).",
                },
                "max_rows": {
                    "type": "integer",
                    "description": f"How many rows (default {_DEFAULT_ROWS}, max {_MAX_ROWS}).",
                },
                "formulas": {
                    "type": "boolean",
                    "description": "Return formulas rather than cached values (default false).",
                },
            },
            "required": ["path"],
        },
    },
}

_WRITE_SCHEMA = {
    "type": "function",
    "function": {
        "name": "write_workbook",
        "description": (
            "Create or overwrite an Excel (.xlsx) workbook from rows. Pass one sheet, or "
            "several via 'sheets'. The first row is styled as a header. Use this for any "
            "new spreadsheet deliverable. Check calculation issues and use recalculate_workbook "
            "with independently computed expected totals before reporting success."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "Destination .xlsx path."},
                "rows": {
                    "type": "array",
                    "description": "Rows for a single sheet; each row is a list of cell values.",
                    "items": {"type": "array", "items": {}},
                },
                "sheet": {
                    "type": "string",
                    "description": "Sheet name when using 'rows' (default 'Sheet1').",
                },
                "sheets": {
                    "type": "array",
                    "description": "Multiple sheets, instead of 'rows'.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "name": {"type": "string"},
                            "rows": {"type": "array", "items": {"type": "array", "items": {}}},
                        },
                        "required": ["name", "rows"],
                    },
                },
                "header": {
                    "type": "boolean",
                    "description": "Bold the first row and freeze it (default true).",
                },
            },
            "required": ["path"],
        },
    },
}

_EDIT_SCHEMA = {
    "type": "function",
    "function": {
        "name": "edit_workbook",
        "description": (
            "Set cells in an existing .xlsx workbook. For a revised copy, pass source "
            "and a new destination path. Omit source only for an in-place edit. "
            "Start a value with '=' for a formula. Review the calculation results."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "The .xlsx file to save."},
                "source": {"type": "string", "description": "Original .xlsx when making a new copy."},
                "sheet": {
                    "type": "string",
                    "description": "Sheet name (default: the first sheet).",
                },
                "cells": {
                    "type": "array",
                    "description": "Cell writes to apply.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "cell": {
                                "type": "string",
                                "description": "A1-style reference, e.g. 'B7'.",
                            },
                            "value": {"description": "New value; '=SUM(A1:A9)' writes a formula."},
                        },
                        "required": ["cell", "value"],
                    },
                },
            },
            "required": ["path", "cells"],
        },
    },
}


_CALC_SCHEMA = {
    "type": "function",
    "function": {
        "name": "recalculate_workbook",
        "description": (
            "Recalculate common Excel formulas locally without changing the file. "
            "Check key formula cells against expected values computed separately from the input data. "
            "An unsupported formula leaves the calculation unverified. A clean calculation alone "
            "does not prove a formula uses the right range. Continue at next_start for more values."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "The .xlsx file to check."},
                "expected": {
                    "type": "array", "maxItems": 50,
                    "description": "Independent checks on formula cells. Use 0.75 for 75% and an empty string for a blank result.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "sheet": {"type": "string"}, "cell": {"type": "string"},
                            "value": {"description": "Expected number, text or boolean."},
                        },
                        "required": ["sheet", "cell", "value"],
                    },
                },
                "start": {"type": "integer", "minimum": 0, "description": "Offset among formula cells."},
            },
            "required": ["path"],
        },
    },
}


def _cell(value: Any) -> Any:
    """Bound one model-visible cell; dates and numbers keep their type."""
    if value is None:
        return None
    if isinstance(value, (int, float, bool)):
        return value
    return clip(str(value))


def _address(value: Any) -> str:
    from openpyxl.utils.cell import coordinate_to_tuple

    ref = str(value or "").strip().upper()
    if not re.fullmatch(r"[A-Z]{1,3}[1-9][0-9]{0,6}", ref):
        raise ValueError("Choose one cell such as B7.")
    row, col = coordinate_to_tuple(ref)
    if row > 1048576 or col > 16384:
        raise ValueError("The cell is outside Excel’s row or column limits.")
    return ref


def _validate_number(value: Any) -> None:
    if type(value) in (float, int):
        try:
            if math.isfinite(value):
                return
        except OverflowError:
            pass
        raise ValueError("Use a finite number within Excel’s range.")


def _report(calc: dict, expected: list | None = None, start: int = 0) -> dict:
    if type(start) is not int or start < 0:
        raise ValueError("Choose a non-negative formula offset.")
    if expected is not None and (not isinstance(expected, list) or len(expected) > 50):
        raise ValueError("Provide up to 50 expected results.")
    issues = list(calc["issues"])
    values = calc["values"]
    checks = []
    for spec in expected or []:
        if (not isinstance(spec, dict) or not isinstance(spec.get("sheet"), str)
                or not isinstance(spec.get("cell"), str)
                or not isinstance(spec.get("value"), (str, bool, int, float))):
            raise ValueError("Each expected result needs a sheet, cell and value.")
        sheet, cell, want = spec["sheet"], _address(spec["cell"]), spec["value"]
        _validate_number(want)
        row = values.get(sheet, {})
        got = row.get(cell)
        if type(want) in (float, int) and type(got) in (float, int):
            match = math.isclose(want, got, rel_tol=1e-12, abs_tol=1e-12)
        else:
            match = type(want) is type(got) and want == got
        if cell not in row:
            issues.append(f"{sheet}!{cell} has no recalculated formula result.")
        elif not match:
            issues.append(f"{sheet}!{cell} expected {_cell(want)!r} and returned {_cell(got)!r}.")
        checks.append({"sheet": sheet, "cell": cell, "expected": _cell(want), "actual": _cell(got), "match": match})
    total = sum(len(cells) for cells in values.values())
    entries = ((sheet, ref, val) for sheet, cells in values.items() for ref, val in cells.items())
    page: dict[str, dict] = {}
    for sheet, ref, val in islice(entries, min(start, total), min(start + 50, total)):
        page.setdefault(sheet, {})[ref] = _cell(val)
    return {
        "status": calc["status"], "cached": calc["cached"], "engine": calc["engine"],
        "ok": calc["status"] in {"ok", "none"} and not issues,
        "formula_results": total, "values": page, "issues": issues, "checks": checks,
        "next_start": start + 50 if start + 50 < total else None,
    }


def _save(book: Any, target: Path, result: dict, *, new_copy: bool = False) -> dict:
    # Evaluate the exact file we are about to publish. A failed save must leave
    # the user's original intact, including when a new destination appears mid-edit.
    if target.suffix.lower() != ".xlsx":
        raise ValueError("Choose an .xlsx destination for the workbook.")
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent, prefix=".mimi-sheet-") as work:
        staged = Path(work) / "sheet.xlsx"
        book.save(staged)
        calculation = recalculate(staged, cache=True)
        if calculation["status"] != "none":
            result["calculation"] = _report(calculation)
        result["bytes"] = staged.stat().st_size
        deliverable_check.attach(result, staged, calculation=calculation)
        if new_copy:
            os.link(staged, target)
        else:
            if target.is_file():
                staged.chmod(target.stat().st_mode & 0o777)
            os.replace(staged, target)
    return result


def xlsx_tools(context: Any) -> list:
    roots = context_roots(context)

    @guard
    def recalculate_workbook(path: str, expected: list | None = None, start: int = 0) -> dict[str, Any]:
        require("openpyxl", "openpyxl")
        target = resolve_read(path, roots)
        if not target.is_file():
            raise FileNotFoundError(display_path(target, roots))
        return {"path": display_path(target, roots), **_report(recalculate(target), expected, start)}

    @guard
    def read_workbook(
        path: str,
        sheet: str = "",
        start_row: int = 1,
        max_rows: int = _DEFAULT_ROWS,
        formulas: bool = False,
    ) -> dict[str, Any]:
        openpyxl = require("openpyxl", "openpyxl")
        target = resolve_read(path, roots)
        if not target.is_file():
            raise FileNotFoundError(display_path(target, roots))

        # data_only=True gives the value Excel last cached; False gives the formula text.
        book = openpyxl.load_workbook(
            str(target), data_only=not formulas, read_only=True
        )
        try:
            names = [s.title for s in book.worksheets]
            if not names:
                raise ValueError("There are no worksheets in this workbook.")
            if sheet:
                if sheet not in names:
                    raise KeyError(f"no sheet named {sheet!r}; available: {', '.join(names)}")
                ws = book[sheet]
            else:
                ws = book[names[0]]

            begin = start_row if isinstance(start_row, int) and start_row > 0 else 1
            count = max_rows if isinstance(max_rows, int) and max_rows > 0 else _DEFAULT_ROWS
            count = min(count, _MAX_ROWS)

            rows: list[list[Any]] = []
            header: list[Any] = []
            total = width = 0
            # Some exporters keep a stale used range which silently hides later data.
            ws.reset_dimensions()
            for i, row in enumerate(ws.iter_rows(values_only=True), 1):
                total = i
                width = max(width, len(row))
                if i == 1:
                    header = [_cell(v) for v in row]
                    continue
                data_index = i - 1  # 1-based among data rows (header excluded)
                if data_index < begin or len(rows) >= count:
                    continue
                rows.append([_cell(v) for v in row])

            for values in [header, *rows]:
                values.extend([None] * (width - len(values)))
            data_rows = max(total - 1, 0)
            result: dict[str, Any] = {
                "path": display_path(target, roots),
                "sheet": ws.title,
                "sheets": names,
                "header": header,
                "rows": rows,
                "total_rows": data_rows,
                "start_row": begin,
            }
            end = begin + len(rows)
            if end - 1 < data_rows:
                result["note"] = (
                    f"showing data rows {begin}-{end - 1} of {data_rows}; call again with "
                    f"start_row={end} to continue, or use inspect_data/run_python to "
                    "analyse the sheet without reading it all"
                )
            return result
        finally:
            book.close()

    @guard
    def write_workbook(
        path: str,
        rows: Any = None,
        sheet: str = "Sheet1",
        sheets: Any = None,
        header: bool = True,
    ) -> dict[str, Any]:
        openpyxl = require("openpyxl", "openpyxl")
        from openpyxl.styles import Font

        target = resolve_write(path, roots)
        if sheets is None and rows is None:
            raise ValueError("pass either 'rows' (one sheet) or 'sheets' (several)")

        plan = (
            list(sheets)
            if sheets is not None
            else [{"name": sheet or "Sheet1", "rows": rows or []}]
        )

        book = openpyxl.Workbook()
        book.remove(book.active)
        written = 0
        for entry in plan:
            if not isinstance(entry, dict):
                raise ValueError("each sheet must be an object with 'name' and 'rows'")
            name = str(entry.get("name") or "Sheet1")[:31]  # Excel's sheet-name limit
            data = entry.get("rows") or []
            if not isinstance(data, list):
                raise ValueError(f"sheet {name!r}: 'rows' must be a list of rows")
            ws = book.create_sheet(title=name)
            for row in data:
                values = list(row) if isinstance(row, (list, tuple)) else [row]
                for value in values:
                    _validate_number(value)
                ws.append(values)
                written += 1
            if header and data:
                for cell in ws[1]:
                    cell.font = Font(bold=True)
                ws.freeze_panes = "A2"
            # Width from the widest value per column, so the deliverable opens readable
            # rather than showing ####. Bounded so one long cell can't blow the layout out.
            for column in ws.columns:
                longest = max((len(str(c.value)) for c in column if c.value is not None), default=0)
                ws.column_dimensions[column[0].column_letter].width = min(max(longest + 2, 8), 60)

        return _save(
            book, target,
            {
                "path": display_path(target, roots),
                "sheets": book.sheetnames,
                "rows_written": written,
            },
        )

    @guard
    def edit_workbook(path: str, cells: list, sheet: str = "", source: str = "") -> dict[str, Any]:
        openpyxl = require("openpyxl", "openpyxl")
        target = resolve_write(path, roots)
        original = resolve_read(source, roots) if source else target
        if not original.is_file():
            raise FileNotFoundError(display_path(original, roots))
        if source and target.exists():
            raise ValueError("Choose a new path for the revised copy.")
        if original.suffix.lower() != ".xlsx" or target.suffix.lower() != ".xlsx":
            raise ValueError("Choose an .xlsx workbook for editing.")
        validate_package(original)
        if not isinstance(cells, list) or not cells:
            raise ValueError("'cells' must be a non-empty list")

        # data_only=False is essential: loading with data_only=True and saving would replace
        # every formula in the workbook with its last cached value.
        book = openpyxl.load_workbook(str(original), data_only=False)
        names = [s.title for s in book.worksheets]
        if not names:
            raise ValueError("There are no worksheets in this workbook.")
        if sheet:
            if sheet not in names:
                raise KeyError(f"no sheet named {sheet!r}; available: {', '.join(names)}")
            ws = book[sheet]
        else:
            ws = book[names[0]]

        applied = 0
        for item in cells:
            if not isinstance(item, dict) or "value" not in item:
                raise ValueError("each cell write must be an object with 'cell' and 'value'")
            ref = _address(item.get("cell"))
            _validate_number(item["value"])
            try:
                ws[ref] = item.get("value")
            except (ValueError, TypeError, AttributeError) as exc:
                raise ValueError(f"cannot write {ref}: {exc}") from exc
            applied += 1

        return _save(book, target, {
            "path": display_path(target, roots), "sheet": ws.title, "cells_written": applied,
        }, new_copy=bool(source))

    return [
        decorate(read_workbook, name="read_workbook", schema=_READ_SCHEMA),
        decorate(recalculate_workbook, name="recalculate_workbook", schema=_CALC_SCHEMA),
        decorate(
            write_workbook,
            name="write_workbook",
            schema=_WRITE_SCHEMA,
            risk="medium",
            capabilities=["write"],
        ),
        decorate(
            edit_workbook,
            name="edit_workbook",
            schema=_EDIT_SCHEMA,
            risk="medium",
            capabilities=["write"],
        ),
    ]
