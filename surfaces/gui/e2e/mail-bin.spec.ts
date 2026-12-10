import { test, expect } from "./fixtures";
import type { Page } from "@playwright/test";

// The bin (owner ask 2026-12-10): what was deleted can be looked through and put back.
// And drafting ahead: Mimi writes a first draft for mail that needs a reply, once asked to.

async function openMail(page: Page) {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto("/");
  await page.getByTestId("nav-mail").click();
  await expect(page.getByTestId("mail-row")).toHaveCount(3);
}

test("a deleted conversation is found under Bin and can be put back in the inbox", async ({ page }, testInfo) => {
  await openMail(page);
  await page.getByTestId("mail-sorting-no").click();
  const rows = page.getByTestId("mail-row");
  await rows.filter({ hasText: "Your invoice for October" }).click();
  await page.getByTestId("mail-bin").click();
  await expect(rows).toHaveCount(2);

  await page.getByTestId("mail-tab-bin").click();
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("Your invoice for October");
  await expect(rows.last()).toContainText("Last chance: half price");
  await rows.first().click();
  await expect(page.getByTestId("mail-restore")).toBeVisible();
  // Not a conversation in the inbox, so there is nothing to archive or bin again.
  await expect(page.getByTestId("mail-bin")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("mail-bin.png") });

  await page.getByTestId("mail-restore").click();
  await expect(page.getByTestId("mail-notice")).toHaveText("Moved back to the inbox.");
  await expect(rows).toHaveCount(1);
  await page.getByTestId("mail-tab-all").click();
  await expect(rows).toHaveCount(3);
  await expect(rows.filter({ hasText: "Your invoice for October" })).toHaveCount(1);
});

test("drafting ahead waits for sorting, and once on a reply is waiting under Drafts", async ({ page }, testInfo) => {
  await openMail(page);
  await page.getByTestId("mail-sorting-no").click();
  await page.getByTestId("mail-sorting").click();
  const drafting = page.getByTestId("mail-drafting-switch");
  await expect(drafting).toBeDisabled();
  await expect(page.getByTestId("mail-settings")).toContainText("Turn on sorting first");

  await page.getByTestId("mail-sorting-switch").click();
  // The panel is opened afresh when sorting changes, so the switch is looked up again.
  await expect(page.getByTestId("mail-drafting-switch")).toBeEnabled();
  await page.getByTestId("mail-drafting-switch").click();
  await expect(page.getByTestId("mail-drafting-switch")).toBeChecked();
  await expect(page.getByTestId("mail-settings")).toContainText("Nothing is sent until you press Send.");
  await page.screenshot({ path: testInfo.outputPath("mail-drafting-settings.png") });
  await page.getByTestId("mail-settings-close").click();

  await page.getByTestId("mail-tab-drafts").click();
  await expect(page.getByTestId("mail-tab-drafts")).toContainText("1");
  await page.getByTestId("mail-row").click();
  await expect(page.getByTestId("mail-reader")).toContainText("[confirm the room]");
  await page.screenshot({ path: testInfo.outputPath("mail-drafted-reply.png") });
});
