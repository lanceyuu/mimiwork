"""The app is closed while a team of agents waits for the person, and opened again later."""

import asyncio

from helpers import ScriptedProvider
from test_durable_resume import _answer, _final_assistant_texts, _run_until_pending, _text, _tool

from coworker.server.manager import SessionManager

TEAM = {
    "title": "Front desk",
    "nodes": [
        {"id": "writer", "kind": "agent", "name": "Writer", "instructions": "Write the reply."},
        {"id": "owner", "kind": "review", "name": "Owner"},
        {"id": "polish", "kind": "agent", "name": "Polisher", "instructions": "Polish it."},
    ],
    "edges": [{"from": "writer", "to": "owner"}, {"from": "owner", "to": "polish"}],
    "entry": "writer",
}


async def _closed_on_a_review(tmp_path, *later):
    """A run whose draft waits for the person, seen from the app opened again afterwards.
    `later` is what the models still have to say."""
    first = SessionManager(workspace=tmp_path, provider=ScriptedProvider([]))
    team = first.agent_system_store.create(TEAM)
    first.provider._turns[:] = [
        _tool("run_agent_system", {"system": team.id, "input": "Is breakfast included?"}, "call_run"),
        _text("Draft one.")]
    engine = first.get_engine("chat", agent="cowork", workspace=str(tmp_path))
    engine.permissions.run_pressed = team.id
    item = await _run_until_pending(first, "chat", engine)
    assert "Draft one." in item.body + item.title
    return SessionManager(workspace=tmp_path, provider=ScriptedProvider(later)), team, item


def _run_of(mgr, team):
    return mgr.list_agent_system_runs(team.id)["runs"][0]


def test_an_answer_given_after_a_restart_goes_on_with_the_same_draft(tmp_path):
    async def scenario():
        mgr, team, item = await _closed_on_a_review(tmp_path, _text("Polished."), _text("The reply is ready."))
        assert _run_of(mgr, team)["status"] == "working"  # it can still be answered
        await _answer(mgr, item, "Approve")
        run = _run_of(mgr, team)
        assert (run["status"], run["result"], run["steps"]) == ("done", "Polished.", 3)
        assert run["session_id"] == "chat" and "at" not in run and "design" not in run
        assert mgr.inbox.pending("chat") == []  # the run was not asked for a second time
        assert _final_assistant_texts(mgr, "chat") == ["The reply is ready."]

    asyncio.run(scenario())


def test_changes_asked_for_after_a_restart_reach_the_writer(tmp_path):
    async def scenario():
        mgr, _team, item = await _closed_on_a_review(tmp_path, _text("Draft two."), _text("Stopped."))
        await mgr.resolve_inbox(item.id, "Mention the terrace")
        for _ in range(200):
            await asyncio.sleep(0.02)
            if again := mgr.inbox.pending("chat"):
                break
        # The first answer was about the first draft, so the second draft is asked about anew.
        assert again[0].id != item.id and "Draft two." in again[0].body + again[0].title
        await _answer(mgr, again[0], "Stop the run")

    asyncio.run(scenario())


def test_a_new_message_instead_of_an_answer_leaves_a_chat_that_still_works(tmp_path):
    async def scenario():
        mgr, team, _item = await _closed_on_a_review(tmp_path, _text("Breakfast is included."))
        await mgr.deliver_to_session("chat", "Never mind. Is breakfast included?")
        assert mgr.inbox.pending("chat") == []  # a button that can no longer do anything is gone
        messages = mgr.session_store.load("chat").messages
        asked = [c["id"] for m in messages for c in m.get("tool_calls") or []]
        assert asked == ["call_run"] == [m["tool_call_id"] for m in messages if m["role"] == "tool"]
        run = _run_of(mgr, team)
        assert run["status"] == "stopped" and run["notes"] == ["MimiWork was closed before this run was finished."]
        assert run["node_states"] == {"writer": "done", "owner": "stopped", "polish": "queued"}

    asyncio.run(scenario())


def test_a_run_press_that_was_never_used_does_not_allow_a_later_background_turn(tmp_path):
    async def scenario():
        mgr = SessionManager(workspace=tmp_path, provider=ScriptedProvider([]))
        team = mgr.agent_system_store.create(TEAM)
        mgr.provider._turns[:] = [_tool("run_agent_system", {"system": team.id, "input": "x"}, "call_run"), _text("OK.")]
        engine = mgr.get_engine("chat", agent="cowork", workspace=str(tmp_path))
        engine.permissions.run_pressed = team.id  # the turn it was for ended before the call
        turn = asyncio.ensure_future(mgr.deliver_to_session("chat", "A message from a channel"))
        for _ in range(200):
            await asyncio.sleep(0.02)
            if waiting := mgr.inbox.pending("chat"):
                break
        assert waiting[0].kind == "approval" and mgr.list_agent_system_runs(team.id)["runs"] == []
        await mgr.resolve_inbox(waiting[0].id, "deny")
        await turn

    asyncio.run(scenario())


def test_continue_after_a_restart_goes_on_from_the_same_draft(tmp_path):
    async def scenario():
        mgr, team, item = await _closed_on_a_review(tmp_path)
        mgr.provider._turns[:] = [
            _tool("run_agent_system", {"system": team.id, "input": "Is breakfast\nincluded?\n"}, "call_again"),
            _text("Polished."), _text("The reply is ready.")]
        turn = asyncio.ensure_future(mgr.deliver_to_session("chat", "Continue"))
        asked = [item.id]
        for answer in ("allow", "Approve"):  # run the team again, then the same draft as before
            for _ in range(200):
                await asyncio.sleep(0.02)
                if waiting := [i for i in mgr.inbox.pending("chat") if i.id not in asked]:
                    break
            asked.append(waiting[0].id)
            await mgr.resolve_inbox(waiting[0].id, answer)
        assert "Draft one." in waiting[0].body + waiting[0].title
        await turn
        run = _run_of(mgr, team)
        assert (run["status"], run["result"], run["steps"]) == ("done", "Polished.", 3)
        assert len(mgr.list_agent_system_runs(team.id)["runs"]) == 1
        told = [m["content"] for m in mgr.session_store.load("chat").messages if m.get("tool_call_id") == "call_run"]
        assert "make the same call again" in told[0]

    asyncio.run(scenario())


def test_quitting_while_a_draft_waits_does_not_end_the_run(tmp_path):
    # Quitting cancels everything on the loop, the waiting question included.
    kept = {}

    async def scenario():
        kept["mgr"], kept["team"], _ = await _closed_on_a_review(tmp_path)

    asyncio.run(scenario())
    run = kept["mgr"].agent_system_store.list_runs(kept["team"].id)[0]
    assert run["status"] == "working" and run["at"]


def test_a_chat_closed_mid_answer_says_it_was_not_finished(tmp_path):
    mgr = SessionManager(workspace=tmp_path, provider=ScriptedProvider([]))
    engine = mgr.get_engine("cut", agent="cowork", workspace=str(tmp_path))
    engine.messages += [{"role": "user", "content": "Read the contract."}]
    assert mgr.session_messages("cut")[-1]["text"].startswith("This was not finished.")
    assert engine.messages[-1]["role"] == "user"  # only shown, never saved
    mgr.mark_running("cut")
    assert mgr.session_messages("cut")[-1]["role"] == "user"
    mgr.mark_idle("cut")
    engine.messages += [{"role": "assistant", "content": "It ends in May."}]
    assert mgr.session_messages("cut")[-1]["content"] == "It ends in May."
