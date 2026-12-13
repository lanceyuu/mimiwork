# The MimiWork tutorial

**English** · [中文](TUTORIAL.zh.md) · [Norsk](TUTORIAL.no.md) · [Français](TUTORIAL.fr.md)

Ten minutes, from first launch to your own automation. Every step here works on a fresh
install — nothing needs a developer.

The one habit that matters most: **ask for the outcome, not the steps.** MimiWork's job is
to hand you a finished file. "Read these transcripts and write me a themed summary as a
Word doc" gets you `summary.docx`. "Can you help me analyse interviews?" gets you a
conversation.

---

## 0 · Install (once)

Download from the [Releases page](https://github.com/lanceyuu/mimiwork/releases/latest): the
`.dmg` for Mac (Apple Silicon or Intel), the `-setup.exe` for Windows. MimiWork is not yet
signed with Apple or Microsoft, so the first launch asks you to vouch for it — once.

- **Mac:** drag MimiWork to Applications and double-click it. When macOS says it could not
  verify the app (or calls it “damaged”), click **Done**, open **System Settings ▸ Privacy &
  Security**, scroll to *Security* and click **Open Anyway**, then open MimiWork again and
  enter your password. No button there? Open Terminal and run
  `xattr -cr /Applications/MimiWork.app`, then open it normally.
- **Windows:** if the browser holds the download, choose **Keep ▸ Show more ▸ Keep anyway**
  (Edge) or **Keep** (Chrome). Run the installer; on the blue *Windows protected your PC*
  screen click **More info ▸ Run anyway**. On a locked-down work PC: right-click the file ▸
  Properties ▸ tick **Unblock**.

Every step, with the exact wording of each prompt, is in the
[README’s Install section](../README.md#install). Updates install from inside the app and
never ask again.

---

## 1 · Connect a model (2 minutes)

Open **Settings ▸ Models**. Two ways in:

- **Sign in with QualiTaTi**. Mimi Puppy and Mimi Hound share a daily free allowance.
  Mimi Wolf uses credits. Mimi Werewolf includes one limited free chat task each week. The **Test** button makes a real
  request to the selected tier. You can also check these settings.
  - **Model region** — *Default · US* (cheaper credits) or *Strict GDPR · Paris 🇫🇷*
    (data stays in Europe). It applies to your account's next message, on every device.
  - The **Activity** page (left sidebar) will show exactly what each call cost and which
    pool paid — the numbers come from the server's ledger, not an estimate.
- **Paste your own key** — OpenAI, Anthropic, Gemini, Kimi, DeepSeek, Mistral and a dozen
  more, or fully local via Ollama. Switch anytime from the picker in the composer.

### Let Mimi choose a model

Open the model menu next to Send and choose **Mimi Auto**. It appears when Puppy and Hound
are both available on the same account. If you have two accounts, pick the one you want.
Auto stays in this conversation until you choose a fixed model.

**Your free Werewolf task** resets on Monday at 00:00 UTC. When the offer appears, choose
Werewolf directly or let Auto use it for complex work. One message can include up to 12
model calls in 60 minutes, within an estimated US$1 model budget. Text and tools qualify.
For images or a step beyond the limit, Mimi tries the daily allowance. Later Werewolf
messages use credits. Model tests and image generation are separate from this offer.

Auto looks at the request and attachment types locally. It can pick Puppy for a short
translation and Hound for a report. To let it spend credits on Wolf or Werewolf for more involved work,
check **Allow paid models for this message** before sending. Several steps can use credits.
The box clears after sending. A retry or a new message starts with the free tiers again.

The conversation shows each choice and its reason. If a file or source check fails or a step
keeps repeating, Auto may move up one tier once during the existing correction step.
Auto keeps the same account and tool permissions. It never switches to a paid model just
because the free allowance ran out.

If Wolf or Werewolf cannot start a step because the account has too few credits, Auto
retries that step on Hound, or Puppy if only Puppy can handle it. It keeps completed
work and stays on the free tier for the rest of the message. If the daily allowance
is also used up, the chat shows when it resets. A free fallback leaves the model selected for the next message unchanged.

## 2 · Give it a folder

Click the folder starter card (or just ask "work in my Projects/interviews folder").
**Nothing outside the folders you grant is readable** — that's the whole privacy model,
so grant the folder where the real files live. Click a folder's name under Access any
time to open it in Finder/Explorer.

**You hand it over once.** The folder you pick during setup is remembered, and every new
conversation starts with it already granted — no re-granting from the Access panel each
time. Change or clear it under Settings ▸ Files ▸ *Your folder*, where a checkbox decides
whether Mimi may **save** into it (read-write) or only read. Leave it read-write if you
want finished files to land there.

Folders you grant inside a conversation stay with that conversation — a one-off is a
one-off.

## 3 · The first real task

With a folder granted, try one of these, changing the filenames to yours:

> Read the three PDFs in this folder and write a one-page brief as `brief.docx` —
> keep the numbers in a table.

> Profile `wave2.sav` and tell me what's in it before doing anything else.

> Turn `results.xlsx` into a 10-slide deck that argues we should fix mobile first.
> Speaker notes for my co-presenter.

What to expect while it runs:

- **Anything consequential asks first.** Sending, writing outside the folder, shell
  commands, pulling data from a server — you get an approval card, every time.
- **You can steer without stopping.** Notice it heading the wrong way? Just type —
  *"use the December wave, not November"* — and it lands at the next safe step. The work
  keeps going; your instruction isn't lost and doesn't restart anything.
- **Drop files straight into the chat.** A file from a granted folder becomes an
  `@mention` (worked on in place). A file from anywhere else is copied into the session's
  folder — visibly, next to your other files — and opened with the right tool.
- The finished file lands **in your folder** — never in the conversation's temporary
  space, once you've granted a folder Mimi may write to. The **Artifacts** panel lists
  what you asked for — the report, the workbook, the chart — and keeps the script that
  produced it out of the way. The **Files** page keeps every deliverable from every
  session in one place.

### Check a workbook, revise slides or verify a research claim

> In Cohorts.xlsx, sum the invitations and completions directly from the four
> cohort rows. Check each total against the formula result. Fix the formulas
> in a new copy. Leave the rate blank where there were no invitations.

Mimi can recalculate common local Excel formulas and compare the results with
independently computed values. This catches a valid sum that ends one row too
early. The local calculator supports arithmetic, comparisons, cell references
across worksheets, SUM, COUNT, AVERAGE, MIN, MAX, IF, IFERROR and ROUND.
Unsupported functions, circular references and workbooks beyond its limits
leave the calculation unverified. Check those workbooks in Excel.

> Change the threshold in Quiz.pptx from 5% to 1%. Update the interpretation
> and presenter notes. Keep the table editable and save a new copy.

Mimi can replace exact text within a line on a slide, in a table cell or in
the notes. Specify a slide number and a longer phrase if the wording appears
twice. The copy keeps the original figures and formatting. Check the slide
preview when the replacement is longer than the original.

> Use only the supplied excerpts. Which statements about acceptance rates and
> decision times do they support? Identify the passage for each answer.

Mimi compares citations, identifiers and selected journal figures with the
sources it read during the turn. It asks for a recheck when a detail has no
match and shows a warning if it remains unresolved. A matching citation can
still be misinterpreted. Read the underlying passage before relying on it.

## 4 · Three keys to learn

| Key | What it does |
|---|---|
| **`/`** | The command palette: app commands (`/plan`, `/compact`, `/init`, `/model`…), your saved commands, and your skills |
| **`@`** | Point at a specific file in a granted folder — no path typing |
| **`⇧⇥`** | Cycle permission modes: **Plan** (propose first, touch nothing) → **Ask for approval** (the default) → **Full access** |

If you know Claude Code, Cowork or Codex, these are the same gestures — and
**Settings ▸ Transfer guide** maps every MimiWork concept to its name over there.

**Plan mode deserves a special mention.** For anything with stakes — a deliverable for a
client, a big refactor of your data files — hit `⇧⇥` into Plan first. Mimi proposes the
whole approach, you approve or redirect, *then* it runs. One minute of reading a plan
beats twenty minutes of redoing the work.

## 5 · Teach it your way — once

The difference between a good tool and a colleague is that a colleague remembers.

- **Instructions** (Settings ▸ Instructions, or an `AGENTS.md` in your folder — `CLAUDE.md`
  works too): standing rules. *"Reports in UK English. Stats always with effect sizes.
  Never touch files in /raw."*
- **Skills** (Settings ▸ Skills): packaged know-how. The starter card *"Package your
  style guidelines in a skill"* walks you through your first one — brand colors, fonts,
  house rules — and from then on every deck and doc comes out in them without being asked.
  Browse the store's **8,400 community skills** by shelf, and read a skill's actual
  instructions before installing. Already have skills in `~/.claude/skills`? The Skills
  tab finds and imports them.
- **Memory** (Settings ▸ Memory): what Mimi noticed and kept. Review it, edit it, delete it.

## 6 · Connect where you work

**Settings ▸ Connectors.** Slack (tag Mimi in a channel, the finished work comes back in
the thread), Gmail/Outlook, Google Calendar and Drive, GitHub, Jira, Notion, Canva,
**Qualtrics** (read a survey's questionnaire so `Q4_1` becomes a real question, pull
responses as CSV or labelled SPSS `.sav` — with your approval per download), and your
QualiTaTi research data (projects, interviews, surveys — each retrieval asks first). Canva
signs in with one click: Mimi can search, generate, edit, comment on and export your designs.
Anything else speaks [MCP](https://modelcontextprotocol.io/).

**Coding agents.** If you have Claude Code, Codex, opencode, Cursor or Gemini CLI, open
**Connectors ▸ Coding agents**: it shows whether each is installed and signed in, signs it in, tests it, and sets
its model (the latest unless you choose another). opencode needs no account to start: its
free models work as installed, and it uses the newest of them unless you pick another. You
can also add your own providers. Gemini CLI needs a Gemini API key: run `gemini` once in a
terminal, choose Use Gemini API Key and paste a key from Google AI Studio. Google no longer lets
Gemini CLI run on a personal Google sign-in. Then ask Mimi to use several on one job:

> Have Codex build the CSV export, Claude Code write its tests and opencode update the docs,
> then have each review another's branch.

Each agent works on its own branch, Mimi passes what one found back to the others until the
work is right, and merging into your branch goes through the same approval as any other command.
While they work, the chat's side panel lists each agent with its model; a change there applies
from that agent's next round.

### Use a website or a desktop window

In a Cowork chat, choose **+**, then **Browser and computer**.

**For a website**, enable Browser and ask Mimi to open a public page. For
example, “Open the conference website and find the submission deadline. Show
me the page where you found it.” Mimi uses a temporary browser for this chat.
Install Chrome, Edge or Chromium if needed. Read the approval request before
allowing a click, form entry or file upload. Choose **Close browser** when done.

**For a Mac or Windows app**, use a model that can see images. With the chat
idle and Inbox approvals off, select **Choose a window**, pick the window
and click **Share window**. On a Mac, you may need to allow Screen Recording
and Accessibility in System Settings. Try “Read the headings in this window
and tell me which fields are empty.” Review each screenshot request and
action. Keep the window in place while Mimi works.

Browser reads can include screenshots. Desktop screenshots require your
approval each time. Both can send visible information to the selected model.
Choose **Stop sharing** before signing in or opening private information.

## 7 · Make it run while you don't

Ask in plain words:

> Every Monday at 8, read the new files in `field-notes/`, and put a one-page weekly
> summary in `reports/`.

That becomes an **Automation** (sidebar) — running locally, full transcript kept, and
anything that needs a decision waits in your **Inbox** instead of guessing. Watch a Slack
channel, refresh a weekly deck, chase a dataset — same pattern.

## 8 · The floating Mimi

The little companion on your desktop is a status light: it shows when Mimi is working, or
when something is waiting on you. Drag it anywhere — it stays where you put it. Click the
icon to open the app — that counts as "seen", so a finished-task cheer you've already
looked at won't keep repeating. Click a bubble to dismiss just that message.

---

## A good week with MimiWork, in five asks

1. *"Work in this folder. Profile every `.sav` in it and give me a data dictionary as a Word doc."*
2. *"Package our brand guidelines into a skill"* → every future deck is on-brand.
3. *"Turn the wave-2 findings into a 12-slide deck for the steering committee — argue for the mobile fix, speaker notes included."* (in **Plan mode**)
4. *"Pull the December survey from Qualtrics as SPSS and check whether satisfaction differs by channel — effect sizes, not just p-values."*
5. *"Every Friday at 4, summarise this Slack channel's week into a memo in `reports/`."*

By Friday you have a data dictionary, an on-brand deck, a real analysis, and a standing
automation — and every file is on your disk, made with your keys, under your approval.
