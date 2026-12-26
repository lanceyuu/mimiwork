// Automations management — the parts of Rohit's manual pass that automations.spec.ts (run-banner +
// Back) doesn't cover: the task list, triggering a manual run (POST .../run appends a run and opens
// its live session), pausing via the enable toggle, and deleting. Seeded with one task.
import { expect } from "@playwright/test";
import { test } from "./fixtures";

async function openAutomations(page) {
  await page.goto("/");
  await page.getByTestId("account-row").click();
  await page.getByTestId("account-menu").getByRole("button", { name: "Automations", exact: true }).click();
  await expect(page.getByText("Recurring tasks MimiWork runs on a schedule.")).toBeVisible();
}

test("lists a scheduled task with its schedule and run count", async ({ page }) => {
  await openAutomations(page);
  const card = page.locator(".sched-card", { hasText: "Daily AI News" });
  await expect(card).toBeVisible();
  await expect(card).toContainText("Every day at ~5:40 PM");
  await expect(card).toContainText("last running");
});

test("Run now triggers a manual run and opens its live session", async ({ page }) => {
  await openAutomations(page);
  await page.locator(".sched-card", { hasText: "Daily AI News" }).click();
  await page.getByRole("button", { name: /Run now/ }).click();
  // The manual run opens as a session with the automation-context banner.
  const banner = page.getByTestId("run-banner");
  await expect(banner).toBeVisible();
  await expect(banner).toContainText("Daily AI News");
});

test("enable toggle pauses the task", async ({ page }) => {
  await openAutomations(page);
  await page.locator(".sched-card", { hasText: "Daily AI News" }).click();
  await expect(page.getByText(/Active, next/)).toBeVisible();
  // The checkbox is visually hidden behind a styled slider — click the label wrapper.
  await page.locator("label.switch").click();
  // The meta line specifically — the flow diagram's trigger node now says "paused" too,
  // so a loose text match hits both.
  await expect(page.locator(".conn-meta").filter({ hasText: "Paused" })).toBeVisible();
});

test("the schedule controls line up and the optional instructions wrap in a narrow window", async ({ page }) => {
  await openAutomations(page);
  await page.locator(".sched-card", { hasText: "Daily AI News" }).click();
  const trigger = page.getByTestId("flow-node-trigger");
  await trigger.click();
  const panel = page.getByTestId("flow-note");
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(panel.getByLabel("Repeat")).toBeFocused();
  const instructions = panel.getByRole("textbox", { name: /What should Mimi change/ });
  await expect(instructions).toHaveCount(0);
  const controls = panel.getByTestId("flow-trigger").locator("input, select, button");
  const bounds = await controls.evaluateAll((els) => els.map((el) => {
    const { top, height } = el.getBoundingClientRect();
    return [Math.round(top), Math.round(height)];
  }));
  expect(bounds).toHaveLength(4);
  for (const rect of bounds) expect(rect).toEqual(bounds[0]);

  await page.setViewportSize({ width: 420, height: 900 });
  await panel.getByLabel("Repeat").selectOption("wednesday");
  await panel.getByLabel("Local time").fill("08:00");
  await panel.getByRole("button", { name: "Edit instructions with Mimi" }).click();
  await expect(instructions).toBeFocused();
  for (const value of ["", "a".repeat(500)]) {
    await instructions.fill(value);
    for (const element of [instructions, panel]) {
      expect(await element.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    }
  }
  await expect(panel.getByRole("button", { name: "Discuss with Mimi" })).toBeVisible();
  await panel.getByRole("button", { name: "Close", exact: true }).click();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
});

test("delete removes the task; deleting the last one shows the empty state", async ({ page }) => {
  await openAutomations(page);
  await page.locator(".sched-card", { hasText: "Daily AI News" }).click();
  await page.getByTestId("automation-detail-delete").click();
  await page.getByTestId("confirm-accept").click(); // deleting asks now (2026-08-31)
  // Back on the list, the deleted task is gone; the other seeded task remains.
  await expect(page.locator(".sched-card", { hasText: "Daily AI News" })).toHaveCount(0);
  await expect(page.locator(".sched-card", { hasText: "Weekly CRM digest" })).toHaveCount(1);

  await page.locator(".sched-card", { hasText: "Weekly CRM digest" }).click();
  await page.getByTestId("automation-detail-delete").click();
  await page.getByTestId("confirm-accept").click();
  await expect(page.getByText(/No scheduled tasks yet/)).toBeVisible();
});

test("failed changes stay editable and a rename keeps the weekly schedule", async ({ page }, testInfo) => {
  await openAutomations(page);
  await page.setViewportSize({ width: 840, height: 660 });
  await expect(page.getByTestId("nav-automations")).not.toBeInViewport();
  await page.getByRole("searchbox", { name: "Search automations" }).fill("crm");
  await page.getByLabel("Filter automations").selectOption("paused");
  await expect(page.getByText(/No matching automations/)).toBeVisible();
  await page.getByRole("button", { name: "Show all", exact: true }).click();
  await page.locator(".sched-card", { hasText: "Weekly CRM digest" }).click();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(page.getByTestId("schedule-preview")).toHaveText("Every Monday at 09:00, local time");
  await page.getByPlaceholder("Title", { exact: true }).fill("Weekly review");
  const patches: Record<string, string>[] = [];
  await page.route("**/v1/automations/task-2", async (route) => {
    if (route.request().method() === "PATCH") {
      patches.push(route.request().postDataJSON());
      if (patches.length === 1) return route.fulfill({ json: { ok: false, error: "Try later" } });
    }
    await route.fallback();
  });
  const save = page.getByRole("button", { name: "Save", exact: true });
  await save.click();
  await expect(page.getByRole("alert")).toContainText("Try later");
  await page.screenshot({ path: testInfo.outputPath("schedule-retry.png") });
  await save.click();
  await expect(page.getByRole("heading", { name: "Weekly review" })).toBeVisible();
  expect(patches).toHaveLength(2);
  expect(patches[1]).not.toHaveProperty("cron");
});

test("one double click starts a single attempt and a failed start has a visible retry path", async ({ page }) => {
  await openAutomations(page);
  await page.locator(".sched-card", { hasText: "Weekly CRM digest" }).click();
  let starts = 0;
  await page.route("**/v1/automations/*/run", async (route) => {
    starts++;
    if (starts > 1) return route.fallback();
    await new Promise((resolve) => setTimeout(resolve, 300));
    return route.fulfill({ json: { ok: false, error: "Workspace unavailable" } });
  });
  const run = page.getByRole("button", { name: "Run now" });
  await run.dblclick();
  await expect(page.getByRole("alert")).toContainText("Workspace unavailable");
  expect(starts).toBe(1);
  await run.click();
  await expect(page.getByTestId("run-banner")).toBeVisible();
});

test("an imported monthly schedule keeps its time zone and checks file names before submission", async ({ page }) => {
  await openAutomations(page);
  const schedule = { kind: "cron", cron: "0 0 1 * *", timezone: "Europe/Brussels" };
  const bp = { mimiwork_blueprint: 1, title: "Monthly report", instructions: "Review figures", schedule };
  await page.getByTestId("import-blueprint").setInputFiles({
    name: "report.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(bp)),
  });
  await expect(page.getByTestId("schedule-preview")).toContainText("Europe/Brussels");
  const file = { name: "data.txt", mimeType: "text/plain", buffer: Buffer.from("data") };
  await page.getByTestId("auto-files").setInputFiles([file, file]);
  await expect(page.getByText(/Remove duplicate file names/)).toBeVisible();
  const form = page.getByTestId("new-automation-form");
  const create = form.getByRole("button", { name: "Create automation" });
  await expect(create).toBeDisabled();
  await form.getByRole("button", { name: "×" }).last().click();
  const posted = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith("/v1/automations"));
  await create.click();
  expect((await posted).postDataJSON()).toMatchObject({ cron: schedule.cron, timezone: schedule.timezone });
});
