"""One short-lived, loopback-only browser sign-in per native connector.

Slack requires a registered localhost redirect. Google uses an ephemeral IPv4
port. The browser never receives access to the sidecar API or its launch token.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import secrets
import webbrowser
from dataclasses import dataclass, field
from typing import Any, Callable

from aiohttp import web

from ..connectors import accounts, gmail_accounts
from ..connectors.browser_oauth import SignInError, provider_for
from ..connectors.descriptors import get_descriptor
from ..google_grants import VaultUnavailable
from ..secrets import SecretStore

_SLACK_PORT = 43851
_TIMEOUT = 300
_CANCELLED = "Sign-in was cancelled. Return to MimiWork to try again."
_FAILED = "Could not finish sign-in. Return to MimiWork and try again."


@dataclass
class _Flow:
    # The identifier sent to the GUI is independent of the browser's OAuth state.
    id: str = field(default_factory=lambda: secrets.token_urlsafe(18))
    task: asyncio.Task | None = None
    status: str = "authorizing"
    error: str = ""


class ConnectorSignIns:
    def __init__(self, store: SecretStore, browser_page: Callable[..., str]):
        self.store = store
        self.browser_page = browser_page
        self.flows: dict[str, _Flow] = {}

    def start(self, name: str, *, history: bool = False) -> dict[str, Any]:
        provider = provider_for(name)
        if provider is None:
            return {"ok": False, "error": "This connector does not support browser sign-in."}
        config = provider.client_config(self.store)
        if not config:
            return {"ok": False, "error": "Browser sign-in needs setup for this installation."}
        if name == "slack" and history:
            config = {**config, "history": "1"}
        existing = self.flows.get(name)
        if existing and existing.status == "authorizing":
            return {"ok": False, "error": "A sign-in is already open for this connector."}
        if name == "slack" and self._has_socket():
            return {"ok": False, "error": "Disconnect Slack Socket Mode before signing in."}
        flow = self.flows[name] = _Flow()
        flow.task = asyncio.create_task(self._run(name, flow, provider, config, existing))
        return {"ok": True, "flow_id": flow.id}

    def status(self, name: str, flow_id: str) -> dict[str, Any]:
        flow = self.flows.get(name)
        if not flow or flow.id != flow_id:
            return {"ok": False, "status": "failed", "error": "Sign-in expired. Please try again."}
        return {"ok": True, "status": flow.status, "error": flow.error}

    async def cancel(self, name: str, flow_id: str | None = None) -> None:
        flow = self.flows.get(name)
        if not flow or (flow_id is not None and flow.id != flow_id):
            return
        if flow.task and not flow.task.done():
            if flow.status == "authorizing":
                flow.status, flow.error = "failed", _CANCELLED
                flow.task.cancel()
            await asyncio.gather(flow.task, return_exceptions=True)

    async def close(self) -> None:
        for name in list(self.flows):
            await self.cancel(name)

    def _has_socket(self) -> bool:
        profile = self.store.get("slack:default") or {}
        return bool(profile.get("bot_token") and profile.get("app_token"))

    async def _run(
        self, name: str, flow: _Flow, provider: Any, config: dict, previous: _Flow | None
    ) -> None:
        # A retry can arrive while the previous browser is still receiving its result.
        if previous and previous.task and not previous.task.done():
            await asyncio.shield(asyncio.gather(previous.task, return_exceptions=True))
        title = get_descriptor(name).title
        state = secrets.token_urlsafe(32)
        verifier = secrets.token_urlsafe(64)
        digest = hashlib.sha256(verifier.encode("ascii")).digest()
        challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
        code = asyncio.get_running_loop().create_future()
        finished = asyncio.Event()
        slack = name == "slack"
        path = "/slack/oauth/callback" if slack else "/"

        def page(detail: str, ok: bool = False) -> web.Response:
            heading = f"{title} connected" if ok else "Sign-in could not finish"
            return web.Response(
                text=self.browser_page(heading, detail, ok=ok, connector=name),
                content_type="text/html",
                status=200 if ok else 400,
                headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"},
            )

        async def callback(request: web.Request) -> web.Response:
            query = request.query
            if (
                request.host != host
                or code.done()
                or len(query.getall("state", [])) != 1
                or not secrets.compare_digest(query["state"].encode(), state.encode())
            ):
                return page("This sign-in link is invalid or has expired.")
            # Claim the state once, including on denial. Never echo provider input.
            if "error" in query or len(query.getall("code", [])) != 1:
                code.set_result("")
            else:
                code.set_result(query["code"])
            await finished.wait()
            if flow.status == "connected":
                return page("You can close this tab and return to MimiWork.", ok=True)
            return page(flow.error or _FAILED)

        app = web.Application()
        app.router.add_get(path, callback, allow_head=False)
        # Codes and state must never enter HTTP access logs.
        runner = web.AppRunner(app, access_log=None, shutdown_timeout=2)
        host = ""
        try:
            await runner.setup()
            site = web.TCPSite(runner, "127.0.0.1", _SLACK_PORT if slack else 0)
            try:
                await site.start()
            except OSError:
                raise SignInError(
                    "Could not open the local sign-in port. Close other copies of MimiWork and try again."
                )
            host = ("localhost" if slack else "127.0.0.1") + f":{runner.addresses[0][1]}"
            redirect = f"http://{host}{path}"
            url = provider.authorize_url(config, redirect, state, challenge)
            if not await asyncio.wait_for(asyncio.to_thread(webbrowser.open, url), timeout=30):
                raise SignInError("Could not open your default browser. Please try again.")
            result = await asyncio.wait_for(code, timeout=_TIMEOUT)
            if not result:
                raise SignInError("Sign-in was cancelled or access was denied. Please try again.")

            # Only the event-loop task may persist a grant. A cancelled exchange
            # can finish on the worker thread but can never restore credentials.
            profile = await asyncio.to_thread(provider.exchange, config, redirect, result, verifier)
            if slack:
                if self._has_socket():
                    raise SignInError("Disconnect Slack Socket Mode before signing in.")
                self.store.put("slack:default", profile)
            else:
                if name == "gmail":
                    saved = gmail_accounts.managed_connect_account(self.store, profile)
                else:
                    saved = accounts.add_account(self.store, name, profile["account"], profile)
                if not saved.get("ok"):
                    raise SignInError(_FAILED)
            flow.status = "connected"
        except asyncio.TimeoutError:
            flow.status, flow.error = "failed", "Sign-in timed out. Please try again."
        except (SignInError, VaultUnavailable) as exc:
            flow.status, flow.error = "failed", str(exc)
        except Exception:
            # Network and parsing exceptions can include tokens or authorization codes.
            flow.status, flow.error = "failed", _FAILED
        finally:
            finished.set()
            await runner.cleanup()
