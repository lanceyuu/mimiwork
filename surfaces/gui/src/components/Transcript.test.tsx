import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Transcript } from "./Transcript";
import { humanizeTool } from "../humanize";
import { itemsFromMessages } from "../itemsFromMessages";
import type { Item } from "../types";
import { QUESTION_SKIPPED } from "./InboxItemCard";

afterEach(cleanup);

// §33 TurnGroup: the user-message → final-answer span is ONE disclosure; interior assistant
// text is narration INSIDE it, the trailing assistant text is the answer OUTSIDE it; steps
// are humanized one-liners; approvals fold into their tool's row as a chip.
const TURN: Item[] = [
  { kind: "user", text: "post the digest" },
  { kind: "assistant", text: "Checking what merged since yesterday." },
  { kind: "tool", id: "t1", name: "read_file", args: { path: "docs/runbook.md" }, status: "ok" },
  { kind: "approval", name: "send_message", args: { target: "slack:T1/C9" }, reason: "", resolved: "once" },
  { kind: "tool", id: "t2", name: "send_message", args: { target: "slack:T1/C9", text: "hi" }, status: "ok", preview: '{"ok": true}' },
  { kind: "assistant", text: "Posted to #all-openworker." },
];

describe("TurnGroup (Transcript §33)", () => {
  it("marks a script that ran in the closed box, and no other", () => {
    const step = (id: string, preview: string): Item => ({
      kind: "tool", id, name: "run_shell", args: { command: "python3 count.py" }, status: "ok", preview,
    });
    render(<Transcript items={[
      { kind: "user", text: "count" },
      step("a", '{"closed_box": true, "exit_code": 0, "stdout": "12"}'),
      step("b", '{"exit_code": 0, "stdout": "\\"closed_box\\": true"}'),
      { kind: "assistant", text: "12." },
    ]} onApprove={vi.fn()} />);
    fireEvent.click(document.querySelector("summary.stepgroup-head")!);
    fireEvent.click(screen.getByTestId("turn-activity-summary"));
    expect(screen.getAllByTestId("tool-closed-box")).toHaveLength(1);
  });

  it("groups the whole turn; answer stays outside; narration and folded steps inside", () => {
    const { container } = render(<Transcript items={TURN} onApprove={vi.fn()} />);

    // A finished turn rests folded: "2 steps", NO approval count, no narration or step content.
    expect(screen.getByTestId("turn-head").textContent).toBe("2 steps");
    expect(screen.queryByText(/approval/)).toBeNull();
    expect(screen.queryByTestId("turn-narration")).toBeNull();
    expect(screen.queryByText(/Sent a Slack message/)).toBeNull();

    // The final answer is a normal bubble OUTSIDE the disclosure, visible while folded.
    expect(screen.getByText("Posted to #all-openworker.")).toBeTruthy();

    // Expand → narration is a paragraph; the two steps fold into ONE activity line.
    fireEvent.click(container.querySelector("summary.stepgroup-head")!);
    expect(screen.getByTestId("turn-narration").textContent).toContain("Checking what merged");
    expect(screen.getByTestId("turn-activity-summary").textContent).toContain("Read a file, sent a message");
    expect(screen.queryByText("runbook.md")).toBeNull();

    // Open the activity → steps are English lines, not raw args; the approval is a chip on
    // the send_message row, not a separate box.
    fireEvent.click(screen.getByTestId("turn-activity-summary"));
    expect(screen.getByText("runbook.md")).toBeTruthy();
    expect(screen.getByText(/Sent a Slack message to/)).toBeTruthy();
    expect(screen.getByText("✓ approved")).toBeTruthy();
    expect(screen.queryByText("send_message approval")).toBeNull();

    // Raw stays one click away: the row's raw toggle reveals args + result verbatim.
    fireEvent.click(screen.getAllByText("raw")[1]);
    expect(container.textContent).toContain('{"ok": true}');
  });

  it("a running turn is OPEN: narration in view, the current step under it (owner ask 2026-09-05)", () => {
    const items: Item[] = [
      { kind: "assistant", text: "Looking at the repo." },
      { kind: "tool", id: "t1", name: "grep", args: { pattern: "TODO" }, status: "…" },
    ];
    const { container } = render(<Transcript items={items} onApprove={vi.fn()} />);
    expect(screen.getByTestId("turn-head").textContent).toBe("Working…");
    expect(screen.getByTestId("turn-running")).toBeTruthy();
    expect(screen.getByTestId("turn-narration").textContent).toContain("Looking at the repo");
    // The running step is never folded away — it is the "which stage" answer.
    expect(screen.getByTestId("step-running")).toBeTruthy();
    expect(screen.getByText(/Searching the code for/)).toBeTruthy();
    expect(screen.queryByTestId("turn-live-line")).toBeNull();
    // Folding it by hand puts the last narration on the header as the live line.
    fireEvent.click(container.querySelector("summary.stepgroup-head")!);
    expect(screen.queryByTestId("turn-narration")).toBeNull();
    expect(screen.getByTestId("turn-live-line").textContent).toContain("Looking at the repo");
  });

  it("watching a team shows each agent's latest step on its own line, then drops it when done", () => {
    const step = (status: string): Item => ({
      kind: "tool", id: "t1", name: "wait_for_agents", args: {},
      status, progress: "Codex · backend: Running: pytest -q\nClaude Code · docs: Write: docs/api.md",
    });
    const { rerender } = render(<Transcript items={[step("…")]} onApprove={vi.fn()} />);
    expect(screen.getByText(/Watching the agents work/)).toBeTruthy();
    const board = screen.getByTestId("step-progress");
    expect(Array.from(board.children).map((d) => d.textContent)).toEqual([
      "Codex · backend: Running: pytest -q",
      "Claude Code · docs: Write: docs/api.md",
    ]);
    rerender(<Transcript items={[step("ok")]} onApprove={vi.fn()} />);
    expect(screen.queryByTestId("step-progress")).toBeNull();
  });

  it("a live turn with a start time shows a ticking clock", () => {
    vi.useFakeTimers();
    const items: Item[] = [{ kind: "tool", id: "t1", name: "read_file", args: { path: "a.md" }, status: "…" }];
    render(<Transcript items={items} onApprove={vi.fn()} running since={Date.now() - 65_000} />);
    expect(screen.getByTestId("turn-head").textContent).toBe("Working for 1m 5s");
    vi.useRealTimers();
  });

  it("a finished turn says how long it took, from the message timestamps around it", () => {
    const items: Item[] = [
      { kind: "user", text: "go", ts: 1000 },
      { kind: "tool", id: "t1", name: "read_file", args: { path: "a.md" }, status: "ok" },
      { kind: "assistant", text: "Done.", ts: 1084 },
    ];
    render(<Transcript items={items} onApprove={vi.fn()} />);
    expect(screen.getByTestId("turn-head").textContent).toBe("Worked for 1m 24s");
  });

  it("a turn that took no time counts its steps, without a stray 0 behind them", () => {
    const items: Item[] = [
      { kind: "user", text: "go", ts: 1000 },
      { kind: "tool", id: "t1", name: "read_file", args: { path: "a.md" }, status: "ok" },
      { kind: "assistant", text: "Done.", ts: 1000.2 },
    ];
    render(<Transcript items={items} onApprove={vi.fn()} />);
    expect(screen.getByTestId("turn-head").parentElement?.textContent).toBe("1 step");
  });

  it("a step that has not ended is not told as if it had, least of all while it waits for a yes", () => {
    const step = (status: string, resolved?: "once"): Item[] => [
      { kind: "user", text: "How many files?" },
      { kind: "tool", id: "t0", name: "run_shell", args: { command: "pwd" }, status: "ok" },
      { kind: "tool", id: "t1", name: "run_shell", args: { command: "ls" }, status },
      { kind: "approval", name: "run_shell", args: { command: "ls" }, reason: "", resolved },
    ];
    const last = () => screen.getAllByTestId("turn-step").pop()!.textContent;
    const { rerender } = render(<Transcript items={step("…")} running onApprove={vi.fn()} />);
    expect(last()).toBe("Wants to run ls");
    rerender(<Transcript items={step("…", "once")} running onApprove={vi.fn()} />);
    expect(last()).toBe("Running ls✓ approved");
  });

  it("a page that did not open is not told as read, and a detour is not a failure", () => {
    const step = (url: string, status: string, preview: string): Item => ({ kind: "tool", id: url, name: "web_fetch", args: { url }, status, preview });
    render(<Transcript running items={[
      { kind: "user", text: "find it" },
      step("https://open.org/a", "ok", '{"url": "https://open.org/a", "text": "hello"}'),
      step("https://blocked.org/a", "ok", '{"error": "403: this site blocks automated reading."}'),
      step("https://guessed.org/a", "not_opened", "This page was not opened"),
    ]} onApprove={vi.fn()} />);
    fireEvent.click(screen.getByTestId("turn-activity-summary"));
    expect(screen.getAllByTestId("turn-step").map((row) => row.textContent)).toEqual([
      "●Read a web page — open.orgraw",
      "●Could not open a web page — blocked.orgraw",
      "●Could not open a web page — guessed.orgraw",
    ]);
  });

  it("declined approvals keep their own 'Wanted to' row and surface on the folded line", () => {
    const items: Item[] = [
      { kind: "tool", id: "t1", name: "read_file", args: { path: "a.md" }, status: "ok" },
      { kind: "approval", name: "run_shell", args: { command: "rm -rf build/" }, reason: "", resolved: "deny" },
    ];
    const { container } = render(<Transcript items={items} onApprove={vi.fn()} />);
    expect(screen.getByTestId("stepgroup-declined").textContent).toBe("1 declined");
    fireEvent.click(container.querySelector("summary.stepgroup-head")!);
    expect(screen.getByTestId("turn-activity-summary").textContent).toContain("Read a file, asked for permission");
    fireEvent.click(screen.getByTestId("turn-activity-summary"));
    const ask = screen.getByTestId("turn-ask");
    expect(ask.textContent).toContain("Wanted to run");
    expect(ask.textContent).toContain("rm -rf build/");
    expect(ask.textContent).toContain("✕ declined");
  });

  it("assistant-only turns stay plain bubbles (no disclosure)", () => {
    const items: Item[] = [
      { kind: "user", text: "hi" },
      { kind: "assistant", text: "Hello there." },
    ];
    const { container } = render(<Transcript items={items} onApprove={vi.fn()} />);
    expect(container.querySelector("details.stepgroup")).toBeNull();
    expect(screen.getByText("Hello there.")).toBeTruthy();
  });
});

describe("live turns (§33 flicker fix)", () => {
  const LIVE: Item[] = [
    { kind: "user", text: "build the app" },
    { kind: "tool", id: "t1", name: "read_file", args: { path: "data.json" }, status: "ok" },
    { kind: "assistant", text: "Inspecting the fetched dataset next." },
  ];

  it("while running, trailing assistant text stays INSIDE the group — no answer bubble flash", () => {
    const { container } = render(<Transcript items={LIVE} onApprove={vi.fn()} running />);
    // No assistant bubble anywhere; the group is OPEN with the narration as its last line.
    expect(container.querySelector(".bubble-assistant")).toBeNull();
    expect(screen.getByTestId("turn-narration").textContent).toContain("Inspecting the fetched dataset");
    // Folded by hand, the same text rides the header as the live line.
    fireEvent.click(container.querySelector("summary.stepgroup-head")!);
    expect(screen.queryByTestId("turn-narration")).toBeNull();
    expect(screen.getByTestId("turn-live-line").textContent).toContain("Inspecting the fetched dataset");
    // Once the turn ends (running=false), the same trailing text IS the answer bubble.
    cleanup();
    const done = render(<Transcript items={LIVE} onApprove={vi.fn()} />);
    expect(done.container.querySelector(".bubble-assistant")?.textContent).toContain(
      "Inspecting the fetched dataset",
    );
  });

  it("quiet streamed text rides the open body and the folded header — never floats", () => {
    const { container } = render(
      <Transcript
        items={LIVE}
        onApprove={vi.fn()}
        running
        streamingText="The quote endpoint rate-limited, so I'm checking the historical pages."
      />,
    );
    // Open: it renders as the quiet line under the steps, never as a bubble.
    expect(screen.getByTestId("turn-live-stream").textContent).toContain("quote endpoint rate-limited");
    expect(container.querySelector(".bubble-assistant")).toBeNull();
    // Folded: the STREAMING text wins the header live line (fresher than the last item).
    fireEvent.click(container.querySelector("summary.stepgroup-head")!);
    expect(screen.getByTestId("turn-live-line").textContent).toContain("quote endpoint rate-limited");
  });

  it("a PENDING approval neither splits the turn nor promotes the narration", () => {
    const items: Item[] = [
      ...LIVE,
      { kind: "approval", name: "write_file", args: { path: "app.html" }, reason: "" }, // unresolved
    ];
    const { container } = render(<Transcript items={items} onApprove={vi.fn()} running />);
    expect(container.querySelectorAll("details.stepgroup")).toHaveLength(1);
    expect(container.querySelector(".bubble-assistant")).toBeNull();
  });

  it("a PENDING approval's card sits inside the turn, where it happened (Claude Code style)", () => {
    const onApprove = vi.fn();
    const items: Item[] = [
      ...LIVE,
      { kind: "approval", name: "write_file", args: { path: "app.html", content: "x" }, reason: "" },
    ];
    render(<Transcript items={items} onApprove={onApprove} running />);
    const card = screen.getByTestId("inline-approval");
    fireEvent.click(within(card).getByText("Yes"));
    expect(onApprove).toHaveBeenCalledWith("once");
    // Unattended sessions park it in the Inbox instead: no card in the transcript.
    cleanup();
    render(<Transcript items={items} onApprove={onApprove} running unattended />);
    expect(screen.queryByTestId("inline-approval")).toBeNull();
  });

  it("a live run with NO tool activity is a plain streaming reply — bubbles as ever", () => {
    const items: Item[] = [
      { kind: "user", text: "hi" },
      { kind: "assistant", text: "Hello!" },
    ];
    const { container } = render(<Transcript items={items} onApprove={vi.fn()} running />);
    expect(container.querySelector("details.stepgroup")).toBeNull();
    expect(container.querySelector(".bubble-assistant")?.textContent).toContain("Hello!");
  });
});

describe("bubble hover affordances (FB-005)", () => {
  const TS = 1752969720; // unix seconds, as the server stamps them
  const ITEMS: Item[] = [
    { kind: "user", text: "post the digest", ts: TS },
    { kind: "assistant", text: "Done — posted to #all-openworker." }, // pre-stamp history: no ts
  ];

  it("copy button copies the bubble's raw text and flashes Copied", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<Transcript items={ITEMS} onApprove={vi.fn()} />);

    const copies = screen.getAllByTestId("bubble-copy");
    expect(copies).toHaveLength(2); // user + assistant bubbles both get one
    fireEvent.click(copies[0]);
    expect(writeText).toHaveBeenCalledWith("post the digest");
    // "Copied" lands only after the clipboard write RESOLVES (a rejected write must
    // not claim success), hence the await.
    await waitFor(() => expect(copies[0].textContent).toBe("Copied"));
    fireEvent.click(copies[1]);
    expect(writeText).toHaveBeenCalledWith("Done — posted to #all-openworker.");
  });

  it("timestamp renders only when the item carries ts; full date rides the title", () => {
    render(<Transcript items={ITEMS} onApprove={vi.fn()} />);

    const stamps = screen.getAllByTestId("bubble-ts");
    expect(stamps).toHaveLength(1); // the ts-less assistant bubble shows none
    const when = new Date(TS * 1000);
    expect(stamps[0].textContent).toBe(when.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }));
    expect(stamps[0].getAttribute("title")).toBe(when.toLocaleString());
  });
});

// MEMORY-SPEC §5.1 — the save notice lives IN the conversation (a corner toast vanished
// before it could be read or undone, owner-hit 2026-07-28) and stays until acted on.
// What a person answered is their own words, so it stands in the conversation where it was asked
// and not as one more step inside the folded activity.
describe("questions Mimi asked and the answers", () => {
  const LIST = {
    question: "Before I plan your course",
    questions: [
      { section: "Your students", question: "How many students?", options: ["Up to 20", "20 to 40"] },
      { section: "Your students", question: "What have they done before?", multi: true, options: ["Interviews", "Coding, by hand"] },
      { section: "Practical matters", question: "Which room do you have?" },
      { section: "Practical matters", question: "When is the exam?" },
      { section: "Practical matters", question: "What must stay?" },
    ],
  };
  const ANSWERS = {
    answers: {
      "How many students?": "20 to 40",
      "What have they done before?": ["Interviews", "Coding, by hand"],
      "When is the exam?": "In June,\nafter the last session",
    },
    unanswered: ["Which room do you have?", "What must stay?"],
  };
  const conversation = (args: object, result: object): Item[] => [
    { kind: "user", text: "Plan my course", ts: 100 },
    { kind: "assistant", text: "A few questions first.", ts: 105 },
    { kind: "tool", id: "q1", name: "ask_user", args, status: "ok", preview: JSON.stringify(result) },
    { kind: "tool", id: "t1", name: "read_file", args: { path: "plan.md" }, status: "ok" },
    { kind: "assistant", text: "Here is the plan.", ts: 900 },
  ];
  const reloaded = itemsFromMessages([
    { role: "user", content: "Plan my course", ts: 100 },
    { role: "assistant", content: "A few questions first.", ts: 105, tool_calls: [{ id: "q1", function: { name: "ask_user", arguments: JSON.stringify(LIST) } }] },
    { role: "tool", tool_call_id: "q1", content: JSON.stringify(ANSWERS) },
    { role: "assistant", content: "", tool_calls: [{ id: "t1", function: { name: "read_file", arguments: '{"path": "plan.md"}' } }] },
    { role: "tool", tool_call_id: "t1", content: "…" },
    { role: "assistant", content: "Here is the plan.", ts: 900 },
  ]);

  it.each([
    ["right after they were sent", conversation(LIST, ANSWERS)],
    ["when the conversation is opened again", reloaded],
  ])("fold a long list into one line that opens to every question and answer, %s", (_when, items) => {
    render(<Transcript items={items} onApprove={vi.fn()} />);
    const line = screen.getByText("You answered 3 of 5 questions");
    const list = line.closest("details")!;
    expect(list.open).toBe(false);
    expect(within(list).getAllByRole("heading", { hidden: true }).map((h) => h.textContent)).toEqual([
      "Your students", "Practical matters", "Not answered",
    ]);
    expect([...list.querySelectorAll("dt, dd, li")].map((el) => el.textContent)).toEqual([
      "How many students?", "20 to 40",
      "What have they done before?", "Interviews", "Coding, by hand",
      "When is the exam?", "In June,\nafter the last session",
      "Which room do you have?", "What must stay?",
    ]);
    for (const own of ["20 to 40", "How many students?", "What must stay?"])
      expect(within(list).getByText(own).closest("[data-no-translate]")).toBeTruthy();
    // Between what Mimi said before and the work that follows, whose clock does not count the
    // time a person takes to answer.
    const text = document.querySelector(".transcript")!.textContent!;
    expect(text.indexOf("A few questions first.")).toBeLessThan(text.indexOf("You answered"));
    expect(text.indexOf("You answered")).toBeLessThan(text.indexOf("Here is the plan."));
    expect(screen.getByTestId("turn-head").textContent).toBe("1 step");
  });

  it("show a few at once, under the full question rather than its short name", () => {
    render(<Transcript onApprove={vi.fn()} items={conversation(
      { questions: [{ question: "Which chart do you want?", header: "Chart" }, { question: "Where does it go?", header: "Place" }] },
      { answers: { Chart: "Bars", Place: "Slide 3" } },
    )} />);
    expect([...document.querySelectorAll("dt, dd")].map((el) => el.textContent)).toEqual([
      "Which chart do you want?", "Bars", "Where does it go?", "Slide 3",
    ]);
    expect(document.querySelector("dl")!.closest("details")).toBeNull();
  });

  it("show a single one too", () => {
    render(<Transcript items={conversation({ question: "Which format?" }, { answer: "Word" })} onApprove={vi.fn()} />);
    expect(screen.getByText("Which format?")).toBeTruthy();
    expect(screen.getByText("Word")).toBeTruthy();
  });

  it.each([
    ["was closed", { question: "Which format?" }, { answer: QUESTION_SKIPPED }],
    ["was overtaken by a message", { question: "Which format?" }, { answer: "", error: "interrupted by user" }],
    ["was skipped as a whole list", LIST, { answers: {}, unanswered: ["How many students?"], answer: QUESTION_SKIPPED }],
  ])("leave a question that %s as a step", (_why, args, result) => {
    const { container } = render(<Transcript items={conversation(args, result)} onApprove={vi.fn()} />);
    expect(container.querySelector("summary.stepgroup-head")!.textContent).toContain("2 steps");
    expect(container.querySelector("dl")).toBeNull();
  });
});

describe("memory save notice", () => {
  it("announces the save inline and offers Undo", () => {
    const onUndo = vi.fn();
    render(
      <Transcript
        items={[{ kind: "memory", id: 7, text: "prefers short replies" }]}
        onApprove={vi.fn()}
        onUndoMemory={onUndo}
      />,
    );
    const notice = screen.getByTestId("memory-notice");
    expect(notice.textContent).toContain("I'll remember that");
    expect(notice.textContent).toContain("prefers short replies");

    fireEvent.click(screen.getByTestId("memory-notice-undo"));
    // No `previous` on a brand-new save — undo deletes it outright.
    expect(onUndo).toHaveBeenCalledWith(7, undefined);
  });

  it("says an existing memory was UPDATED and undoes by restoring its old text", () => {
    const onUndo = vi.fn();
    render(
      <Transcript
        items={[
          {
            kind: "memory",
            id: 4,
            text: "diabetic, lactose-free, likes ice cream",
            previous: "diabetic, lactose-free",
          },
        ]}
        onApprove={vi.fn()}
        onUndoMemory={onUndo}
      />,
    );
    expect(screen.getByTestId("memory-notice").textContent).toContain(
      "I've updated what I remember",
    );
    fireEvent.click(screen.getByTestId("memory-notice-undo"));
    // Undo restores the previous wording rather than deleting the whole memory.
    expect(onUndo).toHaveBeenCalledWith(4, "diabetic, lactose-free");
  });

  it("confirms in place once undone, with no Undo left to click", () => {
    render(
      <Transcript
        items={[{ kind: "memory", id: 7, text: "prefers short replies", undone: true }]}
        onApprove={vi.fn()}
        onUndoMemory={vi.fn()}
      />,
    );
    expect(screen.getByTestId("memory-notice-undone").textContent).toContain("forgotten");
    expect(screen.queryByTestId("memory-notice-undo")).toBeNull();
  });
});

describe("humanizeTool", () => {
  it("prefers run_shell's model-written description and keeps the command as the object", () => {
    const line = humanizeTool("run_shell", { command: "git log --since=yesterday", description: "List yesterday's merges" });
    expect(line.pre).toBe("Ran ");
    expect(line.obj).toBe("git log --since=yesterday");
    expect(line.post).toContain("list yesterday's merges");
  });

  it("falls back to 'Used <tool, as words> — <short args>' for unknown tools", () => {
    const line = humanizeTool("gmail_search_messages", { query: "from:ci" });
    expect(line.pre).toBe("Used gmail search messages");
    expect(line.post).toContain("query=from:ci");
    expect(humanizeTool("mcp__canva__list-folder-items", {}).pre).toBe("Used canva: list folder items");
  });

  it("names the file, app or team a step worked on, and never shows an id", () => {
    const said = (name: string, args: object) => {
      const line = humanizeTool(name, args);
      return line.pre + (line.obj ?? "") + (line.post ?? "");
    };
    expect(said("write_document", { path: "/Users/me/Work/report.docx", content: "..." })).toBe("Wrote report.docx");
    expect(said("create_app", { title: "Expense tracker", icon: "chart", html: "<p>" })).toBe("Built an app: Expense tracker");
    expect(said("create_agent_system", { system: { title: "Reply desk", nodes: [] } })).toBe("Designed a team of agents: Reply desk");
    expect(said("run_agent_system", { system: "sys-3f2a91bc", input: "Can I check in late?" })).toBe("Ran your agents");
    expect(said("read_app", { id: "app-1a2b3c4d" })).toBe("Looked at what you saved in an app");
    expect(said("run_python", { code: "print(1)" })).toBe("Ran Python code");
  });

  it("summarizes todo_write by its single item and status", () => {
    const line = humanizeTool("todo_write", { todos: [{ content: "Post the digest", status: "in_progress" }] });
    expect(line.pre).toBe("Updated the plan — ");
    expect(line.obj).toContain("Post the digest");
    expect(line.post).toBe(" → in progress");
  });

  it("still renders pre-rename todo_write histories (legacy `items` key)", () => {
    const line = humanizeTool("todo_write", { items: [{ content: "Old plan", status: "pending" }] });
    expect(line.obj).toContain("Old plan");
  });
});

describe("summarizeSteps (the folded activity line)", () => {
  it("counts by kind in first-seen order and reads as one sentence", async () => {
    const { summarizeSteps } = await import("../humanize");
    expect(summarizeSteps(["read_file", "read_file", "run_shell", "web_search", "read_file"])).toBe(
      "Read 3 files, ran a command, searched the web",
    );
    expect(summarizeSteps(["apply_patch", "write_file"])).toBe("Edited 2 files");
    expect(summarizeSteps(["frobnicate"])).toBe("Used a tool");
    expect(summarizeSteps(["grep", "grep"])).toBe("Searched the code");
  });
});

// "Visualize this task" (owner ask 2026-09-06): one button under an idle session whose last turn
// did work; never while running, never after a turn that was only talk.
describe("Visualize this task", () => {
  it("offers the button after a finished turn with tool activity and sends on click", () => {
    const onShowMe = vi.fn();
    render(<Transcript items={TURN} onApprove={vi.fn()} onShowMe={onShowMe} />);
    fireEvent.click(screen.getByTestId("show-me"));
    expect(onShowMe).toHaveBeenCalledTimes(1);
  });
  it("hides it while running and for a turn without tool calls", () => {
    render(<Transcript items={TURN} onApprove={vi.fn()} running onShowMe={vi.fn()} />);
    expect(screen.queryByTestId("show-me")).toBeNull();
    cleanup();
    const talk: Item[] = [{ kind: "user", text: "hi" }, { kind: "assistant", text: "hello" }];
    render(<Transcript items={talk} onApprove={vi.fn()} onShowMe={vi.fn()} />);
    expect(screen.queryByTestId("show-me")).toBeNull();
  });
});
