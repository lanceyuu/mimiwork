"""Model refresh uses the configured account and leaves picker preferences alone."""

import httpx
import pytest
from fastapi.testclient import TestClient

from coworker.providers import provider_descriptors
from coworker.server import SessionManager, create_app


@pytest.fixture
def manager(tmp_path, monkeypatch):
    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    for d in provider_descriptors():
        if d.env_key:
            monkeypatch.delenv(d.env_key, raising=False)
    return SessionManager(data_dir=tmp_path)


def pages(monkeypatch, *replies):
    requests = []

    def get(url, **kwargs):
        request = httpx.Request("GET", url, headers=kwargs.get("headers"), params=kwargs.get("params"))
        requests.append(request)
        page = replies[len(requests) - 1]
        if isinstance(page, Exception):
            raise page
        if isinstance(page, int):
            return httpx.Response(page, request=request, text="private key in provider error")
        return httpx.Response(200, request=request, json=page)

    monkeypatch.setattr(httpx, "get", get)
    return requests


def test_refresh_returns_account_choices_without_changing_the_default_or_enabling_models(manager, monkeypatch):
    manager.secrets.put("provider:openai", {"api_key": "stored-key"})
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    saved = manager._curated_models()
    requests = pages(monkeypatch, {"data": [
        {"id": "gpt-previous", "created": 2}, {"id": "gpt-current", "created": 5},
        {"id": "gpt-image-1"}, {"id": "gpt-audio"}, {"id": "text-embedding-3-small"},
        {"id": "gpt-current"}, {"id": "gpt-test-key"}, {"id": "gpt-realtime-preview"}, {"id": "whisper-1"},
    ]}, 401, ConnectionError("private key"), {"data": "bad response"})
    with TestClient(create_app(manager)) as client:
        url = "/v1/providers/openai/models/refresh"
        assert client.post(url).json() == {"ok": True, "models": ["gpt-current", "gpt-previous"]}
        assert str(requests[0].url) == "https://api.openai.com/v1/models"
        assert requests[0].headers["Authorization"] == "Bearer test-key"
        for _ in range(3):
            result = client.post(url).json()
            assert result["ok"] is False and "private" not in str(result) and "test-key" not in str(result)
            assert manager._suggested_models("openai") == ["gpt-current", "gpt-previous"]
    assert manager._curated_models() == saved
    manager.set_provider("openai", {"api_key": "replacement"})
    assert "gpt-current" not in manager._suggested_models("openai")


def test_gemini_follows_pages_and_only_offers_text_generation(manager, monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "google-test")
    requests = pages(monkeypatch, {"models": [
        {"name": "models/gemini-new", "supportedGenerationMethods": ["generateContent"]},
        {"name": "models/gemini-tts", "supportedGenerationMethods": ["generateContent"]},
        {"name": "models/other", "supportedGenerationMethods": ["embedContent"]},
    ], "nextPageToken": "more"}, {"models": [
        {"name": "models/gemini-fast", "supportedGenerationMethods": ["generateContent"]},
    ]})
    assert manager.refresh_provider_models("gemini")["models"] == ["gemini-new", "gemini-fast"]
    assert requests[1].url.params["pageToken"] == "more"
    assert all(r.headers["x-goog-api-key"] == "google-test" and "google-test" not in str(r.url) for r in requests)


def test_anthropic_follows_its_cursor_and_discards_an_incomplete_refresh(manager, monkeypatch):
    manager.secrets.put("provider:anthropic", {"api_key": "claude-test"})
    first = {"data": [{"id": "claude-new"}], "last_id": "claude-new", "has_more": True}
    requests = pages(monkeypatch, first, {"data": [{"id": "claude-small"}]}, first, first)
    assert manager.refresh_provider_models("anthropic")["models"] == ["claude-new", "claude-small"]
    assert requests[1].url.params["after_id"] == "claude-new"
    assert requests[1].headers["x-api-key"] == "claude-test"
    assert manager.refresh_provider_models("anthropic")["ok"] is False
    assert manager._suggested_models("anthropic") == ["claude-new", "claude-small"]


def test_custom_endpoints_cannot_redirect_a_model_to_another_provider(manager, monkeypatch):
    manager.secrets.put("provider:openai", {"api_key": "custom", "base_url": "https://example.test/v1/"})
    requests = pages(monkeypatch, {"data": [
        {"id": "org/local-model:32b"}, {"id": "qualitati:mimi-wolf"}, {"id": "has spaces"},
        {"id": "anthropic:claude"}, {"id": "other", "type": "embedding"},
    ]})
    assert manager.refresh_provider_models("openai")["models"] == ["org/local-model:32b"]
    assert str(requests[0].url) == "https://example.test/v1/models"


def test_ollama_refresh_bypasses_the_short_cache_even_after_removing_the_last_model(manager, monkeypatch):
    requests = pages(monkeypatch, {"models": [{"name": "deepseek:7b"}]}, {"models": []})
    assert manager.refresh_provider_models("ollama")["models"] == ["deepseek:7b"]
    assert manager._ollama_models() == ["ollama:deepseek:7b"]
    assert manager.refresh_provider_models("ollama") == {"ok": True, "models": []}
    assert manager._ollama_models() == []
    assert len(requests) == 2 and requests[0].url.path == "/api/tags"
    assert "Authorization" not in requests[0].headers


def test_openrouter_keeps_free_tool_models_first_by_context(manager, monkeypatch):
    manager.secrets.put("provider:openrouter", {"api_key": "test"})
    pages(monkeypatch, {"data": [
        {"id": "small:free", "supported_parameters": ["tools"]},
        {"id": "large:free", "supported_parameters": ["tools"], "context_length": 1000},
        {"id": "paid", "supported_parameters": ["tools"]}, {"id": "other:free"},
    ]})
    assert manager.refresh_provider_models("openrouter")["models"] == ["large:free", "small:free"]


def test_missing_or_fixed_providers_cannot_trigger_network_requests(manager, monkeypatch):
    requests = pages(monkeypatch)
    for name in ("openai", "qualitati", "qualitati_cn", "vertex", "bedrock", "unknown"):
        assert not manager.refresh_provider_models(name)["ok"]
    assert not requests
