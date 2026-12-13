// Model-layer roadmap item 3 (2026-07-22): the model picker stays actionable for the
// session's whole life (supersedes the 2026-07-04 lock that hid it after the first turn).
// A mid-session switch drops a persisted info marker into the transcript, and later
// messages ride the new model.
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures";

type ModelMessage = {
  model: string;
  auto_credits?: boolean;
  manual_credits?: boolean;
  task_usage?: boolean;
  daily_day?: string;
  daily_models?: string[];
  weekly_week?: string;
  weekly_models?: string[];
};

function sentMessages(page: Page) {
  return (page as Page & { userMessages: ModelMessage[] }).userMessages;
}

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
  await expect(option).toContainText("Free by default");
  await page.screenshot({ path: testInfo.outputPath("auto-menu.png") });
  await option.click();
  const credits = page.getByRole("checkbox", { name: "Allow paid models for this message" });
  await expect(credits).not.toBeChecked();
  await credits.check();
  await expect(page.locator(".composer .dd .pill")).toContainText("May use credits");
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
  const sent = sentMessages(page);
  expect(sent.map((m) => [m.model, m.auto_credits])).toEqual([
    [auto, true], [auto, undefined], [tiers[1], undefined],
  ]);
});

test("a legacy Werewolf-only allowance works at zero credits and the next message stays free on Auto", async ({ page }, testInfo) => {
  const tiers = ["puppy", "hound", "wolf", "werewolf"].map((name) => "qualitati:mimi-" + name);
  const auto = "qualitati:mimi-auto";
  const sent = sentMessages(page);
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
  await expect(page.getByText("Werewolf 1/1 free this week")).toBeVisible();
  await box.fill("Write a systematic review");
  await page.screenshot({path: testInfo.outputPath("weekly-ready.png")});
  await box.press("Enter");
  await expect(page.getByText("Werewolf 0/1 free this week")).toBeVisible();
  await box.fill("Continue");
  await box.press("Enter");
  await expect(page.getByText("Echo: Continue", { exact: false }).first()).toBeVisible();
  expect(sent.map((m) => [m.weekly_week, m.weekly_models, m.auto_credits])).toEqual([
    ["2026-12-07", ["mimi-werewolf"], undefined], [undefined, undefined, undefined],
  ]);
  expect(sent.every((m) => !m.daily_day && !m.daily_models)).toBe(true);
  await page.locator(".composer .dd .pill").filter({ hasText: "Mimi Auto" }).click();
  await page.locator(".dd-item").filter({ hasText: "Mimi Werewolf" }).click();
  await expect(page.getByText("Mimi Werewolf uses account credits.").first()).toBeVisible();
});

test("Auto and manual selections show and send only the available daily models", async ({ page }, testInfo) => {
  const tiers = ["puppy", "hound", "wolf", "werewolf"].map((name) => "qualitati:mimi-" + name);
  const auto = "qualitati:mimi-auto";
  const sent = sentMessages(page);
  await page.route("**/v1/settings", (r) => r.fulfill({
    json: {
      model: "anthropic:claude-opus-4-8", models: ["anthropic:claude-opus-4-8", ...tiers],
      model_ready: true, onboarded: true, auto_models: { [auto]: tiers },
      model_labels: { "anthropic:claude-opus-4-8": "Claude Opus 4.8", [tiers[2]]: "Mimi Wolf · powerful" },
    },
  }));
  const limits = {
    day: "2026-12-13", resets_at: "2026-12-14T00:00:00Z", max_calls: 12, max_minutes: 60, budget_usd: 1,
  };
  await page.route("**/v1/qualitati/status?site=global", (r) => r.fulfill({
    json: {
      ok: true, signed_in: true, profile: { credits: 320 },
      free_tier: {
        cap: 200, remaining: 50, resets_at: limits.resets_at,
        wolf_daily: { ...limits, limit: 5, remaining: sent.length >= 2 ? 4 : 5 },
        werewolf_daily: { ...limits, limit: 3, remaining: sent.length >= 3 ? 0 : 1 },
      },
    },
  }));
  await page.goto("/");
  const box = page.getByPlaceholder(/Ask Mimi/);
  const picker = page.locator(".composer .dd .pill");
  const choose = async (label: string) => {
    await picker.click();
    await page.locator(".dd-item").filter({ hasText: label }).click();
  };
  const send = async (message: string) => {
    await box.fill(message);
    await box.press("Enter");
    await expect(page.getByText("Echo: " + message, { exact: false }).first()).toBeVisible();
  };
  await choose("Mimi Auto");
  await expect(page.getByText("Wolf 5/5 free today", { exact: true })).toBeVisible();
  await expect(page.getByText("Werewolf 1/3 free today")).toBeVisible();
  await expect(page.getByText("Account credits: 320")).toBeVisible();
  await send("Summarize my notes");
  await picker.click();
  await expect(page.locator(".dd-item").filter({ hasText: "Mimi Wolf" })).toContainText("5/5 free today");
  await expect(page.locator(".dd-item").filter({ hasText: "Mimi Werewolf" })).toContainText("1/3 free today");
  await page.screenshot({path: testInfo.outputPath("model-allowances.png")});
  await page.setViewportSize({ width: 900, height: 740 });
  const balances = page.locator(".dd-menu .dd-badge").filter({ hasText: /free today/ });
  await expect(balances).toHaveCount(2);
  for (const badge of await balances.all()) await expect(badge).toBeInViewport({ ratio: 1 });
  await page.screenshot({path: testInfo.outputPath("model-allowances-narrow.png")});
  await page.locator(".dd-item").filter({ hasText: "Mimi Wolf" }).click();
  await expect(picker).toContainText("5/5 free today");
  await send("Compare these accounts");
  await expect(picker).toContainText("4/5 free today");
  await choose("Mimi Werewolf");
  await expect(picker).toContainText("1/3 free today");
  await send("Cross-check the reports");
  await expect(picker).toContainText("0/3 free, uses credits");
  await expect(page.getByText("Free tasks reset daily at 00:00 UTC.")).toBeVisible();
  await expect(picker.locator(".dd-badge")).toBeInViewport({ ratio: 1 });
  await page.screenshot({path: testInfo.outputPath("model-allowances-used.png")});
  await box.fill("Continue with free models");
  await box.press("Enter");
  await expect(box).toHaveValue("Continue with free models");
  await page.getByRole("button", { name: "Continue with Auto for free" }).click();
  await expect(box).toHaveValue("Continue with free models");
  await send("Continue with free models");
  expect(sent.every((m) => m.daily_day === limits.day && !m.weekly_week && !m.weekly_models)).toBe(true);
  expect(sent.map((m) => [m.model, m.daily_models])).toEqual([
    [auto, ["mimi-wolf", "mimi-werewolf"]], [tiers[2], ["mimi-wolf"]],
    [tiers[3], ["mimi-werewolf"]], [auto, ["mimi-wolf"]],
  ]);
  await choose("Mimi Werewolf");
  const approve = page.getByRole("checkbox", { name: "Use credits for this message" });
  await approve.check();
  await send("Review the reports again");
  expect(sent[4]).toMatchObject({ manual_credits: true, task_usage: true, model: tiers[3] });
  expect(sent[4].auto_credits).toBeUndefined();
  expect(sent[4].daily_day).toBeUndefined();
  await expect(approve).not.toBeChecked();
  await box.fill("Use another task");
  await box.press("Enter");
  await expect(box).toHaveValue("Use another task");
  expect(sent).toHaveLength(5);
  await box.fill("Check my allowance again");
  await approve.check();
  await box.press("Enter");
  await expect(page.getByText("Could not check the free allowance")).toBeVisible();
  await expect(box).toHaveValue("Check my allowance again");
  await expect(approve).not.toBeChecked();
  const receipt = page.locator(".notice").filter({hasText: "1.25 credits spent."});
  await expect(receipt).toHaveCount(1);
  await page.screenshot({path: testInfo.outputPath("paid-receipt.png")});
  await receipt.getByRole("button", { name: "Activity" }).click();
  await expect(page.getByText("Activity", { exact: true }).first()).toBeVisible();
});

test("a new Mimi chat starts on Auto and keeps a manual draft while its free count is unknown", async ({ page }, testInfo) => {
  const auto = "qualitati:mimi-auto";
  const tiers = ["puppy", "hound", "wolf", "werewolf"].map((name) => "qualitati:mimi-" + name);
  const sent = sentMessages(page);
  await page.route("**/v1/health", (r) => r.fulfill({ json: { status: "ok", default_workspace: null, model: auto } }));
  await page.route("**/v1/settings", (r) => r.fulfill({ json: {
    model: tiers[0], chat_model: auto, models: tiers, auto_models: { [auto]: tiers },
    model_ready: true, onboarded: true, model_labels: { [auto]: "Mimi Auto" },
  } }));
  const limits = {
    day: "2026-12-13", resets_at: "2026-12-14T00:00:00Z", max_calls: 12, max_minutes: 60, budget_usd: 1,
  };
  let online = true;
  await page.route("**/v1/qualitati/status?site=global", (r) => r.fulfill({ json: {
    ok: true, signed_in: true, free_tier: online ? {
      cap: 200, remaining: 150, resets_at: limits.resets_at,
      wolf_daily: { ...limits, limit: 5, remaining: 5 },
      werewolf_daily: { ...limits, limit: 3, remaining: 3 },
    } : null,
  } }));
  await page.goto("/");
  const picker = page.locator(".composer .dd .pill");
  await expect(picker).toContainText("Mimi Auto");
  await expect(page.getByText("Werewolf 3/3 free today")).toBeVisible();
  await picker.click();
  const menu = page.locator(".dd-menu.dd-with-badges");
  await expect(menu).toContainText("5/5 free today");
  await expect(menu).toContainText("3/3 free today");
  await menu.screenshot({path: testInfo.outputPath("daily-models.png")});
  online = false;
  await menu.locator(".dd-item").filter({hasText: "Mimi Wolf"}).click();
  await expect(picker).toContainText("Check allowance");
  const box = page.getByPlaceholder(/Ask Mimi/);
  await box.fill("Check the workbook");
  await box.press("Enter");
  await expect(box).toHaveValue("Check the workbook");
  expect(sent).toHaveLength(0);
  online = true;
  await page.locator(".composer-wrap").getByRole("button", {name: "Retry", exact: true}).click();
  await expect(picker).toContainText("5/5 free today");
  await box.press("Enter");
  await expect.poll(() => sent[0]?.daily_models).toEqual(["mimi-wolf"]);
  expect(sent[0]?.daily_day).toBe(limits.day);
});
