import { test, expect } from "./fixtures";
import type { Page } from "@playwright/test";

async function delayHistory(page: Page, additional = false) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const url = "**/v1/sessions/wp-1/messages";
  await page.route(url, async (route) => {
    await gate;
    await route.fulfill({ json: { messages: [
      { role: "user", content: "Opening conversation" },
      ...(additional ? [{ role: "user", content: "please run a tool", ts: Date.now() / 1000 }] : []),
    ] } });
  });
  const requested = page.waitForRequest(url);
  await page.goto("/");
  await page.getByTitle("Weekly plan 1").first().click();
  await requested;
  return async () => {
    const received = page.waitForResponse(url);
    release();
    await (await received).finished();
  };
}

test("a delayed history response keeps the live approval and restores earlier messages", async ({ page }) => {
  const deliver = await delayHistory(page, true);
  const input = page.getByPlaceholder(/Ask Mimi/);
  await input.fill("please run a tool");
  await input.press("Enter");
  await expect(page.getByTestId("turn-head")).toBeVisible();
  await deliver();
  await expect(page.getByText("Opening conversation", { exact: true })).toBeVisible();
  await expect(page.getByTestId("turn-head")).toBeVisible();
  await expect(page.getByText("please run a tool", { exact: true })).toHaveCount(1);
});

test("switching conversations while history loads never displays the wrong messages", async ({ page }) => {
  const deliver = await delayHistory(page);
  await page.route("**/v1/sessions/wp-2/messages", (route) => route.fulfill({
    json: { messages: [{ role: "user", content: "Current conversation" }] },
  }));
  await page.getByTitle("Weekly plan 2").first().click();
  await expect(page.getByText("Current conversation", { exact: true })).toBeVisible();
  await deliver();
  const input = page.getByPlaceholder(/Ask Mimi/);
  await input.fill("new message");
  await input.press("Enter");
  await expect(page.getByText(/Echo: new message/)).toBeVisible();
  await expect(page.getByText("Current conversation", { exact: true })).toBeVisible();
  await expect(page.getByText("Opening conversation", { exact: true })).toHaveCount(0);
});

test("opening a session keeps a message written during loading even without a live echo", async ({ page }) => {
  const deliver = await delayHistory(page, true);
  await deliver();
  await expect(page.getByText("Opening conversation", { exact: true })).toBeVisible();
  await expect(page.getByText("please run a tool", { exact: true })).toBeVisible({ timeout: 2000 });
});

test("late Inbox and unattended replies from another chat cannot change this chat's approvals", async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const inbox = /\/v1\/inbox\?session_id=wp-1&state=pending/;
  const mode = "**/v1/sessions/wp-1/unattended";
  await page.route(inbox, async route => {
    await gate;
    await route.fulfill({ json: { items: [{
      id: "another-question", session_id: "wp-1", kind: "question", state: "pending",
      title: "Where should I save the other plan?", body: "", options: ["Home", "Work"],
    }] } });
  });
  await page.route(mode, async route => {
    await gate;
    await route.fulfill({ json: { unattended: true } });
  });
  await page.goto("/");
  const requests = Promise.all([page.waitForRequest(inbox), page.waitForRequest(mode)]);
  await page.getByTitle("Weekly plan 1").first().click();
  await requests;
  const ready = page.waitForResponse("**/v1/sessions/wp-2/unattended");
  await page.getByTitle("Weekly plan 2").first().click();
  await (await ready).finished();
  const late = Promise.all([page.waitForResponse(inbox), page.waitForResponse(mode)]);
  release();
  await Promise.all((await late).map(r => r.finished()));
  await page.getByRole("button", { name: "Mode", exact: true }).click();
  await expect(page.getByRole("switch", { name: "Send approvals to the Inbox" })).toHaveAttribute("aria-checked", "false", { timeout: 1500 });
  await expect(page.getByText("Where should I save the other plan?")).toHaveCount(0, { timeout: 1500 });
});
