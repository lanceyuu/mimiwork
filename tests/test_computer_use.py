"""Desktop tests never enumerate, capture, or interact with the test runner's windows."""

import io
import os
import threading
from ctypes import wintypes
from dataclasses import replace
from types import SimpleNamespace

import pytest

from coworker.connectors import computer_use
from coworker.connectors._computer_native import DesktopError, Window, _Mac, _Windows
from coworker.connectors.computer_use import ComputerController, make_computer_tools
from coworker.tools.cancellation import tool_stop
from coworker.tools.registry import FAILED, RecoveryPolicy, ToolRegistry

WIN = Window(42, os.getpid() + 100000, "Editor", "Survey", -10, 20, 2560, 1440)


class FakeDesktop:
    def __init__(self):
        self.items = [WIN]
        self.actions = []
        self.requests = []

    def windows(self, request=False):
        self.requests.append(request)
        return self.items

    def lookup(self, handle):
        return next((w for w in self.items if w.handle == handle), None)

    def prepare(self):
        pass

    def capture(self, window):
        from PIL import Image

        self.actions.append(("capture", window))
        return Image.new("RGB", (window.width, window.height), (170, 230, 120))

    def perform(self, window, action, params, check):
        check()
        self.actions.append((action, window, params))


@pytest.fixture
def desktop():
    pytest.importorskip("PIL")
    native = FakeDesktop()
    controller = ComputerController(native)
    registry = ToolRegistry()
    registry.register_all(make_computer_tools(controller))
    return native, controller, registry


def _choose(controller):
    key = controller.windows()["windows"][0]["id"]
    assert controller.select(key)["ok"]
    assert controller.state()["window_id"] == key
    return key


def test_the_model_cannot_pick_its_own_window_or_replay_an_action(desktop):
    native, controller, registry = desktop
    assert controller.state()["enabled"] is False
    assert set(registry.names()) == {
        "computer_screenshot", "computer_type", "computer_click", "computer_press", "computer_scroll"
    }
    for name in registry.names():
        spec = registry.get(name)
        assert spec.metadata.requires_approval
        assert spec.recovery_policy == RecoveryPolicy.NON_REPLAYABLE
        assert "window_id" not in spec.schema["function"]["parameters"]["properties"]
    assert registry.execute("computer_screenshot")[FAILED]
    assert not controller.select(str(WIN.handle))["ok"]
    assert not native.actions and not native.requests


def test_only_current_choices_are_accepted_and_sensitive_apps_stay_hidden(desktop):
    native, controller, _ = desktop
    native.items.extend([
        replace(WIN, app="Terminal"), replace(WIN, app="WindowsTerminal.exe"),
        replace(WIN, app="1Password"), replace(WIN, app="MimiWork"),
        replace(WIN, pid=os.getpid()), replace(WIN, pid=os.getppid()),
    ])
    item, = controller.windows()["windows"]
    assert item["title"] == WIN.title and item["id"] != str(WIN.handle)
    native.items = [replace(WIN, pid=WIN.pid + 1)]
    assert not controller.select(item["id"])["ok"]
    assert not controller.state()["enabled"]


def test_a_denied_native_permission_keeps_computer_use_off(desktop, monkeypatch):
    native, controller, _ = desktop

    def denied(*args, **kwargs):
        raise DesktopError("Permission required")

    monkeypatch.setattr(native, "prepare", denied)
    key = controller.windows()["windows"][0]["id"]
    assert "Permission" in controller.select(key)["error"]
    monkeypatch.setattr(native, "windows", denied)
    assert controller.windows() == {"windows": [], "error": "Permission required"}
    assert controller.state()["enabled"] is False


def test_polling_after_close_drops_the_grant_without_listing_other_windows(desktop):
    native, controller, _ = desktop
    _choose(controller)
    native.items.clear()
    assert not controller.state()["enabled"]
    assert native.requests == [True]


def test_screenshot_pixels_map_to_the_selected_window_and_can_be_used_only_once(desktop):
    from PIL import Image

    native, controller, registry = desktop
    _choose(controller)
    assert registry.execute("computer_click", {"x": 1, "y": 2, "frame": ""})[FAILED]
    screen = registry.execute("computer_screenshot")
    with Image.open(io.BytesIO(screen["_screen_image"])) as im:
        assert im.format == "PNG"
        assert im.size == (screen["width"], screen["height"]) == (1280, 720)
    args = {"x": 210, "y": 400, "frame": screen["frame"], "clicks": 2}
    assert registry.execute("computer_click", args)["ok"]
    assert registry.execute("computer_click", args)[FAILED]
    assert native.actions == [("capture", WIN), ("click", WIN, {"x": 420, "y": 800, "clicks": 2})]


@pytest.mark.parametrize(("tool", "args"), [
    ("click", {"x": -1, "y": 0}), ("click", {"x": 1280, "y": 1}), ("click", {"x": 0, "y": 720}),
    ("click", {"x": True, "y": 34}), ("click", {"x": 0, "y": 1, "clicks": 3}),
    ("scroll", {"x": 0, "y": 0, "lines": 500}), ("press", {"key": "Ctrl+S"}),
    ("type", {"text": "first\nsecond"}), ("type", {"text": "x" * 501}),
])
def test_unbounded_input_is_refused_before_any_native_event(desktop, tool, args):
    native, controller, registry = desktop
    _choose(controller)
    token = registry.execute("computer_screenshot")["frame"]
    assert registry.execute(f"computer_{tool}", {"frame": token, **args})[FAILED]
    assert native.actions == [("capture", WIN)]


def test_moved_windows_expired_frames_and_changed_documents_stop_input(desktop, monkeypatch):
    native, controller, registry = desktop
    _choose(controller)
    token = registry.execute("computer_screenshot")["frame"]
    native.items = [replace(WIN, x=20)]
    assert registry.execute("computer_press", {"frame": token, "key": "enter"})[FAILED]
    now = computer_use.time.monotonic()
    token = registry.execute("computer_screenshot")["frame"]
    monkeypatch.setattr(computer_use.time, "monotonic", lambda: now + 130)
    assert registry.execute("computer_type", {"frame": token, "text": "Hello"})[FAILED]
    token = registry.execute("computer_screenshot")["frame"]
    native.items = [replace(WIN, title="Another document")]
    assert registry.execute("computer_type", {"frame": token, "text": "Hello"})[FAILED]
    assert controller.state()["enabled"] is False
    assert all(action[0] == "capture" for action in native.actions)


def test_disabling_mid_capture_prevents_the_image_from_leaving_the_window(desktop, monkeypatch):
    native, controller, registry = desktop
    _choose(controller)
    capture = native.capture

    def revoke(window):
        controller.disable()
        return capture(window)

    monkeypatch.setattr(native, "capture", revoke)
    result = registry.execute("computer_screenshot")
    assert result[FAILED] and "_screen_image" not in result
    assert not controller.state()["enabled"]


def test_cancellation_blocks_inflight_typing_and_the_frame_dies_with_the_grant(desktop):
    native, controller, registry = desktop
    old = _choose(controller)
    token = registry.execute("computer_screenshot")["frame"]
    controller.disable()
    new = _choose(controller)
    assert new != old
    assert registry.execute("computer_type", {"frame": token, "text": "Bonjour"})[FAILED]
    token = registry.execute("computer_screenshot")["frame"]
    stop = threading.Event()
    marker = tool_stop.set(stop)
    try:
        stop.set()
        assert registry.execute("computer_type", {"frame": token, "text": "Bonjour"})[FAILED]
    finally:
        tool_stop.reset(marker)
    assert native.actions == [("capture", WIN)] * 2


def test_macos_rechecks_the_front_window_and_blocks_an_overlay_after_activation(monkeypatch):
    backend = _Mac.__new__(_Mac)
    front = SimpleNamespace(processIdentifier=lambda: WIN.pid)
    space = SimpleNamespace(frontmostApplication=lambda: front)
    backend.kit = SimpleNamespace(NSWorkspace=SimpleNamespace(sharedWorkspace=lambda: space))
    backend.q = SimpleNamespace(CGEventSourceFlagsState=lambda _: 0, kCGEventSourceStateCombinedSessionState=0,
                                kCGEventFlagMaskCommand=1, kCGEventFlagMaskControl=2,
                                kCGEventFlagMaskAlternate=4, kCGEventFlagMaskShift=8)
    backend.secure = lambda: False
    visible = [(0, WIN)]
    monkeypatch.setattr(backend, "_visible", lambda: visible)
    backend._validate_focus(WIN, (10, 30))
    visible.insert(0, (5, replace(WIN, handle=123)))
    with pytest.raises(DesktopError):
        backend._validate_focus(WIN, (10, 30))
    visible[0] = (0, replace(WIN, handle=123))
    with pytest.raises(DesktopError):
        backend._validate_focus(WIN, None)


def test_windows_delivers_unicode_to_the_selected_child_and_refuses_a_switch(monkeypatch):
    backend = _Windows.__new__(_Windows)
    backend.w = wintypes
    posts = []
    backend.user = SimpleNamespace(
        GetForegroundWindow=lambda: WIN.handle,
        GetAncestor=lambda *_: WIN.handle,
        GetAsyncKeyState=lambda _: 0,
        PostMessageW=lambda *args: posts.append(args) or True,
    )
    monkeypatch.setattr(backend, "lookup", lambda _: WIN)
    monkeypatch.setattr(backend, "_focused_control", lambda _: 777)
    backend.perform(WIN, "type", {"text": "学生"}, lambda: None)
    assert posts == [(777, 0x102, ord(c), 1) for c in "学生"]
    backend.user.GetAncestor = lambda *_: 444
    with pytest.raises(DesktopError):
        backend.perform(WIN, "press", {"key": "enter"}, lambda: None)
    assert len(posts) == 2
