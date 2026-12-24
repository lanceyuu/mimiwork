import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";

// OPE-51 — ask_user upgrades: rich options (descriptions, the Recommended tag, monospace
// previews with the two-pane layout) and grouped questions (the stepper). Seeded via a per-test
// inbox route override (later routes match first) so the base fixtures' counts — which
// inbox.spec.ts pins — stay untouched.

const BASE = {
  body: "",
  state: "pending",
  resolution: null as string | null,
  inbox: "default",
  created_at: "2026-07-29 08:00:00",
  resolved_at: null as string | null,
  session_title: "Investigate alerts",
  session_agent: "ops",
  session_workspace: "",
  session_exists: true,
};

const RICH_ITEM = {
  ...BASE,
  id: "inb-question-rich",
  session_id: "ops-1",
  kind: "question",
  title: "How should I format the report?",
  header: "Format",
  options: [
    {
      label: "Markdown table",
      description: "Compact and renders in the app",
      recommended: true,
      preview: "| env | status |\n| --- | --- |\n| staging | ok |",
    },
    {
      label: "Plain text",
      description: "Safest for email forwarding",
      preview: "env: staging\nstatus: ok",
    },
  ],
  allow_text: true,
  multi: false,
  questions: [],
};

const GROUPED_ITEM = {
  ...BASE,
  id: "inb-question-grouped",
  session_id: "ops-1",
  kind: "question",
  // The first question doubles as title/options (legacy-surface degradation, server parity).
  title: "Chart style?",
  header: "Chart style",
  options: ["Bar", "Line"],
  allow_text: false,
  multi: false,
  questions: [
    { question: "Chart style?", header: "Chart style", options: ["Bar", "Line"], allow_text: false, multi: false },
    { question: "Which distribution?", header: "Distribution", options: ["Stacked", "Grouped"], allow_text: true, multi: false },
  ],
};

/** Replace the Inbox's seeded items for this test (resolve mutates the local copy). */
async function seedInbox(page: Page, items: Record<string, unknown>[]) {
  const inbox = items.map((i) => ({ ...i }));
  const json = (body: unknown) => ({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
  await page.route(/\/v1\/inbox\/[^/]+\/resolve$/, (route) => {
    const path = new URL(route.request().url()).pathname;
    const id = decodeURIComponent(path.split("/").slice(-2)[0]);
    const it = inbox.find((x) => x.id === id);
    if (it) {
      it.state = "resolved";
      it.resolution = route.request().postDataJSON().resolution;
    }
    return route.fulfill(json({ ok: true }));
  });
  await page.route(/\/v1\/inbox(\?.*)?$/, (route) =>
    route.fulfill(json({ items: inbox.filter((i) => i.state === "pending") })),
  );
  return inbox;
}

async function openInbox(page: Page, expectTitle: string) {
  await page.goto("/");
  await page.getByTestId("inbox-chip").click();
  await expect(page.getByText(expectTitle)).toBeVisible();
}

test("rich options render descriptions + Recommended; the preview pane follows hover", async ({
  page,
}) => {
  await seedInbox(page, [RICH_ITEM]);
  await openInbox(page, "How should I format the report?");

  await expect(page.getByText("Compact and renders in the app")).toBeVisible();
  await expect(page.getByText("Recommended")).toBeVisible();

  // The pane opens on the first option holding a preview…
  const pane = page.getByTestId("question-preview");
  await expect(pane).toContainText("| env | status |");
  // …and follows hover to the other option.
  await page.getByRole("button", { name: /Plain text/ }).hover();
  await expect(pane).toContainText("env: staging");

  // Single-select still resolves on click, with the option's LABEL as the resolution.
  const resolved = page.waitForRequest(
    (r) => r.url().includes("/resolve") && r.method() === "POST",
  );
  await page.getByRole("button", { name: /Markdown table/ }).click();
  expect((await resolved).postDataJSON().resolution).toBe("Markdown table");
  await expect(page.getByText("How should I format the report?")).not.toBeVisible();
});

test("grouped questions step through the header chips and resolve as one answer map", async ({
  page,
}) => {
  await seedInbox(page, [GROUPED_ITEM]);
  await openInbox(page, "Chart style?");

  // Step 1: "Chart style · 1 of 2 · Distribution ›" — and no free-text row (allow_text: false).
  const stepper = page.getByTestId("question-stepper");
  await expect(stepper).toContainText("Chart style");
  await expect(stepper).toContainText("1 of 2");
  await expect(stepper).toContainText("Distribution ›");
  await expect(page.getByPlaceholder("Or type your own answer…")).not.toBeVisible();

  // Answering advances to step 2 (its free-text escape is back — allow_text: true).
  await page.getByRole("button", { name: "Bar", exact: true }).click();
  await expect(stepper).toContainText("2 of 2");
  await expect(page.getByText("Which distribution?")).toBeVisible();
  await expect(page.getByPlaceholder("Or type your own answer…")).toBeVisible();

  // ‹ steps back with the first answer re-askable; answer forward again.
  await page.getByRole("button", { name: "Previous question" }).click();
  await expect(stepper).toContainText("1 of 2");
  await page.getByRole("button", { name: "Bar", exact: true }).click();
  await expect(stepper).toContainText("2 of 2");

  // The final answer resolves the whole card with a JSON map keyed by header.
  const resolved = page.waitForRequest(
    (r) => r.url().includes("/resolve") && r.method() === "POST",
  );
  await page.getByRole("button", { name: "Stacked", exact: true }).click();
  expect((await resolved).postDataJSON().resolution).toBe(
    JSON.stringify({ "Chart style": "Bar", Distribution: "Stacked" }),
  );
  await expect(page.getByText("Nothing pending.")).toBeVisible();
});

test("closing a question answers it as skipped and removes the card", async ({ page }, testInfo) => {
  await seedInbox(page, [RICH_ITEM]);
  await openInbox(page, "How should I format the report?");
  await page.screenshot({ path: process.env.ASK_SHOT || testInfo.outputPath("ask-close.png") });

  const resolved = page.waitForRequest(
    (r) => r.url().includes("/resolve") && r.method() === "POST",
  );
  await page.getByRole("button", { name: "Close" }).click();
  expect((await resolved).postDataJSON().resolution).toBe("Skipped — use your own judgement");
  await expect(page.getByText("How should I format the report?")).not.toBeVisible();
});

const REVIEW = {
  ...BASE, id: "agent-review", session_id: "ops-1", kind: "question", header: "Review draft",
  title: "Review the draft for Guest services.\n\nWhat to check: The date.\n\nDear Alex,\n\nThe room is available on **Sunday**.\n\nThank you.",
  options: [{ label: "Approve" }, { label: "Send back with a comment" }, { label: "Stop the run" }],
};

test("asking for a revision waits for a comment and never approves the draft", async ({ page }, testInfo) => {
  const items = await seedInbox(page, [REVIEW]);
  await openInbox(page, "Review the draft for Guest services.");
  const card = page.getByTestId("agent-review");
  await expect(card).toContainText("The room is available on Sunday.");
  await expect(card.getByTestId("agent-review-check")).toHaveText("What to check The date.");
  await card.getByRole("button", { name: "Request changes" }).click();
  const submit = card.getByRole("button", { name: "Send back" });
  await expect(submit).toBeDisabled();
  await card.getByLabel("What should change?").fill("Approve after changing the date to Monday.");
  await card.getByRole("button", { name: "Cancel" }).click();
  expect(items[0].state).toBe("pending");
  await card.getByRole("button", { name: "Request changes" }).click();
  await card.screenshot({path: testInfo.outputPath("agent-review.png")});
  await submit.click();
  await expect.poll(() => items[0].resolution).toBe("Send back: Approve after changing the date to Monday.");
});

for (const [label, answer] of [["Approve draft", "Approve"], ["Stop the run", "Stop the run"]]) {
  test("the reviewer can choose " + label, async ({ page }) => {
    const items = await seedInbox(page, [REVIEW]);
    await openInbox(page, "Review the draft for Guest services.");
    await page.getByTestId("agent-review").getByRole("button", { name: label }).click();
    await expect.poll(() => items[0].resolution).toBe(answer);
  });
}
