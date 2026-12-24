"""Connect / disconnect / list connectors — writes tokens to the SecretStore.

Pure functions over a SecretStore so they're testable without the server. `validate=False`
skips the network check (used by tests). Secrets are never returned — only status + the
public bot identity captured at connect time.
"""

from __future__ import annotations

from typing import Any

from ..google_grants import VaultUnavailable
from ..secrets import SecretStore
from .browser_oauth import provider_for
from .catalog_copy import about_for, access_for
from .descriptors import (
    configured_mcp_server,
    get_descriptor,
    list_descriptors,
    mcp_connector_for_server,
)
from .tool_defs import patch_tool_settings, tool_dicts

_EXPERIMENTAL_KEY = "experimental:settings"


def experimental_enabled(secrets: SecretStore) -> bool:
    """Whether the user has opted in to experimental (use-at-your-own-risk) connectors."""
    return bool((secrets.get(_EXPERIMENTAL_KEY) or {}).get("enabled"))


def set_experimental_enabled(secrets: SecretStore, value: bool) -> dict[str, Any]:
    secrets.put(_EXPERIMENTAL_KEY, {"enabled": bool(value)})
    return {"ok": True, "enabled": bool(value)}


def _profile_connected(descriptor, profile: dict[str, Any]) -> bool:
    if not descriptor.available:
        return False
    if descriptor.auth == "none":
        return True
    if descriptor.name == "slack" and profile.get("mode") == "browser":
        return bool(profile.get("access_token") and profile.get("team_id"))
    if profile.get("mode") == "relay":
        # Leftover managed-relay profile: the cloud relay was removed, so this
        # counts as NOT connected — the UI must not claim a dead pipe works.
        return False
    required = [
        f.key for f in descriptor.fields if f.required and f.key != "allowed_users"
    ]
    return bool(profile) and all(bool(profile.get(k)) for k in required)


def _mcp_tokens_present(secrets: SecretStore, name: str) -> bool:
    # Lazy import: the mcp package pulls in the MCP SDK, which connector listing
    # shouldn't pay for unless an MCP-backed profile actually exists.
    from ..mcp.oauth import has_tokens

    return has_tokens(name, secrets)


def connector_list(secrets: SecretStore) -> list[dict[str, Any]]:
    show_experimental = experimental_enabled(secrets)
    out: list[dict[str, Any]] = []
    for d in list_descriptors():
        # Experimental connectors are invisible (not just disabled) until the user opts in;
        # hiding them here also drops their tools from engine builds via
        # _enabled_connector_tools, so flipping the setting off cuts access immediately.
        if d.experimental and not show_experimental:
            continue
        profile = secrets.get(f"{d.name}:default") or {}
        mcp_server = configured_mcp_server(d.name, secrets) if d.name == "notion" else None
        mcp_name = mcp_server.name if mcp_server else profile.get("mcp_server", d.name)
        mcp_connected = (
            bool(d.mcp_url)
            and (d.name != "notion" or mcp_server is not None)
            and _mcp_tokens_present(secrets, mcp_name)
        )
        mcp_mode = bool(d.mcp_url) and (
            (profile.get("mode") == "mcp" and (d.name != "notion" or mcp_server is not None))
            or bool(mcp_server and mcp_server.enabled and mcp_connected)
        )
        if mcp_mode:
            # MCP-backed connect: the profile is just a marker — connected-ness
            # lives with the OAuth tokens (mcp-oauth:<name> in the SecretStore).
            connected = mcp_connected
        else:
            connected = _profile_connected(d, profile)
        entry = {
            "name": d.name,
            "title": d.title,
            "icon": d.icon,
            "blurb": d.blurb,
            # Pre-connect detail page copy (UX-DECISIONS §38): About paragraph
            # (may be empty → GUI omits the group) + honest Access bullets.
            "about": about_for(d.name),
            "access": access_for(d.name),
            "auth": d.auth,
            "two_way": d.two_way,
            "channels": d.channels,
            "available": d.available,
            "brand_color": d.brand_color,
            "logo": d.logo,
            "aliases": list(d.aliases),
            # MCP-backed one-click (vendor-hosted MCP server + local OAuth) —
            # distinct from `managed` (broker OAuth): no cloud sign-in needed.
            "mcp": bool(d.mcp_url),
            "fields": [f.to_dict() for f in d.fields],
            "instructions": d.instructions,
            "connected": connected,
            "account": None if mcp_mode else profile.get("account"),
            "enabled": bool(profile.get("enabled", True))
            and connected
            and (not mcp_mode or mcp_server is None or mcp_server.enabled),
            # The actual allow-list (the GUI manages it inline); was a bare count.
            "allowed_users": list(profile.get("allowed_users") or []),
            # Manual Socket Mode only: explicitly selected humans who may resolve
            # consequential Inbox prompts. Relay uses its OAuth installer instead.
            "approval_owner_ids": list(profile.get("approval_owner_ids") or []),
            "tools": tool_dicts(secrets, d.name),
            "experimental": d.experimental,
            "risk_notice": d.risk_notice,
            "managed": d.managed,
            "managed_paused": d.managed_paused,
            # Whether THIS profile came from managed OAuth (vs manual paste).
            "managed_profile": bool(profile.get("managed")),
            # "relay" for the managed cloud path; empty for manual/token connect.
            "mode": "mcp" if mcp_mode else (
                "" if d.name == "notion" and profile.get("mode") == "mcp"
                else profile.get("mode") or ""
            ),
        }
        provider = provider_for(d.name)
        if provider:
            entry["browser_auth"] = True
            entry["browser_configured"] = bool(provider.client_config(secrets))
        if d.mcp_url:
            entry["mcp_server"] = mcp_name
            entry["mcp_status"] = (
                "disabled"
                if mcp_server and not mcp_server.enabled
                else "configured" if mcp_connected else "needs_auth"
            )
        if d.name == "slack":
            if profile.get("mode") == "browser":
                entry.update(two_way=False, channels=False, auth="oauth")
            # Managed relay is multi-workspace: each `slack:team:*` profile is one
            # connected workspace with its OWN allow-list (ids are workspace-scoped).
            entry["workspaces"] = _slack_workspaces(secrets)
            if profile.get("mode") == "relay":
                # Dormant Manual-mode owners may remain beside preserved Socket
                # Mode credentials; they never authorize a bare Relay target.
                entry["approval_owner_ids"] = []
        if d.name == "gmail":
            # Multi-account: each `gmail:account:*` profile is one mailbox; the
            # :default profile is just the default pointer + privacy filters.
            from . import gmail_accounts

            accounts = _gmail_account_list(secrets)
            default_email = gmail_accounts.default_account(secrets)
            entry["accounts"] = accounts
            entry["connected"] = bool(accounts)
            entry["enabled"] = bool(profile.get("enabled", True)) and bool(accounts)
            entry["account"] = default_email or None
            entry["managed_profile"] = any(
                a["email"] == default_email and a["managed"] for a in accounts
            )
            entry["filters"] = gmail_accounts.get_filters(secrets)
        if d.name == "google_calendar":
            # Multi-account, same shape as gmail: each `google_calendar:account:*`
            # profile is one Google account; :default is just the default pointer.
            from . import gcal_accounts

            accounts = _gcal_account_list(secrets)
            default_email = gcal_accounts.default_account(secrets)
            entry["accounts"] = accounts
            entry["connected"] = bool(accounts)
            entry["enabled"] = bool(profile.get("enabled", True)) and bool(accounts)
            entry["account"] = default_email or None
            entry["managed_profile"] = any(
                a["email"] == default_email and a["managed"] for a in accounts
            )
        if d.name == "github":
            # Managed relay is multi-installation: each `github:install:*`
            # profile is one App installation with its OWN allow-list of
            # sender logins. The manual PAT path stays on the default profile.
            entry["installations"] = _github_installations(secrets)
            if entry["installations"] and profile.get("mode") == "relay":
                first = entry["installations"][0]
                entry["account"] = entry["account"] or first["account_login"]
        if d.account_field and not mcp_mode:
            # Generic multi-account (batch-2 connectors): each
            # `<name>:account:*` profile is one account; :default is pointer-only.
            from . import accounts as _accounts

            rows = _accounts.account_rows(secrets, d.name)
            default_id = _accounts.default_account(secrets, d.name)
            entry["accounts"] = rows
            entry["connected"] = bool(rows)
            entry["enabled"] = bool(profile.get("enabled", True)) and bool(rows)
            default_row = next((r for r in rows if r["account_id"] == default_id), None)
            entry["account"] = (default_row or {}).get("name") or None
            entry["managed_profile"] = bool((default_row or {}).get("managed"))
        if d.name in {"gmail", "google_drive"}:
            rows = entry.get("accounts", [])
            if profile.get("vault_locked") or (rows and all(r.get("vault_locked") for r in rows)):
                entry.update(vault_locked=True, connected=False, enabled=False)
        if d.name == "hubspot":
            # Multi-portal: each `hubspot:portal:*` profile is one portal; the
            # :default profile is the default pointer + hidden-fields policy.
            from . import hubspot_portals

            portals = _hubspot_portal_list(secrets)
            default_hub = hubspot_portals.default_portal(secrets)
            entry["portals"] = portals
            entry["connected"] = bool(portals)
            entry["enabled"] = bool(profile.get("enabled", True)) and bool(portals)
            default_row = next((p for p in portals if p["hub_id"] == default_hub), None)
            entry["account"] = (default_row or {}).get("name") or None
            entry["managed_profile"] = bool((default_row or {}).get("managed"))
            entry["hidden_fields"] = hubspot_portals.get_hidden_fields(secrets)
        out.append(entry)
    return out


def _slack_workspaces(secrets: SecretStore) -> list[dict[str, Any]]:
    # Managed-relay workspaces were removed with the cloud dependency; the one
    # manual Socket Mode workspace is represented by the :default profile itself.
    return []


def _github_installations(secrets: SecretStore) -> list[dict[str, Any]]:
    # Managed GitHub App installations were removed with the cloud relay; any
    # leftover github:install:* profiles are cleaned up on disconnect below.
    return []


def _gmail_account_list(secrets: SecretStore) -> list[dict[str, Any]]:
    from time import time

    from . import gmail_accounts

    default = gmail_accounts.default_account(secrets)
    out = []
    for email, profile in gmail_accounts.list_accounts(secrets):
        expires = float(profile.get("expires") or 0)
        out.append(
            {
                "email": email,
                "default": email == default,
                "managed": bool(profile.get("managed")),
                "mode": "browser" if profile.get("mode") == "browser" else "",
                **({"vault_locked": True} if profile.get("vault_locked") else {}),
                "scopes": profile.get("scope") or "",
                # Expired with no way to renew silently → the GUI offers Reauthorize.
                "needs_reauth": bool(
                    profile.get("needs_reauth")
                    or (expires and expires < time() and not profile.get("refresh_token"))
                ),
            }
        )
    return out


def _gcal_account_list(secrets: SecretStore) -> list[dict[str, Any]]:
    from time import time

    from . import gcal_accounts

    default = gcal_accounts.default_account(secrets)
    out = []
    for email, profile in gcal_accounts.list_accounts(secrets):
        expires = float(profile.get("expires") or 0)
        out.append(
            {
                "email": email,
                "default": email == default,
                "managed": bool(profile.get("managed")),
                "scopes": profile.get("scope") or "",
                # Expired with no way to renew silently → the GUI offers Reauthorize.
                "needs_reauth": bool(
                    expires and expires < time() and not profile.get("refresh_token")
                ),
            }
        )
    return out


def _hubspot_portal_list(secrets: SecretStore) -> list[dict[str, Any]]:
    from . import hubspot_portals

    default = hubspot_portals.default_portal(secrets)
    out = []
    for hub_id, profile in hubspot_portals.list_portals(secrets):
        scope = str(profile.get("scope") or "")
        out.append(
            {
                "hub_id": hub_id,
                "name": profile.get("account") or f"portal {hub_id}",
                "sandbox": bool(profile.get("sandbox")),
                "default": hub_id == default,
                "managed": bool(profile.get("managed")),
                # Consent tier granted at connect: managed profiles reveal it in
                # their scope grant; a manual private-app token doesn't say.
                "access": (".write" in scope and "write") or (scope and "read") or "",
            }
        )
    return out


def update_connector_tools(
    secrets: SecretStore, name: str, enabled: dict[str, Any]
) -> dict[str, Any]:
    if get_descriptor(name) is None:
        return {"ok": False, "error": "unknown connector"}
    return patch_tool_settings(secrets, name, enabled)


def connect_connector(
    secrets: SecretStore,
    name: str,
    fields: dict[str, Any],
    *,
    validate: bool = True,
    acknowledged: bool = False,
) -> dict[str, Any]:
    d = get_descriptor(name)
    if d is None or not d.available:
        return {"ok": False, "error": "unknown or unavailable connector"}
    if d.experimental:
        if not experimental_enabled(secrets):
            return {"ok": False, "error": "experimental connectors are disabled"}
        if not acknowledged:
            return {
                "ok": False,
                "error": "risk acknowledgment required",
                "risk_notice": d.risk_notice,
            }

    # Reconnect-safe: never let a re-submit clobber a stored secret. The GUI masks a connected
    # connector's secret fields (it shows the placeholder, e.g. `xoxb-…`), so a blank — or
    # mask-equal — submission means "keep what's stored", not "overwrite with the mask". (This is
    # the bug that reset a real token down to its 6-char placeholder.)
    existing = secrets.get(f"{name}:default") or {}
    if name == "slack" and existing.get("mode") == "browser":
        return {"ok": False, "error": "Disconnect Slack before switching to Socket Mode."}
    if name == "email" and (address := str(fields.get("address") or "").strip()):
        # Signing in again with a new password keeps this mailbox's servers and sender name,
        # and a second mailbox takes nothing from the first.
        from . import accounts as _accounts

        existing = _accounts.resolve(secrets, name, address)[2] or {}

    def _resolved(f) -> str:
        v = str(fields.get(f.key) or "").strip()
        if f.key == "allowed_users":
            return v  # a list in storage / CSV in the form — handled separately below
        if not v or (f.secret and v == (f.placeholder or "").strip()):
            return str(existing.get(f.key) or "").strip()
        return v

    raw = {f.key: _resolved(f) for f in d.fields}
    missing = [f.label for f in d.fields if f.required and not raw.get(f.key)]
    if missing:
        return {"ok": False, "error": "missing: " + ", ".join(missing)}

    allowed = sorted(
        {u.strip() for u in raw.get("allowed_users", "").split(",") if u.strip()}
    )
    if not allowed and existing.get("allowed_users"):
        allowed = list(
            existing["allowed_users"]
        )  # don't wipe the live allow-list on reconnect
    token_creds = {k: v for k, v in raw.items() if k != "allowed_users" and v}

    identity = None
    if validate and d.validate is not None:
        result = d.validate(token_creds)
        if not result.ok:
            return {"ok": False, "error": result.error or "validation failed"}
        identity = result.identity

    profile_type = (
        "oauth" if d.auth == "oauth" else "none" if d.auth == "none" else "token"
    )
    profile: dict[str, Any] = {"type": profile_type, "enabled": True, **token_creds}
    if any(f.key == "allowed_users" for f in d.fields):
        profile["allowed_users"] = allowed
    if name == "slack" and existing.get("approval_owner_ids"):
        # Re-pasting manual Socket Mode tokens must not erase the locally selected
        # approval owners.
        profile["approval_owner_ids"] = list(existing["approval_owner_ids"])
    if identity:
        profile["account"] = identity
    if name == "gmail":
        # A manual connection beside browser accounts must retain the default
        # mailbox and the user's sender and label filters.
        from . import gmail_accounts

        profile.setdefault("account", "default")
        try:
            return gmail_accounts.managed_connect_account(secrets, profile)
        except VaultUnavailable as exc:
            return {"ok": False, "error": str(exc)}
    if d.account_field:
        # Account-patterned connector: connecting ADDS an account (a second
        # submit with different creds is a second account, not an overwrite).
        from . import accounts as _accounts

        account_id = _accounts.derive_account_id(d, profile)
        try:
            result = _accounts.add_account(secrets, name, account_id, profile)
        except VaultUnavailable as exc:
            return {"ok": False, "error": str(exc)}
        if not result.get("ok"):
            return result
        if name == "notion":
            from ..mcp.config import load_mcp_servers, patch_global_server

            # Choosing manual access pauses MCP without discarding browser sign-ins.
            for server in load_mcp_servers(secrets=secrets):
                if server.enabled and mcp_connector_for_server(server.name, server.url) == name:
                    patch_global_server(server.name, {"enabled": False})
            pointer = secrets.get(f"{name}:default") or {}
            pointer.pop("mode", None)
            pointer.pop("mcp_server", None)
            pointer["enabled"] = True
            secrets.put(f"{name}:default", pointer)
        return {"ok": True, "account": identity or account_id, "account_id": account_id}
    secrets.put(f"{name}:default", profile)
    return {"ok": True, "account": identity}






def disconnect_connector(secrets: SecretStore, name: str) -> dict[str, Any]:
    if name == "notion":
        from ..mcp.config import patch_global_server
        from ..mcp.oauth import has_tokens, sign_out

        server = configured_mcp_server(name, secrets)
        profile = secrets.get(f"{name}:default") or {}
        if server and (
            profile.get("mode") == "mcp"
            or (server.enabled and has_tokens(server.name, secrets))
        ):
            # Disconnecting MCP preserves manual accounts and custom server settings.
            sign_out(server.name, secrets)
            patch_global_server(server.name, {"enabled": False})
            profile.pop("mode", None)
            profile.pop("mcp_server", None)
            if profile:
                secrets.put(f"{name}:default", profile)
            else:
                secrets.delete(f"{name}:default")
            return {"ok": True}
    dropped_accounts = False
    from . import accounts as _accounts

    if _accounts.is_account_connector(name):
        for account_id, _profile in _accounts.list_accounts(secrets, name):
            dropped_accounts = (
                secrets.delete(_accounts.prefix(name) + account_id) or dropped_accounts
            )
    if name == "gmail":
        # Whole-connector disconnect drops every mailbox (per-account removal
        # lives on the Gmail page); filters go too — an explicit full reset.
        from . import gmail_accounts

        for email, _profile in gmail_accounts.list_accounts(secrets):
            dropped_accounts = (
                secrets.delete(gmail_accounts.PREFIX + email) or dropped_accounts
            )
    if name == "google_calendar":
        from . import gcal_accounts

        for email, _profile in gcal_accounts.list_accounts(secrets):
            dropped_accounts = (
                secrets.delete(gcal_accounts.PREFIX + email) or dropped_accounts
            )
    if name == "hubspot":
        from . import hubspot_portals

        for hub_id, _profile in hubspot_portals.list_portals(secrets):
            dropped_accounts = (
                secrets.delete(hubspot_portals.PREFIX + hub_id) or dropped_accounts
            )
    if name == "github":
        # Sweep leftover managed-relay installation profiles (feature removed).
        for entry in list(secrets.status()):
            prof = entry.get("profile", "")
            if prof.startswith("github:install:"):
                dropped_accounts = secrets.delete(prof) or dropped_accounts
    profile = secrets.get(f"{name}:default") or {}
    if profile.get("mode") == "mcp":
        # MCP-backed connect: forget the OAuth tokens + DCR registration and remove
        # the seeded server entry, so a reconnect runs a fresh flow.
        from ..mcp import config as mcp_config
        from ..mcp import oauth as mcp_oauth

        dropped_accounts = mcp_oauth.sign_out(name, secrets) or dropped_accounts
        mcp_config.delete_global_server(name)
    return {"ok": secrets.delete(f"{name}:default") or dropped_accounts}
