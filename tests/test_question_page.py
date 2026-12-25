"""A question page: more than four questions in one `ask_user` call.

The owner answered a 70-question page for another assistant and it wrote a plan from his answers.
What must hold for Mimi to do the same: every question arrives, every answer comes back under its
own name, what was skipped is named, and a restart in the middle costs nothing."""

import asyncio
import json

import pytest
from fastapi.testclient import TestClient
from helpers import CapturingProvider
from test_durable_resume import _answer, _run_until_pending, _text, _tool

from coworker.agent import _REPLY_GUIDANCE
from coworker.compaction import compacted_block, extract_user_messages, trim_state
from coworker.inbox import InboxStore
from coworker.interactions import buttons_for
from coworker.server import create_app
from coworker.server.manager import SessionManager
from coworker.tools.ask import (
    MAX_GROUPED_QUESTIONS,
    QUICK_QUESTIONS,
    answer_result,
    ask_user_tool,
    normalize_questions,
    question_item_fields,
)

SECTIONS = ("Your students", "How you teach", "Practical matters")


def _page(n: int, **more) -> dict:
    """The arguments of an `ask_user` call with n questions in three sections."""
    return {
        "question": "Before I plan your course",
        "intro": "I use your answers to plan the twelve weeks.",
        "questions": [
            {
                "question": f"Question number {i}?",
                "section": SECTIONS[i * 3 // n],
                "options": [f"Choice {c}" for c in "ABC"],
            }
            for i in range(n)
        ],
        **more,
    }


# -- what may be asked ---------------------------------------------------------


def test_the_tool_offers_eighty_questions_sections_and_an_intro():
    assert (MAX_GROUPED_QUESTIONS, QUICK_QUESTIONS) == (80, 4)
    props = ask_user_tool().__coworker_schema__["function"]["parameters"]["properties"]
    assert props["questions"]["maxItems"] == 80
    assert props["questions"]["items"]["properties"]["section"]["type"] == "string"
    assert props["intro"]["type"] == "string"


def test_more_than_four_questions_become_a_page_with_its_own_title_and_intro():
    fields = question_item_fields(_page(5))
    assert fields["title"] == "Before I plan your course"
    assert fields["body"] == "I use your answers to plan the twelve weeks."
    # The title is not a question, so the first question's choices do not belong to it.
    assert fields["options"] == [] and fields["header"] == ""
    assert [q["section"] for q in fields["questions"]] == [
        "Your students", "Your students", "How you teach", "How you teach", "Practical matters"]


def test_four_questions_still_show_as_the_small_card():
    fields = question_item_fields(_page(4))
    assert fields["title"] == "Question number 0?"
    assert fields["options"][0]["label"] == "Choice A"
    assert "body" not in fields


def test_a_page_without_a_title_takes_its_first_question():
    assert question_item_fields(_page(5, question=""))["title"] == "Question number 0?"


# -- every answer has its own name ---------------------------------------------


def test_the_small_card_names_answers_as_it_always_did():
    keys = [q["key"] for q in normalize_questions(
        [{"question": "Chart style?", "header": "Chart"}, {"question": "Colors?"}])]
    assert keys == ["Chart", "Colors?"]


def test_two_short_questions_with_one_header_no_longer_overwrite_each_other():
    keys = [q["key"] for q in normalize_questions(
        [{"question": "Which room?", "header": "Place"}, {"question": "Which city?", "header": "Place"}])]
    assert keys == ["Which room?", "Which city?"]


def test_on_a_page_answers_are_named_by_the_question_and_by_its_section_when_two_are_the_same():
    ask = [{"question": "How many?", "section": "Students", "header": "N"},
           {"question": "How many?", "section": "Sessions", "header": "N"},
           {"question": "Which language?", "header": "N"},
           {"question": "Anything else?"}, {"question": "Anything else?"}]
    assert [q["key"] for q in normalize_questions(ask)] == [
        "Students: How many?", "Sessions: How many?", "Which language?",
        "Anything else?", "Anything else? (2)"]


def test_every_question_has_a_different_key_whatever_the_model_sends():
    same = [{"question": "Why?", "section": "A"}] * 6 + [{"question": "A: Why?"}, {"question": "A: Why? (2)"}]
    keys = [q["key"] for q in normalize_questions(same)]
    assert len(keys) == len(set(keys)) == 8


# -- what Mimi gets back -------------------------------------------------------


def test_a_page_returns_lists_for_several_choices_and_names_what_was_skipped():
    questions = normalize_questions(_page(6)["questions"])
    sent = {
        "Question number 0?": "Choice A",
        "Question number 1?": ["Choice A", "Choice B, with a comma"],
        "Question number 2?": "   ",
        "Question number 3?": [],
        "Question number 4?": "12 weeks,\nthree hours each",
    }
    assert answer_result(questions, json.dumps(sent)) == {
        "answers": {
            "Question number 0?": "Choice A",
            "Question number 1?": ["Choice A", "Choice B, with a comma"],
            "Question number 4?": "12 weeks,\nthree hours each",
        },
        "unanswered": ["Question number 2?", "Question number 3?", "Question number 5?"],
    }


def test_answers_come_back_in_the_order_of_the_questions():
    questions = normalize_questions(_page(5)["questions"])
    sent = {f"Question number {i}?": "Choice A" for i in (3, 0, 4)}
    assert list(answer_result(questions, json.dumps(sent))["answers"]) == [
        "Question number 0?", "Question number 3?", "Question number 4?"]


def test_skip_all_is_not_booked_as_the_answer_to_the_first_question():
    questions = normalize_questions(_page(5)["questions"])
    result = answer_result(questions, "Skipped — use your own judgement")
    assert result["answers"] == {} and len(result["unanswered"]) == 5
    # The engine reads an empty result as a refusal; this one says what the person wants.
    assert result["answer"] == "Skipped — use your own judgement"


def test_questions_saved_before_they_had_a_key_are_still_answered():
    old = [{"question": f"Q{i}?", "header": "H" if i == 0 else ""} for i in range(5)]
    assert answer_result(old, json.dumps({"H": "yes", "Q1?": "no"})) == {
        "answers": {"H": "yes", "Q1?": "no"}, "unanswered": ["Q2?", "Q3?", "Q4?"]}


# -- where else it shows -------------------------------------------------------


def test_a_channel_shows_the_title_and_says_to_open_the_app(tmp_path):
    item = InboxStore(tmp_path / "inbox.json").add_question("s1", **question_item_fields(_page(26)))
    assert buttons_for(item) == []  # one row of buttons cannot answer 26 questions
    sent = []

    class Gateway:
        async def deliver(self, target, text):
            sent.append(text)

    mgr = SessionManager(workspace=tmp_path, provider=CapturingProvider())
    mgr.gateway = Gateway()
    mgr.inbox_routing.set_binding(item.inbox, channel="telegram", target="42")
    asyncio.run(mgr.mirror_inbox_item(item))
    assert sent == [
        "Before I plan your course\nI use your answers to plan the twelve weeks.\n"
        f"(Open the app to respond.)\n[ow:{item.id}]"]


# -- the whole way, with a restart ---------------------------------------------


def test_thirty_answers_given_after_a_restart_all_reach_the_next_model_message(tmp_path):
    provider = CapturingProvider([_tool("ask_user", _page(30), "call_page"), _text("Here is your plan.")])
    mgr = SessionManager(workspace=tmp_path, provider=provider)
    sent = {f"Question number {i}?": f"Answer {i}: " + "more words " * 30 for i in range(29)}

    async def scenario():
        engine = mgr.get_engine("page", agent="cowork", workspace=str(tmp_path))
        item = await _run_until_pending(mgr, "page", engine)
        assert item.title == "Before I plan your course" and len(item.questions) == 30
        await _answer(mgr, item, json.dumps(sent))

    asyncio.run(scenario())
    # The request to the model, not what we stored: this is what she really reads.
    request = next(call for call in provider.calls if call[-1]["role"] == "tool")
    result = json.loads(request[-1]["content"])
    assert result["answers"] == {k: v.strip() for k, v in sent.items()}
    assert result["unanswered"] == ["Question number 29?"]


def test_mimi_is_told_to_ask_everything_at_once_by_the_names_the_tool_has():
    asking = _REPLY_GUIDANCE.split("Final reply:")[0]
    fields = ask_user_tool().__coworker_schema__["function"]["parameters"]["properties"]
    assert "in ONE `ask_user` call" in asking
    for name, known in (("questions", fields), ("section", fields["questions"]["items"]["properties"])):
        assert f"`{name}`" in asking and name in known


def _until(ws, kind: str) -> dict:
    while (event := ws.receive_json())["type"] != kind:
        assert event["type"] != "turn_done", f"the turn ended before {kind}"
    return event["data"]


@pytest.mark.parametrize("restarted", [False, True])
def test_a_message_written_instead_of_sending_the_page_does_not_cost_the_answers(tmp_path, restarted):
    """A message ends the questions that wait. The window sends what is filled in so far first and
    the message right behind it; both have to reach Mimi, also when the app was closed in between."""
    provider = CapturingProvider([_tool("ask_user", _page(30), "call_page"), _text("Let me explain.")])
    mgr = SessionManager(workspace=tmp_path, provider=provider)
    if restarted:
        engine = mgr.get_engine("live", agent="cowork", workspace=str(tmp_path))
        asyncio.run(_run_until_pending(mgr, "live", engine))
    with TestClient(create_app(mgr)) as client, client.websocket_connect("/ws/session/live") as ws:
        ws.receive_json()
        if not restarted:
            ws.send_json({"type": "user_message", "text": "Plan my course. First ask me everything."})
            _until(ws, "question_requested")
        answers = json.dumps({"Question number 0?": "Choice A", "Question number 7?": "Choice B"})
        item = mgr.inbox.pending("live")[0]
        assert client.post(f"/v1/inbox/{item.id}/resolve", json={"resolution": answers}).json() == {"ok": True}
        ws.send_json({"type": "user_message", "text": "What do you mean by question 8?"})
        _until(ws, "turn_done")

    # The last request about the conversation; naming the chat is a request of its own.
    request = [call for call in provider.calls if any(m["role"] == "tool" for m in call)][-1]
    at = next(i for i, m in enumerate(request) if m["role"] == "tool")
    result = json.loads(request[at]["content"])
    assert result["answers"] == json.loads(answers) and len(result["unanswered"]) == 28
    assert any(m["role"] == "user" and "question 8" in str(m["content"]) for m in request[at:])


# -- nothing is cut on the way -------------------------------------------------


def _largest_page() -> dict:
    """80 questions, six choices each, every choice explained in a full sentence."""
    page = _page(80)
    for i, q in enumerate(page["questions"]):
        q["question"] = f"Question number {i}? " + "Some background to it. " * 8
        q["options"] = [
            {"label": f"Choice {c} of question {i}", "description": "What it means for the course. " * 6}
            for c in "ABCDEF"
        ]
    return page


def test_eighty_questions_and_eighty_long_answers_arrive_whole_everywhere(tmp_path):
    page = _largest_page()
    provider = CapturingProvider([_tool("ask_user", page, "call_page"), _text("Here is your plan.")])
    mgr = SessionManager(workspace=tmp_path, provider=provider)
    asked = [q["question"].strip() for q in page["questions"]]
    sent = {q: f"Answer to {i}: " + "ça dépend, 看情况. " * 200 for i, q in enumerate(asked)}

    with TestClient(create_app(mgr)) as client, client.websocket_connect("/ws/session/live") as ws:
        ws.receive_json()
        ws.send_json({"type": "user_message", "text": "Plan my course. First ask me everything."})
        proposed = _until(ws, "tool_proposed")
        assert proposed["arguments"] == page
        shown = _until(ws, "question_requested")
        # The open window needs the item's id: answers are kept under it and sent to it.
        assert shown["id"] == mgr.inbox.pending("live")[0].id
        assert shown["body"] == page["intro"]
        assert [q["question"] for q in shown["questions"]] == asked
        assert all([o["description"] for o in q["options"]] == [page["questions"][0]["options"][0]["description"]] * 6
                   for q in shown["questions"])
        # A window that opens the conversation later reads the same item from the Inbox.
        listed = client.get("/v1/inbox", params={"session_id": "live", "state": "pending"}).json()["items"][0]
        assert (listed["id"], listed["body"], listed["questions"]) == (shown["id"], shown["body"], shown["questions"])

        assert client.post(f"/v1/inbox/{shown['id']}/resolve", json={"resolution": json.dumps(sent)}).json() == {"ok": True}
        finished = _until(ws, "tool_finished")
        _until(ws, "turn_done")

    whole = {"answers": {k: v.strip() for k, v in sent.items()}, "unanswered": []}
    request = next(call for call in provider.calls if call[-1]["role"] == "tool")
    assert json.loads(request[-1]["content"]) == whole  # what Mimi reads
    assert json.loads(finished["result_preview"]) == whole  # what the person sees at once
    saved = mgr.session_store.load("live").messages  # what they see when they come back
    assert json.loads(next(m for m in saved if m["role"] == "tool")["content"]) == whole
    assert InboxStore(mgr.inbox.path).get(shown["id"]).questions == shown["questions"]


@pytest.mark.parametrize("title", ["Before I plan your course", ""])
def test_a_list_that_a_model_sends_as_text_opens_as_the_same_page(tmp_path, title):
    """Models do this with long nested lists. The user then saw a single question, which was the
    title of the page, or none at all."""
    page = _page(26, question=title)
    page["questions"] = json.dumps(page["questions"])
    mgr = SessionManager(workspace=tmp_path, provider=CapturingProvider([_tool("ask_user", page, "call_page")]))
    engine = mgr.get_engine("page", agent="cowork", workspace=str(tmp_path))
    item = asyncio.run(_run_until_pending(mgr, "page", engine))
    assert [q["question"] for q in item.questions] == [f"Question number {i}?" for i in range(26)]


def test_a_list_of_questions_cut_off_by_the_reply_limit_says_so_and_how_to_ask_again(tmp_path):
    """A model with a short reply limit cannot finish 80 questions in one call. It heard "no
    question was asked", which sends it round with the same list."""
    provider = CapturingProvider([_tool("ask_user", {"_raw": '{"questions": [{"question": "How ma'}, "cut"), _text("ok")])
    mgr = SessionManager(workspace=tmp_path, provider=provider)
    engine = mgr.get_engine("cut", agent="cowork", workspace=str(tmp_path))

    async def turn():
        async for _ in engine.run("go"):
            pass

    asyncio.run(turn())
    error = json.loads(provider.calls[1][-1]["content"])["error"]
    assert "cut off" in error and "fewer" in error
    assert "_raw" not in error
    assert mgr.inbox.pending("cut") == []


def test_when_a_long_conversation_is_shortened_every_answer_stays():
    """Tool results are the first thing to go when a conversation gets too long. These hold the
    user's own words, and without them Mimi would ask everything again."""
    answers = {f"Question number {i}?": ["Interviews, in pairs", "Field notes"] if i % 2 else f"Réponse {i}" for i in range(30)}
    span = [
        {"role": "user", "content": "Plan my course."},
        {"role": "assistant", "tool_calls": [
            {"id": "q", "function": {"name": "ask_user", "arguments": "{}"}},
            {"id": "other", "function": {"name": "read_file", "arguments": "{}"}}]},
        {"role": "tool", "tool_call_id": "q", "content": json.dumps({"answers": answers, "unanswered": ["Last?"]})},
        {"role": "tool", "tool_call_id": "other", "content": json.dumps({"answers": {"Not": "the user"}})},
    ]
    kept = extract_user_messages(span)
    assert kept[0] == "Plan my course."
    assert len(kept) == 2 and json.loads(kept[1].partition(": ")[2]) == answers
    block = compacted_block(trim_state([*span, *[{"role": "user", "content": "go on"}] * 8], fraction=0.5))
    assert '"Question number 28?": "Réponse 28"' in block

    span[2]["content"] = json.dumps({"answers": {"Paste it": "x" * 5000}, "unanswered": []})
    assert len(extract_user_messages(span)[1]) < 800  # pasted bulk is trimmed, as in a message
