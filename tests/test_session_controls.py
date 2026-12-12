"""Drive actual chat and approval events without touching the host desktop."""

import json

import pytest
from fastapi.testclient import TestClient
from test_computer_use import FakeDesktop

from coworker.connectors.computer_use import ComputerController
from coworker.permissions import Mode
from coworker.providers import AssistantTurn, ModelCapabilities, ProviderClient, ToolCall
from coworker.server import SessionManager, create_app

_TOKEN = "test-launch-token"
_HEADERS = {"X-OpenWorker-Token": _TOKEN, "X-MimiWork-Window": "user"}
_PATH = "/v1/sessions/work/computer"


class _Vision(ProviderClient):
    def __init__(self):
        self.requests = []
        self.actions = ["computer_screenshot", "computer_click"]
        self.vision = True

    def capabilities(self, model):
        return ModelCapabilities(vision=self.vision)

    def complete(self, *, model, messages, tools=None, **settings):
        if not tools:  # background title generation
            return AssistantTurn(text="Window test", finish_reason="stop")
        self.requests.append(messages)
        if not self.actions:
            return AssistantTurn(text="Checked.", finish_reason="stop")
        name, args = self.actions.pop(0), {}
        if name == "computer_click":
            result = json.loads(next(m["content"] for m in reversed(messages) if m["role"] == "tool"))
            if not result.get("frame"):
                return AssistantTurn(text="No frame.", finish_reason="stop")
            args = {"frame": result["frame"], "x": 10, "y": 10}
        return AssistantTurn(tool_calls=[ToolCall(id=name, name=name, arguments=args)])


@pytest.fixture
def live(tmp_path, monkeypatch):
    pytest.importorskip("PIL")
    monkeypatch.setenv("COWORKER_API_TOKEN", _TOKEN)
    fake, model = FakeDesktop(), _Vision()
    monkeypatch.setattr("coworker.server.manager.ComputerController", lambda: ComputerController(fake))
    mgr = SessionManager(workspace=tmp_path, provider=model, mode=Mode.AUTO, data_dir=tmp_path / "state")
    with TestClient(create_app(mgr), headers=_HEADERS) as client:
        with client.websocket_connect("/ws/session/work", subprotocols=["openworker", _TOKEN]) as ws:
            assert ws.receive_json()["type"] == "ready"
            yield client, ws, mgr, fake, model
        assert not mgr.computer_state("work")["enabled"]


def _select(client):
    choice = client.get(_PATH + "/windows").json()["windows"][0]
    assert client.post(_PATH, json={"window_id": choice["id"]}).json()["ok"]
    assert client.get(_PATH).json()["enabled"]


def _turn(ws, respond):
    ws.send_json({"type": "user_message", "text": "Inspect the shared window."})
    events = []
    while True:
        event = ws.receive_json()
        events.append(event)
        if event["type"] == "permission_required":
            respond(event["data"])
        if event["type"] == "turn_done":
            return events


def test_each_window_step_needs_live_consent_and_images_only_reach_the_next_request(live):
    client, ws, mgr, native, model = live
    _select(client)
    prompts = []

    def respond(data):
        assert "Survey" in data["reason"] and "Editor" in data["reason"]
        assert not mgr.inbox.pending("work")
        prompts.append(data["name"])
        ws.send_json({"type": "approval", "approval_id": data["approval_id"], "decision": "once"})

    events = _turn(ws, respond)
    assert prompts == ["computer_screenshot", "computer_click"]
    assert [action[0] for action in native.actions] == ["capture", "click"]
    assert len(model.requests) == 3
    assert ["data:image/png;base64" in json.dumps(req) for req in model.requests] == [False, True, False]
    record = mgr.session_store.load("work")
    for result in [events, record.messages, mgr.list_audit(session_id="work"),
                   [mgr.session_store.get_tool_run("work", i, 0) for i in range(len(record.messages))]]:
        text = json.dumps(result, default=str)
        for marker in ("_screen_image", "data:image/png", "iVBORw0", "\\x89PNG"):
            assert marker not in text


def test_an_old_or_untagged_reply_cannot_authorize_the_next_action(live):
    client, ws, mgr, native, model = live
    _select(client)
    ids = []

    def respond(data):
        ids.append(data["approval_id"])
        ws.send_json({"type": "approval", "approval_id": ids[0], "decision": "once"})
        if len(ids) == 2:
            ws.send_json({"type": "approval", "decision": "once"})
            ws.send_json({"type": "approval", "approval_id": ids[1], "decision": "deny"})

    _turn(ws, respond)
    assert len(set(ids)) == 2
    assert [action[0] for action in native.actions] == ["capture"]
    assert mgr.get_engine("work").answer_computer_approval("once", ids[0])


@pytest.mark.parametrize("stop", ["revoke", "window_closed", "unattended", "always_tool", "deny"])
def test_a_revoked_or_non_specific_approval_cannot_capture_anything(live, stop):
    client, ws, mgr, native, model = live
    _select(client)
    model.actions = ["computer_screenshot"]

    def respond(data):
        if stop == "revoke":
            assert client.post(_PATH, json={"window_id": ""}).json()["ok"]
        elif stop == "window_closed":
            native.items.clear()
            assert not client.get(_PATH).json()["enabled"]
        elif stop == "unattended":
            assert client.post("/v1/sessions/work/unattended", json={"unattended": True}).json()["ok"]
        else:
            ws.send_json({"type": "approval", "approval_id": data["approval_id"], "decision": stop})

    events = _turn(ws, respond)
    assert not native.actions
    assert any(e["type"] == "tool_finished" and e["data"]["status"] == "denied" for e in events)
    assert not mgr.get_engine("work").permissions.session_allow_tools


def test_window_titles_stay_in_the_local_picker_and_switching_chats_revokes_access(live):
    client, ws, mgr, native, model = live
    assert client.get(_PATH + "/windows", headers={"X-MimiWork-Window": ""}).status_code == 403
    assert client.get(_PATH + "/windows", headers={"Origin": "https://example.net"}).status_code == 403
    assert client.get(_PATH + "/windows", headers={"X-OpenWorker-Token": ""}).status_code == 401
    assert client.post(_PATH, json={"window_id": "42"}).json()["ok"] is False
    assert not native.requests
    _select(client)
    assert not mgr.computer_state("other")["enabled"]
    assert not client.post("/v1/sessions/other/computer", json={"window_id": "42"}).json()["ok"]
    engine = mgr.get_engine("work")
    for cb in list(mgr._session_clients["work"]):
        mgr.unregister_session_client("work", cb)
    assert not engine.computer_controller.state()["enabled"]
    assert engine.registry.execute("computer_screenshot")["error"]
    assert not native.actions


def test_a_text_only_model_cannot_trigger_a_capture(live):
    client, ws, mgr, native, model = live
    _select(client)
    model.vision = False
    model.actions = ["computer_screenshot"]
    events = _turn(ws, lambda _: pytest.fail("no permission needed for a refused capture"))
    assert not native.actions
    assert any("model that can see images" in str(e) for e in events)


def test_browser_state_and_images_belong_to_one_chat(live, monkeypatch):
    client, ws, mgr, native, model = live
    browser = mgr.get_engine("work").browser_controller
    other = mgr.get_engine("second").browser_controller
    assert browser is not other
    monkeypatch.setattr(browser, "state", lambda: {"open": True, "title": "First page"})
    assert client.get("/v1/browser/state?session_id=work").json()["title"] == "First page"
    assert not client.get("/v1/browser/state?session_id=second").json()["open"]
    assert not client.get("/v1/browser/state").json()["open"]
    actions = []
    monkeypatch.setattr(browser, "close", lambda: actions.append("close") or {"ok": True})
    assert client.post("/v1/browser/close?session_id=second").json()["ok"]
    assert not actions
    assert client.post("/v1/browser/close?session_id=work").json()["ok"]
    assert actions == ["close"]
    model.actions = ["browser_screenshot"]
    monkeypatch.setattr(browser, "call", lambda action, fn: {"ok": True, "_screen_image": b"private"})
    events = _turn(ws, lambda _: pytest.fail("browser reads need no prompt"))
    assert "data:image/png;base64,cHJpdmF0ZQ==" in json.dumps(model.requests[1])
    assert "_screen_image" not in json.dumps(events)


def test_browser_access_changes_apply_to_live_conversations_and_close_revoked_windows(live, monkeypatch):
    client, ws, mgr, native, model = live
    engine, other = mgr.get_engine("work"), mgr.get_engine("second")
    old = engine.browser_controller
    closed = []
    monkeypatch.setattr(old, "shutdown", lambda: closed.append(True))
    path = "/v1/sessions/work/connections"
    assert client.post(path, json={"connector": "browser", "enabled": False}).json()["ok"]
    assert closed and engine.browser_controller is None
    assert not any(n.startswith("browser_") for n in engine.registry.names())
    assert other.registry.get("browser_click")
    assert client.post(path, json={"connector": "browser", "enabled": True}).json()["ok"]
    assert mgr.get_engine("work") is engine and engine.browser_controller is not old
    assert engine.registry.get("browser_read_url") and engine.registry.get("browser_click")
    for enabled in (False, True):
        assert client.patch("/v1/connectors/browser/tools", json={
            "enabled": {"browser_click": enabled}
        }).json()["ok"]
        for chat in (engine, other):
            assert bool(chat.registry.get("browser_click")) == enabled
            assert chat.registry.get("browser_read_url")


def test_full_access_never_silently_submits_a_web_form_or_controls_the_desktop(live):
    client, ws, mgr, native, model = live
    engine = mgr.get_engine("work")
    for name in ("browser_click", "browser_type", "browser_upload_file", "computer_screenshot", "computer_press"):
        metadata = engine.registry.get(name).metadata
        engine.permissions.allow_tool_for_session(name)
        for mode in Mode:
            engine.permissions.mode = mode
            result = engine.permissions.evaluate(name, {}, metadata)
            assert not result.allowed
            assert result.needs_user == (mode not in {Mode.DISCUSS, Mode.PLAN})
