import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const getAudit = vi.fn();
const qualitatiCredits = vi.fn();
const getSettings = vi.fn(async () => ({}) as any);
vi.mock("../api", () => ({
  getAudit: (...a: any[]) => getAudit(...a),
  qualitatiCredits: (...a: any[]) => qualitatiCredits(...a),
  // The EDGE panel reads the same settings payload as the hours badge; the default
  // here is "no profile yet", so these tests keep asserting the page without it.
  getSettings: () => getSettings(),
}));

import { AuditView } from "./AuditView";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const LEDGER = {
  ok: true,
  spent: 7,
  calls: 3,
  free_calls: 1,
  balance: { available: 530, team_points: 500, monthly_points: 30, lifelong_credits: 0 },
  entries: [
    {
      id: 1,
      at: "2026-08-25T09:00:00",
      credits: 6,
      free: false,
      model: "mimi-wolf",
      route: "advanced",
      tokens_in: 200000,
      tokens_out: 50000,
      team_points: 6,
      monthly_points: 0,
      lifelong_credits: 0,
    },
    {
      id: 2,
      at: "2026-08-25T08:00:00",
      credits: 0,
      free: true,
      model: "mimi-puppy",
      route: "",
      tokens_in: 900,
      tokens_out: 100,
      team_points: 0,
      monthly_points: 0,
      lifelong_credits: 0,
    },
  ],
};

describe("Activity — credits", () => {
  it("reports what was spent and what is left, by pool", async () => {
    getAudit.mockResolvedValue([]);
    qualitatiCredits.mockResolvedValue(LEDGER);
    render(<AuditView />);

    const panel = await screen.findByTestId("activity-credits");
    expect(panel.textContent).toContain("7");
    expect(panel.textContent).toContain("3 calls");
    expect(panel.textContent).toContain("1 free");
    const balance = screen.getByTestId("activity-credits-balance");
    // The whole point of the fix: a team member's pool is real balance.
    expect(balance.textContent).toContain("530");
    expect(balance.textContent).toContain("team 500");
    expect(balance.textContent).toContain("monthly 30");
  });

  it("names the pool each call was billed to, once expanded", async () => {
    getAudit.mockResolvedValue([]);
    qualitatiCredits.mockResolvedValue(LEDGER);
    render(<AuditView />);

    fireEvent.click(await screen.findByTestId("activity-credits-toggle"));
    const panel = screen.getByTestId("activity-credits");
    expect(panel.textContent).toContain("mimi-wolf");
    expect(panel.textContent).toContain("6 team");
    expect(panel.textContent).toContain("200,000 in");
    expect(panel.textContent).toContain("free"); // the puppy row cost nothing
  });

  it("says nothing is billed yet rather than showing an empty table", async () => {
    getAudit.mockResolvedValue([]);
    qualitatiCredits.mockResolvedValue({ ok: true, spent: 0, calls: 0, entries: [] });
    render(<AuditView />);
    const panel = await screen.findByTestId("activity-credits");
    expect(panel.textContent).toContain("Nothing billed yet");
  });

  it("shows no credits panel at all when the account isn't signed in", async () => {
    getAudit.mockResolvedValue([]);
    qualitatiCredits.mockResolvedValue({ ok: false, error: "not signed in" });
    render(<AuditView />);
    await waitFor(() => expect(getAudit).toHaveBeenCalled());
    expect(screen.queryByTestId("activity-credits")).toBeNull();
  });

  it("survives the credits call failing outright", async () => {
    getAudit.mockResolvedValue([]);
    qualitatiCredits.mockRejectedValue(new Error("offline"));
    render(<AuditView />);
    await waitFor(() => expect(getAudit).toHaveBeenCalled());
    expect(screen.queryByTestId("activity-credits")).toBeNull();
    expect(screen.getByText(/^Nothing yet\./)).toBeTruthy();
  });
});

const step = (id: number, stage: string, more: object = {}) => ({
  id, stage, timestamp: "2026-12-24 08:52:31", session_id: "s1", agent: "", workspace: "", connector: "", tool: "run_shell",
  status: "", approval: "", args: { command: "ls | wc -l" }, result_preview: "", reason: "", resource: "", ...more,
});

describe("Activity — the list and its wording", () => {
  it("shows one plain line for each action, however many steps the log kept, in local time", async () => {
    // Newest first, as the server sends them. The log's own times are UTC.
    getAudit.mockResolvedValue([
      step(7, "finished", { status: "ok" }), step(6, "started"),
      step(5, "approval_resolved", { status: "approved", approval: "once", reason: "approved by user" }),
      step(4, "approval_requested", { reason: "requires approval" }), step(3, "proposed"),
      step(2, "approval_requested", { tool: "write_file", args: { path: "/w/plan.md" } }),
      step(1, "proposed", { tool: "write_file", args: { path: "/w/plan.md" } }),
    ]);
    qualitatiCredits.mockResolvedValue({ ok: false });
    const onOpenSession = vi.fn();
    const chat = { session_id: "s1", title: "Count the files" } as any;
    render(<AuditView sessions={[chat]} onOpenSession={onOpenSession} />);
    const rows = await screen.findAllByTestId("activity-row");
    expect(rows.map((row) => row.querySelector("summary")!.textContent)).toEqual([
      expect.stringMatching(/^Ran ls \| wc -lYou allowed it/), expect.stringMatching(/^Wanted to write plan\.mdNot answered/),
    ]);
    expect(rows[0].querySelector("time")!.textContent)
      .toBe(new Date(Date.UTC(2026, 11, 24, 8, 52, 31)).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }));
    fireEvent.click(screen.getAllByText("Count the files")[0]);
    expect(onOpenSession).toHaveBeenCalledWith(chat);
  });

  it("tells a search that found nothing apart from a list with nothing in it", async () => {
    getAudit.mockResolvedValue([step(1, "finished", { status: "ok" })]);
    qualitatiCredits.mockResolvedValue({ ok: false });
    render(<AuditView />);
    const search = await screen.findByTestId("activity-search");
    fireEvent.change(search, { target: { value: "typo" } });
    expect(screen.getByTestId("activity-empty").textContent).toContain("Nothing here matches your search.");
    fireEvent.click(screen.getByText("Clear search"));
    expect(screen.getAllByTestId("activity-row")).toHaveLength(1);
  });

  it("says the list could not be loaded when the server does not answer, and tries again", async () => {
    getAudit.mockRejectedValueOnce(new Error("offline")).mockResolvedValue([]);
    qualitatiCredits.mockResolvedValue({ ok: false });
    render(<AuditView />);
    expect(await screen.findByText(/Activity could not be loaded/)).toBeTruthy();
    fireEvent.click(screen.getByText("Try again"));
    expect(await screen.findByText(/^Nothing yet\./)).toBeTruthy();
  });

  it("promises cost only when there is a credit ledger to show it", async () => {
    getAudit.mockResolvedValue([]);
    qualitatiCredits.mockResolvedValue({ ok: false, error: "not signed in" });
    render(<AuditView />);
    await waitFor(() => expect(getAudit).toHaveBeenCalled());
    expect(screen.queryByText(/what it cost/)).toBeNull();
    cleanup();
    qualitatiCredits.mockResolvedValue(LEDGER);
    render(<AuditView />);
    expect(await screen.findByText(/what it cost/)).toBeTruthy();
  });

  it("explains what an estimated credit row means", async () => {
    getAudit.mockResolvedValue([]);
    qualitatiCredits.mockResolvedValue({
      ...LEDGER,
      entries: [{ ...LEDGER.entries[0], estimated: true }],
    });
    render(<AuditView />);
    fireEvent.click(await screen.findByTestId("activity-credits-toggle"));
    const note = screen.getByText(/estimated/);
    expect(note.getAttribute("title")).toContain("did not report token counts");
  });
});
