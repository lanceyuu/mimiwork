---
name: qualitati-interview-transcript
description: Retrieve one selected QualiTaTi interview transcript with explicit approval and keep sensitive participant data tightly scoped.
allowed-tools: qualitati_interview_transcript
---

# Retrieve one QualiTaTi transcript

Use this skill when the user's task requires the conversation from one identified QualiTaTi interview. Resolve the interview UUID before loading the transcript.

## Workflow

1. Confirm which interview the user means. Do not call `qualitati_interview_transcript` with a guessed or ambiguous UUID.
2. Explain briefly that the next action retrieves personal research data from QualiTaTi, then let MimiWork's approval prompt collect the decision.
3. Retrieve the selected `interview_uuid`. Use `research` for completed human interviews. Use `synthetic` or `incomplete` only for separate review of those sources. Each retrieval requires its own approval.
4. For further pages pass `next_cursor` as `cursor` with the same interview and scope. Stop at a null cursor or an approval boundary. Join fragments of one turn by character offsets. Keep `preceding_moderator` as context and count that prompt only once. If the source changes, review the current version from its first page.
5. To reopen a cited passage, pass its zero-based `turn_index` with an empty cursor. Record the sessions and turn ranges reviewed. A partial page describes its own coverage. Mark the report partial until all pages of every selected session have been read. Explicitly identify unavailable and unverified sources.

## Interpret each exchange

- Check who introduced the idea. If the moderator asks about price and the shopper says “No, it fit in my bag,” record a prompted rejection and explore fit. Keep spontaneous accounts, prompted agreement, explicit denial and a topic never raised separate.
- Trace each finding to an interview and its zero-based `turn_index`. Display turns to people starting at one. Use session numbers in client reports and keep private identifiers out of the deliverable. Place the strongest contrary case and any later correction beside the interpretation. Preserve the exact words inside quotation marks.
- State what is still changing across cases and whose experience might change the conclusion. A session count alone cannot show saturation. Keep simulation and unfinished sessions outside the human findings.

## Boundaries

- A prior approval to list projects or interviews is not approval to fetch transcript content.
- Never fetch additional participants' transcripts merely to enrich the answer.
- Do not write the transcript to a local file unless the user asks for a file deliverable.
- Avoid repeating sensitive passages in the final answer when a concise finding is enough.
- If access is rejected, expired, or missing, report that plainly and direct the user to Settings, Models, QualiTaTi account. Never request credentials in chat.
