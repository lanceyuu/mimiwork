// Model-layer roadmap item 3 (2026-07-22): the model picker stays actionable for the
// session's whole life (supersedes the 2026-07-04 lock that hid it after the first turn).
// A mid-session switch drops a persisted info marker into the transcript, and later
// messages ride the new model.
import { expect } from "@playwright/test";
import { test } from "./fixtures";

test("mid-session model switch shows the marker and later turns use the new model", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByText("Draft the launch note").first().click();
  const box = page.getByPlaceholder(/Ask Mimi/);
  await box.fill("hello there");
  await box.press("Enter");
  await expect(page.getByText("Echo: hello there", { exact: false }).first()).toBeVisible();

  // The picker is still in the composer after the first turn (the old lock hid it).
  const picker = page.locator(".dd").filter({ hasText: "Claude Opus 4.8" });
  await expect(picker).toBeVisible();
  await picker.locator(".pill").click();
  await page.locator(".dd-item").filter({ hasText: "GPT-5.5" }).click();

  // The switch marker lands in the transcript…
  await expect(page.getByText(/Model switched to gpt-5.5/).first()).toBeVisible();

  // …and the next message carries the new model (the fixture echoes it back).
  await box.fill("after the switch");
  await box.press("Enter");
  await expect(
    page.getByText("Echo: after the switch [model=gpt-5.5]", { exact: false }).first(),
  ).toBeVisible();
});

test("Mimi Auto sends one credit opt-in and returns to a fixed tier on request", async ({ page }, testInfo) => {
  const tiers = ["puppy", "hound", "wolf", "werewolf"].map((name) => "qualitati:mimi-" + name);
  const auto = "qualitati:mimi-auto";
  await page.route("**/v1/settings", (r) => r.fulfill({
    json: {
      model: "anthropic:claude-opus-4-8", models: ["anthropic:claude-opus-4-8", ...tiers],
      model_ready: true, onboarded: true, auto_models: { [auto]: tiers },
      model_labels: {
        [auto]: "Mimi Auto",
        "anthropic:claude-opus-4-8": "Claude Opus 4.8", [tiers[0]]: "Mimi Puppy",
        [tiers[1]]: "Mimi Hound", [tiers[2]]: "Mimi Wolf", [tiers[3]]: "Mimi Werewolf",
      },
    },
  }));
  await page.goto("/");
  const box = page.getByPlaceholder(/Ask Mimi/);
  const picker = page.locator(".composer .dd").filter({ hasText: "Claude Opus 4.8" });
  await picker.locator(".pill").click();
  const option = page.locator(".dd-item").filter({ hasText: "Mimi Auto" });
  await expect(option).toContainText("Puppy or Hound by default and when paid credits run out");
  await page.screenshot({ path: testInfo.outputPath("auto-menu.png") });
  await option.click();
  const credits = page.getByRole("checkbox", { name: "Allow paid models for this message" });
  await expect(credits).not.toBeChecked();
  await credits.check();
  await box.fill("Check the workbook");
  await page.screenshot({ path: testInfo.outputPath("auto-credits.png") });
  await box.press("Enter");
  await expect(page.getByText("Echo: Check the workbook", { exact: false }).first()).toBeVisible();
  await expect(credits).not.toBeChecked();
  await box.fill("Read my notes");
  await box.press("Enter");
  await expect(page.getByText("Echo: Read my notes", { exact: false }).first()).toBeVisible();
  await page.locator(".composer .dd .pill").filter({ hasText: "Mimi Auto" }).click();
  await page.locator(".dd-item").filter({ hasText: "Mimi Hound" }).click();
  await expect(credits).toHaveCount(0);
  await box.fill("Thanks");
  await box.press("Enter");
  await expect(page.getByText("Echo: Thanks", { exact: false }).first()).toBeVisible();
  const sent = (page as unknown as { userMessages: {model: string; auto_credits?: boolean}[] }).userMessages;
  expect(sent.map((m) => [m.model, m.auto_credits])).toEqual([
    [auto, true], [auto, undefined], [tiers[1], undefined],
  ]);
});

test("the weekly task works at zero credits and the next message stays free on Auto", async ({ page }, testInfo) => {
  const tiers = ["puppy", "hound", "wolf", "werewolf"].map((name) => "qualitati:mimi-" + name);
  const auto = "qualitati:mimi-auto";
  const sent = (page as unknown as { userMessages: {model: string; weekly_week?: string; auto_credits?: boolean}[] }).userMessages;
  await page.route("**/v1/settings", (r) => r.fulfill({
    json: {
      model: "anthropic:claude-opus-4-8", models: ["anthropic:claude-opus-4-8", ...tiers],
      model_ready: true, onboarded: true, auto_models: { [auto]: tiers },
      model_labels: {
        [auto]: "Mimi Auto", "anthropic:claude-opus-4-8": "Claude Opus 4.8",
        [tiers[0]]: "Mimi Puppy", [tiers[1]]: "Mimi Hound", [tiers[2]]: "Mimi Wolf", [tiers[3]]: "Mimi Werewolf",
      },
    },
  }));
  await page.route("**/v1/qualitati/status?site=global", (r) => r.fulfill({
    json: {
      ok: true, signed_in: true, profile: { credits: 0 },
      free_tier: {
        cap: 200, remaining: 50, resets_at: "2026-12-14T00:00:00Z",
        werewolf_weekly: {
          week: "2026-12-07", remaining: sent.length ? 0 : 1, resets_at: "2026-12-14T00:00:00Z",
          max_calls: 12, max_minutes: 60, budget_usd: 1,
        },
      },
    },
  }));
  await page.goto("/");
  const box = page.getByPlaceholder(/Ask Mimi/);
  await page.locator(".composer .dd .pill").filter({ hasText: "Claude Opus 4.8" }).click();
  await page.locator(".dd-item").filter({ hasText: "Mimi Auto" }).click();
  await expect(page.getByText("One free Werewolf task available this week.", { exact: false }).first()).toBeVisible();
  await box.fill("Write a systematic review");
  await page.screenshot({path: testInfo.outputPath("weekly-ready.png")});
  await box.press("Enter");
  await expect(page.getByText("Free Werewolf task resets Monday at 00:00 UTC.").first()).toBeVisible();
  await box.fill("Continue");
  await box.press("Enter");
  await expect(page.getByText("Echo: Continue", { exact: false }).first()).toBeVisible();
  expect(sent.map((m) => [m.weekly_week, m.auto_credits])).toEqual([
    ["2026-12-07", undefined], [undefined, undefined],
  ]);
  await page.locator(".composer .dd .pill").filter({ hasText: "Mimi Auto" }).click();
  await page.locator(".dd-item").filter({ hasText: "Mimi Werewolf" }).click();
  await expect(page.getByText("Mimi Werewolf uses account credits.").first()).toBeVisible();
});
