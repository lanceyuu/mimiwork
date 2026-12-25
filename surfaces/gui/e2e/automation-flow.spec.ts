import { test, expect } from "./fixtures";

// The flow diagram's nodes are buttons: a click opens the node's panel (rename, remove,
// change the schedule, ask Mimi…). This runs in a real browser on purpose — pointer
// capture once retargeted every node click to the svg, invisibly to jsdom (2026-09-02).

test("clicking a node opens its panel; the schedule node edits in place", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("nav-automations").click();
  await page.getByText("Daily AI News").first().click();
  await page.getByTestId("automation-flow").waitFor();

  await page.getByTestId("flow-node-step-0").click();
  const panel = page.getByTestId("flow-note");
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId("flow-rename")).toBeVisible();

  await page.getByTestId("flow-node-trigger").click();
  await expect(page.getByTestId("flow-trigger")).toBeVisible();

  await page.getByTestId("flow-node-agent").click();
  await expect(page.getByTestId("flow-model")).toBeVisible();
});

test("many steps wrap onto new rows and keep their size, in a narrow window too", async ({ page }) => {
  // As one row scaled to the panel, the words of six steps were a few pixels high.
  const steps = ["Search the web", "Read each page", "Check the dates", "Compare with last week", "Write a report", "Save it as a PDF"];
  await page.goto("/");
  await page.getByTestId("nav-automations").click();
  await page.getByText("Daily AI News").first().click();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("textbox").filter({ hasText: "Fetch the latest AI news" }).fill(steps.map((s, i) => `${i + 1}. ${s}`).join("\n"));
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByTestId("flow-node-step-5")).toHaveText("Save it as a PDF");
  for (const width of [1280, 760]) {
    await page.setViewportSize({ width, height: 900 });
    const boxes = await page.locator(".story-card").evaluateAll((cards) => cards.map((c) => c.getBoundingClientRect().toJSON()));
    expect(boxes).toHaveLength(8);
    expect(new Set(boxes.map((b) => Math.round(b.y))).size).toBeGreaterThan(1);
    for (const b of boxes) {
      expect(b.width).toBeGreaterThan(150);
      expect(b.right).toBeLessThanOrEqual(width);
    }
  }
});
