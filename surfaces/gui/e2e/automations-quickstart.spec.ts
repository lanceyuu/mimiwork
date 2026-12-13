// The Automations quickstart (UX-DECISIONS §29): ONE template system — the former onboarding
// recipe (role templates, connect rows, lazy cloud sign-in, §25 consent) merged into the page's
// "Start from a template" grid. Cards carry §27's connector-dot vocabulary; picking one expands
// the configure card. The `ob-*` testids moved here with the machinery.
import { expect } from "@playwright/test";
import { test } from "./fixtures";

async function openAutomations(page) {
  await page.goto("/");
  await page.getByTestId("account-row").click();
  await page.getByTestId("account-menu").getByRole("button", { name: "Automations", exact: true }).click();
  await expect(page.getByText("Recurring tasks MimiWork runs on a schedule.")).toBeVisible();
}

// The fixtures seed one task, so the quickstart isn't on the bare list — surface it via the
// "+ New automation" toggle (empty state shows it without the toggle; covered indirectly by
// the delete test in automations-manage.spec.ts).
async function openQuickstart(page) {
  await openAutomations(page);
  await page.getByRole("button", { name: "+ New automation" }).click();
  await expect(page.getByText("Start from a template")).toBeVisible();
}

test("role recipe: unconnected rows point at the Connectors page; connecting unlocks the recipe", async ({
  page,
}) => {
  await openQuickstart(page);

  // Pipeline digest: Slack is connected in fixtures, HubSpot isn't. No recipe form yet.
  await page.getByTestId("qs-template-pipeline").click();
  const cfg = page.getByTestId("qs-configure");
  await expect(cfg).toContainText("Set up");
  await expect(cfg).toContainText("Pipeline digest");
  await expect(cfg.getByText("✓ Connected").first()).toBeVisible();
  await expect(page.getByTestId("ob-recipe")).toHaveCount(0);
  await expect(page.getByTestId("ob-create")).toBeDisabled();
  await expect(page.getByTestId("ob-create-hint")).toContainText("Connect HubSpot");
  // No in-place broker connect any more — the row points at the Connectors page.
  await expect(page.getByTestId("ob-connect-hubspot")).toContainText(
    "Connect it from the Connectors page",
  );

  // Connect HubSpot manually from the Connectors page, then come back.
  await page.getByTestId("account-row").click();
  await page.getByRole("button", { name: "Connectors", exact: true }).click();
  await page.getByTestId("connector-hubspot").getByRole("button", { name: "Connect" }).click();
  await page.getByPlaceholder("pat-…").fill("pat-na1-token");
  await page.getByRole("button", { name: "Connect", exact: true }).last().click();
  await expect(page.getByTestId("connector-hubspot")).toContainText("Acme Inc", { timeout: 10_000 });

  await openQuickstart(page);
  await page.getByTestId("qs-template-pipeline").click();
  await expect(page.getByTestId("ob-recipe")).toBeVisible({ timeout: 15_000 });

  // Connected but no channel → the gate names the missing piece (tester catch 2026-07-12).
  await expect(page.getByTestId("ob-create-hint")).toContainText("Pick a channel");

  // Channel picked BY NAME; §25 consent pre-checked; create lands on the task's detail with
  // the standing grant listed.
  const chan = page.locator('[data-testid="ob-channel"] input');
  await chan.click();
  await page.getByTestId("channel-suggestions").getByText("#ocw-test").click();
  await expect(chan).toHaveValue("#ocw-test");
  await expect(page.getByTestId("ob-consent")).toBeChecked();
  await page.getByTestId("ob-create").click();

  await expect(page.getByRole("button", { name: /Run now/ })).toBeVisible();
  await expect(page.getByText("Pipeline digest").first()).toBeVisible();
  await expect(page.getByTestId("task-grants")).toContainText("send_message");
});

test("read-only recipe (Morning brief) carries disclosure, not a grant", async ({ page }) => {
  await openQuickstart(page);
  await page.getByTestId("qs-template-brief").click();

  // Calendar + Gmail rows; no consent checkbox anywhere — reads never gate.
  await expect(page.getByText("Today's meetings and gaps")).toBeVisible();
  await expect(page.getByText("What arrived overnight")).toBeVisible();
  await expect(page.getByTestId("ob-consent")).toHaveCount(0);
});

test("no-connection template: When is editable and create opens the detail", async ({ page }) => {
  await openQuickstart(page);
  // The card says so on its face.
  await expect(page.getByTestId("qs-template-news")).toContainText("No connections needed");
  await page.getByTestId("qs-template-news").click();

  // No connect rows, no consent — just When (day × time) and an enabled Create.
  await expect(page.getByTestId("ob-consent")).toHaveCount(0);
  const recipe = page.getByTestId("ob-recipe");
  await expect(recipe.getByLabel("Repeat")).toHaveValue("daily");
  await expect(recipe.getByTestId("schedule-preview")).toContainText("Every day at 08:00");
  await expect(page.getByTestId("ob-create")).toBeEnabled();
  await page.getByTestId("ob-create").click();

  await expect(page.getByRole("button", { name: /Run now/ })).toBeVisible();
  await expect(page.getByText("Morning news briefing").first()).toBeVisible();
});

test("folder cleanup needs a chosen folder and saves the exact midnight schedule", async ({ page }, testInfo) => {
  await openQuickstart(page);
  await expect(page.getByTestId("qs-template-github")).toContainText("GitHub");
  await expect(page.getByTestId("qs-template-github")).toContainText("Slack");
  await page.getByTestId("qs-template-cleanup").click();
  const setup = page.getByTestId("qs-configure");
  const create = setup.getByTestId("ob-create");
  await expect(create).toBeDisabled();
  await expect(setup.getByTestId("ob-create-hint")).toContainText("Choose the folder");
  await setup.getByRole("button", { name: "Choose folder…" }).click();
  await expect(setup).toContainText("/tmp/picked-folder");
  await setup.getByLabel("Repeat").selectOption("sunday");
  await setup.getByTestId("auto-time").fill("");
  await expect(create).toBeDisabled();
  await setup.getByTestId("auto-time").fill("00:05");
  await expect(setup.getByTestId("schedule-preview")).toContainText("Every Sunday at 00:05");
  await setup.scrollIntoViewIfNeeded();
  await page.screenshot({path: testInfo.outputPath("folder-setup.png")});
  const sent = page.waitForRequest(r => r.url().endsWith("/v1/automations") && r.method() === "POST");
  await create.click();
  expect((await sent).postDataJSON()).toMatchObject({
    workspace: "/tmp/picked-folder", cron: "5 0 * * 0", permissions: [],
  });
});

test("a chosen folder never carries into a different template", async ({ page }) => {
  await openQuickstart(page);
  await page.getByTestId("qs-template-cleanup").click();
  const setup = page.getByTestId("qs-configure");
  await setup.getByRole("button", { name: "Choose folder…" }).click();
  await expect(setup).toContainText("/tmp/picked-folder");
  await page.getByTestId("qs-template-news").click();
  await expect(setup).not.toContainText("/tmp/picked-folder");
  const sent = page.waitForRequest(r => r.url().endsWith("/v1/automations") && r.method() === "POST");
  await setup.getByTestId("ob-create").click();
  expect((await sent).postDataJSON()).not.toHaveProperty("workspace");
});
