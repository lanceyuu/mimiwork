"""QualiTaTi account client: sign-in outcomes, key minting, and what gets stored.

The invariant that matters most: after a successful sign-in the `provider:qualitati`
profile holds a durable API key + the gateway base URL — that is what makes the
"Mimi Hound · QualiTaTi credits" model actually work — and after sign-out neither secret
profile survives.
"""

from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from coworker.qualitati import (
    AUTH_PROFILE,
    PROVIDER_PROFILE,
    QualitatiClient,
)
from coworker.server import SessionManager, create_app


class FakeSecrets:
    def __init__(self):
        self.store = {}

    def get(self, profile):
        return self.store.get(profile)

    def put(self, profile, data):
        self.store[profile] = dict(data)

    def delete(self, profile):
        return self.store.pop(profile, None) is not None


class FakeHTTP:
    """Route-table fake for httpx.post/get/delete."""

    def __init__(self, routes):
        self.routes = routes
        self.calls = []

    def _respond(self, method, url, **kwargs):
        self.calls.append((method, url, kwargs))
        for (m, suffix), reply in self.routes.items():
            if m == method and url.endswith(suffix):
                status, body = reply(kwargs) if callable(reply) else reply
                return SimpleNamespace(status_code=status, json=lambda b=body: b)
        raise AssertionError(f"unexpected {method} {url}")

    def post(self, url, **kw):
        return self._respond("POST", url, **kw)

    def get(self, url, **kw):
        return self._respond("GET", url, **kw)

    def delete(self, url, **kw):
        return self._respond("DELETE", url, **kw)


PROFILE_BODY = {
    "id": 1,
    "username": "shubin",
    "email": "s@example.com",
    "credits": 420,
    "plan": "scholar",
}


def wire(monkeypatch, routes):
    fake = FakeHTTP(routes)
    import coworker.qualitati as mod

    monkeypatch.setattr(mod, "httpx", SimpleNamespace(
        post=fake.post, get=fake.get, delete=fake.delete,
        HTTPError=Exception, Response=SimpleNamespace,
    ))
    return fake


@pytest.fixture
def secrets():
    return FakeSecrets()


def test_successful_login_stores_jwt_key_and_provider(monkeypatch, secrets):
    wire(monkeypatch, {
        ("POST", "/api/login"): (200, {"access_token": "jwt-abc", "token_type": "bearer"}),
        ("POST", "/api/keys"): (200, {"id": 7, "key": "qt_secretkey", "warning": "…"}),
        ("GET", "/api/user/profile"): (200, PROFILE_BODY),
    })
    result = QualitatiClient(secrets).login("shubin", "pw")

    assert result["ok"] and result["signed_in"] and result["provider_configured"]
    assert result["profile"]["credits"] == 420
    assert secrets.store[AUTH_PROFILE]["access_token"] == "jwt-abc"
    provider = secrets.store[PROVIDER_PROFILE]
    assert provider["api_key"] == "qt_secretkey"
    assert provider["base_url"].endswith("/api/llm/v1")
    assert provider["qualitati_key_id"] == 7


def test_wrong_password_is_a_clean_error(monkeypatch, secrets):
    wire(monkeypatch, {
        ("POST", "/api/login"): (401, {"detail": "Incorrect username or password"}),
    })
    result = QualitatiClient(secrets).login("shubin", "nope")
    assert result["ok"] is False
    assert "Incorrect" in result["error"]
    assert AUTH_PROFILE not in secrets.store


def test_password_is_never_persisted(monkeypatch, secrets):
    wire(monkeypatch, {
        ("POST", "/api/login"): (200, {"access_token": "jwt", "token_type": "bearer"}),
        ("POST", "/api/keys"): (200, {"id": 1, "key": "qt_k"}),
        ("GET", "/api/user/profile"): (200, PROFILE_BODY),
    })
    QualitatiClient(secrets).login("shubin", "hunter2")
    import json

    assert "hunter2" not in json.dumps(secrets.store)


def test_mfa_flow_completes_in_two_steps(monkeypatch, secrets):
    wire(monkeypatch, {
        ("POST", "/api/login"): (200, {"mfa_required": True, "username": "shubin"}),
        ("POST", "/api/login/verify-mfa"): (200, {"access_token": "jwt-mfa"}),
        ("POST", "/api/keys"): (200, {"id": 2, "key": "qt_mfa"}),
        ("GET", "/api/user/profile"): (200, PROFILE_BODY),
    })
    client = QualitatiClient(secrets)
    first = client.login("shubin", "pw")
    assert first == {"ok": True, "mfa_required": True}
    assert secrets.store[AUTH_PROFILE]["pending_mfa_username"] == "shubin"

    second = client.verify_mfa("123456")
    assert second["ok"] and second["provider_configured"]
    assert secrets.store[PROVIDER_PROFILE]["api_key"] == "qt_mfa"


def test_mfa_without_pending_login_is_an_error(monkeypatch, secrets):
    wire(monkeypatch, {})
    result = QualitatiClient(secrets).verify_mfa("000000")
    assert result["ok"] is False


def test_key_mint_failure_still_signs_in(monkeypatch, secrets):
    """The account card should work even when /api/keys hiccups."""
    wire(monkeypatch, {
        ("POST", "/api/login"): (200, {"access_token": "jwt", "token_type": "bearer"}),
        ("POST", "/api/keys"): (500, {"detail": "boom"}),
        ("GET", "/api/user/profile"): (200, PROFILE_BODY),
    })
    result = QualitatiClient(secrets).login("shubin", "pw")
    assert result["ok"] and result["signed_in"]
    assert result["provider_configured"] is False
    assert PROVIDER_PROFILE not in secrets.store


def test_status_signed_out(monkeypatch, secrets):
    wire(monkeypatch, {})
    assert QualitatiClient(secrets).status() == {"ok": True, "signed_in": False, "site": "global"}


def test_status_prefers_the_durable_api_key(monkeypatch, secrets):
    secrets.put(AUTH_PROFILE, {"username": "shubin", "access_token": "jwt"})
    secrets.put(PROVIDER_PROFILE, {"api_key": "qt_k", "base_url": "x"})
    fake = wire(monkeypatch, {
        ("GET", "/api/user/profile"): (200, PROFILE_BODY),
        ("GET", "/api/llm/v1/models"): (200, {"werewolf_weekly": {"week": "2026-12-07", "remaining": 1}, "data": [
            {"id": "mimi-hound", "credits_remaining": 420},
            {"id": "mimi-puppy", "free_daily_cap": 500, "free_daily_remaining": 37},
        ]}),
    })

    result = QualitatiClient(secrets).status()
    assert result["signed_in"] and result["profile"]["credits"] == 420
    _, _, kwargs = fake.calls[0]
    assert kwargs["headers"] == {"X-API-Key": "qt_k"}  # JWT left unused
    # Mimi Puppy's allowance rides along, so the app can warn before the gateway refuses.
    free = result["free_tier"]
    assert free["model"] == "mimi-puppy" and free["cap"] == 500 and free["remaining"] == 37
    assert free["resets_at"].endswith("00:00:00+00:00")
    assert free["werewolf_weekly"] == {"week": "2026-12-07", "remaining": 1}


def test_status_offline_keeps_the_session(monkeypatch, secrets):
    secrets.put(AUTH_PROFILE, {"username": "shubin", "access_token": "jwt"})
    secrets.put(PROVIDER_PROFILE, {"api_key": "qt_k"})

    def down(kwargs):
        raise Exception("network down")

    import coworker.qualitati as mod

    class NetErr(Exception):
        pass

    monkeypatch.setattr(mod, "httpx", SimpleNamespace(
        get=lambda *a, **k: (_ for _ in ()).throw(NetErr()),
        post=None, delete=None, HTTPError=NetErr,
    ))
    result = QualitatiClient(secrets).status()
    assert result["signed_in"] is True
    assert "error" in result
    assert secrets.store  # nothing was wiped because of a network blip


def test_logout_revokes_the_key_and_wipes_both_profiles(monkeypatch, secrets):
    secrets.put(AUTH_PROFILE, {"username": "shubin", "access_token": "jwt"})
    secrets.put(PROVIDER_PROFILE, {"api_key": "qt_k", "qualitati_key_id": 7})
    fake = wire(monkeypatch, {("DELETE", "/api/keys/7"): (200, {"status": "revoked"})})

    result = QualitatiClient(secrets).logout()
    assert result == {"ok": True, "signed_in": False}
    assert secrets.store == {}
    assert fake.calls[0][0] == "DELETE"


def test_logout_works_offline(monkeypatch, secrets):
    secrets.put(AUTH_PROFILE, {"access_token": "jwt"})
    secrets.put(PROVIDER_PROFILE, {"api_key": "qt_k", "qualitati_key_id": 7})
    import coworker.qualitati as mod

    class NetErr(Exception):
        pass

    monkeypatch.setattr(mod, "httpx", SimpleNamespace(
        delete=lambda *a, **k: (_ for _ in ()).throw(NetErr()),
        post=None, get=None, HTTPError=NetErr,
    ))
    assert QualitatiClient(secrets).logout()["ok"] is True
    assert secrets.store == {}


def test_provider_descriptor_points_at_the_gateway():
    from coworker.providers.registry import get_descriptor

    d = get_descriptor("qualitati")
    assert d is not None
    base = next(f for f in d.fields if f.key == "base_url")
    assert base.default.endswith("/api/llm/v1")


def test_mimi_is_a_curated_model():
    from coworker.providers.matrix import MATRIX

    entry = MATRIX["qualitati:mimi-hound"]
    assert entry.caps.tools  # agent work needs tool calling


def test_legacy_qualitati_ids_keep_vision():
    """Sessions bound before the tier rename hold 'qualitati:mimi' — the gateway
    routes their images to a multimodal leg, so the engine must not strip them."""
    from coworker.providers.capabilities import capabilities_for

    for legacy in ("qualitati:mimi", "qualitati:hound", "qualitati:wolf"):
        assert capabilities_for(legacy).vision, legacy


def test_puppy_sends_images_on_the_global_site_but_not_yet_in_china():
    """US Puppy moved to GPT-6 Luna and EU Puppy has an image leg; both read a test image
    through the gateway on 2026-10-18. The China site was not measured."""
    from coworker.providers.capabilities import capabilities_for

    assert capabilities_for("qualitati:mimi-puppy").vision
    assert capabilities_for("qualitati:puppy").vision
    assert not capabilities_for("qualitati_cn:mimi-puppy").vision


# -- in-app registration (mirrors qualitati.com/register) --------------------------


def test_register_posts_json_and_never_stores_anything(monkeypatch, secrets):
    fake = wire(monkeypatch, {
        ("POST", "/api/register"): (200, {
            "success": True,
            "message": "Registration successful! Please check your email to verify your account.",
            "email_sent": True,
        }),
    })
    result = QualitatiClient(secrets).register(" newbie ", "n@example.com", "Str0ng!pw", "abc12")

    assert result["ok"] and result["email_sent"] and result["username"] == "newbie"
    assert "verify" in result["message"].lower()
    method, url, kw = fake.calls[0]
    assert url.endswith("/api/register")
    assert kw["json"] == {
        "username": "newbie", "email": "n@example.com", "password": "Str0ng!pw",
        "referrer_code": "ABC12",  # invite codes are upper-case server-side
    }
    assert secrets.store == {}  # no token, no password, nothing persisted


def test_register_without_invite_code_omits_the_field(monkeypatch, secrets):
    fake = wire(monkeypatch, {("POST", "/api/register"): (200, {"success": True, "email_sent": True})})
    QualitatiClient(secrets).register("a", "a@b.co", "pw", "")
    assert "referrer_code" not in fake.calls[0][2]["json"]


def test_register_surfaces_the_servers_reason(monkeypatch, secrets):
    wire(monkeypatch, {
        ("POST", "/api/register"): (400, {"detail": "Password must contain at least one uppercase letter"}),
    })
    result = QualitatiClient(secrets).register("a", "a@b.co", "weak")
    assert not result["ok"]
    assert result["error"] == "Password must contain at least one uppercase letter"


def test_register_requires_all_three_fields(secrets):
    assert not QualitatiClient(secrets).register("a", "", "pw")["ok"]


def test_register_non_json_success_is_a_clean_error(monkeypatch, secrets):
    """A proxy/CDN HTML response must not turn the loopback endpoint into a 500."""
    import coworker.qualitati as mod

    def bad_json():
        raise ValueError("not JSON")

    monkeypatch.setattr(
        mod,
        "httpx",
        SimpleNamespace(
            post=lambda *_a, **_kw: SimpleNamespace(status_code=200, json=bad_json),
            HTTPError=Exception,
            Response=SimpleNamespace,
        ),
    )

    result = QualitatiClient(secrets).register("newbie", "n@example.com", "Str0ng!pw")

    assert result == {"ok": False, "error": "unexpected response from QualiTaTi"}


def test_non_json_profile_does_not_undo_a_successful_login(monkeypatch, secrets):
    """Profile refresh is optional after auth + durable provider-key creation succeed."""
    import coworker.qualitati as mod

    def post(url, **_kwargs):
        if url.endswith("/api/login"):
            return SimpleNamespace(status_code=200, json=lambda: {"access_token": "jwt"})
        if url.endswith("/api/keys"):
            return SimpleNamespace(status_code=200, json=lambda: {"id": 7, "key": "qt_key"})
        raise AssertionError(url)

    def bad_json():
        raise ValueError("not JSON")

    monkeypatch.setattr(
        mod,
        "httpx",
        SimpleNamespace(
            post=post,
            get=lambda *_a, **_kw: SimpleNamespace(status_code=200, json=bad_json),
            HTTPError=Exception,
            Response=SimpleNamespace,
        ),
    )

    result = QualitatiClient(secrets).login("newbie", "Str0ng!pw")

    assert result == {"ok": True, "signed_in": True, "provider_configured": True}
    assert secrets.store[AUTH_PROFILE]["access_token"] == "jwt"
    assert secrets.store[PROVIDER_PROFILE]["api_key"] == "qt_key"


def test_a_name_clash_on_the_key_does_not_leave_the_user_without_models(monkeypatch, secrets):
    """The reported failure (2026-08-24): signed in, credits visible, and no Mimi models —
    because the account already had a key called "MimiWork desktop" (another computer, an
    earlier install) and the plain create was refused. The raw secret of that key can't be
    read back, so the mint retries under a name of its own instead of giving up."""
    attempts: list[str] = []

    def keys(kwargs):
        name = kwargs["json"]["name"]
        attempts.append(name)
        if name == "MimiWork desktop":
            return 400, {"detail": "An API key with this name already exists"}
        return 200, {"id": 11, "key": "qt_second"}

    wire(monkeypatch, {
        ("POST", "/api/login"): (200, {"access_token": "jwt-abc"}),
        ("POST", "/api/keys"): keys,
        ("GET", "/api/user/profile"): (200, PROFILE_BODY),
    })
    result = QualitatiClient(secrets).login("shubin", "pw")

    assert result["provider_configured"] is True
    assert secrets.store[PROVIDER_PROFILE]["api_key"] == "qt_second"
    assert len(attempts) >= 2 and attempts[0] == "MimiWork desktop"
    assert attempts[1] != attempts[0]  # a name of its own, not the same one again


def test_a_refusal_that_is_not_a_name_clash_is_not_retried(monkeypatch, secrets):
    """A 403 means the account may not mint keys at all; hammering it helps nobody."""
    attempts: list[str] = []

    def keys(kwargs):
        attempts.append(kwargs["json"]["name"])
        return 403, {"detail": "not allowed"}

    wire(monkeypatch, {
        ("POST", "/api/login"): (200, {"access_token": "jwt-abc"}),
        ("POST", "/api/keys"): keys,
        ("GET", "/api/user/profile"): (200, PROFILE_BODY),
    })
    result = QualitatiClient(secrets).login("shubin", "pw")
    assert result["provider_configured"] is False and len(attempts) == 1
    assert PROVIDER_PROFILE not in secrets.store


def test_reconnect_mints_the_key_without_asking_for_the_password_again(monkeypatch, secrets):
    """Signed in but keyless is repairable: the sign-in worked, only the key didn't."""
    secrets.put(AUTH_PROFILE, {"username": "shubin", "access_token": "jwt-abc"})
    wire(monkeypatch, {
        ("POST", "/api/keys"): (200, {"id": 12, "key": "qt_repaired"}),
        ("GET", "/api/user/profile"): (200, PROFILE_BODY),
    })
    client = QualitatiClient(secrets)
    assert client.status()["provider_configured"] is False

    assert client.ensure_provider_key() == {"ok": True, "provider_configured": True}
    assert secrets.store[PROVIDER_PROFILE]["api_key"] == "qt_repaired"
    assert client.status()["provider_configured"] is True
    # Already keyed: a second call is a no-op, not another key on the account.
    assert client.ensure_provider_key()["ok"] is True


def test_reconnect_without_a_sign_in_says_so(secrets):
    out = QualitatiClient(secrets).ensure_provider_key()
    assert not out["ok"] and out["error"] == "not signed in"


def test_reconnect_that_still_fails_explains_where_to_look(monkeypatch, secrets):
    secrets.put(AUTH_PROFILE, {"username": "shubin", "access_token": "jwt-abc"})
    wire(monkeypatch, {("POST", "/api/keys"): (403, {"detail": "nope"})})
    out = QualitatiClient(secrets).ensure_provider_key()
    assert not out["ok"] and "qualitati.com" in out["error"]


# -- the Mimi tiers, testable from the account card -----------------------------------


def test_testing_a_model_asks_it_to_answer_and_reports_what_came_back(tmp_path):
    """Listing a provider's catalog proves the key works; only a real completion proves the
    tier does. The card's Test button needs the second thing."""
    from types import SimpleNamespace

    calls: list[dict] = []

    class _Speaking:
        def complete(self, **kw):
            calls.append(kw)
            return SimpleNamespace(
                choices=[SimpleNamespace(message=SimpleNamespace(content=" ready "))]
            )

        def capabilities(self, model):
            from coworker.providers import ModelCapabilities

            return ModelCapabilities()

    manager = SessionManager(workspace=tmp_path, provider=_Speaking())
    client = TestClient(create_app(manager))
    out = client.post("/v1/models/test", json={"model": "qualitati:mimi-puppy"}).json()
    assert out == {"ok": True, "model": "qualitati:mimi-puppy", "reply": "ready"}
    assert calls[0]["model"] == "qualitati:mimi-puppy" and calls[0]["max_tokens"] == 16


def test_a_tier_that_refuses_is_reported_in_words_the_user_can_act_on(tmp_path):
    class _Refusing:
        def complete(self, **kw):
            raise RuntimeError(
                "Error code: 404 - {'error': {'message': 'The model `mimi-wolf` does not "
                "exist or you do not have access to it.'}}"
            )

        def capabilities(self, model):
            from coworker.providers import ModelCapabilities

            return ModelCapabilities()

    client = TestClient(create_app(SessionManager(workspace=tmp_path, provider=_Refusing())))
    out = client.post("/v1/models/test", json={"model": "qualitati:mimi-wolf"}).json()
    assert not out["ok"]
    assert "access" in out["error"].lower() or "mimi-wolf" in out["error"]


# --- the first-run promise (owner ask 2026-08-29): sign in → the Mimi models are in the
# --- picker and the FREE tier is the default, not a provider the account has no key for.


def _signin_manager(tmp_path, monkeypatch):
    wire(monkeypatch, {
        ("POST", "/api/login"): (200, {"access_token": "jwt-abc", "token_type": "bearer"}),
        ("POST", "/api/keys"): (200, {"id": 7, "key": "qt_secretkey"}),
        ("GET", "/api/user/profile"): (200, PROFILE_BODY),
    })
    return SessionManager(workspace=tmp_path)


def test_sign_in_puts_the_mimi_tiers_in_the_picker_and_defaults_to_puppy(tmp_path, monkeypatch):
    manager = _signin_manager(tmp_path, monkeypatch)
    assert manager.model == "gpt-5.6-sol"  # fresh install: a default with no key behind it
    out = manager.qualitati_login("shubin", "pw")
    assert out["ok"] is True
    models = manager._curated_models()
    for tier in ("qualitati:mimi-puppy", "qualitati:mimi-hound", "qualitati:mimi-wolf"):
        assert tier in models, tier
    assert manager.model == "qualitati:mimi-puppy"


def test_a_default_that_already_works_is_never_stolen(tmp_path, monkeypatch):
    manager = _signin_manager(tmp_path, monkeypatch)
    manager.secrets.put("provider:openai", {"api_key": "sk-real"})
    manager.set_default_model("gpt-5.6-sol")
    manager.qualitati_login("shubin", "pw")
    assert manager.model == "gpt-5.6-sol"  # their working choice stands
    assert "qualitati:mimi-puppy" in manager._curated_models()  # tiers still added


def test_the_tour_flag_round_trips_like_onboarded(tmp_path):
    manager = SessionManager(workspace=tmp_path)
    client = TestClient(create_app(manager))
    assert client.get("/v1/settings").json()["tour_seen"] is False
    assert client.post("/v1/settings/tour-seen", json={"value": True}).json()["ok"] is True
    assert client.get("/v1/settings").json()["tour_seen"] is True


@pytest.mark.parametrize("models", [
    [{"id": "other-free-model", "free_daily_cap": 50, "free_daily_remaining": 12}],
    [{"id": "mimi-puppy", "free_daily_cap": 500}],
    [{"id": "mimi-puppy", "free_daily_cap": 500, "free_daily_remaining": None}],
])
def test_another_models_allowance_or_missing_balance_is_not_puppy_exhaustion(monkeypatch, secrets, models):
    wire(monkeypatch, {("GET", "/api/llm/v1/models"): (200, {"data": models})})
    assert QualitatiClient(secrets)._free_tier({}) is None


def test_china_site_sign_in_lives_in_its_own_profiles(monkeypatch, secrets):
    """质见中国 is a separate provider: its sign-in mints a key on qualitati.cn and configures
    provider:qualitati_cn, and the global profiles are untouched — both can be signed in."""
    from coworker.qualitati import SITES

    fake = wire(monkeypatch, {
        ("POST", "/api/login"): (200, {"access_token": "jwt-cn", "token_type": "bearer"}),
        ("POST", "/api/keys"): (200, {"id": 3, "key": "qt_cnkey"}),
        ("GET", "/api/user/profile"): (200, PROFILE_BODY),
    })
    result = QualitatiClient(secrets, "cn").login("shubin", "pw")
    assert result["ok"] and result["signed_in"]
    assert all(url.startswith("https://qualitati.cn/") for _m, url, _kw in fake.calls)
    assert secrets.store[SITES["cn"]["auth"]]["base_url"] == "https://qualitati.cn"
    assert secrets.store[SITES["cn"]["keys"]]["base_url"] == "https://qualitati.cn/api/llm/v1"
    assert AUTH_PROFILE not in secrets.store and PROVIDER_PROFILE not in secrets.store
    assert QualitatiClient(secrets, "cn").status()["site"] == "cn"
    assert QualitatiClient(secrets).status() == {"ok": True, "signed_in": False, "site": "global"}


def test_the_data_tools_follow_the_models_site(secrets):
    """Owner rule 2026-09-11: a conversation on a 质见中国 model reads 质见中国 projects, even
    when only the global account is signed in (the tool then says to sign in there)."""
    from coworker.qualitati import SITES, site_credentials, tool_site
    from coworker.tools.context import tool_model

    secrets.put(AUTH_PROFILE, {"access_token": "jwt-global", "base_url": "https://qt.example"})
    assert tool_site(secrets) == "global"  # no model in flight → the signed-in site
    token = tool_model.set("qualitati_cn:mimi-puppy")
    try:
        assert tool_site(secrets) == "cn"
        assert site_credentials(secrets, "cn")["jwt"] is None
        secrets.put(SITES["cn"]["auth"], {"access_token": "jwt-cn"})
        creds = site_credentials(secrets, tool_site(secrets))
        assert creds["base"] == "https://qualitati.cn" and creds["jwt"] == "jwt-cn"
    finally:
        tool_model.reset(token)
    token = tool_model.set("openai:gpt-5.6-sol")
    try:
        assert tool_site(secrets) == "global"  # not a QualiTaTi model → whichever is signed in
    finally:
        tool_model.reset(token)


async def test_the_engine_tells_tools_which_model_is_answering(tmp_path):
    from test_engine_stop import OneTurnProvider, _tool_turn

    from coworker.engine import ApprovalOutcome, TurnEngine
    from coworker.permissions import PermissionEngine
    from coworker.tools import ToolRegistry
    from coworker.tools.context import tool_model

    seen = []

    def peek():
        seen.append(tool_model.get())
        return "ok"

    registry = ToolRegistry()
    registry.register(peek)

    async def approve(_):
        return ApprovalOutcome.ONCE

    engine = TurnEngine(
        provider=OneTurnProvider(_tool_turn([("peek", {})])), registry=registry,
        permissions=PermissionEngine(workspace_root=tmp_path), model="qualitati_cn:mimi-hound",
        approver=approve,
    )
    from coworker.events import EventType

    async for event in engine.run("go"):
        if event.type == EventType.TOOL_FINISHED:
            engine.request_interrupt()  # the scripted provider would call the tool forever
    assert seen[0] == "qualitati_cn:mimi-hound" and tool_model.get() is None


def test_the_login_endpoint_hands_the_site_to_the_client(tmp_path, monkeypatch):
    seen = {}

    class _Client:
        def login(self, username, password):
            return {"ok": True, "signed_in": True, "provider_configured": True}

    def fake_factory(self, site="global"):
        seen["site"] = site
        return _Client()

    monkeypatch.setattr(SessionManager, "_qualitati", fake_factory)
    monkeypatch.setattr(SessionManager, "_qualitati_key_changed", lambda self, site="global": None)
    monkeypatch.setattr(SessionManager, "_adopt_qualitati_models", lambda self, state, site="global": None)
    client = TestClient(create_app(SessionManager(workspace=tmp_path)))
    r = client.post("/v1/qualitati/login", json={"username": "u", "password": "p", "site": "cn"})
    assert r.status_code == 200 and r.json()["ok"] is True
    assert seen["site"] == "cn"
    assert client.get("/v1/qualitati/status", params={"site": "mars"}).status_code == 400


def test_the_china_provider_and_its_tiers_exist():
    from coworker.providers.matrix import MATRIX
    from coworker.providers.registry import get_descriptor

    d = get_descriptor("qualitati_cn")
    assert d.title.startswith("质见中国")
    assert [f.default for f in d.fields if f.key == "base_url"] == ["https://qualitati.cn/api/llm/v1"]
    for tier in ("puppy", "hound", "wolf", "werewolf"):
        assert "质见中国" in MATRIX[f"qualitati_cn:mimi-{tier}"].label


# ── Google / Microsoft: browser + loopback callback, PKCE-bound ─────────────

def _social_app(tmp_path, monkeypatch, config, exchange=(200, {"access_token": "jwt-g", "username": "gina"})):
    import base64
    import hashlib

    seen = {}

    def exchange_reply(kw):
        seen["verifier"] = kw["json"]["verifier"]
        return exchange

    fake = wire(monkeypatch, {
        ("GET", "/api/config"): (200, config),
        ("POST", "/api/auth/desktop/exchange"): exchange_reply,
        ("POST", "/api/keys"): (200, {"id": 9, "key": "qt_gkey"}),
        ("GET", "/api/user/profile"): (200, {**PROFILE_BODY, "username": "gina"}),
    })
    monkeypatch.setenv("COWORKER_API_TOKEN", "launch-token")
    monkeypatch.setenv("COWORKER_PORT", "51234")
    manager = SessionManager(workspace=tmp_path)
    client = TestClient(create_app(manager), headers={"x-openworker-token": "launch-token"})

    def challenge_matches(url):
        from urllib.parse import parse_qs, urlparse

        q = parse_qs(urlparse(url).query)
        digest = hashlib.sha256(seen["verifier"].encode()).digest()
        return q["challenge"][0] == base64.urlsafe_b64encode(digest).rstrip(b"=").decode()

    return manager, client, fake, challenge_matches


LIVE_CONFIG = {"social_signin": ["google", "microsoft"], "social_signin_desktop": True}


def test_google_sign_in_finishes_through_the_loopback_callback(tmp_path, monkeypatch):
    manager, client, _fake, challenge_matches = _social_app(tmp_path, monkeypatch, LIVE_CONFIG)
    assert client.get("/v1/qualitati/social").json() == {"providers": ["google", "microsoft"]}

    start = client.post("/v1/qualitati/social/start", json={"provider": "google"}).json()
    assert start["ok"] and "/api/auth/google/start?desktop=51234&challenge=" in start["url"]
    assert client.get("/v1/qualitati/social/poll").json() == {"pending": True}

    # The browser carries no launch token; the callback must still be reachable.
    page = TestClient(client.app).get("/qualitati/social/callback", params={"code": "handoff"})
    assert page.status_code == 200 and "Signed in" in page.text
    assert challenge_matches(start["url"])  # the verifier sent matches the challenge given out

    done = client.get("/v1/qualitati/social/poll").json()
    assert done["pending"] is False and done["ok"] and done["provider_configured"]
    assert manager.secrets.get(AUTH_PROFILE)["username"] == "gina"
    assert manager.secrets.get(PROVIDER_PROFILE)["api_key"] == "qt_gkey"


def test_a_cancelled_or_replayed_callback_signs_nobody_in(tmp_path, monkeypatch):
    manager, client, fake, _ = _social_app(tmp_path, monkeypatch, LIVE_CONFIG)
    browser = TestClient(client.app)
    assert browser.get("/qualitati/social/callback", params={"code": "x"}).status_code == 400  # nothing started

    client.post("/v1/qualitati/social/start", json={"provider": "microsoft"})
    page = browser.get("/qualitati/social/callback", params={"error": "mfa"})
    assert page.status_code == 400 and "two-step verification" in page.text
    poll = client.get("/v1/qualitati/social/poll").json()
    assert poll["pending"] is False and not poll["ok"] and "two-step" in poll["error"]
    # A second landing for the same flow is refused, not exchanged.
    assert browser.get("/qualitati/social/callback", params={"code": "late"}).status_code == 400
    assert not any(url.endswith("/exchange") for _, url, _ in fake.calls)
    assert manager.secrets.get(AUTH_PROFILE) is None


def test_no_buttons_until_the_site_can_finish_the_sign_in_in_the_app(tmp_path, monkeypatch):
    # An older QualiTaTi lists providers for its website but would leave the app signed out.
    _, client, _, _ = _social_app(tmp_path, monkeypatch, {"social_signin": ["google"]})
    assert client.get("/v1/qualitati/social").json() == {"providers": []}
    out = client.post("/v1/qualitati/social/start", json={"provider": "google"}).json()
    assert out["ok"] is False


def test_status_requests_and_keeps_each_weekly_count_separately(secrets, monkeypatch):
    secrets.put(AUTH_PROFILE, {"username": "shubin", "access_token": "jwt"})
    secrets.put(PROVIDER_PROFILE, {"api_key": "qt_k"})
    pools = {
        "wolf_weekly": {"week": "2026-12-07", "remaining": 4, "limit": 5},
        "werewolf_weekly": {"week": "2026-12-07", "remaining": 2, "limit": 3},
    }
    fake = wire(monkeypatch, {
        ("GET", "/api/user/profile"): (200, PROFILE_BODY),
        ("GET", "/api/llm/v1/models"): (200, {**pools, "data": [
            {"id": "mimi-puppy", "free_daily_cap": 500, "free_daily_remaining": 0},
        ]}),
    })
    tier = QualitatiClient(secrets).status()["free_tier"]
    assert all(tier[key] == value for key, value in pools.items())
    assert fake.calls[-1][2]["headers"] == {
        "X-API-Key": "qt_k", "X-Mimi-Weekly-Counts": "1", "X-Mimi-Daily-Counts": "1",
    }


@pytest.mark.parametrize("offer", [
    None, {"remaining": 1}, {"week": "bad", "remaining": 1},
    {"week": "2026-12-07", "remaining": True}, {"week": "2026-12-07", "remaining": 6, "limit": 5},
])
def test_an_invalid_weekly_offer_cannot_be_mistaken_for_a_paid_tier(secrets, monkeypatch, offer):
    wire(monkeypatch, {
        ("GET", "/api/llm/v1/models"): (200, {"wolf_weekly": offer, "data": [
            {"id": "mimi-puppy", "free_daily_cap": 500, "free_daily_remaining": 0},
        ]}),
    })
    assert QualitatiClient(secrets)._free_tier({}) is None

@pytest.mark.parametrize("change", [{}, {"day": "2026-12-14"}, {"limit": None}, {"remaining": True}, {"remaining": 4}, None])
def test_both_daily_counts_must_be_valid_before_offering_either(secrets, monkeypatch, change):
    data = {
        "wolf_daily": {"day": "2026-12-13", "remaining": 0, "limit": 5},
        "werewolf_weekly": {"week": "2026-12-07", "remaining": 1},
        "data": [{"id": "mimi-puppy", "free_daily_cap": 500, "free_daily_remaining": 0}],
    }
    if change is not None:
        data["werewolf_daily"] = {"day": "2026-12-13", "remaining": 3, "limit": 3, **change}
    wire(monkeypatch, {("GET", "/api/llm/v1/models"): (200, data)})
    tier = QualitatiClient(secrets)._free_tier({})
    if change == {}:
        assert tier["wolf_daily"]["remaining"] == 0 and tier["werewolf_daily"]["remaining"] == 3
        assert "werewolf_weekly" not in tier
    else:
        assert tier is None
