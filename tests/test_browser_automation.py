"""One private browser per chat. Live smoke uses synthetic pages and no network."""

from __future__ import annotations

import asyncio
import base64
from io import BytesIO
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import pytest

from coworker.connectors import browser_automation as web
from coworker.roots import RootDir
from coworker.tools.registry import FAILED


def tools_for(controller, roots=None):
    return {
        f.__name__: f for f in web.make_browser_automation_tools(controller=controller, roots=roots)
    }


def test_reading_status_and_rejecting_invalid_addresses_never_starts_a_browser():
    browser = web.BrowserController()
    try:
        tools = tools_for(browser)
        assert not browser.state()["open"]
        assert browser.state()["detail"]
        for url in (
            "file:///tmp/secret.txt",
            "javascript:void(0)",
            "http://127.0.0.1",
            "https://[::1]",
            "http://user:pass@public.example/",
        ):
            assert tools["browser_open_url"](url)[FAILED]
        assert tools["browser_screenshot"]()[FAILED]
        assert tools["browser_press"]("#search", "Control+V")[FAILED]
        assert (
            "path"
            not in tools["browser_screenshot"].__coworker_schema__["function"]["parameters"][
                "properties"
            ]
        )
        assert browser.close()["ok"]
        assert browser._thread is None
    finally:
        browser.shutdown()


def test_only_reading_is_free_and_each_factory_keeps_its_own_browser():
    tools = tools_for(web.BrowserController())
    reads = {
        "browser_open_url",
        "browser_snapshot",
        "browser_get_text",
        "browser_screenshot",
        "browser_tabs",
        "browser_wait",
    }
    writes = {
        "browser_click",
        "browser_press",
        "browser_scroll",
        "browser_type",
        "browser_select",
        "browser_upload_file",
        "browser_switch_tab",
        "browser_close",
    }
    assert tools.keys() == reads | writes
    for name in tools:
        assert tools[name].__aisuite_tool_metadata__.requires_approval is (name in writes)


def test_missing_browser_support_has_a_user_facing_setup_message(monkeypatch):
    monkeypatch.setattr(web.importlib.util, "find_spec", lambda _: None)
    state = web.BrowserController().state()
    assert not state["available"] and "reinstall" in state["detail"]


async def test_a_packaged_copy_falls_back_to_an_installed_browser_in_a_clean_profile(
    tmp_path, monkeypatch
):
    installed = tmp_path / "Edge"
    installed.touch()
    monkeypatch.setattr(web, "_installed_browsers", lambda: [installed])
    chromium = AsyncMock()
    chromium.executable_path = tmp_path / "missing"
    await web._launch(chromium)
    options = chromium.launch.await_args.kwargs
    assert options["executable_path"] == installed
    assert options["chromium_sandbox"]
    assert options["headless"] is False
    chromium.launch_persistent_context.assert_not_called()


async def test_private_subrequests_and_socket_destinations_are_blocked(monkeypatch):
    route = AsyncMock()
    route.request.url = "http://127.0.0.1:8080/"
    await web._route(route)
    route.abort.assert_awaited_once()
    route.continue_.assert_not_called()
    route.url = "ws://[::1]:8080/"
    await web._websocket(route)
    route.close.assert_awaited_once()
    route.connect_to_server.assert_not_called()
    route.connect_to_server = Mock()
    route.url = "wss://test.invalid/chat"
    monkeypatch.setattr(
        web, "check_url", lambda url: None if url == "https://test.invalid/chat" else "blocked"
    )
    await web._websocket(route)
    route.connect_to_server.assert_called_once()


class _Stub:
    def __init__(self):
        self.target = AsyncMock()

    def call(self, action, fn):
        class Page:
            def locator(_, selector):
                return self.target

        try:
            return asyncio.run(fn(Page()))
        except ValueError as exc:
            return {"error": str(exc)}


def test_uploads_resolve_the_live_folder_grant_before_touching_the_browser(tmp_path):
    folder = tmp_path / "allowed"
    folder.mkdir()
    granted = folder / "notes.txt"
    granted.write_text("test")
    outside = tmp_path / "unshared.txt"
    outside.write_text("test")
    browser = _Stub()
    roots = [RootDir(path=folder, writable=False)]
    upload = tools_for(browser, roots)["browser_upload_file"]
    assert upload("#field", str(outside))[FAILED]
    assert upload("#field", "../unshared.txt")[FAILED]
    assert upload("#field", str(folder))[FAILED]
    browser.target.set_input_files.assert_not_called()
    assert upload("#field", granted.name)["ok"]
    browser.target.set_input_files.assert_awaited_once_with(granted)
    roots.clear()
    assert upload("#field", str(granted))[FAILED]


def test_an_upload_cannot_follow_a_symlink_outside_the_grant(tmp_path):
    path = tmp_path / "notes"
    path.write_text("test")
    folder = tmp_path / "grant"
    folder.mkdir()
    try:
        (folder / "link").symlink_to(path)
    except OSError:
        pytest.skip("This system does not allow symlinks.")
    browser = _Stub()
    upload = tools_for(browser, str(folder))["browser_upload_file"]
    assert upload("input", "link")[FAILED]
    browser.target.set_input_files.assert_not_called()


_PAGE = """<!doctype html>
<title>Example</title>
<h1>Review work</h1>
<label>Topic <input id="topic"></label>
<input id="secret" type="password" value="hidden-text">
<select id="pick"><option value="A">Alpha</option><option value="B">Beta</option></select>
<button onclick="document.querySelector('p').textContent = topic.value + pick.value">Add</button>
<a target="_blank" href="/other">Other tab</a>
<p>Waiting</p>
<button>Same</button><button>Same</button>
<div style="height:2000px"></div>"""


@pytest.fixture
def offline_chromium(monkeypatch):
    playwright = pytest.importorskip("playwright.sync_api")
    with playwright.sync_playwright() as driver:
        if not Path(driver.chromium.executable_path).is_file():
            pytest.skip("The local Playwright Chromium cache isn't installed.")

    async def launch(chromium):
        return await chromium.launch(headless=True, args=["--host-resolver-rules=MAP * ~NOTFOUND"])

    checked = []

    def address(url):
        checked.append(url)
        return None if url.startswith("https://test.invalid/") else "blocked"

    async def pages(route):
        if route.request.url == "https://test.invalid/redirect":
            await route.fulfill(status=302, headers={"Location": "https://elsewhere.invalid/"})
        elif route.request.url == "https://test.invalid/payment":
            await route.fulfill(
                status=200,
                content_type="text/html",
                body="""<style>body {margin:0} iframe {border:0}</style>
                <iframe srcdoc="<input autocomplete='cc-number' value='1234'
                    style='position:absolute;inset:0;width:150px;height:40px'>"></iframe>""",
            )
        elif route.request.url.startswith("https://test.invalid/"):
            await route.fulfill(status=200, content_type="text/html", body=_PAGE)
        else:
            await route.abort()

    monkeypatch.setattr(web, "_launch", launch)
    monkeypatch.setattr(web, "check_url", address)
    monkeypatch.setattr(web, "_route", pages)
    browser = web.BrowserController()
    try:
        yield browser, tools_for(browser), checked
    finally:
        browser.shutdown()


def test_a_real_browser_can_work_with_the_page_without_leaking_to_another_chat(offline_chromium):
    browser, tools, _ = offline_chromium
    opened = tools["browser_open_url"]("https://test.invalid/")
    assert opened["title"] == "Example", opened
    summary = tools["browser_snapshot"](max_chars=6)
    assert summary["text"] == "Review" and summary["next_start"] == 6
    assert "work" in tools["browser_get_text"](start=6)["text"]
    assert "hidden-text" not in str(summary)
    button = next(row["selectorHint"] for row in summary["controls"] if row["text"] == "Add")
    assert tools["browser_type"]("label=Topic", "Entry ")["ok"]
    assert tools["browser_press"]("#topic", "End")["ok"]
    assert tools["browser_type"]("#secret", "x")[FAILED]
    assert tools["browser_select"]("#pick", "B")["ok"]
    assert tools["browser_click"](button)["ok"]
    assert "Entry B" in tools["browser_get_text"]()["text"]
    assert tools["browser_click"]("text=Same")[FAILED]
    assert tools["browser_scroll"](500)["scroll_y"] > 0
    image = tools["browser_screenshot"]()
    assert image["_screen_image"].startswith(b"\x89PNG")
    assert "path" not in image
    assert base64.b64decode(browser.screenshot()["screenshot_data_url"].split(",")[1]).startswith(
        b"\x89PNG"
    )
    assert not browser.state()["screenshot_data_url"]
    assert not tools_for(web.BrowserController())["browser_snapshot"]().get("text")
    assert tools["browser_click"]("text=Other tab")["ok"]
    for _ in range(25):
        tabs = tools["browser_tabs"]()["tabs"]
        if len(tabs) == 2:
            break
        tools["browser_wait"](50)
    assert len(tabs) == 2
    assert tools["browser_switch_tab"](tabs[1]["tab_id"])["url"].endswith("/other")
    assert tools["browser_close"]()["ok"]
    assert browser.state()["url"] == "" and not browser.state()["open"]
    assert tools["browser_screenshot"]()[FAILED]
    browser.shutdown()
    assert tools["browser_open_url"]("https://test.invalid/")[FAILED]
    assert not browser._thread.is_alive()


def test_screenshots_hide_private_fields_inside_embedded_forms(offline_chromium):
    from PIL import Image

    browser, tools, _ = offline_chromium
    assert tools["browser_open_url"]("https://test.invalid/payment")["ok"]
    model_image = tools["browser_screenshot"]()["_screen_image"]
    preview = base64.b64decode(browser.screenshot()["screenshot_data_url"].split(",")[1])
    for data in (model_image, preview):
        with Image.open(BytesIO(data)) as image:
            assert image.getpixel((40, 20))[:3] == (255, 0, 255)
            assert image.getpixel((240, 20))[:3] == (255, 255, 255)


def test_chromium_checks_the_destination_of_a_redirect_before_connecting(offline_chromium):
    _, tools, checked = offline_chromium
    out = tools["browser_open_url"]("https://test.invalid/redirect")
    assert out[FAILED]
    assert "https://elsewhere.invalid/" in checked


def test_close_during_an_address_check_never_dispatches_the_pending_action(monkeypatch):
    import threading

    browser = web.BrowserController()
    checking = threading.Event()
    page = Mock(url="https://test.invalid/")
    page.is_closed.return_value = False
    page.title = AsyncMock(return_value="Test")

    async def open_page():
        browser._page = page

    async def finishing_check(_url):
        checking.set()
        try:
            await asyncio.sleep(10)
        except asyncio.CancelledError:
            # wait_for can return a finished result on the same tick as cancellation.
            return None

    monkeypatch.setattr(browser, "_open", open_page)
    monkeypatch.setattr(web, "_check", finishing_check)
    action = AsyncMock(return_value={"ok": True})
    result = {}
    try:
        assert browser.call("open_url", AsyncMock(return_value={"ok": True}))["ok"]
        worker = threading.Thread(target=lambda: result.update(browser.call("click", action)))
        worker.start()
        assert checking.wait(timeout=2)
        assert browser.close()["ok"]
        worker.join(timeout=2)
        action.assert_not_awaited()
        assert "error" in result and not browser.state()["open"]
    finally:
        browser.shutdown()


def test_close_cancels_an_inflight_browser_wait_and_does_not_restart_the_window(offline_chromium):
    import threading
    import time

    browser, tools, _ = offline_chromium
    assert tools["browser_open_url"]("https://test.invalid/?code=discard#token")["ok"]
    assert browser.state()["url"] == "https://test.invalid/"
    result = {}
    worker = threading.Thread(target=lambda: result.update(tools["browser_wait"](12000)))
    worker.start()
    for _ in range(60):
        if browser.state()["last_action"] == "wait":
            break
        time.sleep(0.01)
    assert browser.close()["ok"]
    worker.join(timeout=2)
    assert not worker.is_alive() and result[FAILED]
    assert not browser.state()["open"]


def test_a_navigation_after_observation_requires_another_look(offline_chromium):
    browser, tools, _ = offline_chromium
    assert tools["browser_open_url"]("https://test.invalid/")["ok"]
    # A user changed what this conversation's browser is showing.
    future = asyncio.run_coroutine_threadsafe(
        browser._page.goto("https://test.invalid/other"), browser._loop
    )
    future.result(timeout=5)
    assert "page changed" in tools["browser_type"]("#topic", "Here")["error"]
    assert tools["browser_snapshot"]()["url"].endswith("/other")
    assert tools["browser_type"]("#topic", "Here")["ok"]
