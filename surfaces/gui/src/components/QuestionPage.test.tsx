import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { InboxItem } from "../api";
import { setLang } from "../i18n";
import { InboxItemCard, QUESTION_SKIPPED } from "./InboxItemCard";

const QUESTIONS: NonNullable<InboxItem["questions"]> = [
  { key: "How many students?", section: "Your students", question: "How many students?", options: ["Up to 20", "20 to 40"] },
  {
    key: "What have they done before?",
    section: "Your students",
    question: "What have they done before?",
    multi: true,
    options: [
      { label: "Interviews", description: "At least one, with a guide", recommended: true },
      { label: "Coding, by hand", description: "With paper or a spreadsheet" },
      "Nothing yet",
    ],
  },
  { key: "What should they be able to do?", section: "How you teach", question: "What should they be able to do?" },
  { key: "Group work?", section: "How you teach", question: "Group work?", options: ["Yes", "No"], allow_text: false },
  { key: "When is the exam?", section: "Practical matters", question: "When is the exam?", options: ["June", "August"] },
];

const page = (over: Partial<InboxItem> = {}): InboxItem => ({
  id: "inb-course",
  session_id: "s1",
  kind: "question",
  title: "Before I plan your course",
  body: "Your answers decide the outline and the reading list.",
  state: "pending",
  resolution: null,
  inbox: "default",
  created_at: "",
  resolved_at: null,
  questions: QUESTIONS,
  ...over,
});

const show = (item = page(), onResolve = vi.fn().mockResolvedValue(true)) => {
  const view = render(<InboxItemCard item={item} onResolve={onResolve} compact />);
  return { ...view, onResolve };
};
const open = (name = "Answer") => {
  fireEvent.click(screen.getByRole("button", { name }));
  return screen.getByRole("dialog");
};
const group = (name: string) => within(screen.getByRole("group", { name: new RegExp(name.replace("?", "\\?")) }));
const type = (name: string, value: string, label = "Or type your own answer") =>
  fireEvent.change(group(name).getByRole("textbox", { name: label }), { target: { value } });
const pick = (name: string, option: string) => fireEvent.click(group(name).getByLabelText(new RegExp(option)));
const sent = (onResolve: ReturnType<typeof vi.fn>) => JSON.parse(onResolve.mock.calls[0][1]);

afterEach(() => {
  cleanup();
  localStorage.clear();
  setLang("en");
});

describe("a list of more than four questions", () => {
  it("shows in the conversation as one card with a count, and opens as a page", () => {
    show();
    expect(screen.getByText("Before I plan your course")).toBeTruthy();
    expect(screen.getByText("Your answers decide the outline and the reading list.")).toBeTruthy();
    expect(screen.getByText("0 of 5 answered")).toBeTruthy();
    expect(screen.queryByRole("radio")).toBeNull();

    const dialog = within(open());
    expect(screen.getByRole("dialog", { name: "Before I plan your course" })).toBeTruthy();
    expect(dialog.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual([
      "Your students", "How you teach", "Practical matters",
    ]);
    expect(dialog.getAllByRole("group")).toHaveLength(5);
    expect(dialog.getByText("With paper or a spreadsheet")).toBeTruthy();
    expect(dialog.getAllByText("Recommended")).toHaveLength(1);
  });

  it("stays the small card up to four questions", () => {
    show(page({ questions: QUESTIONS.slice(0, 4) }));
    expect(screen.getByTestId("question-stepper")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Answer" })).toBeNull();
  });

  it("is not headed by its own first question when Mimi gave no title", () => {
    show(page({ title: "How many students?" }));
    open();
    expect(screen.getByRole("dialog", { name: "Questions from Mimi" })).toBeTruthy();
  });

  it("sends every kind of answer back under its own question, several choices as a list", async () => {
    const { onResolve } = show();
    open();
    pick("How many students?", "20 to 40");
    // In the order of the options, whatever was ticked first.
    pick("What have they done before?", "Coding, by hand");
    pick("What have they done before?", "Interviews");
    type("What have they done before?", "  A survey course ");
    type("What should they be able to do?", "Run a study\nfrom start to end", "Your answer");
    pick("Group work?", "No");
    type("When is the exam?", "There is none");
    fireEvent.click(screen.getByRole("button", { name: "Send to Mimi" }));

    expect(onResolve.mock.calls[0][0]).toBe("inb-course");
    expect(sent(onResolve)).toEqual({
      "How many students?": "20 to 40",
      "What have they done before?": ["Interviews", "Coding, by hand", "A survey course"],
      "What should they be able to do?": "Run a study\nfrom start to end",
      "Group work?": "No",
      "When is the exam?": "There is none",
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("keeps one answer to a single choice: typing clears the choice, and choosing clears the text", () => {
    show();
    open();
    pick("When is the exam?", "June");
    type("When is the exam?", "In July");
    expect(group("When is the exam?").getByRole<HTMLInputElement>("radio", { name: "June" }).checked).toBe(false);
    pick("When is the exam?", "August");
    expect(group("When is the exam?").getByRole<HTMLTextAreaElement>("textbox").value).toBe("");
    expect(group("When is the exam?").getByRole<HTMLInputElement>("radio", { name: "August" }).checked).toBe(true);
  });

  it("offers no text field where Mimi allows only the choices", () => {
    show();
    open();
    expect(group("Group work?").queryByRole("textbox")).toBeNull();
  });

  it("can be sent with gaps, but not empty", () => {
    const { onResolve } = show();
    open();
    const send = screen.getByRole<HTMLButtonElement>("button", { name: "Send to Mimi" });
    expect(send.disabled).toBe(true);
    pick("Group work?", "Yes");
    fireEvent.click(send);
    expect(sent(onResolve)).toEqual({ "Group work?": "Yes" });
  });

  it("keeps two questions with the same words apart", () => {
    const { onResolve } = show(page({
      questions: [
        { key: "Block A: How long?", section: "Block A", question: "How long?" },
        { key: "Block B: How long?", section: "Block B", question: "How long?" },
        ...QUESTIONS.slice(0, 3),
      ],
    }));
    open();
    const [first, second] = screen.getAllByRole("textbox", { name: "Your answer" });
    fireEvent.change(first, { target: { value: "Three weeks" } });
    fireEvent.change(second, { target: { value: "Five weeks" } });
    fireEvent.click(screen.getByRole("button", { name: "Send to Mimi" }));
    expect(sent(onResolve)).toEqual({ "Block A: How long?": "Three weeks", "Block B: How long?": "Five weeks" });
  });
});

describe("answers the person is still working on", () => {
  it("are there again after closing the page and after a restart, and nothing is sent", () => {
    const first = show();
    open();
    pick("How many students?", "Up to 20");
    type("What should they be able to do?", "Run a study", "Your answer");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("2 of 5 answered")).toBeTruthy();
    expect(first.onResolve).not.toHaveBeenCalled();

    first.unmount(); // another conversation, or the app closed
    show();
    expect(screen.getByText("2 of 5 answered")).toBeTruthy();
    open("Continue");
    expect(group("How many students?").getByRole<HTMLInputElement>("radio", { name: "Up to 20" }).checked).toBe(true);
    expect(group("What should they be able to do?").getByRole<HTMLTextAreaElement>("textbox").value).toBe("Run a study");
  });

  it("belong to one set of questions, never to the next", () => {
    const first = show();
    open();
    pick("Group work?", "Yes");
    first.unmount();
    show(page({ id: "inb-other" }));
    expect(screen.getByText("0 of 5 answered")).toBeTruthy();
  });

  it("are forgotten on this computer once Mimi has them", async () => {
    show();
    open();
    pick("Group work?", "Yes");
    expect(localStorage).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Send to Mimi" }));
    await waitFor(() => expect(localStorage).toHaveLength(0));
  });

  it.each([
    ["the app cannot be reached", () => Promise.reject(new Error("offline"))],
    ["Mimi does not take them", () => Promise.resolve(false)],
  ])("stay on the page when %s", async (_why, answer) => {
    const onResolve = vi.fn().mockImplementationOnce(answer).mockResolvedValue(true);
    show(page(), onResolve);
    open();
    type("What should they be able to do?", "Run a study", "Your answer");
    fireEvent.click(screen.getByRole("button", { name: "Send to Mimi" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Your answers are still here");
    expect(group("What should they be able to do?").getByRole<HTMLTextAreaElement>("textbox").value).toBe("Run a study");
    expect(localStorage).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Send to Mimi" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onResolve).toHaveBeenCalledTimes(2);
  });

  it("are not sent twice by a second press", () => {
    const { onResolve } = show(page(), vi.fn(() => new Promise<boolean>(() => {})));
    open();
    pick("Group work?", "Yes");
    fireEvent.click(screen.getByRole("button", { name: "Send to Mimi" }));
    fireEvent.click(screen.getByRole("button", { name: "Send to Mimi" }));
    expect(onResolve).toHaveBeenCalledTimes(1);
  });
});

describe("the bar under the questions", () => {
  it("counts the answers and goes to the next question without one, round to the first", () => {
    show();
    open();
    const next = () => fireEvent.click(screen.getByRole("button", { name: "Next unanswered question" }));
    const at = () => document.activeElement!.closest("fieldset")!.querySelector("legend")!.textContent;
    pick("What have they done before?", "Nothing yet");
    expect(screen.getByRole("dialog").textContent).toContain("1 of 5 answered");
    next();
    expect(at()).toContain("What should they be able to do?");
    next();
    expect(at()).toContain("Group work?");
    next();
    expect(at()).toContain("When is the exam?");
    next();
    expect(at()).toContain("How many students?");
    next(); // past the second one, which has an answer
    expect(at()).toContain("What should they be able to do?");
  });

  it("has nowhere to jump once everything is answered", () => {
    show();
    open();
    pick("How many students?", "Up to 20");
    pick("What have they done before?", "Interviews");
    type("What should they be able to do?", "Run a study", "Your answer");
    pick("Group work?", "Yes");
    pick("When is the exam?", "June");
    expect(screen.getByRole("dialog").textContent).toContain("5 of 5 answered");
    expect(screen.queryByRole("button", { name: "Next unanswered question" })).toBeNull();
  });
});

describe("skipping all questions", () => {
  it("tells Mimi to use her own judgement, as closing the small card does", () => {
    const { onResolve } = show();
    fireEvent.click(screen.getByRole("button", { name: "Skip all" }));
    expect(onResolve).toHaveBeenCalledWith("inb-course", QUESTION_SKIPPED);
  });

  it("asks first when there are answers to lose", async () => {
    const { onResolve } = show();
    open();
    pick("Group work?", "Yes");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByRole("button", { name: "Skip all" }));
    expect(onResolve).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("confirm-cancel"));
    expect(screen.getByText("1 of 5 answered")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Skip all" }));
    fireEvent.click(screen.getByTestId("confirm-accept"));
    expect(onResolve).toHaveBeenCalledWith("inb-course", QUESTION_SKIPPED);
    await waitFor(() => expect(localStorage).toHaveLength(0));
  });
});

describe("working on the page with the keyboard", () => {
  it("starts inside the page and goes back to the button on the card", () => {
    show();
    const button = screen.getByRole("button", { name: "Answer" });
    button.focus();
    fireEvent.click(button);
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Answer" }));
  });

  it("never lets Escape reach the conversation behind, where it stops Mimi", () => {
    const behind = vi.fn();
    window.addEventListener("keydown", behind);
    show();
    open();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(behind).not.toHaveBeenCalled();
    window.removeEventListener("keydown", behind);
  });

  it("leaves Escape to a half-typed Chinese or Japanese word", () => {
    show();
    open();
    fireEvent.keyDown(group("What should they be able to do?").getByRole("textbox"), { key: "Escape", isComposing: true });
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("moves between the choices of one question only", () => {
    show();
    open();
    const names = screen.getAllByRole<HTMLInputElement>("radio").map((r) => r.name);
    expect(new Set(names).size).toBe(3);
    expect(names[0]).toBe(names[1]);
  });
});

describe("in another language", () => {
  it("lets a typed answer decide its own direction, and an empty field follow the app", () => {
    show();
    open();
    const field = group("How many students?").getByRole("textbox");
    expect(field.getAttribute("dir")).toBeNull(); // "auto" on an empty field is left to right, also in Arabic
    type("How many students?", "35");
    expect(field.getAttribute("dir")).toBe("auto");
  });

  it("translates the app's words and leaves Mimi's alone", () => {
    show(page({ questions: [{ key: "Close", question: "Close", options: ["Continue", "Send"] }, ...QUESTIONS] }));
    act(() => setLang("no"));
    open("Svar");
    expect(screen.getByRole("button", { name: "Send til Mimi" })).toBeTruthy();
    for (const words of ["Close", "Continue", "Send"])
      expect(screen.getByText(words).closest("[data-no-translate]")).toBeTruthy();
  });
});
