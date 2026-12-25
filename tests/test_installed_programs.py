"""An app opened from Finder is told of four folders with programs, and R is in none of them."""

from __future__ import annotations

import os

from coworker.server import run


def test_the_places_programs_are_installed_in_are_added_after_the_others(tmp_path, monkeypatch):
    brew, own, missing = tmp_path / "brew", tmp_path / "own", tmp_path / "missing"
    brew.mkdir()
    own.mkdir()
    monkeypatch.setattr(run, "_PROGRAM_DIRS", (str(brew), str(own), str(missing)))
    monkeypatch.setenv("PATH", f"/usr/bin:{own}:/bin")
    run._find_installed_programs()
    # Last, so nothing there can stand in for a program of the system.
    assert os.environ["PATH"] == f"/usr/bin:{own}:/bin:{brew}"
    run._find_installed_programs()
    assert os.environ["PATH"] == f"/usr/bin:{own}:/bin:{brew}"
