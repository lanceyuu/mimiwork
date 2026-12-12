"""Recalculate a bounded subset of Excel formulas locally, without running workbook code."""

from __future__ import annotations

import math
import operator
import os
import re
import tempfile
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path
from zipfile import BadZipFile, ZipFile

# Workbook inputs are untrusted. A small input can imply a huge rectangle or a
# quadratic number of range visits. Both need limits before expanding anything.
_MAX_CELLS = 250_000
_MAX_FORMULAS = 10_000
_MAX_VISITS = 1_000_000
_ACTIVE_PARTS = (
    "xl/externallinks/", "xl/vbaproject", "xl/macrosheets/", "xl/dialogsheets/",
    "xl/connections.", "xl/querytables/", "xl/activex/", "xl/embeddings/", "_xmlsignatures/",
)
_AGGREGATES = {"SUM", "COUNT", "AVERAGE", "MIN", "MAX"}
_ARITY = {"IF": 3, "IFERROR": 2, "ROUND": 2}
_COMPARE = {
    "=": operator.eq, "<>": operator.ne, "<": operator.lt, "<=": operator.le,
    ">": operator.gt, ">=": operator.ge,
}
_PRECEDENCE = {**dict.fromkeys(_COMPARE, 1), "+": 2, "-": 2, "*": 3, "/": 3}
_ARITHMETIC = {"+": operator.add, "-": operator.sub, "*": operator.mul, "/": operator.truediv}
_A1 = re.compile(r"\$?[A-Za-z]{1,3}\$?[1-9]\d{0,6}(?::\$?[A-Za-z]{1,3}\$?[1-9]\d{0,6})?")


class _Unsupported(ValueError):
    pass


def validate_package(path: str | Path) -> None:
    """Reject active or oversized inputs before an editor can discard unsupported parts."""
    path = Path(path)
    try:
        with ZipFile(path) as archive:
            parts = archive.infolist()
            if len(parts) > 4096 or sum(p.file_size for p in parts) > 64 * 1024**2:
                raise _Unsupported("This workbook is too large to process locally.")
            if path.suffix.lower() != ".xlsx" or any(
                p.filename.lower().startswith(_ACTIVE_PARTS) for p in parts
            ):
                raise _Unsupported(
                    "Use a local .xlsx copy without external links, connections, signatures, "
                    "embedded objects or macros."
                )
            if len({p.filename for p in parts}) != len(parts) or "[Content_Types].xml" not in archive.namelist():
                raise _Unsupported("The workbook package is incomplete or ambiguous.")
    except (OSError, BadZipFile) as exc:
        raise ValueError("Mimi could not read this Excel workbook.") from exc


class _Error(str):
    """Distinguish a calculated error from ordinary text such as '#N/A'."""


def _reference(text, sheet, names):
    from openpyxl.utils.cell import range_boundaries

    tab, separator, ref = text.rpartition("!")
    if separator:
        if tab.startswith("'") and tab.endswith("'"):
            tab = tab[1:-1].replace("''", "'")
        sheet = names.get(tab.casefold())
    if not sheet or not _A1.fullmatch(ref):
        raise _Unsupported("Only local A1 cell references are supported.")
    x, y, end_x, end_y = range_boundaries(ref)
    if not (x <= end_x <= 16384 and y <= end_y <= 1048576):
        raise _Unsupported("The cell range is outside the supported bounds.")
    return ("ref", sheet, x, y, end_x, end_y)


def _parse(formula, sheet, names):
    """Parse both branches of IF, but let the evaluator visit only the selected branch."""
    from openpyxl.formula.tokenizer import Tokenizer, TokenizerError

    if not isinstance(formula, str) or len(formula) > 4096:
        raise _Unsupported("This formula is too long or uses an array.")
    try:
        tokens = [t for t in Tokenizer(formula).items if t.type != "WHITE-SPACE"]
    except (TokenizerError, IndexError):
        raise _Unsupported("The formula could not be read.")
    if len(tokens) > 256:
        raise _Unsupported("This formula is too complex.")
    tokens.reverse()

    def expression(level=1):
        token = tokens.pop()
        value = token.value
        if token.type == "FUNC" and token.subtype == "OPEN":
            func = value[:-1].upper()
            if func not in _AGGREGATES and func not in _ARITY:
                raise _Unsupported("This function is outside the supported calculation set.")
            args = [expression()]
            while tokens[-1].value == ",":
                tokens.pop()
                args.append(expression())
            if tokens.pop().value != ")" or (func in _ARITY and len(args) != _ARITY[func]):
                raise _Unsupported("Check this function’s arguments.")
            left = (func, *args)
        elif value == "(":
            left = expression()
            if tokens.pop().value != ")":
                raise _Unsupported("Check this formula’s parentheses.")
        elif token.type == "OPERATOR-PREFIX" and value in ("+", "-"):
            left = (value, ("literal", 0), expression(4))
        elif token.subtype == "RANGE":
            left = _reference(value, sheet, names)
        elif token.subtype == "NUMBER":
            left = ("literal", _finite(float(value)))
        elif token.subtype == "LOGICAL":
            left = ("literal", value.upper() == "TRUE")
        elif token.subtype == "TEXT":
            left = ("literal", value[1:-1].replace('""', '"'))
        elif token.subtype == "ERROR":
            left = ("literal", _Error(value))
        else:
            raise _Unsupported("This formula uses unsupported syntax.")
        while tokens:
            op = tokens[-1].value
            if op == "%":
                tokens.pop()
                left = ("/", left, ("literal", 100))
            elif _PRECEDENCE.get(op, 0) >= level:
                tokens.pop()
                left = (op, left, expression(_PRECEDENCE[op] + 1))
            else:
                break
        return left

    try:
        tree = expression()
    except _Unsupported:
        raise
    except (IndexError, ValueError):
        raise _Unsupported("Check the formula syntax.")
    if tokens:
        raise _Unsupported("This formula uses unsupported syntax.")
    return tree


def _finite(value):
    return value if math.isfinite(value) else _Error("#NUM!")


def _number(value):
    if value is None:
        return 0.0
    if isinstance(value, (int, float)):
        return float(value)
    raise _Unsupported("This calculation needs a conversion from text or a date.")


class _Calculation:
    def __init__(self):
        self.data = {}
        self.formulas = {}
        self.busy = set()
        self.visits = 0

    def cell(self, key):
        self.visits += 1
        if self.visits > _MAX_VISITS:
            raise _Unsupported("The formulas visit too many cells.")
        if key in self.busy:
            raise _Unsupported("There is a circular reference.")
        if key in self.formulas and key not in self.data:
            self.busy.add(key)
            value = self.evaluate(self.formulas[key])
            self.busy.remove(key)
            self.data[key] = 0 if value is None else value
        value = self.data.get(key)
        if value is not None and not isinstance(value, (int, float, str)):
            raise _Unsupported("This formula references a date or time.")
        if isinstance(value, float) and not math.isfinite(value):
            raise _Unsupported("This formula uses a number outside the supported range.")
        return value

    def aggregate(self, func, args):
        values = []
        for arg in args:
            if arg[0] == "ref":
                _, sheet, x, y, end_x, end_y = arg
                if (end_x - x + 1) * (end_y - y + 1) > _MAX_CELLS:
                    raise _Unsupported("This formula covers too many cells.")
                # Excel excludes text, logical values and blanks from numeric
                # aggregates on references. COUNT also skips error cells.
                for row in range(y, end_y + 1):
                    for col in range(x, end_x + 1):
                        val = self.cell((sheet, col, row))
                        if isinstance(val, _Error) and func != "COUNT":
                            return val
                        if type(val) in (int, float):
                            values.append(float(val))
            else:
                val = self.evaluate(arg)
                if isinstance(val, _Error):
                    if func == "COUNT":
                        continue
                    return val
                values.append(_number(val))
        if func == "COUNT":
            return len(values)
        if func == "AVERAGE":
            return _finite(math.fsum(values) / len(values)) if values else _Error("#DIV/0!")
        if func == "SUM":
            return _finite(math.fsum(values))
        return (min if func == "MIN" else max)(values, default=0)

    def evaluate(self, node):
        op, *args = node
        if op == "literal":
            return args[0]
        if op == "ref":
            sheet, x, y, end_x, end_y = args
            if (x, y) != (end_x, end_y):
                raise _Unsupported("A range here needs an aggregate function.")
            return self.cell((sheet, x, y))
        if op in _AGGREGATES:
            return self.aggregate(op, args)
        left = self.evaluate(args[0])
        if op == "IFERROR":
            return self.evaluate(args[1]) if isinstance(left, _Error) else left
        if isinstance(left, _Error):
            return left
        if op == "IF":
            return self.evaluate(args[1] if _number(left) else args[2])
        right = self.evaluate(args[1])
        if isinstance(right, _Error):
            return right
        if op in _COMPARE:
            if isinstance(left, str) or isinstance(right, str):
                left = "" if left is None else left
                right = "" if right is None else right
                if not isinstance(left, str) or not isinstance(right, str):
                    if op in ("=", "<>"):
                        return op == "<>"
                    raise _Unsupported("This comparison mixes text and numbers.")
                if op not in ("=", "<>"):
                    raise _Unsupported("Text ordering depends on Excel’s language settings.")
                return _COMPARE[op](left.casefold(), right.casefold())
            if isinstance(left, bool) != isinstance(right, bool):
                raise _Unsupported("This comparison mixes logical and numeric values.")
            a, b = _number(left), _number(right)
            # Decimal arithmetic can land on adjacent binary floats. Apply the
            # same boundary to all six comparisons so IF cannot take both sides.
            if abs(a - b) <= 2 * max(math.ulp(a), math.ulp(b)):
                b = a
            return _COMPARE[op](a, b)
        a, b = _number(left), _number(right)
        if op == "ROUND":
            if not b.is_integer() or abs(b) > 15 or abs(a) >= 1e12:
                raise _Unsupported("This rounding precision is unsupported.")
            return float(Decimal(str(a)).quantize(Decimal(1).scaleb(-int(b)), rounding=ROUND_HALF_UP))
        if op == "/" and b == 0:
            return _Error("#DIV/0!")
        return _finite(_ARITHMETIC[op](a, b))


def _with_values(xml, values):
    from lxml import etree

    sheet = etree.fromstring(xml, etree.XMLParser(resolve_entities=False, no_network=True))
    count = 0
    for cell in sheet.iter("{*}c"):
        coord = cell.get("r")
        if coord not in values or cell.find("{*}f") is None:
            continue
        value = values[coord]
        result = cell.find("{*}v")
        if result is None:
            result = etree.SubElement(cell, etree.QName(etree.QName(cell).namespace, "v"))
        cell.set("t", {_Error: "e", str: "str", bool: "b"}.get(type(value), "n"))
        result.text = str(int(value) if isinstance(value, bool) else value)
        count += 1
    if count != len(values):
        raise ValueError("Worksheet changed during recalculation.")
    return etree.tostring(sheet, encoding="utf-8")


def _cache(path, sheets, values, before):
    # Re-saving a loaded workbook can discard charts, formatting and custom parts.
    # Only replace formula caches, in a sibling temporary file, after full evaluation.
    with tempfile.TemporaryDirectory(dir=path.parent) as temp:
        output = Path(temp) / "calculated.xlsx"
        with ZipFile(path) as src, ZipFile(output, "w") as dest:
            for info in src.infolist():
                data = src.read(info)
                title = sheets.get(info.filename)
                if title in values:
                    data = _with_values(data, values[title])
                dest.writestr(info, data)
        output.chmod(before.st_mode & 0o777)
        now = path.stat()
        if (now.st_ino, now.st_mtime_ns, now.st_size) != (before.st_ino, before.st_mtime_ns, before.st_size):
            raise ValueError("Workbook changed during recalculation.")
        os.replace(output, path)


def recalculate(path: str | Path, *, cache: bool = False) -> dict:
    """Read authorized .xlsx input. Only pass cache=True on a freshly written, writable file."""
    result = {"engine": "MimiWork", "status": "none", "values": {}, "issues": [], "cached": False}
    location = ""
    try:
        import openpyxl

        path = Path(path)
        before = path.stat()
        validate_package(path)
        calc = _Calculation()
        addresses, sheets = {}, {}
        book = openpyxl.load_workbook(path, read_only=True, keep_links=False)
        try:
            names = {s.title.casefold(): s.title for s in book.worksheets}
            if len(names) != len(book.worksheets):
                raise _Unsupported("The sheet names are ambiguous.")
            budget = _MAX_CELLS
            for ws in book.worksheets:
                sheets[ws._worksheet_path] = ws.title
                # The declared dimension can be stale. Otherwise the streaming
                # reader can silently skip both inputs and whole formula cells.
                ws.reset_dimensions()
                width, height = 1, 0
                for height, row in enumerate(ws, 1):
                    width = max(width, len(row))
                    if width > 16384 or height * width > budget:
                        raise _Unsupported("This workbook is too large to recalculate locally.")
                    for cell in row:
                        if cell.value is None:
                            continue
                        key = (ws.title, cell.column, cell.row)
                        if cell.data_type == "f":
                            location = f"{ws.title}!{cell.coordinate}"
                            if len(addresses) >= _MAX_FORMULAS:
                                raise _Unsupported("There are too many formulas to recalculate locally.")
                            calc.formulas[key] = _parse(cell.value, ws.title, names)
                            addresses[key] = cell.coordinate
                        else:
                            calc.data[key] = _Error(cell.value) if cell.data_type == "e" else cell.value
                budget -= width * height
                location = ""
        finally:
            book.close()
        if not addresses:
            return result
        values, issues = {}, []
        for key, address in addresses.items():
            location = f"{key[0]}!{address}"
            value = calc.cell(key)
            values.setdefault(key[0], {})[address] = value
            if isinstance(value, _Error) and len(issues) < 25:
                issues.append(f"{location} returned {value}")
        location = ""
        if cache:
            _cache(path, sheets, values, before)
        result.update(status="errors" if issues else "ok", values=values, issues=issues, cached=cache)
    except _Unsupported as exc:
        result.update(status="unsupported", issues=[f"{location} — {exc}" if location else str(exc)])
    except RecursionError:
        result.update(status="unsupported", issues=["The formula dependency chain is too deep."])
    except ImportError:
        result.update(status="unavailable", issues=["The spreadsheet calculation components are unavailable."])
    except Exception:
        result.update(status="failed", issues=["Mimi could not recalculate this workbook. Open it in Excel to check the results."])
    return result
