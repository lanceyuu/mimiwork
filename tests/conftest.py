"""Shared pytest fixtures.

`fake_slack` boots the in-process FakeSlack harness on an ephemeral port and points the Slack
adapter at it via `SLACK_API_URL`, so the real `SlackAdapter` / `slack_bolt` stack runs
end-to-end with no network, tokens, or the Slack app console. See
`coworker.testing.fake_slack` and `platform/docs/FAKE-SLACK-SPEC.md`.
"""

from __future__ import annotations

import os

import pytest
import pytest_asyncio

from coworker import google_grants
from coworker.testing.fake_slack import FakeSlack


@pytest.fixture(autouse=True)
def _isolated_state_dir(tmp_path, monkeypatch):
    """EVERY test gets an isolated SecretStore/state dir. Without this, any test that builds
    a SessionManager reads the developer's real machine-global state — including their cloud
    sign-in, which made test session creation emit REAL telemetry to prod (found 2026-07-03
    as burst noise in the ocw-connect-telemetry-events table)."""
    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "coworker-state"))
    monkeypatch.delenv("COWORKER_API_TOKEN", raising=False)
    # Use real authenticated encryption with an ephemeral per-test key.
    # No test should read or populate a developer's OS credential store.
    key = os.urandom(32)
    monkeypatch.setattr(google_grants, "_WINDOWS", False)
    monkeypatch.setattr(google_grants, "_key", lambda create: key)
    # Managers seed the bundled skills into the (isolated) state dir on init — 2.4MB
    # per manager-building test, and exact-catalog assertions would drown in 18 extra
    # rows. Seeding behavior itself is tested explicitly with this re-enabled
    # (test_activity_and_builtin_skills.py).
    monkeypatch.setenv("COWORKER_SEED_BUILTIN_SKILLS", "0")
    # A deck is pictured after every save when LibreOffice is installed, which takes
    # seconds per deck and would make results depend on the developer's machine.
    import importlib

    monkeypatch.setattr(
        importlib.import_module("coworker.tools.office.pptx_tools"), "_soffice", lambda: ""
    )
    monkeypatch.setenv("COWORKER_SEED_BUILTIN_APPS", "0")
    monkeypatch.setenv("COWORKER_MEMORY_VAULT", str(tmp_path / "memory-vault"))


@pytest_asyncio.fixture
async def fake_slack(monkeypatch):
    """A running FakeSlack control object; `SLACK_API_URL` is set to it for the test's duration."""
    fake = FakeSlack()
    await fake.start()
    monkeypatch.setenv("SLACK_API_URL", fake.api_url)
    try:
        yield fake
    finally:
        await fake.stop()
