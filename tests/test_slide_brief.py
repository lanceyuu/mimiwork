import asyncio
from pathlib import Path

import pytest
from helpers import ScriptedProvider

from coworker.engine import TurnEngine
from coworker.permissions import PermissionEngine
from coworker.providers import AssistantTurn, ToolCall
from coworker.skills.base import SkillLoader, skill_tools
from coworker.tools.ask import ask_user_tool
from coworker.tools.registry import ToolRegistry


def _turn(tmp_path, user, context):
    registry = ToolRegistry()
    registry.register_all(skill_tools(SkillLoader([Path("coworker/skills/builtin")])))
    registry.register(ask_user_tool())
    provider = ScriptedProvider(
        [
            AssistantTurn(
                tool_calls=[
                    ToolCall(
                        "load", "load_skill", {"name": "qualitati-style", "slide_brief": context}
                    )
                ]
            ),
            AssistantTurn(text="Done."),
        ]
    )
    asked = []

    async def answer(args, call_id):
        asked.append(args["question"])
        return {"answer": "Five slides to teach homeowners how the heating cycle works."}

    engine = TurnEngine(
        provider=provider,
        registry=registry,
        model="test",
        permissions=PermissionEngine(tmp_path),
        question_asker=answer,
    )

    async def run():
        return [event async for event in engine.run(user)]

    asyncio.run(run())
    return engine, asked


@pytest.mark.parametrize(
    ("user", "context", "expected"),
    [
        ("Make a short deck about heat pumps", "", 1),
        ("Make a short deck about heat pumps", "homeowners", 1),
        ("Teach homeowners how heat pumps work", "homeowners", 0),
        ("Use your judgment on this slide deck", "Use your judgment", 0),
    ],
)
def test_interactive_slides_ask_once_unless_the_user_supplied_the_brief(
    tmp_path, user, context, expected
):
    engine, asked = _turn(tmp_path, user, context)
    assert len(asked) == expected
    if expected:
        assert any("Five slides" in m["content"] for m in engine.messages if m["role"] == "tool")


@pytest.mark.parametrize(
    ("user", "expected"),
    [
        ("Change the significance level in Quiz.pptx to 1% throughout. Return a new file.", 0),
        ("Fix the typos in old decks/My quiz.PPTX", 0),
        ("把Quiz.pptx里的显著性水平改成1%", 0),
        ("[Attached file: Quiz.pptx — saved to {folder}/Quiz.pptx]\nShorten it", 0),
        ("Make a short deck about heat pumps and save it as Heat pumps.pptx", 1),
        # Nothing outside the chat's folders is looked at, whatever the text says.
        ("Shorten ../Outside.pptx", 1),
        ("Shorten {folder}/../Outside.pptx", 1),
    ],
)
def test_a_change_to_a_deck_that_is_there_is_not_asked_who_will_see_it(tmp_path, user, expected):
    """The model says what the change is in its own words, which used to count as no brief at
    all: "Who will see the slides?" came up for changing one number (2026-12-24)."""
    folder = tmp_path / "chat"
    (folder / "old decks").mkdir(parents=True)
    for deck in ("Outside.pptx", "chat/Quiz.pptx", "chat/old decks/My quiz.pptx"):
        (tmp_path / deck).write_bytes(b"")
    _engine, asked = _turn(folder, user.format(folder=folder), "Update the deck and keep its layout")
    assert len(asked) == expected
