/** Saving as it is typed: what reaches the sidecar, in what order, and what never does. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";

const api = vi.hoisted(() => ({
  attachMailFile: vi.fn(),
  createMailDraft: vi.fn(),
  deleteMailDraft: vi.fn(),
  detachMailFile: vi.fn(),
  getMailComments: vi.fn(),
  getMailDraft: vi.fn(),
  putMailComments: vi.fn(),
  sendMailDraft: vi.fn(),
  updateMailDraft: vi.fn(),
  writeMailReply: vi.fn(),
}));
vi.mock("../../api", () => api);

import { useAutosave, useMailComments, useMailDraft } from "./mailWork";

const DRAFT = {
  id: "d1", thread_key: "k1", to: "ana@example.com", cc: "", subject: "Re: Plan", body: "",
  answers: "Ana <ana@example.com>", answers_id: "<1@x>", reply: true, interrupted: false, updated_at: 0,
};
const ANSWER = { folder: "INBOX", uid: 1, message_id: "<1@x>" };
const OK = { ok: true };
const FAILED = { ok: false, error: "Could not reach MimiWork. Try again." };

/** A call that answers only when told to, so a test can decide the order of answers. */
function held() {
  const waiting: Array<(reply: unknown) => void> = [];
  const call = vi.fn(() => new Promise((resolve) => waiting.push(resolve)));
  return { call, answer: (index: number, reply: unknown) => waiting[index](reply), count: () => waiting.length };
}

beforeEach(() => {
  api.getMailDraft.mockResolvedValue({ ok: true, draft: DRAFT });
  api.getMailComments.mockResolvedValue({ ok: true, comments: [], note: "" });
  api.putMailComments.mockResolvedValue(OK);
  api.updateMailDraft.mockResolvedValue(OK);
  api.deleteMailDraft.mockResolvedValue(OK);
  api.sendMailDraft.mockResolvedValue({ ok: true, note: "" });
  api.writeMailReply.mockResolvedValue({ ok: true, text: "MIMI'S TEXT" });
  api.createMailDraft.mockResolvedValue({ ok: true, draft: DRAFT });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("useAutosave", () => {
  it("sends saves one at a time, so an older one cannot land on a newer one", async () => {
    const save = held();
    const { result } = renderHook(() => useAutosave<string>(save.call as never));
    act(() => result.current.queue("A"));
    const first = result.current.flush();
    act(() => result.current.queue("AB"));
    const second = result.current.flush();
    await waitFor(() => expect(save.count()).toBe(1));
    // "AB" has not gone out while "A" is unanswered.
    expect(save.call.mock.calls).toEqual([["A"]]);
    save.answer(0, FAILED);
    await waitFor(() => expect(save.count()).toBe(2));
    save.answer(1, OK);
    expect(await first).toBe(false);
    expect(await second).toBe(true);
    // The failed "A" was not kept: something newer had been typed.
    expect(await result.current.flush()).toBe(true);
    expect(save.call.mock.calls).toEqual([["A"], ["AB"]]);
  });

  it("flush waits for a save already on its way and tries a failed one again", async () => {
    const save = held();
    const { result } = renderHook(() => useAutosave<string>(save.call as never));
    act(() => result.current.queue("A"));
    void result.current.flush();
    await waitFor(() => expect(save.count()).toBe(1));
    let settled: boolean | null = null;
    void result.current.flush().then((ok) => (settled = ok));
    await Promise.resolve();
    expect(settled).toBeNull(); // nothing is waiting, but "A" is still on its way
    save.answer(0, FAILED);
    await waitFor(() => expect(save.count()).toBe(2));
    expect(save.call.mock.calls[1]).toEqual(["A"]);
    save.answer(1, OK);
    await waitFor(() => expect(settled).toBe(true));
  });

  it("lets go of a save that fails after what it belonged to was dropped", async () => {
    const save = held();
    const { result } = renderHook(() => useAutosave<string>(save.call as never));
    act(() => result.current.queue("old text"));
    void result.current.flush();
    await waitFor(() => expect(save.count()).toBe(1));
    act(() => result.current.drop());
    save.answer(0, FAILED);
    expect(await result.current.flush()).toBe(true);
    expect(save.call).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBe("");
  });
});

describe("useMailComments", () => {
  it("offers nothing to add to until the saved comments have loaded, and says why when they cannot", async () => {
    api.getMailComments.mockResolvedValue({ ok: false, error: "Email is not connected." });
    const { result } = renderHook(() => useMailComments("k1"));
    await waitFor(() => expect(result.current.error).toBe("Email is not connected."));
    expect(result.current.loaded).toBe(false);
    expect(api.putMailComments).not.toHaveBeenCalled();
  });
});

describe("useMailDraft", () => {
  const open = async (saveNotes = vi.fn(async () => true)) => {
    const onSent = vi.fn();
    const onSendFailed = vi.fn();
    const hook = renderHook(() => useMailDraft("d1", saveNotes, onSent, onSendFailed));
    await waitFor(() => expect(hook.result.current.draft).not.toBeNull());
    return { ...hook, onSent, onSendFailed, saveNotes };
  };

  it("keeps a Drive preview and an attached file out of a rewrite", async () => {
    const { result } = await open();
    const file = {
      id: "agenda", name: "Agenda.pdf", account: "private@example.com", version: "3", modified: "today",
    };
    act(() => {
      result.current.setSources({
        file, drive: { title: file.name, url: "https://drive.google.com/private", text: "Drive excerpt" },
      });
      result.current.edit({ body: "My draft", drive_file: file });
    });
    await act(() => result.current.write(ANSWER, "shorter"));
    expect(api.writeMailReply.mock.calls).toEqual([["d1", "shorter"]]);
    expect(result.current.draft?.drive_file).toEqual(file);
  });

  it("does not ask Mimi when what was typed could not be saved", async () => {
    const { result } = await open();
    api.updateMailDraft.mockResolvedValueOnce(FAILED);
    act(() => result.current.edit({ body: "typed by hand" }));
    await act(() => result.current.write(ANSWER));
    expect(api.writeMailReply).not.toHaveBeenCalled();
    expect(result.current.draft!.body).toBe("typed by hand");
    expect(result.current.error).toContain("Could not reach MimiWork");
    // Nor when the comments could not be saved: she reads the saved ones.
    const second = await open(vi.fn(async () => false));
    await act(() => second.result.current.write(ANSWER));
    expect(api.writeMailReply).not.toHaveBeenCalled();
  });

  it("keeps what the user had written so it can be put back after Mimi writes over it", async () => {
    const { result } = await open();
    act(() => result.current.edit({ body: "typed by hand" }));
    await act(() => result.current.write(ANSWER, "shorter"));
    expect(api.writeMailReply).toHaveBeenCalledWith("d1", "shorter");
    expect(result.current.draft!.body).toBe("MIMI'S TEXT");
    expect(api.updateMailDraft).toHaveBeenLastCalledWith("d1", { body: "MIMI'S TEXT" });
    expect(result.current.canRestore).toBe(true);
    act(() => result.current.restore());
    expect(result.current.draft!.body).toBe("typed by hand");
    expect(result.current.canRestore).toBe(false);
  });

  it("starts the reply again when the one it has was left empty on an earlier message", async () => {
    const { result } = await open();
    const newest = { folder: "INBOX", uid: 2, message_id: "<2@x>" };
    api.createMailDraft.mockResolvedValue({ ok: true, draft: { ...DRAFT, id: "d2", answers_id: "<2@x>" } });
    await act(() => result.current.write(newest));
    expect(api.createMailDraft).toHaveBeenCalledWith({ folder: "INBOX", uid: 2, reply_all: false });
    expect(api.writeMailReply).toHaveBeenCalledWith("d2", "");
    expect(result.current.draft!.id).toBe("d2");
  });

  it("starts a message to an address in the email, apart from the reply here, or says why it could not", async () => {
    const { result } = renderHook(() => useMailDraft("", async () => true, vi.fn(), vi.fn()));
    const asked = { to: "eve@example.com", cc: "", subject: "Leave", body: "" };
    const saving = held();
    api.updateMailDraft.mockImplementation(saving.call);
    let made: unknown;
    await act(async () => { void result.current.writeTo(asked).then((draft) => { made = draft; }); });
    expect(api.createMailDraft.mock.calls).toEqual([[undefined]]);
    expect(saving.call.mock.calls).toEqual([["d1", asked]]);
    // Busy until it is saved, or a second press would start a second message.
    expect(result.current.busy).toBe("starting");
    await act(async () => saving.answer(0, OK));
    expect(result.current.busy).toBe("");
    expect(made).toEqual(DRAFT);
    expect(result.current.draft).toBeNull();

    api.updateMailDraft.mockResolvedValue({ ok: false, error: "The subject is too long." });
    await act(async () => { made = await result.current.writeTo(asked); });
    expect(made).toBeNull();
    expect(result.current.error).toBe("The subject is too long.");
  });

  it("does not leave an empty reply behind when Mimi could not write it", async () => {
    api.writeMailReply.mockResolvedValue({ ok: false, error: "Mimi could not write the reply. No model is set up." });
    const onSent = vi.fn();
    const { result } = renderHook(() => useMailDraft("", async () => true, onSent, vi.fn()));
    await act(() => result.current.write(ANSWER));
    expect(api.deleteMailDraft).toHaveBeenCalledWith("d1");
    expect(result.current.draft).toBeNull();
    expect(result.current.modelFailed).toBe(true);
    // An answer with no text in it is a failure too, not an empty reply.
    api.writeMailReply.mockResolvedValue({ ok: true, text: "" });
    await act(() => result.current.write(ANSWER));
    expect(result.current.draft).toBeNull();
  });

  it("sends only once what is on screen is saved, and waits for a save already on its way", async () => {
    const save = held();
    api.updateMailDraft.mockImplementation(save.call);
    const { result, onSent } = await open();
    act(() => result.current.edit({ body: "final words" }));
    let sending: Promise<void> = Promise.resolve();
    act(() => {
      sending = result.current.send();
    });
    await waitFor(() => expect(save.count()).toBe(1));
    expect(api.sendMailDraft).not.toHaveBeenCalled();
    expect(result.current.busy).toBe("sending");
    save.answer(0, OK);
    await act(() => sending);
    expect(save.call.mock.calls[0]).toEqual(["d1", { to: "ana@example.com", cc: "", subject: "Re: Plan", body: "final words" }]);
    expect(api.sendMailDraft).toHaveBeenCalledWith("d1", {
      to: "ana@example.com", cc: "", subject: "Re: Plan", body: "final words", files: [],
    });
    expect(onSent).toHaveBeenCalledWith("", expect.objectContaining({
      to: "ana@example.com", cc: "", subject: "Re: Plan", body: "final words", at: expect.any(Number),
    }));
    expect(result.current.draft).toBeNull();
  });

  it("sends the files that were reviewed, after one was refused and one removed, and names them afterwards", async () => {
    const { result, onSent } = await open();
    const kept = { id: "f1", name: "plan.pdf", mime: "application/pdf", size: 3 };
    const dropped = { ...kept, id: "f2", name: "old.pdf" };
    api.attachMailFile
      .mockResolvedValueOnce({ ok: true, files: [kept] })
      .mockResolvedValueOnce({ ok: true, files: [kept, dropped] })
      .mockResolvedValueOnce({ ok: false, error: "The files on one message can be 20 MB in all." });
    const files = ["plan.pdf", "old.pdf", "film.mov"].map((name) => new File(["abc"], name));
    await act(() => result.current.attach(files));
    expect(api.attachMailFile.mock.calls[0]).toEqual(["d1", "plan.pdf", expect.stringMatching(/^data:.*;base64,YWJj$/)]);
    expect(result.current.error).toContain("20 MB");
    expect(result.current.attaching).toBe(false);
    api.detachMailFile.mockResolvedValue({ ok: true, files: [kept] });
    await act(() => result.current.detach("f2"));
    expect(result.current.error).toBe("");
    // Typing afterwards saves the text and leaves the files alone.
    act(() => result.current.edit({ body: "Here it is." }));
    await act(() => result.current.send());
    expect(api.updateMailDraft.mock.calls[0][1]).not.toHaveProperty("files");
    expect(api.sendMailDraft).toHaveBeenCalledWith("d1", expect.objectContaining({ body: "Here it is.", files: [kept] }));
    expect(onSent).toHaveBeenCalledWith("", expect.objectContaining({ files: ["plan.pdf"] }));
  });

  it("gives a new message the subject Mimi wrote, and never replaces one the user chose", async () => {
    api.getMailDraft.mockResolvedValue({ ok: true, draft: { ...DRAFT, thread_key: "", reply: false, subject: "", answers_id: "" } });
    api.writeMailReply.mockResolvedValue({ ok: true, text: "Hi Ana", subject: "Venue visit" });
    const { result } = await open();
    const nothing = { folder: "", uid: 0, message_id: "" };
    await act(() => result.current.write(nothing, "ask about the venue"));
    expect(api.createMailDraft).not.toHaveBeenCalled();
    expect(result.current.draft).toMatchObject({ subject: "Venue visit", body: "Hi Ana" });
    expect(api.updateMailDraft).toHaveBeenLastCalledWith("d1", { body: "Hi Ana", subject: "Venue visit" });
    act(() => result.current.edit({ subject: "Mine" }));
    await act(() => result.current.write(nothing, "shorter"));
    expect(result.current.draft!.subject).toBe("Mine");
  });

  it("does not send when the last words could not be saved", async () => {
    const { result, onSent } = await open();
    api.updateMailDraft.mockResolvedValue(FAILED);
    act(() => result.current.edit({ body: "final words" }));
    await act(() => result.current.send());
    expect(api.sendMailDraft).not.toHaveBeenCalled();
    expect(onSent).not.toHaveBeenCalled();
    expect(result.current.busy).toBe("");
  });

  it("tells the section why a send failed when the editor has been left", async () => {
    const send = held();
    api.sendMailDraft.mockImplementation(send.call);
    const { result, unmount, onSendFailed, onSent } = await open();
    let sending: Promise<void> = Promise.resolve();
    act(() => {
      sending = result.current.send();
    });
    await waitFor(() => expect(send.count()).toBe(1));
    unmount();
    send.answer(0, { ok: false, error: "The mail server did not accept the message: 550 no" });
    await sending;
    expect(onSendFailed).toHaveBeenCalledWith("The mail server did not accept the message: 550 no");
    expect(onSent).not.toHaveBeenCalled();
  });

  it("a discarded draft's unsaved text never reaches the next draft", async () => {
    const save = held();
    api.updateMailDraft.mockImplementation(save.call);
    const { result } = await open();
    act(() => result.current.edit({ body: "old draft text" }));
    // The save goes out by itself a moment after the last keystroke; given room on a busy machine.
    await waitFor(() => expect(save.count()).toBe(1), { timeout: 5000 });
    await act(async () => void (await result.current.discard()));
    save.answer(0, { ok: false, error: "This draft no longer exists." });
    expect(result.current.error).toBe("");
    // A new reply is started and sent: only its own text is saved.
    api.createMailDraft.mockResolvedValue({ ok: true, draft: { ...DRAFT, id: "d2" } });
    await act(async () => void (await result.current.start(ANSWER)));
    api.updateMailDraft.mockResolvedValue(OK);
    await act(() => result.current.send());
    expect(save.call.mock.calls.filter((call) => (call as unknown[])[0] === "d2")).toEqual([]);
    expect(api.sendMailDraft).toHaveBeenCalledWith("d2", expect.objectContaining({ body: "" }));
  });
});

it("keeps a private question out of autosave and sends the decision only to the reply writer", async () => {
  const saveNotes = vi.fn(async () => true);
  const { result } = renderHook(() => useMailDraft("d1", saveNotes, vi.fn(), vi.fn()));
  await waitFor(() => expect(result.current.draft).not.toBeNull());
  const question = { id: "q", prompt: "Which time?", choices: ["10 am", "2 pm"], guidance: "Friendly" };
  api.writeMailReply.mockResolvedValueOnce({ ok: true, question });
  act(() => result.current.setAudience("students"));
  await act(() => result.current.write(ANSWER, "Friendly"));
  expect(result.current.question).toEqual(question);
  expect(api.updateMailDraft).not.toHaveBeenCalled();
  await act(() => result.current.send());
  expect(api.sendMailDraft).not.toHaveBeenCalled();
  const decision = { question: question.prompt, answer: "2 pm" };
  await act(() => result.current.write(ANSWER, "", decision));
  expect(api.writeMailReply).toHaveBeenLastCalledWith("d1", "Friendly", { audience: "students", answers: [decision] });
  expect(result.current.question).toBeUndefined();
  expect(api.updateMailDraft.mock.calls).toEqual([["d1", { body: "MIMI'S TEXT", resolve_question: "q" }]]);
  expect(api.sendMailDraft).not.toHaveBeenCalled();
});

it("restores a private question and keeps sending locked until its dismissal is saved", async () => {
  const question = { id: "q", prompt: "Which date?", choices: [], audience: "clients", had_sources: true };
  api.getMailDraft.mockResolvedValue({ ok: true, draft: { ...DRAFT, body: "Existing text", question } });
  const { result } = renderHook(() => useMailDraft("d1", async () => true, vi.fn(), vi.fn()));
  await waitFor(() => expect(result.current.question).toEqual(question));
  expect(result.current.audience).toBe("clients");
  expect(result.current.sources).toEqual({});
  api.updateMailDraft.mockResolvedValueOnce(FAILED);
  await act(() => result.current.dismissQuestion());
  await act(() => result.current.send());
  expect(api.sendMailDraft).not.toHaveBeenCalled();
  expect(result.current.question).toEqual(question);
  await act(() => result.current.dismissQuestion());
  expect(api.updateMailDraft).toHaveBeenLastCalledWith("d1", { resolve_question: "q" });
  expect(result.current.question).toBeUndefined();
  expect(result.current.draft?.body).toBe("Existing text");
  expect(api.sendMailDraft).not.toHaveBeenCalled();
});
