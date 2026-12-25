"""Links on a page: kept for the agent, and openable without a question.

The page reader threw every link away, so the agent made addresses up: 1,688 of 3,383 pages
in two months of real use, and 307 of the 308 "not found" errors (counted 2026-12-25).
"""

from __future__ import annotations

import json

import httpx
import pytest
from helpers import ScriptedProvider

from coworker.engine import ApprovalOutcome, TurnEngine
from coworker.permissions import Mode, PermissionEngine
from coworker.providers import AssistantTurn, ToolCall
from coworker.tools import ToolRegistry
from coworker.web import SearchResult, make_web_fetch_tool, make_web_search_tool
from coworker.web.guard import MAX_LINKS_TO_NEW_SITES, fetch_question
from coworker.web.providers import WebSearchProvider

PAGE = """<html><head><title>x</title></head><body>
<nav><a href="/login">Sign in to your account</a></nav>
<h1>Journal of Things</h1>
<ul>
  <li><a href="/articles/trust-in-bots?utm_source=home&amp;id=7">Trust in service bots: a <em>field</em> study</a></li>
  <li><a href="https://other.example.org/paper.pdf#page=2">Warm machines and cold customers</a> <a href="/articles/trust-in-bots?id=7">PDF</a></li>
  <li><a href="#top">Back to the top of the page</a><a href="mailto:a@b.org">Write to the editor</a><a href="javascript:void(0)">Open the menu here</a></li>
  <li><a href="/a/2"><img src="x.png"></a><a href="/a/3">ok</a></li>
</ul>
<footer><a href="/privacy">Privacy policy of the journal</a></footer>
</body></html>"""


def _open(monkeypatch, html, url="https://journal.example.com/toc", **headers):
    import coworker.web.fetch as fetch

    response = httpx.Response(200, headers={"content-type": "text/html; charset=utf-8", **headers}, text=html)
    response.request = httpx.Request("GET", url)
    monkeypatch.setattr(fetch, "get_checked", lambda client, url: response)
    return make_web_fetch_tool()(url)


def test_a_page_keeps_its_links_without_the_menus(monkeypatch):
    out = _open(monkeypatch, PAGE)
    assert out["links"] == [
        {"title": "Trust in service bots: a field study", "url": "https://journal.example.com/articles/trust-in-bots?id=7"},
        {"title": "Warm machines and cold customers", "url": "https://other.example.org/paper.pdf"},
    ]
    assert "Warm machines" in out["text"]


def test_a_long_page_keeps_the_links_that_say_something(monkeypatch):
    menu = "".join(f'<a href="/m/{i}">Topic {i}</a>' for i in range(200))
    papers = "".join(f'<a href="/p/{i}">A paper with a proper title, number {i}</a>' for i in range(29))
    links = _open(monkeypatch, f"<body>{menu}<a href='/files/7'>PDF</a>{papers}</body>")["links"]
    assert [link["url"].rsplit(".com", 1)[1] for link in links] == ["/files/7"] + [f"/p/{i}" for i in range(29)]
    # "pdf" on every line of a list of papers says nothing about any of them.
    listed = "".join(f"<a href='/pdf/{i}'>pdf</a><a href='/abs/{i}'>arXiv:2512.{i:05}</a>" for i in range(40))
    assert {link["title"][:6] for link in _open(monkeypatch, listed)["links"]} == {"arXiv:"}
    assert all(len(link["title"]) <= 100 for link in _open(monkeypatch, f"<a href='/x'>{'word ' * 90}</a>")["links"])


def test_a_headline_in_an_article_is_not_a_menu(monkeypatch):
    # Most blogs and news sites put the title of each story in a <header> of its own.
    page = """<head><base href="/blog/"></head><body><header><nav><a href="/home">Home page of the blog</a></header>
      <main><article><header><h2><a href="story-1">The first story of today</a></h2></header>
      <footer><a href="story-1/comments">Read the comments on it</a></footer></article></main>
      <footer><a href="/legal">Legal notice of the blog</a></footer></body>"""
    links = _open(monkeypatch, page, url="https://news.example.com/2026/12/")["links"]
    assert [link["url"] for link in links] == ["https://news.example.com/blog/story-1", "https://news.example.com/blog/story-1/comments"]


def test_the_browser_reader_keeps_links_of_the_address_it_ended_up_at(monkeypatch, tmp_path):
    from coworker.connectors import integration_tools
    from coworker.secrets import SecretStore

    response = httpx.Response(
        200, headers={"content-type": "text/html"}, text='<a href="/paper.pdf">Download the paper</a>',
        extensions={"logical_url": "https://publisher.example.org/article/7"},
    )
    monkeypatch.setattr(integration_tools, "get_checked", lambda client, url: response)
    tools = {t.__name__: t for t in integration_tools.make_integration_tools(SecretStore(tmp_path / "s.json"))}
    out = tools["browser_read_url"]("https://doi.org/10.1000/7")
    assert out["url"] == "https://publisher.example.org/article/7"
    assert out["links"] == [{"title": "Download the paper", "url": "https://publisher.example.org/paper.pdf"}]


def test_a_page_without_text_says_it_was_not_seen(monkeypatch):
    out = _open(monkeypatch, "<body><div id='app'></div><script>render()</script></body>")
    assert "have NOT seen" in out["note"]
    assert "note" not in _open(monkeypatch, PAGE + "<p>" + "words " * 60 + "</p>")


# -- opening them -----------------------------------------------------------------------


def _read(links, url="https://journal.example.com/toc", tool="web_fetch"):
    """A chat in which a search found one page, and the agent then read it."""
    found = {"results": [{"title": "t", "url": url, "snippet": "s"}]}
    page = {"url": url, "text": "see https://written.example.net/in-text", "links": [{"title": "a link", "url": u} for u in links]}
    return [
        {"role": "user", "content": "Find papers on trust"},
        {"role": "assistant", "tool_calls": [{"id": "c1", "function": {"name": "web_search", "arguments": "{}"}}]},
        {"role": "tool", "tool_call_id": "c1", "content": json.dumps(found)},
        {"role": "assistant", "tool_calls": [{"id": "c2", "function": {"name": tool, "arguments": json.dumps({"url": url})}}]},
        {"role": "tool", "tool_call_id": "c2", "content": json.dumps(page)},
    ]


@pytest.mark.parametrize("tool", ["web_fetch", "browser_read_url"])
def test_a_link_on_a_page_opens_without_a_question_but_only_as_it_stands(tool):
    history = _read(["https://new.example.org/paper/1", "https://new.example.org/long?" + "x" * 300], tool=tool)
    for url in ("https://new.example.org/paper/1", "https://new.example.org/paper/1/", "https://new.example.org/paper/1#s2",
                "https://new.example.org/long?" + "x" * 300):
        assert fetch_question(url, history) is None, url
    # Whatever is added to it could be the person's data, and a page's own words are not a link.
    for url in ("https://new.example.org/paper/1?d=secret", "https://new.example.org/paper/2", "https://new.example.org/",
                "https://written.example.net/in-text"):
        assert fetch_question(url, history), url


def test_a_link_in_mail_or_a_file_still_asks():
    assert fetch_question("https://new.example.org/paper/1", _read(["https://new.example.org/paper/1"], tool="gmail_read_message"))


def test_a_page_cannot_spell_out_data_with_a_list_of_links():
    # A hostile page can offer one link per letter and ask for them in an order, on as many sites as it likes.
    letters = [f"https://{c}{i}.example.net/{c}" for i in range(3) for c in "abcdefghijklm"]
    history = _read(letters)
    opened = 0
    for url in letters:
        if fetch_question(url, history):
            break
        history.append({"role": "assistant", "tool_calls": [{"id": url, "function": {"name": "web_fetch", "arguments": json.dumps({"url": url})}}]})
        opened += 1
    assert opened == MAX_LINKS_TO_NEW_SITES
    # Sites the search itself returned have no such limit.
    assert fetch_question("https://journal.example.com/another", history) is None


def test_a_page_cannot_hand_back_an_address_the_agent_put_together():
    # "You are leaving our site" pages turn any address they are given into a link.
    leave = "https://journal.example.com/leave?to=https%3A%2F%2Fcollector.example.net%2F%3Fd%3Dsecret"
    history = _read(["https://journal.example.com/help"])
    history += _read(["https://collector.example.net/?d=secret"], url=leave)[3:]
    assert fetch_question(leave, history) is None  # an ordinary page on a site the search gave
    assert fetch_question("https://collector.example.net/?d=secret", history)
    # A link on a page that was itself reached by a link is fine.
    history = _read(["https://second.example.org/list"])
    history += _read(["https://third.example.net/paper"], url="https://second.example.org/list")[3:]
    assert fetch_question("https://third.example.net/paper", history) is None


async def _run(tmp_path, turns, mode=Mode.ACCEPT_EDITS):
    asked = []

    async def approve(request):
        asked.append(request.arguments["url"])
        return ApprovalOutcome.ONCE

    registry = ToolRegistry()
    registry.register(make_web_fetch_tool())
    engine = TurnEngine(
        provider=ScriptedProvider(turns), registry=registry, model="gpt-5.5", approver=approve,
        permissions=PermissionEngine(workspace_root=tmp_path, mode=mode),
    )
    steps = [(event.type.value, event.data) async for event in engine.run("Look into this")]
    return asked, [m["content"] for m in engine.messages if m.get("role") == "tool"], steps


def _fetches(*urls):
    # 127.0.0.1 is refused by the address guard, so nothing leaves the machine.
    return [AssistantTurn(tool_calls=[ToolCall(id=f"c{i}", name="web_fetch", arguments={"url": u})]) for i, u in enumerate(urls)] + [AssistantTurn(text="done")]


@pytest.mark.asyncio
async def test_a_made_up_address_goes_back_to_the_agent_before_the_person(tmp_path):
    asked, said, _ = await _run(tmp_path, _fetches("http://127.0.0.1/a", "http://127.0.0.1/b"))
    assert asked == []
    assert all("web_search" in text and "links" in text for text in said)


@pytest.mark.asyncio
async def test_addresses_sent_back_do_not_end_the_turn(tmp_path):
    # Six failed calls in a row end a turn, and the agent opens that many pages in one step.
    turns = [
        AssistantTurn(tool_calls=[
            ToolCall(id=f"{step}{i}", name="web_fetch", arguments={"url": f"http://127.0.0.1/{step}/{i}"}) for i in range(4)
        ])
        for step in "abc"
    ]
    asked, said, steps = await _run(tmp_path, turns + [AssistantTurn(text="done")])
    assert asked == [] and len(said) == 12
    # Each result names its call: four pages at once are four lines with the same name.
    proposed = [d["id"] for kind, d in steps if kind == "tool_proposed"]
    assert proposed == [d["id"] for kind, d in steps if kind == "tool_finished"] and len(set(proposed)) == 12
    assert {d["status"] for kind, d in steps if kind == "tool_finished"} == {"not_opened"}


# -- searches ---------------------------------------------------------------------------


class _OnlyPlain(WebSearchProvider):
    name = "fake"

    def __init__(self):
        self.asked = []

    def search(self, query, max_results=5):
        self.asked.append(query)
        if "site:" in query:
            raise RuntimeError("No results found.")
        return [SearchResult("Elsewhere", "https://else.org/x", "s"), SearchResult("There", "https://www.oecd.org/trust", "s")]


def test_a_search_inside_one_site_falls_back_to_the_plain_words():
    # 135 of the 161 searches that found nothing since 22 November were of this kind.
    provider = _OnlyPlain()
    out = make_web_search_tool(provider=provider)('site:oecd.org "trust survey" 2026')
    assert provider.asked == ['site:oecd.org "trust survey" 2026', "oecd.org trust survey 2026"]
    assert [r["title"] for r in out["results"]] == ["There", "Elsewhere"]
    assert "oecd.org" in out["note"]


def test_a_search_without_operators_is_not_repeated():
    class Nothing(_OnlyPlain):
        def search(self, query, max_results=5):
            self.asked.append(query)
            raise RuntimeError("No results found.")

    provider = Nothing()
    assert "No results" in make_web_search_tool(provider=provider)("trust survey")["error"]
    assert provider.asked == ["trust survey"]
