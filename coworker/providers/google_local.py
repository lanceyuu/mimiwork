"""A separate inference path for restricted Google Workspace tasks.

The ordinary Ollama profile can point to another machine and even a local
Ollama daemon can run cloud models. Neither a provider label nor a cached
model list is sufficient to decide whether to send a protected transcript.
"""

from __future__ import annotations

import re
from contextlib import contextmanager
from urllib.parse import urlsplit

import httpx

from .base import ModelCapabilities, ProviderClient
from .openai_provider import OpenAIProvider
from .registry import DEFAULT_OLLAMA_URL

LOCAL_REQUIRED = (
    "Drive and Gmail need a local model. Start Ollama on this computer with "
    "a downloaded model that supports tools, then retry. Other chats can still use Auto."
)


class LocalModelRequired(RuntimeError):
    def __init__(self):
        super().__init__(LOCAL_REQUIRED)


def _origin(url: str) -> str:
    try:
        parts = urlsplit(url.strip() or DEFAULT_OLLAMA_URL)
        host = {"localhost": "127.0.0.1", "127.0.0.1": "127.0.0.1", "::1": "[::1]"}.get(parts.hostname)
        if (
            not host or parts.scheme not in ("http", "https")
            or parts.username is not None or parts.password is not None
            or parts.path.rstrip("/") not in ("", "/v1") or parts.query or parts.fragment
        ):
            raise LocalModelRequired()
        port = f":{parts.port}" if parts.port is not None else ""
        return f"{parts.scheme}://{host}{port}"
    except (ValueError, AttributeError):
        raise LocalModelRequired() from None


def _local(metadata: dict) -> bool:
    return (
        not metadata.get("remote_host") and not metadata.get("remote_model")
        and (metadata.get("details") or {}).get("format") == "gguf"
    )


def _installed(client: httpx.Client, preferred: str) -> str:
    tags = client.get("/api/tags", timeout=3).raise_for_status().json()
    for entry in tags["models"]:
        name = entry.get("name", "")
        if not _local(entry) or not re.fullmatch(r"[a-zA-Z0-9._/-]+(?::[a-zA-Z0-9._-]+)?", name):
            continue
        if "cloud" in name.lower() or (preferred and name not in (preferred, preferred + ":latest")):
            continue
        info = client.post("/api/show", json={"model": name}, timeout=5).raise_for_status().json()
        if (_local(info) and "tools" in info.get("capabilities", [])
                and (info.get("model_info") or {}).get("general.architecture")):
            return name
    raise LocalModelRequired()


class GoogleLocalProvider(ProviderClient):
    """No gateway, credentials, proxy, redirects, provider overrides or cloud fallback."""

    def __init__(self, secrets=None):
        self.secrets = secrets

    @contextmanager
    def _checked(self, model: str):
        try:
            profile = (self.secrets.get("provider:ollama") or {}) if self.secrets is not None else {}
            origin = _origin(profile.get("base_url") or DEFAULT_OLLAMA_URL)
            with httpx.Client(base_url=origin, trust_env=False, follow_redirects=False, timeout=180) as http:
                preferred = model.removeprefix("ollama:") if model.startswith("ollama:") else ""
                name = _installed(http, preferred)
                yield origin, http, name
        except Exception:
            # Suppress errors containing prompts, headers or returned content.
            raise LocalModelRequired() from None

    def select(self, selection: str) -> str:
        with self._checked(selection) as (_, _, name):
            return "ollama:" + name

    def capabilities(self, model: str) -> ModelCapabilities:
        return ModelCapabilities(tools=True, vision=False)

    @contextmanager
    def _inference(self, model: str):
        from openai import OpenAI

        # Check again for alias or profile changes before every inference.
        with self._checked(model) as (origin, http, name):
            sdk = OpenAI(api_key="ollama", base_url=origin + "/v1", http_client=http, max_retries=0)
            yield OpenAIProvider(client=sdk), name

    def stream(self, *, model, messages, tools=None, **settings):
        with self._inference(model) as (provider, name):
            yield from provider.stream(model=name, messages=messages, tools=tools)

    def complete(self, *, model, messages, tools=None, **settings):
        with self._inference(model) as (provider, name):
            return provider.complete(model=name, messages=messages, tools=tools)
