import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";

// More than four questions in one ask_user call: a card in the conversation, a page over it, and
// the answers back to Mimi. The scripted agent below does what the real server does (see
// tests/test_question_page.py): the question arrives with the id of its Inbox item, the answers go
// to that item, and the finished step carries them whole.

/** What Mimi sends: 26 questions in three sections. */
const COURSE = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "data", "course-questions.json"), "utf8"));
const QUESTIONS = COURSE.questions.map((q: any) => ({ options: [], allow_text: true, multi: false, header: "", ...q, key: q.question }));

const BEFORE = "Before I start I need to know a few things about your course.";
const AFTER = "Thank you. Here is the plan for your twelve weeks.";

type Answers = Record<string, string | string[]>;
interface Item { state: string; [field: string]: unknown }

const courseItem = (over: object = {}): Item => ({
  id: "inb-course", session_id: "s1", kind: "question", title: COURSE.question, body: COURSE.intro, state: "pending",
  resolution: null, inbox: "default", created_at: "", resolved_at: null, options: [], questions: QUESTIONS, ...over,
});

/** The Inbox with this one item in it, once there is one (later routes match first). */
async function serveInbox(page: Page, current: () => Item | null, onAnswers: (answers: Answers) => void) {
  const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  await page.route(/\/v1\/inbox(\?.*)?$/, (route) =>
    route.fulfill(json({ items: [current()].filter((item) => item?.state === "pending") })));
  await page.route(/\/v1\/inbox\/inb-course\/resolve$/, (route) => {
    current()!.state = "resolved";
    onAnswers(JSON.parse(route.request().postDataJSON().resolution));
    return route.fulfill(json({ ok: true }));
  });
}

async function mimiAsksAPage(page: Page) {
  /** What reached Mimi, in that order. */
  const reached: { answers?: Answers; message?: string }[] = [];
  /** The conversation as the server keeps it. */
  const messages: object[] = [];
  let item: Item | null = null;
  let send = (_type: string, _data: object = {}) => {};
  await page.routeWebSocket(/\/ws\/session\//, (ws) => {
    send = (type, data = {}) => ws.send(JSON.stringify({ type, data }));
    send("ready");
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type === "ping") send("session_status", { running: item?.state === "pending", phase: "waiting" });
      if (msg.type !== "user_message") return;
      if (item) {
        reached.push({ message: msg.text });
        return;
      }
      item = courseItem({ visibility: "inline" });
      messages.push({ role: "user", content: msg.text }, {
        role: "assistant", content: BEFORE,
        tool_calls: [{ id: "call_page", function: { name: "ask_user", arguments: JSON.stringify(COURSE) } }],
      });
      send("turn_start", { input: msg.text });
      send("assistant_message", { text: BEFORE });
      send("tool_proposed", { name: "ask_user", arguments: COURSE });
      send("question_requested", { id: item.id, question: item.title, body: item.body, options: [], allow_text: true, multi: false, header: "", questions: QUESTIONS });
    });
  });
  await serveInbox(page, () => item, (answers) => {
    reached.push({ answers });
    const unanswered = QUESTIONS.map((q: any) => q.key).filter((key: string) => !(key in answers));
    const result = JSON.stringify({ answers, unanswered });
    messages.push({ role: "tool", tool_call_id: "call_page", content: result }, { role: "assistant", content: AFTER });
    send("tool_finished", { name: "ask_user", status: "ok", result_preview: result });
    send("assistant_message", { text: AFTER });
    send("turn_done", { completed: true });
  });
  await page.route("**/v1/sessions/*/messages", (route) => route.fulfill({ json: { messages } }));
  await page.goto("/");
  await write(page, "Make a plan for my course. First ask me everything you need to know.");
  await expect(page.getByText("0 of 26 answered")).toBeVisible();
  return reached;
}

async function write(page: Page, text: string) {
  const box = page.getByPlaceholder(/Ask Mimi|Mimi is working/);
  await box.fill(text);
  await box.press("Enter");
}

const about = (page: Page, question: string) => page.getByRole("group", { name: question });

test("a page of questions can be answered over two sittings and reaches Mimi whole", async ({ page }) => {
  const reached = await mimiAsksAPage(page);
  await page.getByRole("button", { name: "Answer", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Before I plan your course" });
  await expect(dialog.getByRole("group")).toHaveCount(26);

  // By keyboard: into the first choices, down one, on to the next question.
  await about(page, "Which level is the course?").getByLabel("Bachelor").focus();
  await page.keyboard.press("ArrowDown");
  await expect(about(page, "Which level is the course?").getByLabel("Master")).toBeChecked();
  // By mouse.
  await about(page, "What have they done before?").getByLabel("Interviewed someone").check();
  await about(page, "What have they done before?").getByLabel("Read a qualitative article").check();
  await about(page, "How many students do you expect?").getByRole("textbox").fill("35, in two groups");
  await expect(dialog.getByText("3 of 26 answered")).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(page.getByText("3 of 26 answered")).toBeVisible();

  // The app is closed and opened again.
  await page.reload();
  await expect(page.getByText("3 of 26 answered")).toBeVisible();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(about(page, "How many students do you expect?").getByRole("textbox")).toHaveValue("35, in two groups");

  // The bar goes on from where the person was, and the question it lands on is in view.
  await dialog.getByRole("button", { name: "Next unanswered question" }).click();
  await expect(about(page, "What do they study?")).toBeInViewport();
  await about(page, "What should they be able to do when the course ends?").getByRole("textbox")
    .fill("Plan a small interview study,\nrun it, and defend what they found.");
  expect(reached).toEqual([]);

  await dialog.getByRole("button", { name: "Send to Mimi" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeHidden();
  expect(reached).toEqual([{
    answers: {
      "Which level is the course?": "Master",
      "How many students do you expect?": "35, in two groups",
      "What have they done before?": ["Read a qualitative article", "Interviewed someone"],
      "What should they be able to do when the course ends?": "Plan a small interview study,\nrun it, and defend what they found.",
    },
  }]);

  // And they can be read back where they were asked, now and when the conversation is opened again.
  for (const again of [false, true]) {
    if (again) await page.reload();
    await expect(page.getByText(AFTER)).toBeVisible();
    await expect(page.getByText("35, in two groups")).toBeHidden();
    await page.getByText("You answered 4 of 26 questions").click();
    await expect(page.getByText("35, in two groups")).toBeVisible();
    await expect(page.getByRole("listitem").filter({ hasText: "Which room do you have?" })).toBeVisible();
  }
});

test("a message written instead takes the answers so far to Mimi with it", async ({ page }) => {
  const reached = await mimiAsksAPage(page);
  await page.getByRole("button", { name: "Answer", exact: true }).click();
  await about(page, "Which language do you teach in?").getByLabel("English").check();
  await page.keyboard.press("Escape");
  await write(page, "What do you mean by theory?");
  await expect.poll(() => reached).toEqual([
    { answers: { "Which language do you teach in?": "English" } },
    { message: "What do you mean by theory?" },
  ]);
  await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeHidden();
});

test("questions from a conversation that runs on its own open as the same page in the Inbox", async ({ page }) => {
  const item = courseItem({ visibility: "inbox", session_title: "Plan the spring course", session_agent: "cowork", session_workspace: "", session_exists: true });
  let answers: Answers | undefined;
  await serveInbox(page, () => item, (given) => { answers = given; });
  await page.goto("/");
  await page.getByTestId("inbox-chip").click();
  await page.getByRole("button", { name: "Answer", exact: true }).click();
  await about(page, "Do they work in groups?").getByLabel("Yes, new groups every time").check();
  await page.getByRole("button", { name: "Send to Mimi" }).click();
  await expect(page.getByText("Nothing pending.")).toBeVisible();
  expect(answers).toEqual({ "Do they work in groups?": "Yes, new groups every time" });
});
