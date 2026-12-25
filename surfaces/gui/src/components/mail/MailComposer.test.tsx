/** The draft editor: what it hands back as it is typed in, and what it refuses while busy. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("../../api", () => ({ reportProblem: vi.fn() }));

import type { MailDraft } from "../../api";
import { MailComposer, MailDraftError } from "./MailComposer";

afterEach(cleanup);

const REPLY: MailDraft = {
  id: "d1", thread_key: "k1", to: "Ana Lopez <ana@example.com>", cc: "", subject: "Re: Plan",
  body: "Ten works.", answers: "Ana Lopez <ana@example.com>", answers_id: "<1@x>", reply: true, interrupted: false, updated_at: 0,
};

function show(draft: MailDraft = REPLY, busy: "" | "writing" | "sending" = "", rewrite = true) {
  const calls = { onEdit: vi.fn(), onSend: vi.fn(), onDiscard: vi.fn(), onRewrite: vi.fn() };
  render(<MailComposer draft={draft} busy={busy} {...calls} onRewrite={rewrite ? calls.onRewrite : undefined} />);
  return calls;
}

describe("MailComposer", () => {
  it("hands back each field as it is typed", () => {
    const { onEdit } = show();
    fireEvent.change(screen.getByTestId("mail-draft-to"), { target: { value: "ben@example.com" } });
    fireEvent.change(screen.getByTestId("mail-draft-cc"), { target: { value: "cy@example.com" } });
    fireEvent.change(screen.getByTestId("mail-draft-subject"), { target: { value: "Friday" } });
    fireEvent.change(screen.getByTestId("mail-draft-body"), { target: { value: "Ten works. See you." } });
    expect(onEdit.mock.calls.map((call) => call[0])).toEqual([
      { to: "ben@example.com" }, { cc: "cy@example.com" }, { subject: "Friday" }, { body: "Ten works. See you." },
    ]);
    expect(screen.getByTestId("mail-composer").textContent).toContain("In reply to Ana Lopez");
  });

  it("sends once: the button and the fields are off from the press until the answer", () => {
    const { onSend } = show();
    fireEvent.click(screen.getByTestId("mail-send"));
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("confirm-accept"));
    expect(onSend).toHaveBeenCalledTimes(1);
    cleanup();
    const sending = show(REPLY, "sending");
    const button = screen.getByTestId("mail-send");
    expect(button).toHaveProperty("disabled", true);
    expect(button.textContent).toBe("Sending…");
    fireEvent.click(button);
    expect(sending.onSend).not.toHaveBeenCalled();
    for (const id of ["mail-draft-to", "mail-draft-body", "mail-discard", "mail-rewrite"]) {
      expect(screen.getByTestId(id)).toHaveProperty("disabled", true);
    }
  });

  it("cannot send to nobody", () => {
    show({ ...REPLY, to: "  " });
    expect(screen.getByTestId("mail-send")).toHaveProperty("disabled", true);
  });

  it("warns when an earlier send of this draft was cut short, and still lets it be sent", () => {
    show({ ...REPLY, interrupted: true });
    expect(screen.getByTestId("mail-draft-interrupted").textContent).toContain("Check Sent before sending again");
    expect(screen.getByTestId("mail-send")).toHaveProperty("disabled", false);
  });

  it("asks Mimi to rewrite with the one line of guidance, for a reply only", () => {
    const { onRewrite } = show();
    fireEvent.change(screen.getByTestId("mail-rewrite-guidance"), { target: { value: "shorter" } });
    fireEvent.click(screen.getByTestId("mail-rewrite"));
    expect(onRewrite).toHaveBeenCalledWith("shorter");
    cleanup();
    show({ ...REPLY, reply: false, thread_key: "", answers: "" }, "", false);
    expect(screen.queryByTestId("mail-rewrite")).toBeNull();
    expect(screen.getByTestId("mail-composer").textContent).not.toContain("quoted beneath");
  });

  it("says when the reply answers an earlier message, and offers the user's own text back after a rewrite", () => {
    const onRestore = vi.fn();
    render(
      <MailComposer draft={REPLY} busy="" onEdit={vi.fn()} onSend={vi.fn()} onDiscard={vi.fn()} older onRestore={onRestore} />,
    );
    expect(screen.getByTestId("mail-draft-older").textContent).toContain("answers an earlier message");
    fireEvent.click(screen.getByTestId("mail-restore"));
    expect(onRestore).toHaveBeenCalledTimes(1);
    cleanup();
    show();
    expect(screen.queryByTestId("mail-draft-older")).toBeNull();
    expect(screen.queryByTestId("mail-restore")).toBeNull();
  });

  it("takes files that are chosen, dropped or pasted, and shows them again before sending", () => {
    const onAttach = vi.fn();
    const onDetach = vi.fn();
    const files = [{ id: "f1", name: "plan.pdf", mime: "application/pdf", size: 48213 }];
    render(<MailComposer draft={{ ...REPLY, files }} busy="" onEdit={vi.fn()} onSend={vi.fn()} onDiscard={vi.fn()}
      onAttach={onAttach} onDetach={onDetach} />);
    const file = new File(["x"], "photo.png", { type: "image/png" });
    fireEvent.change(screen.getByTestId("mail-attach-input"), { target: { files: [file] } });
    fireEvent.drop(screen.getByTestId("mail-composer"), { dataTransfer: { files: [file], types: ["Files"] } });
    const body = screen.getByTestId("mail-draft-body");
    fireEvent.paste(body, { clipboardData: { files: [file], getData: () => "" } });
    expect(onAttach.mock.calls).toEqual([[[file]], [[file]], [[file]]]);
    // Words copied from a document bring a picture of themselves along; the words are meant.
    fireEvent.paste(body, { clipboardData: { files: [file], getData: () => "the words" } });
    expect(onAttach).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId("mail-draft-files").textContent).toContain("plan.pdf47 KB");
    fireEvent.click(screen.getByRole("button", { name: "Remove: plan.pdf" }));
    expect(onDetach).toHaveBeenCalledWith("f1");
    fireEvent.keyDown(body, { key: "Enter", metaKey: true });
    expect(screen.getByTestId("mail-review-files").textContent).toContain("plan.pdf");
  });

  it("takes a file dropped anywhere in the window, and says so while it is dragged", () => {
    const onAttach = vi.fn();
    const file = new File(["x"], "photo.png", { type: "image/png" });
    const files = { dataTransfer: { files: [file], types: ["Files"] } };
    const view = render(<MailComposer draft={REPLY} busy="" onEdit={vi.fn()} onSend={vi.fn()} onDiscard={vi.fn()} onAttach={onAttach} />);
    fireEvent.dragOver(document.body, { dataTransfer: { files: [], types: ["text/plain"] } });
    expect(screen.queryByTestId("mail-drop")).toBeNull();
    fireEvent.dragOver(document.body, files);
    expect(screen.getByTestId("mail-drop").textContent).toBe("Drop files here");
    fireEvent.drop(document.body, files);
    expect(onAttach.mock.calls).toEqual([[[file]]]);
    expect(screen.queryByTestId("mail-drop")).toBeNull();
    // Nothing is taken once the message is on its way, or closed.
    view.rerender(<MailComposer draft={REPLY} busy="sending" onEdit={vi.fn()} onSend={vi.fn()} onDiscard={vi.fn()} onAttach={onAttach} />);
    fireEvent.dragOver(document.body, files);
    expect(screen.queryByTestId("mail-drop")).toBeNull();
    view.unmount();
    fireEvent.drop(document.body, files);
    expect(onAttach).toHaveBeenCalledTimes(1);
  });

  it("lets a drag from another program through an email on screen", () => {
    // The email is a page of its own. A drag that begins over it, from a Finder window lying
    // on top, never reaches the app, so emails step aside while the app is not in front.
    vi.useFakeTimers();
    const front = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      const view = render(<MailComposer draft={REPLY} busy="" onEdit={vi.fn()} onSend={vi.fn()} onDiscard={vi.fn()} onAttach={vi.fn()} />);
      const aside = () => document.body.classList.contains("files-from-outside");
      vi.advanceTimersByTime(300);
      expect(aside()).toBe(false);
      front.mockReturnValue(false);
      vi.advanceTimersByTime(300);
      expect(aside()).toBe(true);
      front.mockReturnValue(true);
      vi.advanceTimersByTime(300);
      expect(aside()).toBe(false);
      front.mockReturnValue(false);
      vi.advanceTimersByTime(300);
      view.unmount();
      expect(aside()).toBe(false);
    } finally {
      front.mockRestore();
      vi.useRealTimers();
    }
  });

  it("waits with sending while a file is on its way", () => {
    render(<MailComposer draft={REPLY} busy="" attaching onEdit={vi.fn()} onSend={vi.fn()} onDiscard={vi.fn()} onAttach={vi.fn()} />);
    expect(screen.getByTestId("mail-send")).toHaveProperty("disabled", true);
    expect(screen.getByTestId("mail-draft-body")).toHaveProperty("disabled", false);
  });

  it.each(["I have attached the plan.", "Vedlagt er planen.", "Vous trouverez le plan ci-joint.", "计划见附件。"])(
    "points out a promised file that is missing: %s", (body) => {
      show({ ...REPLY, body });
      fireEvent.click(screen.getByTestId("mail-send"));
      expect(screen.getByTestId("mail-review").textContent).toContain("mentions a file, and none is attached");
    });

  it("offers to write an empty reply from the email, and an empty new message once told what it is for", () => {
    const { onRewrite } = show({ ...REPLY, body: "" });
    expect(screen.getByTestId("mail-rewrite").textContent).toBe("Write it for me");
    fireEvent.click(screen.getByTestId("mail-rewrite"));
    expect(onRewrite).toHaveBeenCalledWith("");
    cleanup();
    const fresh = { ...REPLY, reply: false, thread_key: "", answers: "", to: "", subject: "", body: "" };
    const second = show(fresh);
    expect(screen.getByTestId("mail-rewrite")).toHaveProperty("disabled", true);
    fireEvent.change(screen.getByTestId("mail-rewrite-guidance"), { target: { value: "ask Ana about the venue" } });
    fireEvent.click(screen.getByTestId("mail-rewrite"));
    expect(second.onRewrite).toHaveBeenCalledWith("ask Ana about the venue");
  });

  it("shows the message being forwarded, and sends a new message with brackets only after pointing them out", () => {
    show({ ...REPLY, reply: false, forward: true, thread_key: "", quote: "---------- Forwarded message ----------\nFrom: Ben", body: "See [link]." });
    expect(screen.getByTestId("mail-passed-on").textContent).toContain("From: Ben");
    expect(screen.getByTestId("mail-gaps")).toBeTruthy();
    fireEvent.click(screen.getByTestId("mail-send"));
    expect(screen.getByTestId("mail-review").textContent).toContain("Fill in the details in brackets");
  });

  it("points out other words in brackets in a reply, and lets it go", () => {
    show({ ...REPLY, body: "We will be [number of people] on Friday." });
    expect(screen.getByTestId("mail-gaps")).toBeTruthy();
    expect(screen.getByTestId("mail-send")).toHaveProperty("disabled", false);
    cleanup();
    show({ ...REPLY, body: "As shown before [1], and [here](https://example.com)." });
    expect(screen.queryByTestId("mail-gaps")).toBeNull();
  });

  it("lets go of a draft with nothing of the user's in it without asking", () => {
    const { onDiscard } = show({ ...REPLY, body: " " });
    fireEvent.click(screen.getByTestId("mail-discard"));
    expect(onDiscard).toHaveBeenCalledTimes(1);
    cleanup();
    const second = show({ ...REPLY, body: "", files: [{ id: "f1", name: "plan.pdf", mime: "", size: 1 }] });
    fireEvent.click(screen.getByTestId("mail-discard"));
    expect(second.onDiscard).not.toHaveBeenCalled();
  });

  it("discards only after being asked", () => {
    const { onDiscard } = show();
    fireEvent.click(screen.getByTestId("mail-discard"));
    expect(onDiscard).not.toHaveBeenCalled();
    // The dialog's own Discard, not the one that opened it.
    const buttons = screen.getAllByRole("button", { name: "Discard" });
    fireEvent.click(buttons[buttons.length - 1]);
    expect(onDiscard).toHaveBeenCalledTimes(1);
  });
});

describe("MailDraftError", () => {
  it("shows the reason, and offers to report it only when Mimi was the one who failed", () => {
    render(<MailDraftError error="Mimi could not write the reply. No model is set up." report />);
    expect(screen.getByTestId("mail-draft-error").textContent).toContain("Mimi could not write the reply.");
    expect(screen.getByTestId("report-problem")).toBeTruthy();
    cleanup();
    render(<MailDraftError error="Add at least one recipient." report={false} />);
    expect(screen.queryByTestId("report-problem")).toBeNull();
    cleanup();
    const { container } = render(<MailDraftError error="" report={false} />);
    expect(container.textContent).toBe("");
  });
});

it("requires a decision or a manual edit before reviewing an unfinished reply", () => {
  const onAnswer = vi.fn();
  const onDismiss = vi.fn();
  render(<MailComposer draft={REPLY} busy="" onSend={vi.fn()} onEdit={vi.fn()} onDiscard={vi.fn()}
    question={{ id: "q", prompt: "Which time?", choices: ["10 am", "2 pm"] }} onAnswer={onAnswer} onDismiss={onDismiss} />);
  expect(screen.getByTestId("mail-send")).toHaveProperty("disabled", true);
  fireEvent.click(screen.getByText("2 pm"));
  expect(onAnswer).toHaveBeenCalledWith("2 pm");
  fireEvent.change(screen.getByLabelText("Your answer"), { target: { value: "Only next week." } });
  fireEvent.click(screen.getByText("Update draft"));
  expect(onAnswer).toHaveBeenCalledWith("Only next week.");
  fireEvent.click(screen.getByText("I'll edit it myself"));
  expect(onDismiss).toHaveBeenCalledTimes(1);
  cleanup();
  show({ ...REPLY, body: "Let's meet on [confirm date]." });
  expect(screen.getByTestId("mail-send")).toHaveProperty("disabled", true);
  cleanup();
  show({ ...REPLY, body: "See reference [5]." });
  expect(screen.getByTestId("mail-send")).toHaveProperty("disabled", false);
});
