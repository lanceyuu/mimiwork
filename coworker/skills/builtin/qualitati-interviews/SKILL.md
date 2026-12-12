---
name: qualitati-interviews
description: List the interviews inside a verified QualiTaTi project so the user can select the right participant or session safely.
allowed-tools: qualitati_interviews
---

# List QualiTaTi interviews

Use this skill when the user needs to locate interviews within a known QualiTaTi interview project. The goal is to identify the correct interview UUID before requesting its transcript.

## Workflow

1. Obtain a verified project UUID. If the user supplied only a project name, resolve the project first rather than guessing.
2. Call `qualitati_interviews` with that `project_uuid`. The default `research` scope selects completed human interviews. Use `synthetic` for pretests, `incomplete` for unfinished sessions and `live` for supervision only when requested. Keep each group separate.
3. Use `next_cursor` as `cursor` with the same project and scope for further approved pages. If the set changes during review, start again with the current index before claiming coverage.
4. Report the date, session number, selection and exclusions. Count sessions separately from unique people. A list confirms which sessions exist. A reviewed source requires a participant reply and a transcript read.
5. Resolve ambiguous selections before obtaining a transcript. Pass only selected interview UUIDs to the transcript workflow. A partial selection stays partial in a Word report or presentation.

## Boundaries

- This tool reads personal research metadata from QualiTaTi and is approval-gated. Wait for approval; do not work around a denial.
- Listing interviews does not authorize downloading every transcript in the project.
- Never infer participant identity from a partial label or expose unrelated participant details.
- If the project has more interviews than the returned page shows, say that the result is partial instead of claiming completeness.
- On a missing or expired sign-in, direct the user to Settings, Models, QualiTaTi account. Do not collect credentials yourself.
