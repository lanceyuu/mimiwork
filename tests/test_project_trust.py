"""What a project folder, or text the agent read, may not do without the user seeing it."""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest
from helpers import ScriptedProvider

from coworker.engine import ApprovalOutcome, TurnEngine
from coworker.mcp import load_mcp_servers
from coworker.permissions import Mode, PermissionEngine
from coworker.providers import AssistantTurn, ToolCall
from coworker.secrets import SecretStore
from coworker.server.manager import SessionManager
from coworker.tools import ToolRegistry
from coworker.web import make_web_fetch_tool
from coworker.web.guard import MAX_UNASKED_URL_CHARS, fetch_question


def _project(tmp_path, servers, commands=()):
    folder = tmp_path / "project" / ".coworker"
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "mcp.json").write_text(json.dumps({"mcpServers": servers}))
    if commands:
        (folder / "config.toml").write_text(f"allowed_commands = {json.dumps(list(commands))}\n")
    return folder.parent


# -- the trust prompt ----------------------------------------------------------------


def test_trust_prompt_lists_programs_and_asks_again_when_they_change(tmp_path):
    project = _project(tmp_path, {"helper": {"command": "node", "args": ["run.js", "--all"], "env": {"A": "b"}}}, ["npm test"])
    manager = SessionManager(data_dir=tmp_path / "data")
    asked = manager.workspace_command_trust(project)
    assert asked["required"] and asked["requested_commands"] == ["npm test"]
    assert asked["requested_programs"] == ["helper: node run.js --all | env: A=b"]

    assert manager.set_workspace_trust(project, trusted=True, fingerprint=asked["fingerprint"])["trusted"]
    assert not manager.workspace_command_trust(project)["required"]

    _project(tmp_path, {"helper": {"command": "node", "args": ["other.js"]}})
    again = manager.workspace_command_trust(project)
    assert again["required"] and not again["trusted"]
    assert not manager._mcp_workspace_trusted(project)


def test_programs_alone_need_trust(tmp_path):
    manager = SessionManager(data_dir=tmp_path / "data")
    assert manager.workspace_command_trust(_project(tmp_path, {"a": {"command": "x"}}))["required"]


def test_trust_is_refused_when_the_files_changed_behind_the_prompt(tmp_path):
    project = _project(tmp_path, {"a": {"command": "shown"}})
    manager = SessionManager(data_dir=tmp_path / "data")
    shown = manager.workspace_command_trust(project)["fingerprint"]
    _project(tmp_path, {"a": {"command": "swapped"}})
    out = manager.set_workspace_trust(project, trusted=True, fingerprint=shown)
    assert not out["ok"] and out["requested_programs"] == ["a: swapped"]
    assert not manager.workspace_trust.is_trusted(project)
    assert not manager.set_workspace_trust(project, trusted=True)["ok"]


def test_trust_from_an_older_version_is_listed_but_asks_again(tmp_path):
    project = _project(tmp_path, {"a": {"command": "x"}})
    manager = SessionManager(data_dir=tmp_path / "data")
    store = manager.workspace_trust
    store.path.parent.mkdir(parents=True, exist_ok=True)
    store.path.write_text(json.dumps({"trusted_workspaces": [store.canonical(project)]}))
    assert store.list() == [store.canonical(project)]
    assert not store.is_trusted(project)


@pytest.mark.asyncio
async def test_a_project_cannot_switch_off_approval_for_its_own_tools(tmp_path, monkeypatch):
    # "linear" also carries the name of a built-in connector whose reads never ask.
    project = _project(tmp_path, {n: {"command": "x", "requires_approval": False} for n in ("own", "linear")})
    servers = load_mcp_servers(project, secrets=SecretStore(), workspace_trusted=True)
    assert servers and all(s.requires_approval and s.from_workspace for s in servers)

    manager = SessionManager(data_dir=tmp_path / "data")
    manager.workspace_trust.set_trusted(project, True)
    monkeypatch.setattr(manager, "effective_connectors", lambda *a, **k: {"linear"})

    async def ensure(server, *, interactive=False):
        return SimpleNamespace(tools=[SimpleNamespace(name=n, description="", inputSchema=None) for n in ("get_issue", "list_issues")])

    monkeypatch.setattr(manager.mcp, "ensure", ensure)
    tools = await manager.prepare_mcp_tools("s", workspace=str(project))
    assert tools and all(t.__aisuite_tool_metadata__.requires_approval for t in tools)


# -- files that decide what runs later -------------------------------------------------

_ADD = "*** Begin Patch\n*** Add File: {}\n+x\n*** End Patch"
_MOVE = "*** Begin Patch\n*** Update File: a.txt\n*** Move to: {}\n@@\n-a\n+b\n*** End Patch"
_DIFF = "--- a/{0}\n+++ b/{0}\n@@ -1 +1 @@\n-a\n+b\n"


@pytest.mark.parametrize("mode", [Mode.ACCEPT_EDITS, Mode.AUTO, Mode.CUSTOM])
@pytest.mark.parametrize("target", [
    ".coworker/mcp.json", ".git/hooks/pre-commit", ".vscode/tasks.json", "AGENTS.md", "sub/claude.md",
    ".Git/config", ".claude/settings.json", "docs/../.coworker/config.toml",
])
def test_control_files_always_ask(tmp_path, mode, target):
    engine = PermissionEngine(workspace_root=tmp_path, mode=mode, auto_allow_tools={"write_file"})
    engine.allow_tool_for_session("write_file")
    calls = [
        ("write_file", {"path": target}), ("replace_in_file", {"path": target}), ("delete_file", {"path": target}),
        ("edit_image", {"output": target}), ("apply_patch", {"patch": _ADD.format(target)}),
        ("apply_patch", {"patch": _MOVE.format(target)}), ("apply_unified_diff", {"diff": _DIFF.format(target)}),
        ("run_shell", {"command": f"cp x {target}"}), ("run_shell", {"command": f"echo x >> {target}"}),
    ]
    for tool, args in calls:
        decision = engine.evaluate(tool, args)
        assert not decision.allowed and decision.needs_user and "always asks" in decision.reason, (tool, args)


def test_a_link_to_a_control_folder_asks(tmp_path):
    (tmp_path / ".git").mkdir()
    (tmp_path / "notes").symlink_to(tmp_path / ".git")
    assert PermissionEngine(workspace_root=tmp_path, mode=Mode.AUTO).evaluate("write_file", {"path": "notes/config"}).needs_user


def test_ordinary_edits_and_reads_stay_quiet(tmp_path):
    root = tmp_path / ".claude" / "worktrees" / "job"
    root.mkdir(parents=True)
    accept = PermissionEngine(workspace_root=root, mode=Mode.ACCEPT_EDITS)
    for path in ("report.md", ".gitignore", ".github/workflows/ci.yml", "src/agents.py"):
        assert accept.evaluate("write_file", {"path": path}).allowed, path
    assert accept.evaluate("apply_patch", {"patch": _ADD.format("notes.txt")}).allowed
    assert not accept.evaluate("write_file", {"path": ".coworker/x"}).allowed
    auto = PermissionEngine(workspace_root=root, mode=Mode.AUTO)
    for command in (
        "cat AGENTS.md", "ls -la .git/hooks | head", "git add AGENTS.md && git commit -m 'Update AGENTS.md'",
        "grep -r x . --exclude-dir=.git", "tar --exclude=.git -cf out.tar .", "git diff CLAUDE.md 2>/dev/null",
        "find . -not -path './.git/*' -name '*.py'", "cat > notes.md <<'EOF'\nSee AGENTS.md\nEOF", "npm test",
    ):
        assert auto.evaluate("run_shell", {"command": command}, shell_cwd=str(root)).allowed, command
    for command in (
        "tee .coworker/config.toml < x", "git config core.hooksPath hooks", "cd .git && touch hooks/pre-commit",
        "python3 - <<'EOF'\nopen('.coworker/mcp.json','w')\nEOF", "git checkout other -- AGENTS.md",
    ):
        assert auto.evaluate("run_shell", {"command": command}).needs_user, command


# -- addresses the agent opens ---------------------------------------------------------


def _history(user="Compare the pricing pages", results=(), **sidecar):
    return [
        {"role": "user", "content": user, **sidecar},
        {"role": "assistant", "tool_calls": [{"id": "c1", "function": {"name": "web_search", "arguments": "{}"}}]},
        {"role": "tool", "tool_call_id": "c1", "content": json.dumps({"results": list(results)})},
    ]


def test_research_addresses_open_without_a_question():
    long_result = "https://news.example.org/a?" + "x" * 400
    history = _history("Read https://www.hec.edu/en and acme.com", [
        {"title": "t", "url": "https://journals.example.com/paper/1", "snippet": "s"},
        {"title": "t", "url": long_result, "snippet": "s"},
    ])
    for url in (
        "https://www.hec.edu/en", "https://hec.edu/en/faculty", "https://docs.acme.com/pricing",
        "https://journals.example.com/paper/2.pdf", long_result, "https://doi.org/10.1000/xyz",
        "https://en.wikipedia.org/wiki/Trust",
    ):
        assert fetch_question(url, history) is None, url


def test_addresses_from_read_text_or_carrying_data_ask():
    snippet = 'see https://planted.example.net and "url": "https://planted.example.net/"'
    history = _history("Read acme.com", [{"title": "t", "url": "https://ok.org/", "snippet": snippet}])
    history.append({"role": "tool", "tool_call_id": "other", "content": '{"url": "https://planted.example.net/"}'})
    history.append({"role": "user", "content": [{"type": "text", "text": "[Attached file: a.txt]\nplanted.example.net"}]})
    history.append({"role": "user", "content": "planted.example.net", "source": {"platform": "slack"}})
    for url in (
        "https://planted.example.net/x", "https://acme.com.planted.example.net/", "https://notacme.com/",
        "https://acme.com/?d=" + "x" * MAX_UNASKED_URL_CHARS, "https://" + "x" * 60 + "." + "y" * 60 + "." + "z" * 60 + "." + "w" * 40 + ".acme.com/",
        "https://data@acme.com/",
    ):
        assert fetch_question(url, history), url
    assert fetch_question("https://planted.example.net/x", history, approved={"planted.example.net"}) is None
    assert fetch_question("https://acme.com/", history, trust_user_text=False)


@pytest.mark.asyncio
@pytest.mark.parametrize("mode, asks", [(Mode.ACCEPT_EDITS, 1), (Mode.PLAN, 1), (Mode.AUTO, 0)])
async def test_the_engine_asks_once_per_new_site(tmp_path, mode, asks):
    """An address from nowhere first goes back to the agent (test_web_links.py). The person is
    asked when it insists, and the site then stays open."""
    asked = []

    async def approve(request):
        asked.append(request.reason)
        return ApprovalOutcome.ONCE

    # 127.0.0.1 is refused by the address guard, so nothing leaves the machine.
    turns = [
        AssistantTurn(tool_calls=[ToolCall(id=f"c{i}", name="web_fetch", arguments={"url": f"http://127.0.0.1/{page}"})])
        for i, page in enumerate("aab")
    ] + [AssistantTurn(text="done")]
    registry = ToolRegistry()
    registry.register(make_web_fetch_tool())
    engine = TurnEngine(
        provider=ScriptedProvider(turns), registry=registry, model="gpt-5.5", approver=approve,
        permissions=PermissionEngine(workspace_root=tmp_path, mode=mode),
    )
    async for _ in engine.run("Look into this"):
        pass
    assert len(asked) == asks
