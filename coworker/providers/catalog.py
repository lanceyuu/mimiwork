"""Model discovery for the Settings checklist. Never sends a completion."""

from __future__ import annotations

import os
import re
import time
from typing import Any

import httpx

from .registry import ProviderDescriptor, _normalize_ollama_url, model_page, provider_names

# Some vendors omit capabilities. Exclude dedicated media, embedding and other
# non-chat endpoints without requiring a release for each new model family.
_NON_CHAT = re.compile(
    r"(?:^|[-_/.])(?:audio|embed(?:ding|dings)?|image|imagen|live|moderation|music|realtime|rerank|"
    r"sora|speech|transcribe|tts|veo|video|whisper|dall-e)(?:$|[-_/.0-9])", re.I,
)


def supports_discovery(provider: ProviderDescriptor) -> bool:
    # Cloud accounts use family-qualified ids. The Mimi gateway exposes only
    # its four public tiers, never the underlying vendor catalog.
    return provider.name not in {"bedrock", "vertex", "qualitati", "qualitati_cn"}


def openrouter_free_models(rows: list[dict[str, Any]]) -> list[str]:
    free = [row for row in rows if str(row.get("id", "")).endswith(":free")
            and "tools" in (row.get("supported_parameters") or [])]
    free.sort(key=lambda row: -int(row.get("context_length") or 0))
    return [row["id"] for row in free]


def _chat_models(name: str, rows: list[dict[str, Any]], *, custom: bool) -> list[str]:
    if name == "openrouter":
        return openrouter_free_models(rows)
    if name == "openai" and not custom:
        rows = sorted(rows, key=lambda row: -int(row.get("created") or 0))
    result = []
    for row in rows:
        if name == "gemini":
            if "generateContent" not in row.get("supportedGenerationMethods", ()):
                continue
            model = row["name"].removeprefix("models/")
        elif name == "ollama":
            model = row["name"]
        else:
            model = row["id"]
        if not isinstance(model, str) or _NON_CHAT.search(model):
            continue
        if name == "openai" and not custom and not model.startswith(("gpt-", "o1", "o3", "o4", "ft:", "chatgpt-")):
            continue
        if row.get("type") in ("embedding", "rerank", "image", "audio"):
            continue
        result.append(model)
    return result


def discover_models(provider: ProviderDescriptor, profile: dict[str, Any]) -> list[str]:
    """Bound paginated reads and reject incomplete catalogs rather than replacing a good list."""
    name = provider.name
    base = (profile.get("base_url") or "").strip()
    env_key = os.getenv(provider.env_key, "") if provider.env_key else ""
    saved_key = profile.get("api_key") or ""
    # Match the built-in OpenAI client's environment override. A custom
    # endpoint should use its own stored key when one was supplied.
    key = (env_key or saved_key) if name == "openai" and not base else (saved_key or env_key)
    params = {}
    seen = set()
    rows: list[dict[str, Any]] = []
    deadline = time.monotonic() + 12
    while True:
        timeout = min(6.0, deadline - time.monotonic())
        if timeout <= 0 or len(seen) >= 20:
            raise TimeoutError
        if name == "ollama":
            root = _normalize_ollama_url(base).removesuffix("/v1")
            response = httpx.get(root + "/api/tags", timeout=timeout)
        else:
            response = model_page(provider, key, base, timeout=timeout, params=params or None)
        response.raise_for_status()
        data = response.json()
        page = data["models" if name in ("gemini", "ollama") else "data"]
        if not isinstance(page, list) or not all(isinstance(row, dict) for row in page):
            raise ValueError("Invalid catalog")
        rows.extend(page)
        if name == "gemini" and data.get("nextPageToken"):
            field, cursor = "pageToken", data["nextPageToken"]
        elif name == "anthropic" and data.get("has_more"):
            field, cursor = "after_id", data["last_id"]
        else:
            break
        if not isinstance(cursor, str) or not cursor or cursor in seen:
            raise ValueError("Invalid pagination")
        seen.add(cursor)
        params = {field: cursor}
    # OpenAI IDs are routed bare. Other providers are always explicitly
    # prefixed, so local tags like deepseek:8b are safe to offer there.
    models = _chat_models(name, rows, custom=bool(base))
    prefixes = set(provider_names())
    return list(dict.fromkeys(
        model for model in models if re.fullmatch(r"[^\s\x00-\x1f\x7f]{1,256}", model)
        and not (name == "openai" and ":" in model and model.partition(":")[0] in prefixes)
        and not (key and key in model)
    ))
