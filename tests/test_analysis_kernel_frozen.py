"""The packaged app has no Python interpreter to hand ``-m``: the sidecar binary must become
the kernel itself. Every release from 0.1.7 to 0.6.24 shipped with run_python unable to start,
because only the source-tree launch was ever exercised."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

from coworker.tools.analysis.kernel import PythonKernel

ENTRY = Path(__file__).resolve().parents[1] / "packaging" / "server_entry.py"


@pytest.fixture
def frozen_sidecar(tmp_path, monkeypatch):
    # Stands in for the PyInstaller binary: the same entry script behind the same argv, so the
    # launch contract is tested without freezing anything.
    shim = tmp_path / "openworker-server"
    shim.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{ENTRY}" "$@"\n')
    shim.chmod(0o755)
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    return shim


@pytest.mark.skipif(sys.platform == "win32", reason="the stand-in binary is a shell script")
def test_the_packaged_sidecar_can_run_the_analysis_kernel(tmp_path, frozen_sidecar):
    kernel = PythonKernel(tmp_path / "work", python=str(frozen_sidecar))
    try:
        kernel.start()
        reply = kernel.run("21 * 2")
    finally:
        kernel.close()

    assert reply["ok"], reply
    assert reply["value"] == "42"


@pytest.mark.skipif(sys.platform == "win32", reason="the stand-in binary is a shell script")
def test_the_packaged_kernel_keeps_its_font_list(tmp_path, monkeypatch):
    # PyInstaller's matplotlib hook points every start at a new, empty settings folder, so the
    # first chart of every chat listed this computer's fonts again: ten seconds.
    shim = tmp_path / "openworker-server"
    code = f"import runpy, sys; sys.frozen = True; runpy.run_path({str(ENTRY)!r}, run_name='__main__')"
    shim.write_text(f'#!/bin/sh\nMPLCONFIGDIR="{tmp_path}/hook" exec "{sys.executable}" -c "{code}" "$@"\n')
    shim.chmod(0o755)
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    kernel = PythonKernel(tmp_path / "work", python=str(shim))
    try:
        kernel.start()
        assert kernel.run("import os; os.environ.get('MPLCONFIGDIR', 'its usual place')")["value"] == "'its usual place'"
    finally:
        kernel.close()
