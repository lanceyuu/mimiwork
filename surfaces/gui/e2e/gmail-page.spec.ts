import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures";

async function openConnectors(page: Page) {
  await page.goto("/");
  await page.getByTestId("account-row").click();
  await page.getByRole("button", { name: "Connectors", exact: true }).click();
}

async function connectFirstAccount(page: Page) {
  await openConnectors(page);
  await page.getByTestId("connector-gmail").getByRole("button", { name: "Connect", exact: true }).click();
  await page.getByTestId("modal-pane-manual").click();
  await page.locator(".conn-field input").first().fill("ya29.token");
  await page.getByRole("button", { name: "Connect", exact: true }).last().click();
  await expect(page.getByTestId("connector-gmail")).toContainText("rohit@gmail.com", {
    timeout: 10_000,
  });
}

test("Google sign-in adds two Gmail accounts without asking for tokens or changing the default", async ({ page }, testInfo) => {
  await openConnectors(page);
  const row = page.getByTestId("connector-gmail");
  await row.getByRole("button", { name: "Connect", exact: true }).click();
  const modal = page.getByTestId("add-connection-modal");
  const signIn = modal.getByRole("button", { name: "Sign in with Google" });
  await expect(signIn).toHaveAccessibleDescription(/saving drafts or sending email.*cloud model.*Local chat/);
  await expect(modal.locator("input")).toHaveCount(0);
  await modal.getByRole("dialog").screenshot({ path: testInfo.outputPath("gmail-sign-in.png") });
  await signIn.click();
  await expect(modal.getByRole("status")).toContainText("your browser");
  await expect(row).toContainText("rohit@gmail.com");
  await row.click();
  await page.getByTestId("add-account-btn").click();
  await expect(modal).toContainText("Add a Gmail account");
  await expect(modal.locator("input")).toHaveCount(0);
  await signIn.click();
  await expect(page.getByTestId("gmail-account-work@dlai.com")).toBeVisible();
  await expect(page.getByTestId("gmail-account-rohit@gmail.com")).toContainText("Default");
  await expect(modal).toHaveCount(0);
});

test("manual setup also keeps the first Gmail account as the default", async ({
  page,
}) => {
  await connectFirstAccount(page);
  await page.getByTestId("connector-gmail").click();
  await expect(page.getByTestId("gmail-detail")).toBeVisible();

  await page.getByTestId("add-account-btn").click();
  await page.getByTestId("modal-pane-manual").click();
  await page.locator(".conn-field input").first().fill("ya29.second");
  await page.getByRole("button", { name: "Connect", exact: true }).last().click();
  const rohit = page.getByTestId("gmail-account-rohit@gmail.com");
  const work = page.getByTestId("gmail-account-work@dlai.com");
  await expect(work).toBeVisible({ timeout: 10_000 });
  await expect(rohit).toContainText("Default");
  await expect(work).not.toContainText("Default");
  // list row summarizes the multi-account state
  await page.getByTestId("connectors-breadcrumb").click();
  await expect(page.getByTestId("connector-gmail")).toContainText("2 accounts");
});

test("Make default moves the badge; disconnecting the default repoints it", async ({
  page,
}) => {
  await connectFirstAccount(page);
  await page.getByTestId("connector-gmail").click();
  await page.getByTestId("add-account-btn").click();
  await page.getByTestId("modal-pane-manual").click();
  await page.locator(".conn-field input").first().fill("ya29.second");
  await page.getByRole("button", { name: "Connect", exact: true }).last().click();
  await expect(page.getByTestId("gmail-account-work@dlai.com")).toBeVisible({ timeout: 10_000 });

  await page.getByTestId("gmail-make-default-work@dlai.com").click();
  await expect(page.getByTestId("gmail-account-work@dlai.com")).toContainText("Default");
  await expect(page.getByTestId("gmail-account-rohit@gmail.com")).not.toContainText("Default");

  await page.getByTestId("gmail-disconnect-work@dlai.com").click();
  await expect(page.getByTestId("gmail-account-work@dlai.com")).toHaveCount(0);
  await expect(page.getByTestId("gmail-account-rohit@gmail.com")).toContainText("Default");
});

test("Never show agents: sender + label chips round-trip", async ({ page }) => {
  await connectFirstAccount(page);
  await page.getByTestId("connector-gmail").click();

  const senders = page.getByTestId("gmail-filter-senders");
  await senders.getByRole("textbox").fill("ceo@corp.com");
  await senders.getByRole("textbox").press("Enter");
  await expect(senders).toContainText("ceo@corp.com");

  const labels = page.getByTestId("gmail-filter-labels");
  await labels.getByRole("textbox").fill("Personal");
  await labels.getByRole("textbox").press("Enter");
  await expect(labels).toContainText("Personal");

  // chips survive a reload (persisted through the PATCH route, re-read on load)
  await page.reload();
  await openConnectors(page);
  await page.getByTestId("connector-gmail").click();
  await expect(page.getByTestId("gmail-filter-senders")).toContainText("ceo@corp.com");
  // remove round-trips too
  await page.getByTestId("gmail-filter-senders").getByTitle("remove").click();
  await expect(page.getByTestId("gmail-filter-senders")).not.toContainText("ceo@corp.com");
});
