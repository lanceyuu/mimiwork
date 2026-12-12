"""Small platform adapters that capture one window and target its owner for input."""

from __future__ import annotations

import ctypes
import io
import sys
import time
from dataclasses import dataclass

_MOVED = "The window moved, lost focus or is covered. Bring it to the front and take a fresh screenshot."
_MODIFIERS = "Release any modifier keys before using desktop controls."
_RECORDING = "Allow Screen Recording for MimiWork in System Settings, Privacy & Security. Then reopen MimiWork."
_ACCESS = "Allow Accessibility for MimiWork in System Settings, Privacy & Security. Then choose the window again."


class DesktopError(Exception):
    """Only these platform errors are safe to show to the model."""


@dataclass(frozen=True)
class Window:
    handle: int
    pid: int
    app: str
    title: str
    x: int
    y: int
    width: int
    height: int

    @property
    def identity(self):
        return self.handle, self.pid, self.app, self.title


def native_backend():
    if sys.platform == "darwin":
        return _Mac()
    if sys.platform == "win32":
        return _Windows()
    raise ImportError("No desktop backend")


class _Mac:
    def __init__(self):
        import AppKit
        import Quartz

        self.q = Quartz
        self.kit = AppKit
        # macOS suppresses keyboard monitoring while a secure text field is active.
        self.secure = ctypes.CDLL("/System/Library/Frameworks/Carbon.framework/Carbon").IsSecureEventInputEnabled
        self.secure.restype = ctypes.c_bool

    def _visible(self, request=False, handle=0):
        q = self.q
        if not q.CGPreflightScreenCaptureAccess():
            if not request or not q.CGRequestScreenCaptureAccess():
                raise DesktopError(_RECORDING)
        options = q.kCGWindowListOptionIncludingWindow if handle else q.kCGWindowListOptionOnScreenOnly
        for row in q.CGWindowListCopyWindowInfo(options | q.kCGWindowListExcludeDesktopElements, handle) or []:
            bounds = row[q.kCGWindowBounds]
            if handle and not row.get(q.kCGWindowIsOnscreen):
                continue
            if not row.get(q.kCGWindowAlpha, 1) or not bounds["Width"] or not bounds["Height"]:
                continue
            yield row[q.kCGWindowLayer], Window(
                int(row[q.kCGWindowNumber]), int(row[q.kCGWindowOwnerPID]),
                str(row.get(q.kCGWindowOwnerName, "")), str(row.get(q.kCGWindowName, "")),
                *(int(bounds[k]) for k in ("X", "Y", "Width", "Height")),
            )

    def windows(self, request=False):
        return [w for layer, w in self._visible(request) if layer == 0]

    def lookup(self, handle):
        return next((w for layer, w in self._visible(handle=handle) if layer == 0), None)

    def prepare(self):
        if not self.q.CGPreflightPostEventAccess() and not self.q.CGRequestPostEventAccess():
            raise DesktopError(_ACCESS)

    def capture(self, win):
        from PIL import Image

        q = self.q
        if not q.CGPreflightScreenCaptureAccess():
            raise DesktopError(_RECORDING)
        raw = q.CGWindowListCreateImage(
            q.CGRectNull, q.kCGWindowListOptionIncludingWindow, win.handle,
            q.kCGWindowImageBoundsIgnoreFraming | q.kCGWindowImageNominalResolution,
        )
        if raw is None:
            raise DesktopError("Could not capture that window. Check Screen Recording permission.")
        image = self.kit.NSBitmapImageRep.alloc().initWithCGImage_(raw)
        data = image.representationUsingType_properties_(self.kit.NSBitmapImageFileTypePNG, {})
        return Image.open(io.BytesIO(bytes(data)))

    def _validate_focus(self, win, point):
        q = self.q
        active = self.kit.NSWorkspace.sharedWorkspace().frontmostApplication()
        if not active or active.processIdentifier() != win.pid:
            raise DesktopError(_MOVED)
        if self.secure():
            raise DesktopError("Finish secure input yourself before continuing.")
        flags = q.CGEventSourceFlagsState(q.kCGEventSourceStateCombinedSessionState)
        if flags & (q.kCGEventFlagMaskCommand | q.kCGEventFlagMaskControl |
                    q.kCGEventFlagMaskAlternate | q.kCGEventFlagMaskShift):
            raise DesktopError(_MODIFIERS)
        # WindowServer returns windows front to back, including sheets and popovers.
        for layer, current in self._visible():
            if current == win:
                return
            if layer == 0 or (point and current.x <= point[0] < current.x + current.width
                              and current.y <= point[1] < current.y + current.height):
                raise DesktopError(_MOVED)
        raise DesktopError(_MOVED)

    def perform(self, win, action, params, check):
        q = self.q
        if not q.CGPreflightPostEventAccess():
            raise DesktopError(_ACCESS)
        app = self.kit.NSRunningApplication.runningApplicationWithProcessIdentifier_(win.pid)
        if not app:
            raise DesktopError(_MOVED)
        check()
        if not app.isActive():
            app.activateWithOptions_(self.kit.NSApplicationActivateIgnoringOtherApps)
            for _ in range(20):
                if app.isActive():
                    break
                time.sleep(0.025)
        point = (win.x + params["x"], win.y + params["y"]) if "x" in params else None

        def send(*events):
            self._validate_focus(win, point)
            check()
            # Deliver each complete down/up pair to this process only. Posting to the
            # global HID stream would let an app switch redirect input after approval.
            for event in events:
                q.CGEventSetFlags(event, 0)
                q.CGEventPostToPid(win.pid, event)

        if action == "click":
            for count in range(1, params["clicks"] + 1):
                events = [
                    q.CGEventCreateMouseEvent(None, kind, point, q.kCGMouseButtonLeft)
                    for kind in (q.kCGEventLeftMouseDown, q.kCGEventLeftMouseUp)
                ]
                for event in events:
                    q.CGEventSetIntegerValueField(event, q.kCGMouseEventClickState, count)
                send(*events)
        elif action == "scroll":
            event = q.CGEventCreateScrollWheelEvent(None, q.kCGScrollEventUnitLine, 1, -params["lines"])
            q.CGEventSetLocation(event, point)
            send(event)
        else:
            codes = {"enter": 36, "tab": 48, "backspace": 51, "escape": 53,
                     "left": 123, "right": 124, "down": 125, "up": 126}
            code = codes[params["key"]] if action == "press" else 0
            text = params.get("text", "")
            # Quartz takes UTF-16 lengths. Keep each event below 20 code units.
            for start in range(0, max(1, len(text)), 9):
                chunk = text[start:start + 9]
                events = [q.CGEventCreateKeyboardEvent(None, code, down) for down in (True, False)]
                if chunk:
                    for event in events:
                        q.CGEventKeyboardSetUnicodeString(event, len(chunk.encode("utf-16-le")) // 2, chunk)
                send(*events)


class _Windows:
    def __init__(self):
        from ctypes import wintypes as w

        self.w = w
        self.user = u = ctypes.WinDLL("user32", use_last_error=True)
        self.kernel = k = ctypes.WinDLL("kernel32", use_last_error=True)
        self.callback = ctypes.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
        # HWND and HANDLE are pointer-sized, including when Python's int fits 32 bits.
        for fn, result, *args in [
            (u.EnumWindows, w.BOOL, self.callback, w.LPARAM),
            (u.IsWindowVisible, w.BOOL, w.HWND), (u.IsIconic, w.BOOL, w.HWND),
            (u.GetWindowTextW, ctypes.c_int, w.HWND, w.LPWSTR, ctypes.c_int),
            (u.GetWindowThreadProcessId, w.DWORD, w.HWND, ctypes.POINTER(w.DWORD)),
            (u.GetWindowRect, w.BOOL, w.HWND, ctypes.POINTER(w.RECT)),
            (u.GetForegroundWindow, w.HWND), (u.SetForegroundWindow, w.BOOL, w.HWND),
            (u.GetAncestor, w.HWND, w.HWND, w.UINT), (u.WindowFromPoint, w.HWND, w.POINT),
            (u.ScreenToClient, w.BOOL, w.HWND, ctypes.POINTER(w.POINT)),
            (u.GetClientRect, w.BOOL, w.HWND, ctypes.POINTER(w.RECT)),
            (u.GetGUIThreadInfo, w.BOOL, w.DWORD, ctypes.c_void_p),
            (u.GetAsyncKeyState, ctypes.c_short, ctypes.c_int),
            (u.GetWindowLongW, w.LONG, w.HWND, ctypes.c_int),
            (u.PostMessageW, w.BOOL, w.HWND, w.UINT, w.WPARAM, w.LPARAM),
            (k.OpenProcess, w.HANDLE, w.DWORD, w.BOOL, w.DWORD),
            (k.QueryFullProcessImageNameW, w.BOOL, w.HANDLE, w.DWORD, w.LPWSTR, ctypes.POINTER(w.DWORD)),
            (k.CloseHandle, w.BOOL, w.HANDLE),
        ]:
            fn.restype = result
            fn.argtypes = args

    def lookup(self, handle):
        u, k, w = self.user, self.kernel, self.w
        if not u.IsWindowVisible(handle) or u.IsIconic(handle):
            return None
        rect, pid = w.RECT(), w.DWORD()
        title = ctypes.create_unicode_buffer(1024)
        if not u.GetWindowTextW(handle, title, len(title)) or not u.GetWindowRect(handle, ctypes.byref(rect)):
            return None
        u.GetWindowThreadProcessId(handle, ctypes.byref(pid))
        process = k.OpenProcess(0x1000, False, pid.value)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not process:
            return None
        try:
            path = ctypes.create_unicode_buffer(1024)
            size = w.DWORD(len(path))
            if not k.QueryFullProcessImageNameW(process, 0, path, ctypes.byref(size)):
                return None
        finally:
            k.CloseHandle(process)
        return Window(handle, pid.value, path.value.rsplit("\\", 1)[-1].removesuffix(".exe"),
                      title.value, rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top)

    def windows(self, request=False):
        handles = []
        self.user.EnumWindows(self.callback(lambda h, _: handles.append(h) or True), 0)
        return [win for h in handles if (win := self.lookup(h)) is not None]

    def prepare(self):
        # Windows enforces process integrity at message delivery time.
        pass

    def capture(self, win):
        from PIL import ImageGrab

        return ImageGrab.grab(window=win.handle)

    def _focused_control(self, win):
        w = self.w

        class GuiThreadInfo(ctypes.Structure):
            _fields_ = [
                ("cbSize", w.DWORD), ("flags", w.DWORD), ("active", w.HWND), ("focus", w.HWND),
                ("capture", w.HWND), ("menu", w.HWND), ("move", w.HWND), ("caret", w.HWND),
                ("caretRect", w.RECT),
            ]

        info = GuiThreadInfo()
        info.cbSize = ctypes.sizeof(info)
        if not self.user.GetGUIThreadInfo(0, ctypes.byref(info)) or not info.focus or info.menu:
            raise DesktopError(_MOVED)
        if self.user.GetWindowLongW(info.focus, -16) & 0x20:  # ES_PASSWORD
            raise DesktopError("Finish secure input yourself before continuing.")
        return info.focus

    def perform(self, win, action, params, check):
        u, w = self.user, self.w
        check()
        if u.GetForegroundWindow() != win.handle:
            u.SetForegroundWindow(win.handle)
        if action in ("click", "scroll"):
            pos = w.POINT(win.x + params["x"], win.y + params["y"])
            target = u.WindowFromPoint(pos)
        else:
            target = self._focused_control(win)

        def post(*events):
            if (not target or u.GetForegroundWindow() != win.handle or self.lookup(win.handle) != win
                    or u.GetAncestor(target, 2) != win.handle):
                raise DesktopError(_MOVED)
            if action in ("click", "scroll"):
                if u.WindowFromPoint(pos) != target:
                    raise DesktopError(_MOVED)
            elif self._focused_control(win) != target:
                raise DesktopError(_MOVED)
            if any(u.GetAsyncKeyState(key) & 0x8000 for key in (0x10, 0x11, 0x12, 0x5B, 0x5C)):
                raise DesktopError(_MODIFIERS)
            check()
            for msg, key, value in events:
                if not u.PostMessageW(target, msg, key, value):
                    raise DesktopError("This app declined the action. Complete this step yourself.")

        if action == "click":
            point = w.POINT(pos.x, pos.y)
            rect = w.RECT()
            if (not u.ScreenToClient(target, ctypes.byref(point)) or not u.GetClientRect(target, ctypes.byref(rect))
                    or not (0 <= point.x < rect.right and 0 <= point.y < rect.bottom)):
                raise DesktopError(_MOVED)
            coords = point.x | (point.y << 16)
            for index in range(params["clicks"]):
                post((0x203 if index else 0x201, 1, coords), (0x202, 0, coords))
        elif action == "scroll":
            coords = (pos.x & 0xffff) | ((pos.y & 0xffff) << 16)
            post((0x20A, (-120 * params["lines"] & 0xffff) << 16, coords))
        elif action == "type":
            raw = params["text"].encode("utf-16-le")
            for i in range(0, len(raw), 2):
                post((0x102, int.from_bytes(raw[i:i + 2], "little"), 1))
        else:
            keys = {"enter": 13, "tab": 9, "backspace": 8, "escape": 27,
                    "left": 37, "up": 38, "right": 39, "down": 40}
            key = keys[params["key"]]
            post((0x100, key, 1), (0x101, key, 0xC0000001))
