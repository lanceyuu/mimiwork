import { describe, expect, it, vi } from "vitest";
import type { MailDraft, MailStatus, MailThreadRow } from "../../api";
import type { MailClient } from "./mailbox";
import { collectMail, searchAccounts, unifiedRows, type MailboxSummary } from "./unifiedMail";

const api = vi.hoisted(() => ({ getMailStatus: vi.fn(), mailFor: vi.fn() }));
vi.mock("../../api", () => api);
const status = (account: string): MailStatus => ({
  ok: true, connected: true, account_id: account, address: account, accounts: ["home", "work"],
  syncing: false, last_sync: 1, revision: 1, draft_revision: 1, last_error: "",
  can_archive: true, can_bin: true, sorting: false, sorting_asked: true,
});
const row = (key: string, extra?: Partial<MailThreadRow>): MailThreadRow => ({
  key, subject: "Workshop", sender: "Ana", date: 1, count: 1,
  unread: true, has_attachments: false, category: "", summary: "", ...extra,
});
const draft: MailDraft = {
  id: "1", thread_key: "a", to: "ana@example.com", cc: "", subject: "Lunch",
  body: "Friday works.", updated_at: 20, answers: "", answers_id: "", reply: true, interrupted: false,
};
function box(account: string, extra?: Partial<MailboxSummary>): MailboxSummary {
  return {
    account, client: {} as MailClient, status: status(account),
    inbox: [row("a")], sent: [], drafts: [], ...extra,
  };
}

describe("All accounts", () => {
  it("counts a conversation once per account and removes answered threads from attention", () => {
    const rows = unifiedRows([
      box("home", {
        inbox: [row("a"), row("b", { category: "needs_reply", unread: false, date: 3 }), row("c", { category: "fyi" })],
        sent: [row("a", { awaiting_reply: true, to: "Ana" }), row("d", { awaiting_reply: false })],
      }),
      box("work"),
    ], "To");
    expect(rows.all).toHaveLength(5);
    expect(new Set(rows.all.map((r) => r.id)).size).toBe(5);
    expect(rows.attention.map((r) => r.account)).toEqual(["home", "work"]);
    expect(rows.waiting.map((r) => r.sender)).toEqual(["To: Ana"]);
  });

  it("opens a reply with its own conversation and omits blank and interrupted drafts", () => {
    const rows = unifiedRows([
      box("home", { drafts: [draft, { ...draft, body: " " }, { ...draft, interrupted: true }] }),
      box("work", { drafts: [draft], inbox: [] }),
    ], "To");
    expect(rows.review.map((r) => r.opened)).toEqual([{ kind: "thread", key: "a" }, { kind: "draft", id: "1" }]);
  });

  it("keeps successful search results when one account fails", async () => {
    const home = box("home"), work = box("work");
    home.client.searchMail = vi.fn().mockResolvedValue({ ok: false });
    work.client.searchMail = vi.fn().mockResolvedValue({ ok: true, results: [{ uid: 3, folder: "Sent" }] });
    const results = await searchAccounts([home, work], "invoice");
    expect(results.failures).toEqual(["home"]);
    expect(results.rows[0]).toMatchObject({ account: "work", opened: { kind: "message", folder: "Sent", uid: 3 } });
  });

  it("rejects account redirects and refreshes changed drafts without reloading the inbox", async () => {
    const home = box("home"), work = box("work");
    api.getMailStatus.mockResolvedValue({ ...home.status, draft_revision: 2 });
    work.client.getMailStatus = vi.fn().mockResolvedValue(home.status);
    home.client.getMailDrafts = vi.fn().mockResolvedValue([draft]);
    home.client.getMailThreads = vi.fn();
    const result = await collectMail([home, work]);
    expect(result.boxes).toHaveLength(1);
    expect(result.boxes[0].drafts).toEqual([draft]);
    expect(home.client.getMailThreads).not.toHaveBeenCalled();
  });
});

it("opens a search result that is still in the inbox as its conversation, each with an id of its own", async () => {
  const found = { folder: "INBOX", folder_name: "Inbox", from: "Ana", to: "", cc: "", subject: "Plan", date: 1, message_id: "", unread: false, has_attachments: false };
  const client = { searchMail: async () => ({ ok: true, results: [
    { ...found, uid: 1, thread_key: "a" }, { ...found, uid: 2, thread_key: "a" }, { ...found, folder: "Archive", folder_name: "Archive", uid: 3, thread_key: "" },
  ] }) } as unknown as MailClient;
  const { rows } = await searchAccounts([box("home", { client })], "plan");
  expect(rows.map((r) => [r.folder, r.opened])).toEqual([
    ["Inbox", { kind: "thread", key: "a", row: "INBOX/1" }],
    ["Inbox", { kind: "thread", key: "a", row: "INBOX/2" }],
    ["Archive", { kind: "message", folder: "Archive", uid: 3 }],
  ]);
  expect(new Set(rows.map((r) => r.id)).size).toBe(3);
});

it("shows unanswered drafts in attention and the matching file on the correct account", () => {
  const question = { id: "q", prompt: "Which date?", choices: [] };
  const drive_file = { name: "Agenda.pdf", account: "work", modified: "today", version: "2", id: "file" };
  const rows = unifiedRows([
    box("home", { inbox: [row("a", { unread: false })], drafts: [draft] }),
    box("work", { inbox: [row("a", { unread: false })], drafts: [{ ...draft, question, drive_file }] }),
    box("archived", { inbox: [], drafts: [{ ...draft, question, body: "" }] }),
  ], "To");
  expect(rows.attention).toHaveLength(2);
  expect(rows.attention.find((row) => row.account === "work")).toMatchObject({
    draftQuestion: question.prompt, draftFile: drive_file.name, opened: { kind: "thread", key: "a" },
  });
  expect(rows.attention.find((row) => row.account === "archived")?.opened).toEqual({ kind: "draft", id: "1" });
  expect(rows.review.map((row) => row.account)).toEqual(["home"]);
  expect(rows.review[0].draftQuestion).toBeUndefined();
  expect(rows.review[0].draftFile).toBeFalsy();
  const ready = unifiedRows([box("work", { drafts: [{ ...draft, drive_file }] })], "To");
  expect(ready.review[0].draftFile).toBe("Agenda.pdf");
});

it("keeps automated mail visible under All while preserving personal unread messages", () => {
  const inbox = [row("code", { reply_suppressed: true }), row("offer", { category: "needs_reply", reply_suppressed: true }), row("human")];
  const lists = unifiedRows([box("work", { inbox })], "To");
  expect(lists.all).toHaveLength(3);
  expect(lists.attention.map((item) => item.opened)).toEqual([{ kind: "thread", key: "human" }]);
});
