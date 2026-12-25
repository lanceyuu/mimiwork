import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ApprovalCard } from "./ApprovalCard";
import { InboxItemCard, QUESTION_SKIPPED } from "./InboxItemCard";
import type { Item } from "../types";
import type { InboxItem } from "../api";

type ApprovalItem = Extract<Item, { kind: "approval" }>;

const RUN_TASK = { id: "task-1", title: "Weekly digest" };

const sendApproval = (extra: Partial<ApprovalItem> = {}): ApprovalItem => ({
  kind: "approval",
  name: "send_message",
  args: { target: "slack:T1/C1", text: "digest" },
  reason: "requires approval",
  category: "messaging",
  ...extra,
});

afterEach(cleanup);

describe("Office revisions", () => {
  it("shows which copy receives a change and where the words will change", () => {
    render(<ApprovalCard onApprove={vi.fn()} item={sendApproval({
      name: "edit_presentation", category: "office",
      args: { source: "given/Quiz.pptx", path: "out/Quiz.pptx",
        edits: [{ slide: 2, scope: "notes", old: "5%", new: "1%", all_matches: true }] },
    })} />);
    expect(screen.getByText("given/Quiz.pptx")).toBeTruthy();
    expect(screen.getByText("out/Quiz.pptx")).toBeTruthy();
    expect(screen.getByText(/Slide 2, Speaker notes, All matches.*5%.*1%/)).toBeTruthy();
    expect(screen.queryByText(/Changes the original/)).toBeNull();
  });

  it("identifies in-place workbook edits before approval", () => {
    render(<ApprovalCard onApprove={vi.fn()} item={sendApproval({
      name: "edit_workbook", category: "office",
      args: { path: "Survey.xlsx", sheet: "Totals", cells: [{ cell: "C6", value: "=SUM(C2:C5)" }] },
    })} />);
    expect(screen.getByText(/Changes the original file/)).toBeTruthy();
    expect(screen.getByText(/Totals!C6.*SUM/)).toBeTruthy();
  });
});

describe("Computer and browser proposals", () => {
  it("uses a single confirmation even if a stale automation supplied a standing target", () => {
    const onApprove = vi.fn();
    render(<ApprovalCard onApprove={onApprove} runTask={RUN_TASK} item={sendApproval({
      name: "computer_click", category: "computer", args: { frame: "opaque-token", x: 80, y: 120, clicks: 2 },
      standingTarget: "Notes", reason: "Notes, Workshop outline",
    })} />);
    expect(screen.getByText("Double-click in the window")).toBeTruthy();
    expect(screen.getByText("(80, 120)")).toBeTruthy();
    expect(screen.getByText("Notes, Workshop outline")).toBeTruthy();
    expect(screen.queryByText(/opaque-token|always|every time/i)).toBeNull();
    expect(screen.getAllByRole("button")).toHaveLength(2);
    fireEvent.click(screen.getByText("Allow once"));
    expect(onApprove).toHaveBeenCalledWith("once");
  });

  it("shows the entire proposed text and the browser field before approval", () => {
    const onApprove = vi.fn();
    const text = "The attendees for the Friday meeting are ".repeat(4) + "Sam and Robin.";
    render(<ApprovalCard onApprove={onApprove} item={sendApproval({
      name: "browser_type", category: "connector", args: { target: "Message", text },
    })} />);
    expect(screen.getByText(text)).toBeTruthy();
    expect(screen.getByText("Message")).toBeTruthy();
    fireEvent.click(screen.getByText("No"));
    expect(onApprove).toHaveBeenCalledWith("deny");
  });
});

describe("ApprovalCard — standing scoped approvals (§25)", () => {
  it("offers Allow every time only with BOTH a run context and an eligible target", () => {
    const onApprove = vi.fn();
    // Run context + standing target → offered (and it replaces the session-scoped button).
    render(
      <ApprovalCard
        item={sendApproval({ standingTarget: "slack:T1/C1" })}
        onApprove={onApprove}
        runTask={RUN_TASK}
      />,
    );
    fireEvent.click(screen.getByText("Allow every time"));
    expect(onApprove).toHaveBeenCalledWith("always_task");
    expect(screen.queryByText("Yes, always")).toBeNull();
    cleanup();

    // No run context (a plain session) → never offered.
    render(
      <ApprovalCard item={sendApproval({ standingTarget: "slack:T1/C1" })} onApprove={vi.fn()} />,
    );
    expect(screen.queryByText("Allow every time")).toBeNull();
    cleanup();

    // Run context but no eligible target (e.g. run_shell) → never offered.
    render(
      <ApprovalCard
        item={sendApproval({ name: "run_shell", args: { command: "ls" }, standingTarget: undefined })}
        onApprove={vi.fn()}
        runTask={RUN_TASK}
      />,
    );
    expect(screen.queryByText("Allow every time")).toBeNull();
  });

  it("renders the create_scheduled_task consent proposal: reads disclose, writes grant", () => {
    render(
      <ApprovalCard
        item={sendApproval({
          name: "create_scheduled_task",
          args: {
            title: "Weekly digest",
            instructions: "post it",
            cron: "0 9 * * 1",
            permissions: [
              { tool: "send_message", target: "slack:T1/C1", access: "write" },
              { tool: "github_list_commits", target: "rohit/agent-platform", access: "read" },
            ],
          },
        })}
        onApprove={vi.fn()}
      />,
    );
    const grants = screen.getByTestId("approval-grants");
    expect(grants.textContent).toContain("slack:T1/C1");
    expect(grants.textContent).toContain("always allowed once you approve");
    expect(grants.textContent).toContain("rohit/agent-platform");
    expect(grants.textContent).toContain("read-only");
    // The raw permissions JSON must not also dump into the args line.
    expect(screen.queryByText(/permissions=/)).toBeNull();
  });
});

describe("ApprovalCard — §35 shapes", () => {
  it("routine file writes render as a compact row: humanized title, inline preview, Allow → once", () => {
    const onApprove = vi.fn();
    render(
      <ApprovalCard
        item={sendApproval({
          name: "write_file",
          args: { path: "src/fetch_data.py", content: "import json\nimport urllib\nx=1\ny=2\nz=3\ndone=1" },
          category: undefined,
        })}
        onApprove={onApprove}
      />,
    );
    const row = screen.getByTestId("approval-row");
    expect(row.textContent).toContain("Write ");
    expect(row.textContent).toContain("fetch_data.py");
    expect(screen.queryByText(/Permission required/i)).toBeNull();

    // Preview expands INLINE from the tool args (the file doesn't exist yet).
    expect(screen.queryByText(/import json/)).toBeNull();
    fireEvent.click(screen.getByText(/preview/));
    expect(screen.getByText(/import json/)).toBeTruthy();
    expect(screen.getByText("show all 6 lines")).toBeTruthy();

    fireEvent.click(screen.getByText("Yes"));
    expect(onApprove).toHaveBeenCalledWith("once");
  });

  it("send_file gets the full external card: destination title, file chip, leaves-the-computer note", () => {
    render(
      <ApprovalCard
        item={sendApproval({
          name: "send_file",
          args: { target: "slack:T1/C9:1700.1", path: "out/report.pdf", comment: "here you go" },
        })}
        onApprove={vi.fn()}
      />,
    );
    expect(screen.getByText(/Send a file to/).textContent).toContain("C9");
    expect(screen.getByText(/leaves this computer → Slack/)).toBeTruthy();
    expect(screen.getByText(/report\.pdf/)).toBeTruthy();
    expect(screen.getByText(/here you go/)).toBeTruthy();
    expect(screen.getByText("Yes")).toBeTruthy();
  });

  it("long single-paragraph send_message text is clamped, expandable, and never a wall", () => {
    // Owner repro 2026-07-15: a one-paragraph Slack digest (no newlines) blew the card
    // up to full-transcript height — the preview clamped by LINES only.
    const digest = "aisuite last 24 hours of work: five PRs merged covering streaming, multimodal input, Slack improvements, human attribution, and formatting. ".repeat(8);
    render(<ApprovalCard item={sendApproval({ args: { target: "slack:T1/C1", text: digest } })} onApprove={vi.fn()} />);

    const prev = document.querySelector(".approval-prev") as HTMLElement;
    expect(prev.textContent!.length).toBeLessThan(500);
    fireEvent.click(screen.getByText("show the full message"));
    expect(document.querySelector(".approval-prev")!.textContent!.length).toBeGreaterThan(1000);
    expect(screen.getByText("show less")).toBeTruthy();
  });

  it("short send_message text keeps the inline quote (no preview box)", () => {
    render(<ApprovalCard item={sendApproval()} onApprove={vi.fn()} />);
    expect(screen.getByText(/“digest”/)).toBeTruthy();
    expect(document.querySelector(".approval-prev")).toBeNull();
  });

  it("run_shell titles with the model's description and previews the command", () => {
    render(
      <ApprovalCard
        item={sendApproval({
          name: "run_shell",
          args: { command: "python3 fetch.py > data.json", description: "Fetch semiconductor stock data" },
          category: undefined,
        })}
        onApprove={vi.fn()}
      />,
    );
    expect(screen.getByText(/Run a command — fetch semiconductor stock data/)).toBeTruthy();
    expect(screen.getByText(/python3 fetch\.py/)).toBeTruthy();
    expect(screen.getByText("runs on this computer")).toBeTruthy(); // it may still reach the internet
    expect(screen.getByText("Yes, always for this command")).toBeTruthy();
  });
});

describe("The question names the action, and hides nothing it is about", () => {
  const card = (name: string, args: object, category?: string) => {
    cleanup();
    render(<ApprovalCard item={sendApproval({ name, args, category, reason: "requires approval" })} onApprove={vi.fn()} />);
    return document.querySelector(".approval")!.textContent!;
  };

  it("shows all of the code Python would run", () => {
    const code = Array.from({ length: 30 }, (_, i) => `step_${i} = ${i}`).join("\n");
    expect(card("run_python", { code })).toContain("Run Python code");
    fireEvent.click(screen.getByText("show all 30 lines"));
    expect(document.querySelector(".approval")!.textContent).toContain("step_29 = 29");
  });

  it("shows a document's words and a table's rows, not their JSON", () => {
    const doc = card("write_document", { path: "/w/report.docx", blocks: [
      { type: "heading", level: 1, text: "Trust in teams" }, { type: "table", rows: [["Team", "Score"], ["North", 4]] }] });
    expect(doc).toContain("Write report.docx");
    expect(doc).toContain("Trust in teams\nTeam, Score\nNorth, 4");
    const deck = card("write_presentation", { path: "talk.pptx", slides: [
      { layout: "bullets", title: "Trust", subtitle: null, bullets: ["Meet once, early", "Share"], notes: "Say hello." }] });
    expect(deck).toContain("Trust\n• Meet once, early\n• Share\nNotes: Say hello.");
    expect(card("write_workbook", { path: "b.xlsx", rows: [["Item", "Cost"], ["Venue", 4200]] })).toContain("Item, Cost\nVenue, 4200");
  });

  it("says when an automation would run, and never shows a key it would keep", () => {
    expect(card("create_scheduled_task", { title: "Digest", instructions: "Find new papers.", cron: "0 9 * * 1" }))
      .toMatch(/Create the automation “Digest”.*Every Monday at 09:00.*Find new papers\./);
    const key = card("save_script_key", { name: "OPENAI_API_KEY", value: "not-a-real-key" });
    expect(key).toContain("Keep a key for your scripts: OPENAI_API_KEY");
    expect(key).not.toContain("not-a-real-key");
  });

  it("names the app Mimi wants to read, and says that what is in it joins the conversation", () => {
    const args = { id: "app-1a2b3c4d" };
    render(<ApprovalCard item={sendApproval({ name: "read_app", args, category: "apps", reason: "Reading log" })} onApprove={vi.fn()} />);
    render(<InboxItemCard onResolve={vi.fn()} item={{ id: "i", session_id: "s", kind: "approval", title: "Read what you saved in an app?", state: "pending",
      data: { tool: "read_app", category: "apps", reason: "Reading log", arguments: args } } as any} />);
    const [chat, inbox] = [...document.body.children].map((el) => el.textContent!);
    for (const said of [chat, inbox]) {
      expect(said).toMatch(/Read what you saved in an app.*goes into this conversation.*Reading log.*Yes/);
      expect(said).not.toContain("app-1a2b3c4d");
    }
  });

  it("says so when a step leaves this computer", () => {
    expect(card("qualitati_proofread", { path: "paper.docx" })).toContain("the file goes to QualiTaTi");
    expect(card("mcp__canva__create_design", { title: "Poster" }, "mcp")).toMatch(/acts on a connected service.*Title: Poster/);
    expect(card("web_fetch", { url: "https://new.example.net/page" }))
      .toMatch(/Open a web page.*sends this address to the site.*https:\/\/new\.example\.net\/page.*Yes, always/);
    cleanup();
    render(<InboxItemCard onResolve={vi.fn()} item={{ id: "i", session_id: "s", kind: "approval", title: "Send an email?", state: "pending",
      data: { tool: "email_send", category: "connector", arguments: { to: "ana@example.com", subject: "Hello", body: "Thursday works." } } } as any} />);
    expect(screen.getByText("acts on a connected service")).toBeTruthy();
    expect(screen.getByTestId("email-approval").textContent).toContain("ana@example.com");
  });
});

describe("InboxItemCard — Allow every time on parked run approvals", () => {
  const baseItem = (data?: Record<string, any>): InboxItem => ({
    id: "i1",
    session_id: "__run__r1",
    kind: "approval",
    title: "Run `send_message`?",
    body: "target: slack:T1/C1",
    state: "pending",
    resolution: null,
    inbox: "default",
    created_at: "",
    resolved_at: null,
    data,
  });

  it("shows the button only when the item carries the task binding + target", () => {
    const onResolve = vi.fn();
    render(
      <InboxItemCard
        item={baseItem({ task_id: "task-1", task_title: "Weekly digest", standing_target: "slack:T1/C1" })}
        onResolve={onResolve}
      />,
    );
    fireEvent.click(screen.getByText("Allow every time"));
    expect(onResolve).toHaveBeenCalledWith("i1", "always_task");
    cleanup();

    // A plain unattended-session approval (no task data) keeps Approve/Deny only.
    render(<InboxItemCard item={baseItem()} onResolve={vi.fn()} />);
    expect(screen.queryByText("Allow every time")).toBeNull();
    expect(screen.getByText("Approve")).toBeTruthy();
    expect(screen.getByText("Deny")).toBeTruthy(); // the parked card keeps its own wording
  });

  it("parked approvals with tool data wear the §35 dress — same dialect as the live card", () => {
    const onResolve = vi.fn();
    render(
      <InboxItemCard
        item={baseItem({
          tool: "write_file",
          arguments: { path: "src/fetch_data.py", content: "import json\nx = 1" },
        })}
        onResolve={onResolve}
      />,
    );
    // Humanized title + preview from the args; the raw "Run `write_file`?" title is gone.
    expect(screen.getByText("fetch_data.py")).toBeTruthy();
    expect(screen.queryByText("Run `send_message`?")).toBeNull();
    expect(screen.getByText(/import json/)).toBeTruthy();
    expect(screen.getByText(/stays on this computer/)).toBeTruthy();
    // §35 labels; resolution vocabulary unchanged (works on every approver path).
    fireEvent.click(screen.getByText("Yes"));
    expect(onResolve).toHaveBeenCalledWith("i1", "allow");
    // Old rows without tool data keep the legacy treatment (covered above).
  });

  it("says why a command was held, so a Bypass permissions run does not look ignored", () => {
    render(
      <InboxItemCard
        item={baseItem({
          tool: "run_shell",
          arguments: { command: "rm -rf build" },
          reason: "this command deletes files permanently (rm) — it always asks, in every mode",
        })}
        onResolve={vi.fn()}
      />,
    );
    expect(screen.getByText(/deletes files permanently/)).toBeTruthy();
  });
});

describe("ApprovalCard — save_skill (SKILLS-SPEC §5.2)", () => {
  const skillApproval = (extra: Partial<ApprovalItem> = {}): ApprovalItem =>
    sendApproval({
      name: "save_skill",
      category: "skills",
      args: {
        name: "weekly-github-report",
        description: "Create a concise Monday status report from GitHub activity.",
        instructions: "1. Fetch PRs\n2. Write the report",
        files: ["fetch_prs.py", "sub/example-report.md"],
      },
      standingTarget: undefined,
      ...extra,
    });

  it("shows name-first title, description, instructions, and every bundled file", () => {
    render(<ApprovalCard item={skillApproval()} onApprove={vi.fn()} />);
    expect(screen.getByText("weekly-github-report")).toBeTruthy(); // bold obj in the title
    expect(screen.getAllByText(/to your skills/).length).toBeGreaterThan(0); // title + footer
    // The corner answers WHERE; the footer answers what approving means (§5.2 review round).
    expect(screen.getByText("saves to Settings ▸ Skills")).toBeTruthy();
    expect(screen.getByText(/usable in every conversation from\s+then on/)).toBeTruthy();
    expect(
      screen.getByText("Create a concise Monday status report from GitHub activity."),
    ).toBeTruthy();
    expect(screen.getByText(/Fetch PRs/)).toBeTruthy();
    const chips = screen.getByTestId("skill-bundle-files");
    expect(chips.textContent).toContain("fetch_prs.py");
    expect(chips.textContent).toContain("example-report.md"); // basename, not the path
  });

  it("uses the §7 button copy and never offers a session-wide always", () => {
    const onApprove = vi.fn();
    render(<ApprovalCard item={skillApproval()} onApprove={onApprove} />);
    expect(screen.queryByText("Yes, always")).toBeNull(); // every proposal gets its own review
    expect(screen.queryByText("Deny")).toBeNull();
    fireEvent.click(screen.getByText("Add to my skills"));
    expect(onApprove).toHaveBeenCalledWith("once");
    fireEvent.click(screen.getByText("Not now"));
    expect(onApprove).toHaveBeenCalledWith("deny");
  });
});

describe("InboxItemCard — parked save_skill proposals (SKILLS-SPEC §5.2)", () => {
  const parked = (): InboxItem => ({
    id: "i9",
    session_id: "s1",
    kind: "approval",
    title: "Run `save_skill`?",
    body: "",
    state: "pending",
    resolution: null,
    inbox: "default",
    created_at: "",
    resolved_at: null,
    data: {
      tool: "save_skill",
      arguments: {
        name: "weekly-github-report",
        description: "Create a concise Monday status report from GitHub activity.",
        instructions: "1. Fetch PRs\n2. Write the report",
        files: ["fetch_prs.py"],
      },
    },
  });

  it("wears the same review surface and button copy as the live card", () => {
    const onResolve = vi.fn();
    render(<InboxItemCard item={parked()} onResolve={onResolve} />);
    expect(screen.getByText("saves to Settings ▸ Skills")).toBeTruthy();
    expect(
      screen.getByText("Create a concise Monday status report from GitHub activity."),
    ).toBeTruthy();
    expect(screen.getByText(/Fetch PRs/)).toBeTruthy();
    expect(screen.getByTestId("skill-bundle-files").textContent).toContain("fetch_prs.py");
    expect(screen.getByText(/usable in every conversation/)).toBeTruthy();
    expect(screen.queryByText("Yes")).toBeNull();
    fireEvent.click(screen.getByText("Add to my skills"));
    expect(onResolve).toHaveBeenCalledWith("i9", "allow");
    fireEvent.click(screen.getByText("Not now"));
    expect(onResolve).toHaveBeenCalledWith("i9", "deny");
  });
});

describe("ApprovalCard — revise_document preview", () => {
  it("lists every proposed tracked change with its reason", () => {
    const edits = [
      { index: 0, text: "Sales rose 12%.", reason: "quantified the claim" },
      { index: 3, text: "We therefore recommend B." },
      { index: 4, text: "c" },
      { index: 5, text: "d" },
    ];
    render(
      <ApprovalCard
        item={sendApproval({ name: "revise_document", category: "office", args: { path: "draft.docx", edits } })}
        onApprove={vi.fn()}
      />,
    );
    const box = screen.getByTestId("approval-revisions");
    expect(box.textContent).toContain("¶1");
    expect(box.textContent).toContain("Sales rose 12%.");
    expect(box.textContent).toContain("quantified the claim");
    expect(box.textContent).toContain("¶4");
    expect(box.textContent).toContain("¶6");
    expect(box.textContent).toContain("Tracked changes");
  });
});

describe("ApprovalCard — a destructive shell command", () => {
  it("offers no standing grant and shows the engine's reason", () => {
    render(
      <ApprovalCard
        item={{ kind: "approval", name: "run_shell", args: { command: "rm -rf build" }, reason: "this command deletes files permanently (rm) — it always asks, in every mode" }}
        onApprove={vi.fn()}
      />,
    );
    expect(screen.queryByText("Yes, always for this command")).toBeNull();
    expect(screen.getByText(/deletes files permanently/)).toBeTruthy();
    expect(screen.getByText("Yes")).toBeTruthy();
  });
});

describe("ApprovalCard — drawing a picture", () => {
  it("shows the description that will be sent and says where it goes", () => {
    render(
      <ApprovalCard
        item={{
          kind: "approval",
          name: "generate_image",
          args: { prompt: "A fluffy white dog beside an unlabeled can of cola", output: "figures/dog-ad.png" },
          reason: "requires approval",
        }}
        onApprove={vi.fn()}
      />,
    );
    expect(screen.getByText("dog-ad.png")).toBeTruthy();
    expect(screen.getByText(/fluffy white dog/)).toBeTruthy();
    expect(screen.getByText(/description goes to QualiTaTi/)).toBeTruthy();
    // The description is shown once, as the proposal — not again as a line of raw arguments.
    expect(screen.queryByText(/output/)).toBeNull();
  });
});

describe("InboxItemCard — a picture waiting for a yes", () => {
  it("shows the same description the live card shows", () => {
    render(
      <InboxItemCard
        item={{
          id: "i9",
          session_id: "__run__r1",
          kind: "approval",
          title: "Run `generate_image`?",
          body: "",
          state: "pending",
          resolution: null,
          inbox: "default",
          created_at: "",
          resolved_at: null,
          data: { tool: "generate_image", arguments: { prompt: "A lighthouse at dusk", output: "light.png" } },
        }}
        onResolve={vi.fn()}
      />,
    );
    expect(screen.getByText("light.png")).toBeTruthy();
    expect(screen.getByText(/lighthouse at dusk/)).toBeTruthy();
    expect(screen.getByText(/description goes to QualiTaTi/)).toBeTruthy();
  });
});

describe("ApprovalCard — starting a coding agent", () => {
  it("says the agent works on its own, on its own branch, where, and on whose account", () => {
    render(
      <ApprovalCard
        item={{
          kind: "approval", name: "start_agent", reason: "requires approval",
          args: { agent: "claude_code", name: "csv export", task: "Add a CSV export to the report script.", folder: "tools" },
        }}
        onApprove={vi.fn()}
      />,
    );
    expect(screen.getByText("Claude Code")).toBeTruthy(); // the title: "Start Claude Code on “csv export”"
    expect(screen.getByText(/on “csv export”/)).toBeTruthy();
    expect(screen.getByText(/Add a CSV export/)).toBeTruthy();
    const note = screen.getByTestId("delegate-note").textContent || "";
    expect(note).toContain("works on its own in tools");
    expect(note).toContain("gets its own branch, and nothing reaches yours until you approve a merge");
    expect(note).toContain("your own Claude account, not QualiTaTi credits");
    expect(screen.getByText(/runs on its own/)).toBeTruthy();
  });

  it("wears the same note when parked in the Inbox", () => {
    const item = {
      id: 1, session_id: "s", kind: "approval", title: "", body: "", status: "pending", created_at: 0,
      data: { tool: "start_agent", arguments: { agent: "codex", task: "fix it" } },
    } as unknown as InboxItem;
    render(<InboxItemCard item={item} onResolve={vi.fn()} />);
    expect(screen.getByTestId("delegate-note").textContent).toContain("your own OpenAI account");
  });

  it("warns before an opencode hand-off that opencode does not stop to ask, and who pays", () => {
    render(
      <ApprovalCard
        item={{ kind: "approval", name: "start_agent", reason: "requires approval", args: { agent: "opencode", name: "tests", task: "Add tests." } }}
        onApprove={vi.fn()}
      />,
    );
    expect(screen.getByText("opencode")).toBeTruthy();
    const note = screen.getByTestId("delegate-note").textContent || "";
    expect(note).toContain("gets its own branch, and nothing reaches yours until you approve a merge");
    expect(note).toContain("opencode does not stop to ask before it edits files or runs commands there");
    expect(note).toContain("model providers you set up in opencode, or its free models, not QualiTaTi credits");
  });
});

describe("ApprovalCard — the settled card is the consent record", () => {
  it("says Denied when the user said no, never Approved", () => {
    render(<ApprovalCard item={sendApproval({ resolved: "deny" })} onApprove={vi.fn()} />);
    expect(screen.getByText("Denied")).toBeTruthy();
    expect(screen.queryByText(/Approved/)).toBeNull();
  });

  it("names the scope of a yes", () => {
    render(<ApprovalCard item={sendApproval({ resolved: "always_tool" })} onApprove={vi.fn()} />);
    expect(screen.getByText("Allowed for this conversation")).toBeTruthy();
  });
});

describe("InboxItemCard — closing a question", () => {
  it("answers it as skipped so the agent is never left waiting", () => {
    const onResolve = vi.fn();
    render(
      <InboxItemCard
        item={{
          id: "q1",
          session_id: "s1",
          kind: "question",
          title: "Which format?",
          body: "",
          state: "pending",
          resolution: null,
          inbox: "default",
          created_at: "",
          resolved_at: null,
          options: ["Word", "PDF"],
        }}
        onResolve={onResolve}
      />,
    );
    fireEvent.click(screen.getByLabelText("Close"));
    expect(onResolve).toHaveBeenCalledWith("q1", QUESTION_SKIPPED);
  });
});

it("shows the sending account and complete email before approval", () => {
  const body = "Here are the changes we discussed. ".repeat(9).trim();
  render(<ApprovalCard onApprove={vi.fn()} item={sendApproval({
    name: "email_send", category: "connector",
    args: { account: "work@example.com", to: "colleague@example.com", cc: "ana@example.com",
      bcc: "archive@example.com", subject: "Revisions", body, attachments: ["report.docx"] },
  })} />);
  const preview = screen.getByTestId("email-approval");
  for (const value of ["work@example.com", "colleague@example.com", "ana@example.com", "archive@example.com",
    "Revisions", body, "report.docx"]) {
    expect(preview.textContent).toContain(value);
  }
  expect(screen.queryByText("Yes, always")).toBeNull();
});

describe.each([
  ["gmail_send_email", "Send email"],
  ["gmail_create_draft", "Save draft"],
])("Gmail approvals for %s", (tool, action) => {
  const args = {
    account: "work@example.com",
    to: Array.from({ length: 10 }, (_, n) => `reader${n}@example.com`).join(", "),
    cc: "copy@example.com, colleague@example.com",
    subject: "Project updates and next steps",
    body: "Please review these updates.\n".repeat(90) + "\nThe final line must be visible.",
  };
  function expectFullMessage() {
    const preview = screen.getByTestId("email-approval");
    for (const value of Object.values(args)) expect(preview.textContent).toContain(value);
    expect(screen.getByText("Gmail")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /always|every time/i })).toBeNull();
    expect(screen.queryByText(/truncated summary/)).toBeNull();
    expect(screen.queryByText(/Use gmail_/)).toBeNull();
  }

  it("shows all recipients and the complete message in a live automation with one-time consent", () => {
    const onApprove = vi.fn();
    render(<ApprovalCard onApprove={onApprove} runTask={RUN_TASK}
      item={sendApproval({ name: tool, args, category: "connector", standingTarget: args.to })} />);
    expectFullMessage();
    fireEvent.click(screen.getByRole("button", { name: action }));
    expect(onApprove).toHaveBeenCalledWith("once");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onApprove).toHaveBeenCalledWith("deny");
  });

  it("uses the original message in the Inbox and hides even an old standing grant offer", () => {
    const onResolve = vi.fn();
    const item: InboxItem = {
      id: "mail", session_id: "s1", kind: "approval", title: "Review",
      body: "truncated summary", state: "pending", resolution: null,
      inbox: "default", created_at: "", resolved_at: null,
      data: { tool, arguments: args, task_id: RUN_TASK.id, standing_target: args.to },
    };
    render(<InboxItemCard item={item} onResolve={onResolve} compact />);
    expectFullMessage();
    fireEvent.click(screen.getByRole("button", { name: action }));
    expect(onResolve).toHaveBeenCalledWith("mail", "allow");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onResolve).toHaveBeenCalledWith("mail", "deny");
  });

  it("uses one-time consent even without connector metadata", () => {
    render(<ApprovalCard onApprove={vi.fn()} item={sendApproval({
      name: tool, category: undefined, args: { ...args, account: "" },
    })} />);
    expect(screen.getByText("Default account")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /always|every time/i })).toBeNull();
  });
});
