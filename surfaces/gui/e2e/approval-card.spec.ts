// §35 (UX-018): approval cards speak the transcript's language. Routine workspace writes
// are a compact ROW (humanized title, inline args-preview, short "Always allow" with the
// full rule on hover); everything else is a full card — shell titles with the model's
// description, external actions wear the leaves-this-Mac note. No "PERMISSION REQUIRED"
// kicker, no raw args dump, no solid-fill buttons.
import { expect } from "@playwright/test";
import { test } from "./fixtures";

test("routine write → compact row: humanized title, inline preview, Allow resolves", async ({
  page,
}) => {
  await page.goto("/");
  const box = page.getByPlaceholder(/Ask Mimi/);
  await box.fill("please write a file");
  await page.getByRole("button", { name: "Send" }).click();

  const row = page.getByTestId("approval-row");
  await expect(row).toContainText("Write fetch_data.py");
  await expect(row).not.toContainText(/permission required/i);
  await expect(row.getByRole("button", { name: "Yes, always", exact: true })).toHaveAttribute(
    "title",
    /for this session/,
  );

  // Preview expands INLINE from the tool args — the file doesn't exist yet.
  await row.getByText("preview ▾").click();
  await expect(row).toContainText("import json");
  await row.getByText("show all 6 lines").click();
  await expect(row).toContainText("done = True");

  await page.screenshot({ path: "test-results/ux018-compact-row.png", fullPage: false });

  await row.getByRole("button", { name: "Yes", exact: true }).click();
  await expect(page.getByText(/Done via write_file/)).toBeVisible();
});

test("a step that always asks takes no standing yes, from the button or the key", async ({ page }) => {
  await page.goto("/");
  await page.getByPlaceholder(/Ask Mimi/).fill("please change the project settings");
  await page.getByRole("button", { name: "Send" }).click();

  const row = page.getByTestId("approval-row");
  await expect(row).toContainText("it always asks, in every mode");
  await expect(row.getByRole("button", { name: "Yes, always", exact: true })).toHaveCount(0);
  await page.keyboard.press("a"); // would allow every later file write as well
  await page.keyboard.press("y");
  await expect(page.getByText("Done via write_file [decision=once]")).toBeVisible();
});

test("run_shell → full card: description title, command preview, stays-on-this-Mac note", async ({
  page,
}) => {
  await page.goto("/");
  const box = page.getByPlaceholder(/Ask Mimi/);
  await box.fill("please run a tool");
  await page.getByRole("button", { name: "Send" }).click();

  // The mocked proposal has no description → plain "Run a command" title; the command is
  // the preview; the reason still renders; the scope note replaces the old badge.
  await expect(page.getByText("Run a command").last()).toBeVisible();
  await expect(page.getByText("runs on this computer").last()).toBeVisible();
  await expect(page.getByText("The coworker wants to run a command.").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Yes, always for this command" }).last()).toBeVisible();
  await expect(page.getByText(/local action/)).toHaveCount(0);

  await page.screenshot({ path: "test-results/ux018-shell-card.png", fullPage: false });

  await page.getByRole("button", { name: "Yes", exact: true }).last().click();
  await expect(page.getByText("The command ran; 1 file found.")).toBeVisible();
});

test("a one-paragraph digest send is clamped to a card, expandable in place", async ({
  page,
}) => {
  await page.goto("/");
  const box = page.getByPlaceholder(/Ask Mimi/);
  await box.fill("post the long digest");
  await page.getByRole("button", { name: "Send" }).click();

  // The message rides in a clamped preview box — not an unbounded quote wall.
  const prev = page.locator(".approval-prev");
  await expect(prev).toBeVisible();
  await expect(prev).toContainText("aisuite — last 24 hours");
  const clampedHeight = (await prev.boundingBox())!.height;
  expect(clampedHeight).toBeLessThan(200);

  await page.screenshot({ path: "test-results/send-digest-clamped.png", fullPage: false });

  // Expands in place, and can collapse back.
  await prev.getByText("show the full message").click();
  expect((await prev.boundingBox())!.height).toBeGreaterThan(clampedHeight);
  await expect(prev.getByText("show less")).toBeVisible();
});

// Owner ask 2026-09-29: Mimi can draw. The card shows the words the picture is drawn from
// and says that they leave the computer; the transcript then names the file, not the tool.
test("drawing a picture → the card shows the description and where it goes", async ({ page }) => {
  await page.goto("/");
  const box = page.getByPlaceholder(/Ask Mimi/);
  await box.fill("please draw a picture");
  await page.getByRole("button", { name: "Send" }).click();

  await expect(page.getByText("Draw a picture — ").last()).toBeVisible();
  await expect(page.getByText("dog-ad.png").last()).toBeVisible();
  await expect(page.getByText(/fluffy white Coton de Tuléar/).last()).toBeVisible();
  await expect(page.getByText("the description goes to QualiTaTi").last()).toBeVisible();
  await expect(page.getByText(/generate_image/)).toHaveCount(0);
  await page.screenshot({ path: "test-results/draw-a-picture-card.png", fullPage: false });

  await page.getByRole("button", { name: "Yes", exact: true }).last().click();
  await expect(page.getByText(/Done via generate_image/)).toBeVisible();
});
