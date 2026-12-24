/** The Mail section: what it shows when nothing is connected, the list, and its actions. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const STATUS = {
  ok: true, connected: true, address: "me@example.com", syncing: false, revision: 1,
  last_sync: 0, last_error: "", can_archive: true, can_bin: true, sorting: false, sorting_asked: true,
};
const ROW = {
  key: "k1", subject: "Plan for Friday", sender: "Ana <ana@example.com>", date: 0, unread: false, count: 1,
  has_attachments: false, category: "", summary: "",
};
const ENVELOPE = {
  folder: "INBOX", uid: 1, message_id: "<1@x>", from: "Ana <ana@example.com>", to: "me@example.com",
  cc: "", subject: "Plan for Friday", date: 0, unread: false, has_attachments: false,
};

const api = vi.hoisted(() => ({
  getMailStatus: vi.fn(),
  getMailThreads: vi.fn(),
  syncMail: vi.fn(),
  archiveMailThread: vi.fn(),
  binMailThread: vi.fn(),
  markMailThread: vi.fn(),
  searchMail: vi.fn(),
  getMailThread: vi.fn(),
  getMailMessage: vi.fn(),
  markMailMessageRead: vi.fn(),
  saveMailAttachment: vi.fn(),
  getMailComments: vi.fn(),
  putMailComments: vi.fn(),
  getMailDrafts: vi.fn(),
  createMailDraft: vi.fn(),
  getMailDraft: vi.fn(),
  updateMailDraft: vi.fn(),
  deleteMailDraft: vi.fn(),
  writeMailReply: vi.fn(),
  sendMailDraft: vi.fn(),
  reportProblem: vi.fn(),
  getMailSettings: vi.fn(),
  putMailSettings: vi.fn(),
  getMailBin: vi.fn(),
  restoreMailMessage: vi.fn(),
  undoMailMove: vi.fn(),
  getMailPeople: vi.fn(),
  attachMailFile: vi.fn(),
  detachMailFile: vi.fn(),
  revealMailAttachment: vi.fn(),
  getConnectors: vi.fn(),
  connectConnector: vi.fn(),
}));
const DRAFT = {
  id: "d1", thread_key: "", to: "ben@example.com", cc: "", subject: "Lunch on Thursday", body: "Noon?",
  answers: "", answers_id: "", reply: false, interrupted: false, updated_at: 0,
};
vi.mock("../../api", () => api);

import { MailView } from "./MailView";

beforeEach(() => {
  api.getMailStatus.mockResolvedValue(STATUS);
  api.getMailThreads.mockResolvedValue([ROW]);
  api.syncMail.mockResolvedValue({ ok: true });
  api.archiveMailThread.mockResolvedValue({ ok: true });
  api.binMailThread.mockResolvedValue({ ok: true });
  api.markMailThread.mockResolvedValue({ ok: true });
  api.markMailMessageRead.mockResolvedValue({ ok: true });
  api.getMailThread.mockResolvedValue({
    ok: true, key: "k1", subject: "Plan for Friday", in_inbox: true, messages: [ENVELOPE],
    answer: { folder: "INBOX", uid: 1, message_id: "<1@x>" }, draft: "",
  });
  api.getMailMessage.mockResolvedValue({ ...ENVELOPE, ok: true, thread_key: "k1", draft: "", html: "<p>Shall we?</p>", text: "Shall we?", attachments: [] });
  api.getMailComments.mockResolvedValue({ ok: true, comments: [], note: "" });
  api.putMailComments.mockResolvedValue({ ok: true });
  api.getMailDrafts.mockResolvedValue([]);
  api.createMailDraft.mockResolvedValue({ ok: true, draft: { ...DRAFT, id: "d2", to: "", subject: "", body: "" } });
  api.getMailDraft.mockImplementation(async (id: string) => ({ ok: true, draft: { ...DRAFT, id } }));
  api.updateMailDraft.mockResolvedValue({ ok: true });
  api.deleteMailDraft.mockResolvedValue({ ok: true });
  api.sendMailDraft.mockResolvedValue({ ok: true, note: "" });
  api.getMailSettings.mockResolvedValue({ ok: true, sorting: false, excluded: [], sort_error: "" });
  api.putMailSettings.mockResolvedValue({ ok: true, sorting: true, excluded: [], sort_error: "" });
  api.getMailBin.mockResolvedValue([]);
  api.restoreMailMessage.mockResolvedValue({ ok: true });
  api.searchMail.mockResolvedValue({ ok: true, results: [{ ...ENVELOPE, folder: "Archive", uid: 9, subject: "Invoice January" }] });
  api.getMailPeople.mockResolvedValue([]);
  api.undoMailMove.mockResolvedValue({ ok: true });
  api.revealMailAttachment.mockResolvedValue({ ok: true });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("MailView", () => {
  it("connects a mailbox where you are, and syncs nothing before there is one", async () => {
    api.getMailStatus.mockResolvedValue({ ...STATUS, connected: false, address: "" });
    api.getConnectors.mockResolvedValue([{
      name: "email", title: "Email (IMAP)", instructions: [],
      fields: [{ key: "address", label: "Email address", required: true, secret: false }],
    }]);
    api.connectConnector.mockResolvedValue({ ok: true });
    const onOpenConnectors = vi.fn();
    render(<MailView onOpenConnectors={onOpenConnectors} />);
    expect((await screen.findByTestId("mail-not-connected")).textContent).toContain("app password");
    fireEvent.click(screen.getByTestId("mail-connect"));
    fireEvent.change(await screen.findByLabelText("Email address"), { target: { value: "me@example.com" } });
    expect(api.syncMail).not.toHaveBeenCalled();
    expect(api.getMailThreads).not.toHaveBeenCalled();
    api.getMailStatus.mockResolvedValue(STATUS);
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await screen.findByTestId("mail-row");
    expect(api.connectConnector).toHaveBeenCalledWith("email", { address: "me@example.com" });
    expect(api.syncMail).toHaveBeenCalled();
    expect(onOpenConnectors).not.toHaveBeenCalled();
  });

  it("goes to Connectors when the form cannot be loaded", async () => {
    api.getMailStatus.mockResolvedValue({ ...STATUS, connected: false, address: "" });
    api.getConnectors.mockRejectedValue(new Error("offline"));
    const onOpenConnectors = vi.fn();
    render(<MailView onOpenConnectors={onOpenConnectors} />);
    fireEvent.click(await screen.findByTestId("mail-connect"));
    await waitFor(() => expect(onOpenConnectors).toHaveBeenCalled());
  });

  it("lists the inbox and starts one sync when it opens", async () => {
    render(<MailView onOpenConnectors={() => {}} />);
    expect((await screen.findByTestId("mail-row")).textContent).toContain("Plan for Friday");
    expect(screen.getByTestId("mail-sync-line").textContent).toContain("me@example.com");
    await waitFor(() => expect(api.syncMail).toHaveBeenCalledTimes(1));
  });

  it("shows why the last sync failed while still listing what it has", async () => {
    api.getMailStatus.mockResolvedValue({ ...STATUS, last_error: "could not reach the mail server: offline" });
    render(<MailView onOpenConnectors={() => {}} />);
    expect((await screen.findByTestId("mail-error")).textContent).toContain("could not reach the mail server");
    expect(screen.getByTestId("mail-row")).toBeTruthy();
  });

  it("archiving takes the conversation out of the list at once", async () => {
    render(<MailView onOpenConnectors={() => {}} />);
    fireEvent.click(await screen.findByTestId("mail-row"));
    api.getMailThreads.mockResolvedValue([]);
    fireEvent.click(await screen.findByTestId("mail-archive"));
    await waitFor(() => expect(screen.queryByTestId("mail-row")).toBeNull());
    expect(api.archiveMailThread).toHaveBeenCalledWith("k1");
    expect(screen.queryByTestId("mail-reader")).toBeNull();
  });

  it("archiving opens the next conversation and can be undone, with the mouse or the keys", async () => {
    const rows = ["k1", "k2", "k3"].map((key) => ({ ...ROW, key, subject: `Subject ${key}` }));
    api.getMailThreads.mockResolvedValue(rows);
    api.getMailThread.mockImplementation(async (key: string) => ({
      ok: true, key, subject: `Subject ${key}`, in_inbox: true, messages: [ENVELOPE],
      answer: { folder: "INBOX", uid: 1, message_id: "<1@x>" }, draft: "",
    }));
    api.archiveMailThread.mockResolvedValue({ ok: true, undo: true });
    render(<MailView onOpenConnectors={() => {}} />);
    const opens = async (subject: string) =>
      waitFor(() => expect(screen.getByTestId("mail-subject").textContent).toBe(subject));
    fireEvent.click((await screen.findAllByTestId("mail-row"))[1]);
    await opens("Subject k2");
    api.getMailThreads.mockResolvedValue([rows[0], rows[2]]);
    fireEvent.click(screen.getByTestId("mail-archive"));
    await opens("Subject k3");
    const button = await screen.findByTestId("mail-undo");
    api.getMailThreads.mockResolvedValue(rows);
    fireEvent.click(button);
    await waitFor(() => expect(api.undoMailMove).toHaveBeenCalledWith("k2"));
    await opens("Subject k2");
    expect(screen.getByTestId("mail-notice").textContent).toBe("Moved back to the inbox.");

    // The same without the mouse: next, archive, undo. The last row has only one before it.
    await waitFor(() => expect(screen.getAllByTestId("mail-row")).toHaveLength(3));
    fireEvent.keyDown(document.body, { key: "j" });
    await opens("Subject k3");
    api.getMailThreads.mockResolvedValue(rows.slice(0, 2));
    fireEvent.keyDown(document.body, { key: "e" });
    await opens("Subject k2");
    await screen.findByTestId("mail-undo");
    fireEvent.keyDown(document.body, { key: "z" });
    await waitFor(() => expect(api.undoMailMove).toHaveBeenLastCalledWith("k3"));
  });

  it("offers no Undo when the conversation could not be found again", async () => {
    api.binMailThread.mockResolvedValue({ ok: true, undo: false });
    render(<MailView onOpenConnectors={() => {}} />);
    fireEvent.click(await screen.findByTestId("mail-row"));
    fireEvent.click(await screen.findByTestId("mail-bin"));
    await waitFor(() => expect(api.binMailThread).toHaveBeenCalled());
    expect(screen.getByTestId("mail-notice").textContent).toBe("Moved to the bin.");
    expect(screen.queryByTestId("mail-undo")).toBeNull();
  });

  it("forwards a message as a draft of its own", async () => {
    render(<MailView onOpenConnectors={() => {}} />);
    fireEvent.click(await screen.findByTestId("mail-row"));
    api.createMailDraft.mockResolvedValue({ ok: true, draft: { ...DRAFT, id: "d9", forward: true } });
    fireEvent.click(await screen.findByTestId("mail-forward"));
    await waitFor(() => expect(api.getMailDraft).toHaveBeenCalledWith("d9"));
    expect(api.createMailDraft).toHaveBeenCalledWith({ folder: "INBOX", uid: 1, forward: true });
    expect(await screen.findByTestId("mail-draft-pane")).toBeTruthy();
  });

  it("shows a saved attachment in its folder when asked", async () => {
    api.getMailMessage.mockResolvedValue({
      ...ENVELOPE, ok: true, thread_key: "k1", draft: "", html: "<p>x</p>", text: "x",
      attachments: [{ filename: "plan.pdf", content_type: "application/pdf", size: 10 }],
    });
    api.saveMailAttachment.mockResolvedValue({ ok: true, path: "/Users/me/Downloads/plan.pdf" });
    render(<MailView onOpenConnectors={() => {}} />);
    fireEvent.click(await screen.findByTestId("mail-row"));
    fireEvent.click(await screen.findByTestId("mail-attachment-save"));
    fireEvent.click(await screen.findByTestId("mail-attachment-reveal"));
    expect(api.revealMailAttachment).toHaveBeenCalledWith("/Users/me/Downloads/plan.pdf");
  });

  it("a refused archive brings the conversation back with the reason on its row", async () => {
    api.archiveMailThread.mockResolvedValue({ ok: false, error: "this mailbox cannot move mail" });
    render(<MailView onOpenConnectors={() => {}} />);
    fireEvent.click(await screen.findByTestId("mail-row"));
    fireEvent.click(await screen.findByTestId("mail-archive"));
    expect((await screen.findByRole("alert")).textContent).toBe("this mailbox cannot move mail");
    expect(screen.getByTestId("mail-row").textContent).toContain("Plan for Friday");
  });

  it("moving to the bin and marking unread each call their own action", async () => {
    render(<MailView onOpenConnectors={() => {}} />);
    fireEvent.click(await screen.findByTestId("mail-row"));
    fireEvent.click(await screen.findByTestId("mail-unread"));
    await waitFor(() => expect(api.markMailThread).toHaveBeenCalledWith("k1", false));
    expect(screen.getByTestId("mail-row")).toBeTruthy(); // still listed: it was only marked

    fireEvent.click(screen.getByTestId("mail-row"));
    api.getMailThreads.mockResolvedValue([]);
    fireEvent.click(await screen.findByTestId("mail-bin"));
    await waitFor(() => expect(screen.queryByTestId("mail-row")).toBeNull());
    expect(api.binMailThread).toHaveBeenCalledWith("k1");
  });

  it("offers Archive and Bin only when the mailbox can move mail", async () => {
    api.getMailStatus.mockResolvedValue({ ...STATUS, can_archive: false, can_bin: false });
    render(<MailView onOpenConnectors={() => {}} />);
    fireEvent.click(await screen.findByTestId("mail-row"));
    expect(await screen.findByTestId("mail-unread")).toBeTruthy();
    expect(screen.queryByTestId("mail-archive")).toBeNull();
    expect(screen.queryByTestId("mail-bin")).toBeNull();
  });

  it("search lists what the server found, opens a result alone, and goes back to the inbox", async () => {
    render(<MailView onOpenConnectors={() => {}} />);
    await screen.findByTestId("mail-row");
    fireEvent.change(screen.getByTestId("mail-search"), { target: { value: "invoice" } });
    fireEvent.submit(screen.getByRole("search"));
    await waitFor(() => expect(screen.getByTestId("mail-row").textContent).toContain("Invoice January"));
    expect(api.searchMail).toHaveBeenCalledWith("invoice");
    expect(screen.getByTestId("mail-row").textContent).toContain("Archive");

    fireEvent.click(screen.getByTestId("mail-row"));
    await waitFor(() => expect(api.getMailMessage).toHaveBeenCalledWith("Archive", 9));
    await waitFor(() => expect(api.markMailMessageRead).toHaveBeenCalledWith("Archive", 9));
    expect(screen.queryByTestId("mail-archive")).toBeNull();

    fireEvent.click(screen.getByTestId("mail-search-clear"));
    await waitFor(() => expect(screen.getByTestId("mail-row").textContent).toContain("Plan for Friday"));
  });

  it("opens a search result that is still in the inbox as its conversation", async () => {
    api.searchMail.mockResolvedValue({ ok: true, results: [{ ...ENVELOPE, folder_name: "Inbox", thread_key: "k1" }] });
    render(<MailView onOpenConnectors={() => {}} />);
    await screen.findByTestId("mail-row");
    fireEvent.change(screen.getByTestId("mail-search"), { target: { value: "plan" } });
    fireEvent.submit(screen.getByRole("search"));
    await waitFor(() => expect(screen.getByTestId("mail-row").textContent).toContain("Inbox"));
    fireEvent.click(screen.getByTestId("mail-row"));
    await waitFor(() => expect(api.getMailThread).toHaveBeenCalledWith("k1"));
    expect(screen.getByTestId("mail-row").getAttribute("aria-current")).toBe("true");
    fireEvent.click(await screen.findByTestId("mail-archive"));
    // It is not in the inbox any more, so what was found there is gone from the results.
    await waitFor(() => expect(screen.getByTestId("mail-list-empty").textContent).toBe("Nothing found."));
  });

  it("a search that fails shows the reason in place of results", async () => {
    api.searchMail.mockResolvedValue({ ok: false, error: "the mail server could not search this folder" });
    render(<MailView onOpenConnectors={() => {}} />);
    await screen.findByTestId("mail-row");
    fireEvent.change(screen.getByTestId("mail-search"), { target: { value: "invoice" } });
    fireEvent.submit(screen.getByRole("search"));
    expect((await screen.findByTestId("mail-search-error")).textContent).toContain("could not search");
    expect(screen.queryByTestId("mail-list-empty")).toBeNull();
    expect(screen.queryByTestId("mail-row")).toBeNull();
  });

  it("an answer to a search that was left does not replace the inbox", async () => {
    let answer: (reply: unknown) => void = () => {};
    api.searchMail.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    render(<MailView onOpenConnectors={() => {}} />);
    await screen.findByTestId("mail-row");
    fireEvent.change(screen.getByTestId("mail-search"), { target: { value: "invoice" } });
    fireEvent.submit(screen.getByRole("search"));
    fireEvent.change(screen.getByTestId("mail-search"), { target: { value: "" } });
    fireEvent.submit(screen.getByRole("search"));
    answer({ ok: true, results: [{ ...ENVELOPE, folder: "Archive", uid: 9, subject: "Invoice January" }] });
    await waitFor(() => expect(screen.getByTestId("mail-row").textContent).toContain("Plan for Friday"));
    expect(screen.queryByText("Search results")).toBeNull();
  });

  it("lists unsent drafts under their own tab, with how many there are", async () => {
    api.getMailDrafts.mockResolvedValue([DRAFT]);
    render(<MailView onOpenConnectors={() => {}} />);
    await screen.findByTestId("mail-row");
    await waitFor(() => expect(screen.getByTestId("mail-tab-drafts").textContent).toBe("Drafts1"));
    fireEvent.click(screen.getByTestId("mail-tab-drafts"));
    expect(screen.getByTestId("mail-row").textContent).toContain("ben@example.com");
    expect(screen.getByTestId("mail-row").textContent).toContain("Lunch on Thursday");
    fireEvent.click(screen.getByTestId("mail-tab-all"));
    expect(screen.getByTestId("mail-row").textContent).toContain("Plan for Friday");
  });

  it("does not list a new message that was left untouched", async () => {
    api.getMailDrafts.mockResolvedValue([{ ...DRAFT, to: "", subject: "", body: "" }]);
    render(<MailView onOpenConnectors={() => {}} />);
    await screen.findByTestId("mail-row");
    await waitFor(() => expect(api.getMailDrafts).toHaveBeenCalled());
    expect(screen.getByTestId("mail-tab-drafts").textContent).toBe("Drafts");
    fireEvent.click(screen.getByTestId("mail-tab-drafts"));
    expect(screen.getByTestId("mail-list-empty").textContent).toBe("No drafts.");
  });

  it("New message opens an empty draft in the editor, under Drafts", async () => {
    render(<MailView onOpenConnectors={() => {}} />);
    await screen.findByTestId("mail-row");
    fireEvent.click(screen.getByTestId("mail-new"));
    expect(await screen.findByTestId("mail-composer")).toBeTruthy();
    expect(api.createMailDraft).toHaveBeenCalledWith();
    expect(api.getMailDraft).toHaveBeenCalledWith("d2");
    expect(screen.getByTestId("mail-tab-drafts").getAttribute("aria-pressed")).toBe("true");
  });

  it("sending replaces the draft with the exact read-only message before Sent syncs", async () => {
    api.getMailDrafts.mockResolvedValue([DRAFT]);
    render(<MailView onOpenConnectors={() => {}} />);
    await screen.findByTestId("mail-row");
    fireEvent.click(screen.getByTestId("mail-tab-drafts"));
    fireEvent.click(await screen.findByTestId("mail-row"));
    api.getMailDrafts.mockResolvedValue([]);
    fireEvent.click(await screen.findByTestId("mail-send"));
    fireEvent.click(screen.getByTestId("confirm-accept"));
    expect((await screen.findByTestId("mail-notice")).textContent).toBe("Sent.");
    expect(api.sendMailDraft).toHaveBeenCalledWith("d1", expect.objectContaining({ body: "Noon?" }));
    expect(screen.queryByTestId("mail-composer")).toBeNull();
    const copy = screen.getByTestId("mail-sent-copy");
    for (const value of ["me@example.com", DRAFT.to, DRAFT.subject, DRAFT.body]) expect(copy.textContent).toContain(value);
    expect(screen.queryByTestId("mail-send")).toBeNull();
    await waitFor(() => expect(screen.getByTestId("mail-list-empty").textContent).toBe("No drafts."));
    fireEvent.click(screen.getByTestId("mail-tab-all"));
    expect(screen.queryByTestId("mail-sent-copy")).toBeNull();
  });

  it("a send the server refuses keeps the draft open with the reason", async () => {
    api.getMailDrafts.mockResolvedValue([DRAFT]);
    api.sendMailDraft.mockResolvedValue({ ok: false, error: "The mail server did not accept the message: mailbox unavailable" });
    render(<MailView onOpenConnectors={() => {}} />);
    await screen.findByTestId("mail-row");
    fireEvent.click(screen.getByTestId("mail-tab-drafts"));
    fireEvent.click(await screen.findByTestId("mail-row"));
    fireEvent.click(await screen.findByTestId("mail-send"));
    fireEvent.click(screen.getByTestId("confirm-accept"));
    expect((await screen.findByTestId("mail-draft-error")).textContent).toContain("mailbox unavailable");
    expect(screen.getByTestId("mail-draft-body")).toHaveProperty("value", "Noon?");
    expect(screen.queryByTestId("report-problem")).toBeNull();
  });

  it("a send that ends after the user has moved on leaves what they are reading open", async () => {
    api.getMailDrafts.mockResolvedValue([DRAFT]);
    let answer: (reply: unknown) => void = () => {};
    api.sendMailDraft.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    render(<MailView onOpenConnectors={() => {}} />);
    await screen.findByTestId("mail-row");
    fireEvent.click(screen.getByTestId("mail-tab-drafts"));
    fireEvent.click(await screen.findByTestId("mail-row"));
    fireEvent.click(await screen.findByTestId("mail-send"));
    fireEvent.click(screen.getByTestId("confirm-accept"));
    await waitFor(() => expect(api.sendMailDraft).toHaveBeenCalled());
    // The user does not wait: they go and read a conversation.
    fireEvent.click(screen.getByTestId("mail-tab-all"));
    fireEvent.click(await screen.findByTestId("mail-row"));
    await screen.findByTestId("mail-subject");
    answer({ ok: false, error: "The mail server did not accept the message: 550 mailbox unavailable" });
    // The editor that would have shown the reason is gone, so the section says it.
    const notice = await screen.findByTestId("mail-notice");
    expect(notice.textContent).toBe(
      "Your message was not sent. The mail server did not accept the message: 550 mailbox unavailable It is under Drafts.",
    );
    expect(notice.getAttribute("role")).toBe("alert");
    expect(screen.getByTestId("mail-subject")).toBeTruthy();
  });

  it("a reply draft opens with its conversation while that is in the inbox, and alone once it is not", async () => {
    const reply = { ...DRAFT, id: "d3", thread_key: "k1", reply: true, answers: "Ana <ana@example.com>", subject: "Re: Plan for Friday" };
    api.getMailDrafts.mockResolvedValue([reply]);
    api.getMailThread.mockResolvedValue({
      ok: true, key: "k1", subject: "Plan for Friday", in_inbox: true, messages: [ENVELOPE],
      answer: { folder: "INBOX", uid: 1, message_id: "<1@x>" }, draft: "d3",
    });
    render(<MailView onOpenConnectors={() => {}} />);
    await screen.findByTestId("mail-row");
    fireEvent.click(screen.getByTestId("mail-tab-drafts"));
    fireEvent.click(await screen.findByTestId("mail-row"));
    expect(await screen.findByTestId("mail-subject")).toBeTruthy();
    expect(await screen.findByTestId("mail-composer")).toBeTruthy();
    expect(screen.getByTestId("mail-comments")).toBeTruthy();
    cleanup();

    api.getMailThreads.mockResolvedValue([]); // archived since
    render(<MailView onOpenConnectors={() => {}} />);
    fireEvent.click(await screen.findByTestId("mail-tab-drafts"));
    fireEvent.click(await screen.findByTestId("mail-row"));
    expect(await screen.findByTestId("mail-draft-pane")).toBeTruthy();
    expect(await screen.findByTestId("mail-composer")).toBeTruthy();
    expect(screen.queryByTestId("mail-comments")).toBeNull();
  });

  it("asks once whether Mimi may sort the mail, and turns it on only on a yes", async () => {
    api.getMailStatus.mockResolvedValue({ ...STATUS, sorting_asked: false });
    render(<MailView onOpenConnectors={() => {}} />);
    const offer = await screen.findByTestId("mail-sorting-offer");
    expect(offer.textContent).toContain("spends credits");
    expect(screen.queryByTestId("mail-tab-needs_reply")).toBeNull();
    api.getMailStatus.mockResolvedValue({ ...STATUS, sorting: true, sorting_asked: true });
    fireEvent.click(screen.getByTestId("mail-sorting-yes"));
    await waitFor(() => expect(api.putMailSettings).toHaveBeenCalledWith({ sorting: true }));
    await waitFor(() => expect(screen.queryByTestId("mail-sorting-offer")).toBeNull());
    expect(await screen.findByTestId("mail-tab-needs_reply")).toBeTruthy();
  });

  it("does not ask again once answered, and a no is sent as a no", async () => {
    api.getMailStatus.mockResolvedValue({ ...STATUS, sorting_asked: false });
    api.putMailSettings.mockResolvedValue({ ok: true, sorting: false, excluded: [], sort_error: "" });
    render(<MailView onOpenConnectors={() => {}} />);
    const no = await screen.findByTestId("mail-sorting-no");
    api.getMailStatus.mockResolvedValue(STATUS);
    fireEvent.click(no);
    await waitFor(() => expect(api.putMailSettings).toHaveBeenCalledWith({ sorting: false }));
    await waitFor(() => expect(screen.queryByTestId("mail-sorting-offer")).toBeNull());
    expect(api.syncMail).toHaveBeenCalledTimes(1); // the one from opening Mail, not one for sorting
  });

  it("with sorting on, shows each conversation's line and lists it under its own tab", async () => {
    api.getMailStatus.mockResolvedValue({ ...STATUS, sorting: true });
    api.getMailThreads.mockResolvedValue([
      { ...ROW, category: "needs_reply", summary: "Ana asks to meet on Friday." },
      { ...ROW, key: "k2", subject: "Weekly digest", category: "newsletters" },
      { ...ROW, key: "k3", subject: "Not sorted yet" },
    ]);
    render(<MailView onOpenConnectors={() => {}} />);
    await waitFor(() => expect(screen.getAllByTestId("mail-row")).toHaveLength(3));
    expect(screen.getByTestId("mail-row-summary").textContent).toBe("Ana asks to meet on Friday.");
    fireEvent.click(screen.getByTestId("mail-tab-needs_reply"));
    expect(screen.getAllByTestId("mail-row").map((row) => row.textContent)).toEqual([expect.stringContaining("Plan for Friday")]);
    fireEvent.click(screen.getByTestId("mail-tab-newsletters"));
    expect(screen.getByTestId("mail-row").textContent).toContain("Weekly digest");
    fireEvent.click(screen.getByTestId("mail-tab-fyi"));
    expect(screen.getByTestId("mail-list-empty")).toBeTruthy();
    // What has not been sorted is under All and nowhere else.
    fireEvent.click(screen.getByTestId("mail-tab-all"));
    expect(screen.getAllByTestId("mail-row")).toHaveLength(3);
  });

  it("lists what was sent under its own tab, named for who it went to, and opens it in the reader", async () => {
    const SENT = { ...ROW, key: "s1", subject: "Lunch on Thursday", sender: "Me <me@example.com>", to: "Ben Carter" };
    api.getMailStatus.mockResolvedValue({ ...STATUS, has_sent: true });
    api.getMailThreads.mockImplementation(async (tab?: string) => (tab === "sent" ? [SENT] : [ROW]));
    api.getMailThread.mockResolvedValue({
      ok: true, key: "s1", subject: "Lunch on Thursday", in_inbox: false, draft: "",
      messages: [{ ...ENVELOPE, folder: "Sent", uid: 7, from: "Me <me@example.com>", to: "ben@example.com", subject: "Lunch on Thursday" }],
      answer: { folder: "Sent", uid: 7, message_id: "<7@x>" },
    });
    render(<MailView onOpenConnectors={() => {}} />);
    await screen.findByTestId("mail-row");
    // Nothing sent is asked for until its tab is opened.
    expect(api.getMailThreads).not.toHaveBeenCalledWith("sent");

    fireEvent.click(screen.getByTestId("mail-tab-sent"));
    await waitFor(() => expect(screen.getByTestId("mail-row").textContent).toContain("To: Ben Carter"));
    expect(screen.getByTestId("mail-row").textContent).toContain("Lunch on Thursday");
    expect(screen.getByTestId("mail-row").textContent).not.toContain("Plan for Friday");

    fireEvent.click(screen.getByTestId("mail-row"));
    expect((await screen.findByTestId("mail-subject")).textContent).toBe("Lunch on Thursday");
    expect(api.getMailThread).toHaveBeenCalledWith("s1");
    // It is not in the inbox, so there is nothing to archive or bin.
    expect(screen.queryByTestId("mail-archive")).toBeNull();
    // The inbox is still there to go back to.
    fireEvent.click(screen.getByTestId("mail-tab-all"));
    expect(screen.getByTestId("mail-row").textContent).toContain("Plan for Friday");
  });

  it("lists what was deleted under Bin, opens a message there and puts it back in the inbox", async () => {
    const GONE = { ...ENVELOPE, folder: "Trash", uid: 4, subject: "Old offer", unread: true };
    api.getMailStatus.mockResolvedValue({ ...STATUS, has_bin: true, last_sync: 5 });
    api.getMailBin.mockResolvedValue([GONE]);
    api.getMailMessage.mockResolvedValue({ ...GONE, ok: true, thread_key: "k9", draft: "", html: "<p>Half price.</p>", text: "Half price.", attachments: [] });
    render(<MailView onOpenConnectors={() => {}} />);
    await screen.findByTestId("mail-row");
    // The bin is not asked for until its tab is opened.
    expect(api.getMailBin).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("mail-tab-bin"));
    await waitFor(() => expect(screen.getByTestId("mail-row").textContent).toContain("Old offer"));
    api.getMailBin.mockResolvedValue([]);
    fireEvent.click(screen.getByTestId("mail-row"));
    await waitFor(() => expect(api.getMailMessage).toHaveBeenCalledWith("Trash", 4));
    // Nothing to archive or bin a second time; the one thing offered is the way back.
    expect(screen.queryByTestId("mail-bin")).toBeNull();
    fireEvent.click(screen.getByTestId("mail-restore"));
    await waitFor(() => expect(api.restoreMailMessage).toHaveBeenCalledWith("Trash", 4));
    expect((await screen.findByTestId("mail-notice")).textContent).toBe("Moved back to the inbox.");
    expect(screen.queryByTestId("mail-row")).toBeNull();
    expect(screen.getByTestId("mail-list-empty").textContent).toBe("The bin is empty.");
  });

  it("says why a message could not be put back, and it stays in the bin", async () => {
    const GONE = { ...ENVELOPE, folder: "Trash", uid: 4, subject: "Old offer" };
    api.getMailStatus.mockResolvedValue({ ...STATUS, has_bin: true });
    api.getMailBin.mockResolvedValue([GONE]);
    api.restoreMailMessage.mockResolvedValue({ ok: false, error: "This mailbox cannot move mail" });
    render(<MailView onOpenConnectors={() => {}} />);
    fireEvent.click(await screen.findByTestId("mail-tab-bin"));
    fireEvent.click(await screen.findByTestId("mail-row"));
    fireEvent.click(await screen.findByTestId("mail-restore"));
    expect((await screen.findByTestId("mail-notice")).textContent).toBe("This mailbox cannot move mail");
    expect((await screen.findByTestId("mail-row")).textContent).toContain("Old offer");
  });

  it("says that the mailbox has no bin folder instead of showing an empty list, and a search result has no way back", async () => {
    api.getMailStatus.mockResolvedValue({ ...STATUS, has_bin: false, last_sync: 5 });
    render(<MailView onOpenConnectors={() => {}} />);
    fireEvent.click(await screen.findByTestId("mail-tab-bin"));
    await waitFor(() => expect(screen.getByTestId("mail-list-empty").textContent).toContain("could not find a bin folder"));

    fireEvent.change(screen.getByTestId("mail-search"), { target: { value: "invoice" } });
    fireEvent.submit(screen.getByTestId("mail-search").closest("form")!);
    fireEvent.click(await screen.findByTestId("mail-row"));
    await waitFor(() => expect(api.getMailMessage).toHaveBeenCalledWith("Archive", 9));
    expect(screen.queryByTestId("mail-restore")).toBeNull();
  });

  it("says that the mailbox has no Sent folder instead of showing an empty list", async () => {
    api.getMailStatus.mockResolvedValue({ ...STATUS, has_sent: false });
    render(<MailView onOpenConnectors={() => {}} />);
    fireEvent.click(await screen.findByTestId("mail-tab-sent"));
    expect(screen.getByTestId("mail-list-empty").textContent).toContain("could not find a Sent folder");
    expect(api.getMailThreads).not.toHaveBeenCalledWith("sent");
  });

  it("says nothing has been sent only once the Sent folder has been read and is empty", async () => {
    api.getMailStatus.mockResolvedValue({ ...STATUS, has_sent: true });
    let answer: (rows: unknown[]) => void = () => {};
    api.getMailThreads.mockImplementation((tab?: string) =>
      tab === "sent" ? new Promise((resolve) => (answer = resolve)) : Promise.resolve([ROW]),
    );
    render(<MailView onOpenConnectors={() => {}} />);
    fireEvent.click(await screen.findByTestId("mail-tab-sent"));
    expect(screen.getByTestId("mail-list-empty").textContent).toBe("Loading…");
    answer([]);
    await waitFor(() => expect(screen.getByTestId("mail-list-empty").textContent).toBe("Nothing sent yet."));
  });

  it("Ask Mimi asks about the whole mailbox until a conversation is open, and then about that one", async () => {
    const onAsk = vi.fn();
    render(<MailView onOpenConnectors={() => {}} onAsk={onAsk} />);
    await screen.findByTestId("mail-row");
    expect(screen.queryByTestId("mail-ask-panel")).toBeNull();
    fireEvent.click(screen.getByTestId("mail-ask"));
    expect(screen.getByTestId("mail-ask-scope").textContent).toContain("look in your mailbox");

    fireEvent.click(screen.getByTestId("mail-row"));
    await screen.findByTestId("mail-subject");
    // The box stays open, and now says what it will hand over.
    expect(screen.getByTestId("mail-ask-scope").textContent).toContain("the conversation you have open");
    fireEvent.change(screen.getByTestId("mail-ask-question"), { target: { value: "What does Ana want?" } });
    fireEvent.click(screen.getByTestId("mail-ask-send"));
    await waitFor(() => expect(onAsk).toHaveBeenCalledTimes(1));
    expect(onAsk.mock.calls[0][0]).toBe("What does Ana want?");
    expect(onAsk.mock.calls[0][1][0]).toMatchObject({ kind: "text", name: "Plan for Friday.txt" });
    expect(onAsk.mock.calls[0][1][0].text).toContain("Shall we?");
  });

  it("falls back to the whole inbox when sorting is turned off while a sorted tab is showing", async () => {
    api.getMailStatus.mockResolvedValue({ ...STATUS, sorting: true });
    api.getMailThreads.mockResolvedValue([{ ...ROW, category: "fyi", summary: "A receipt." }]);
    render(<MailView onOpenConnectors={() => {}} />);
    fireEvent.click(await screen.findByTestId("mail-tab-fyi"));
    api.getMailStatus.mockResolvedValue(STATUS);
    api.getMailThreads.mockResolvedValue([ROW]);
    api.putMailSettings.mockResolvedValue({ ok: true, sorting: false, excluded: [], sort_error: "" });
    api.getMailSettings.mockResolvedValue({ ok: true, sorting: true, excluded: [], sort_error: "" });
    fireEvent.click(screen.getByTestId("mail-sorting"));
    fireEvent.click(await screen.findByTestId("mail-sorting-switch"));
    await waitFor(() => expect(api.putMailSettings).toHaveBeenCalledWith({ sorting: false }));
    await waitFor(() => expect(screen.queryByTestId("mail-tab-fyi")).toBeNull());
    expect(screen.getByTestId("mail-row").textContent).toContain("Plan for Friday");
    expect(screen.queryByTestId("mail-row-summary")).toBeNull();
  });
});
