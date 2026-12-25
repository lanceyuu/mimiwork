---
name: mimi-apps
description: >
  Build or change a small app the user runs inside MimiWork — a translator, a
  flashcard drill, a survey previewer, a rewriting tool, anything with a form and a
  result. Use whenever the user asks for "an app", "a tool", "a little interface",
  or asks to change an app they already have (Apps section → Improve).
---

# Mimi apps

An app is ONE self-contained `index.html` that MimiWork runs in a sandboxed frame.
You save it with the `create_app` tool, and change it with `update_app` when the user
asks. Never write the file anywhere else.

Questions you have for the user are not an app. Ask them with `ask_user`: more than four
open as a page, and the answers come back to you.

## What the frame allows

- The web: `fetch` to https APIs (the server must allow CORS), `<audio>`/`<video>`/`<img>`
  by http(s) URL (radio streams, podcasts), and libraries from a CDN such as
  cdn.jsdelivr.net or cdnjs.cloudflare.com. Prefer https URLs.
- Not this computer: no plain-http `fetch`, no access to the user's files or MimiWork
  itself, no browser downloads, and no new tabs — use the bridge calls below.
- The bridge is the way to the user's side:
  - `await Mimi.ask(prompt, { system?, json? })` → the model's reply as text
    (`json: true` parses it). This spends the user's credits like a chat turn, so ask
    once per user action, not on every keystroke.
  - `await Mimi.state.get()` / `await Mimi.state.set(object)` → one small JSON object
    that survives reopening (last inputs, preferences, a short history). Under 256 KB.
    An app that collects entries (a diary, answers, ratings) keeps every one of them here
    under names that explain themselves, like
    `{ entries: [{ date: "2026-03-02", book: "Walden", rating: 4 }] }`, so that you can
    read them later with `read_app` when the user asks about them.
  - `Mimi.app` → `{ id, title }`.
  - `Mimi.onSuggestion(fn)` → `fn(text)` runs when the user clicks one of the app's
    suggestion chips (see below). An app with one free-text input puts the text there and
    runs. Any other app looks the chip up by its exact text and does all that it says, for
    example `const tries = { "Split $84 for 4, 18% tip": () => fill(84, 4, 18) }` and
    `Mimi.onSuggestion(text => tries[text]?.())`. Never guess the meaning with a pattern.
  - `await Mimi.saveFile(name, text)` → saves a text file (`.ics`, `.csv`, `.tsv`,
    `.txt`, `.json`, `.md`, `.xml`, `.vcf`, up to 2 MB) into the user's Downloads folder
    and returns its path. Browser downloads (`<a download>`, blob URLs) do nothing in
    the frame — always use this. Call it from a button, then show "Saved to <path>".
  - `await Mimi.openLink(url)` → opens an http(s) link in the user's browser (an "Add
    to Google Calendar" link, a source page). `window.open` and `target="_blank"` do
    nothing in the frame.
- Keep the file under 100 KB; load big libraries from a CDN instead of pasting them in.

## How to build one

1. Restate what the app does in one sentence — that becomes its description.
2. Write the page: a heading, the inputs, one primary button, a result area, and a
   "working…" state while `Mimi.ask` runs. Show errors in words, next to the button.
3. Plain language everywhere, no jargon, no emoji in the UI. MimiWork's look: white
   page, teal `#0d9488` for the primary button, `#1f2937` text, `#e5e7eb` borders,
   10px radii, system font.
4. Put the whole prompt for `Mimi.ask` in one template string; tell the model to reply
   with the result only.
5. Read the script once more before saving: every function it calls exists, every id it
   looks up is on the page, and nothing runs before the element it needs. A script error
   stops the whole app, and the user sees a button that does nothing.
6. Call `create_app(title, html, icon, description, intro, suggestions)` — an icon name
   from the tool's list, a short title, an `intro` (one sentence: what to do first, shown
   when the app opens) and two to four `suggestions` (short things to try, shown as chips;
   wire `Mimi.onSuggestion` so a click fills the input and runs). Then give the user the
   `link` it returns, in one line. Do not paste the HTML in the chat.

## Changing an app

The user's comment arrives as "Change the app <title> (id …): …" with the current
HTML, which is the version to work from. Make exactly that change and keep everything else
as it was. If you change the chips, change what the page does for each of them too. Call
`update_app` with `edits` for a few places, or with the complete `html` when
most of the file changes. When the message is an error the app hit, find its cause and fix
that, not only the line it names. One line back about what changed, with the `link`.
