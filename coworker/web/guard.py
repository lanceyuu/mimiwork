"""Address guard for URLs the model chooses.

`web_fetch` and `browser_read_url` take a URL straight from the model, and the model's
input is untrusted by design — it reads web pages, email and Slack messages, all of which
are documented as "data, not instructions". A page that talks the agent into fetching
`http://169.254.169.254/` or `http://127.0.0.1:11434/` turns a read-only research tool into
a probe of the machine's own network position, and `web_fetch` is `requires_approval=False`,
so no prompt ever appears.

This blocks the ranges that are only reachable *because* MimiWork runs on the user's
machine: loopback, RFC1918 and other private space, link-local (which covers the cloud
metadata endpoint at 169.254.169.254), and the reserved/multicast blocks.

Every hop is checked, not just the first: `follow_redirects=True` otherwise lets a public
URL 302 straight to loopback, which is the standard way this filter is bypassed.

DNS rebinding is closed by connection-level pinning: `get_checked` rewrites each hop so the
client connects to the exact address that passed the check (name in Host and SNI, so virtual
hosting and certificate verification still see the name). A record with a ~0 TTL that flips
to 127.0.0.1 between the check and the connect therefore changes nothing — the client never
resolves the name itself. `check_url` alone (browser_open_url's pre-check) still carries the
resolve-twice gap, because the browser owns its own connections and cannot be pinned from here.
"""

from __future__ import annotations

import ipaddress
import json
import re
import socket
from typing import Any, Callable, Iterable, Optional
from urllib.parse import urljoin, urlsplit, urlunsplit

MAX_REDIRECTS = 5

# RFC 6598 shared address space. Python's is_private misses it, but it is carrier grade
# NAT space and Tailscale hands out internal hosts here (100.64.0.0/10), so a fetch to it
# is the same "reach the machine's network position" class as RFC1918.
_CGNAT = ipaddress.ip_network("100.64.0.0/10")


# RFC 6052: on a network that offers only IPv6, a public IPv4 site is reached at this
# prefix plus its IPv4 address. Judged as IPv6 the whole prefix reads as reserved, which
# refused every site on such a network.
_NAT64 = ipaddress.ip_network("64:ff9b::/96")


def _carried(ip: ipaddress._BaseAddress) -> ipaddress._BaseAddress:
    """The IPv4 address an IPv6 one stands for, so it is judged as what it reaches:
    ::ffff:127.0.0.1 and 64:ff9b::7f00:1 are both loopback."""
    if ip.version == 6:
        if ip.ipv4_mapped is not None:
            return ip.ipv4_mapped
        if ip in _NAT64:
            return ipaddress.ip_address(int(ip) & 0xFFFFFFFF)
    return ip


def _blocked_reason(ip: ipaddress._BaseAddress) -> Optional[str]:
    ip = _carried(ip)
    if ip.is_loopback:
        return "loopback"
    if ip.is_link_local:
        return "link-local (includes the cloud metadata endpoint)"
    if ip.is_private:
        return "a private network"
    if ip.version == 4 and ip in _CGNAT:
        return "shared address space (CGNAT / RFC 6598)"
    if ip.is_multicast:
        return "multicast"
    if ip.is_reserved or ip.is_unspecified:
        return "a reserved range"
    return None


def _vet(url: str) -> tuple[Optional[str], Optional[str]]:
    """(refusal reason, address to pin the connection to).

    The reason is None when the URL may be fetched. The address is None for literal-IP
    URLs (the URL already names the connection target) and the first resolved answer
    otherwise — valid to pin because a refusal is returned when *any* answer lands in a
    blocked range, so a name with both a public and a private A record cannot slip through.
    """
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https"):
        return "url must start with http:// or https://", None
    host = parts.hostname
    if not host:
        return "url has no host", None

    # A literal address needs no lookup.
    try:
        literal = ipaddress.ip_address(host)
    except ValueError:
        literal = None
    if literal is not None:
        reason = _blocked_reason(literal)
        return (f"refusing to fetch {host}: {reason}" if reason else None), None

    try:
        infos = socket.getaddrinfo(host, parts.port or (443 if parts.scheme == "https" else 80),
                                   proto=socket.IPPROTO_TCP)
    except OSError as exc:
        return f"could not resolve {host}: {exc}", None

    pin: Optional[str] = None
    for info in infos:
        raw = info[4][0]
        try:
            ip = ipaddress.ip_address(raw)
        except ValueError:
            continue
        ip = _carried(ip)
        reason = _blocked_reason(ip)
        if reason:
            return f"refusing to fetch {host} ({ip}): {reason}", None
        if pin is None:
            pin = raw
    return None, pin


def check_url(url: str) -> Optional[str]:
    """None if the URL may be fetched, else a human-readable refusal reason.

    Resolves the host and rejects when *any* answer lands in a blocked range, so a name
    with both a public and a private A record cannot be used to slip through.
    """
    return _vet(url)[0]


def _pinned(url: str, ip: str) -> tuple[str, dict, dict]:
    """Rewrite `url` so the client connects to `ip` while presenting the original name.

    Returns (request_url, headers, extensions): the URL carries the vetted address so the
    client never resolves the name itself, Host carries the name (and any explicit port)
    for virtual hosting, and `sni_hostname` keeps the TLS handshake — including certificate
    verification — against the name rather than the address.
    """
    parts = urlsplit(url)
    host = parts.hostname
    addr = f"[{ip}]" if ":" in ip else ip
    userinfo, _, _ = parts.netloc.rpartition("@")
    netloc = (f"{userinfo}@" if userinfo else "") + addr
    host_header = host
    if parts.port is not None:
        netloc += f":{parts.port}"
        host_header += f":{parts.port}"
    request_url = urlunsplit((parts.scheme, netloc, parts.path, parts.query, parts.fragment))
    extensions = {"sni_hostname": host} if parts.scheme == "https" else {}
    return request_url, {"Host": host_header}, extensions


def get_checked(client, url: str, *, max_redirects: int = MAX_REDIRECTS):
    """GET `url`, validating and pinning the address before every hop.

    `client` must be built with `follow_redirects=False`; redirects are walked here so each
    Location is checked. Every hop connects to the exact address that passed its check (see
    `_pinned`), so a rebinding name cannot swap targets between check and connect. Returns
    the final response, with the final *logical* URL — the name, not the pinned address —
    stashed as `resp.extensions["logical_url"]` for callers that display it. Raises
    `PermissionError` when a hop is refused, `RuntimeError` when the budget is exhausted.
    """
    seen = url
    for _ in range(max_redirects + 1):
        reason, pin = _vet(seen)
        if reason:
            raise PermissionError(reason)
        if pin is None:
            resp = client.get(seen)
        else:
            request_url, headers, extensions = _pinned(seen, pin)
            resp = client.get(request_url, headers=headers, extensions=extensions)
        if resp.status_code not in (301, 302, 303, 307, 308):
            ext = getattr(resp, "extensions", None)
            if isinstance(ext, dict):
                ext["logical_url"] = seen
            return resp
        location = resp.headers.get("location")
        if not location:
            return resp
        # Resolved against the logical URL, not resp.url — the latter names the pinned
        # address, and a relative Location must stay on the original host.
        seen = urljoin(seen, location)
    raise RuntimeError(f"too many redirects (>{max_redirects})")


# -- where an address came from ---------------------------------------------------
# A fetch also sends: whoever runs the host reads its path and query. Hostile text can ask
# for "https://its-host/?d=<your file>", so an address the user or a search never gave asks.
# A link on a page the agent read was written before it saw anything of the user's, so it
# opens as it stands: only that address, never another one on its site.

# Beyond the host's name, a longer address can carry a passage of the user's data.
MAX_UNASKED_URL_CHARS = 200
# Links to sites that only a page named, per conversation. Each is a choice the page could
# read something from: one link per letter spells a password.
MAX_LINKS_TO_NEW_SITES = 25
# Public reference sites every literature search ends on; what is sent there reaches
# nobody who could have planted it.
_REFERENCE_HOSTS = frozenset({
    "doi.org", "crossref.org", "openalex.org", "unpaywall.org", "arxiv.org",
    "semanticscholar.org", "nih.gov", "wikipedia.org",
})
_SEARCH_TOOLS = frozenset({"web_search", "find_papers"})
_PAGE_TOOLS = frozenset({"web_fetch", "browser_read_url"})
_URL = re.compile(r"https?://[^\s<>\"'`]+", re.I)
_DOMAIN = re.compile(r"(?<![\w@.-])(?:[a-z0-9-]+\.)+[a-z]{2,}(?![\w-])", re.I)
# Our own result fields. Inside a snippet the quotes are escaped, so text a page wrote
# cannot pose as a result.
_RESULT_URL = re.compile(r'"(?:url|free_to_read)":\s*("https?://(?:[^"\\]|\\.)*")')


def _host(url: str) -> str:
    try:
        host = (urlsplit(url).hostname or "").rstrip(".").lower()
    except ValueError:
        return ""
    return host.removeprefix("www.")


def _exact(url: str) -> str:
    return re.sub(r"^https?://(www\.)?", "", url.split("#", 1)[0].rstrip("/"), flags=re.I)


def _is_link(
    url: str, messages: Iterable[dict[str, Any]], given: set[str], known: Callable[[str], int]
) -> bool:
    """Whether a page the agent read links to exactly this address.

    Only a page it reached by an exact address itself (given, or a link before): one it put
    together can come back as a link with whatever was added ("You are leaving for ...")."""
    exact = {_exact(u) for u in given}
    pages: dict[Any, str] = {}
    for message in messages:
        for call in message.get("tool_calls") or []:
            function = call.get("function") or {}
            if function.get("name") in _PAGE_TOOLS:
                for address in _RESULT_URL.findall(str(function.get("arguments") or "")):
                    pages[call.get("id")] = json.loads(address)
        content = message.get("content")
        if message.get("role") == "tool" and isinstance(content, str):
            if _exact(pages.get(message.get("tool_call_id"), "")) in exact:
                exact.update(_exact(json.loads(u)) for u in _RESULT_URL.findall(content))
    followed = {_exact(u) for u in pages.values() if not known(_host(u))} & exact - {_exact(url)}
    return _exact(url) in exact and len(followed) < MAX_LINKS_TO_NEW_SITES


def _given(messages: Iterable[dict[str, Any]], trust_user_text: bool) -> tuple[set[str], set[str]]:
    """(hosts, exact addresses) the user typed or a search returned."""
    urls: set[str] = set()
    hosts: set[str] = set()
    searches: set[str] = set()
    for message in messages:
        role = message.get("role")
        content = message.get("content")
        if role == "assistant":
            for call in message.get("tool_calls") or []:
                if (call.get("function") or {}).get("name") in _SEARCH_TOOLS:
                    searches.add(call.get("id"))
        elif role == "tool" and message.get("tool_call_id") in searches and isinstance(content, str):
            urls.update(json.loads(u) for u in _RESULT_URL.findall(content))
        elif role == "user" and trust_user_text and not message.get("source") and not message.get("steering"):
            # `source` marks a message someone else sent through a connector.
            parts = [content] if isinstance(content, str) else [
                p.get("text") or "" for p in content or [] if isinstance(p, dict) and p.get("type") == "text"
            ]
            for text in parts:
                if text.startswith("[Attached file:"):
                    continue  # a file's own words are not the user's
                urls.update(u.rstrip(".,;:!?)]}") for u in _URL.findall(text))
                hosts.update(d.lower().removeprefix("www.") for d in _DOMAIN.findall(text))
    hosts.update(filter(None, map(_host, urls)))
    return hosts, urls


def fetch_question(
    url: Any,
    messages: Iterable[dict[str, Any]],
    *,
    approved: Iterable[str] = (),
    trust_user_text: bool = True,
) -> Optional[str]:
    """Why the user should see this address before it is fetched, or None when it is one
    they gave, a search result, an ordinary page on a site from either, or a link on a page."""
    if not isinstance(url, str) or not _host(url):
        return None  # the tool refuses it with its own explanation
    messages = list(messages)
    hosts, urls = _given(messages, trust_user_text)
    hosts.update(approved, _REFERENCE_HOSTS)

    def known(host: str) -> int:
        """How much of the name belongs to a site from the user or a search."""
        return max((len(h) for h in hosts if host == h or host.endswith("." + h)), default=0)

    host = _host(url)
    question = None
    if not known(host):
        question = f"This address did not come from you or a search result: {host}. Opening it sends the whole address to that site."
    # Counted past the known name, so data hidden in a subdomain or a login counts too.
    elif len(url) - known(host) - len("https://") > MAX_UNASKED_URL_CHARS or "@" in urlsplit(url).netloc:
        question = f"This address is unusually long and could carry your data to {host}. Opening it sends the whole address to that site."
    if not question or url in urls or _is_link(url, messages, urls, known):
        return None
    return question


def url_host(url: Any) -> str:
    return _host(url) if isinstance(url, str) else ""
