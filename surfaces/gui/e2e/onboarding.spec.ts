// First-run onboarding (UX-DECISIONS §24 → §29 → §39): model → your tools → go.
// §39: step 1 is a provider GALLERY (cards wear their own state; a card opens its key
// form inside a fixed-height swap region; Test verifies, SAVES, and returns) and step 2
// is a two-state tools page (why-paragraph + sign-in → mini connector gallery with live
// one-click connects). Entered here via the REPLAY path (Settings ▸ Appearance ▸ "Run
// setup again") — which is itself under test.
import { expect } from "@playwright/test";
import { test } from "./fixtures";

async function openOnboarding(page) {
  await page.goto("/");
  await page.getByTestId("account-row").click();
  await page.getByTestId("account-menu").getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Run setup again" }).click();
  // The language comes first (owner ask 2026-09-17) — nine choices, English preselected.
  await expect(page.getByTestId("ob-step-language")).toBeVisible();
  await expect(page.getByTestId("ob-lang-ja")).toBeVisible();
  await page.getByTestId("ob-continue-language").click();
  await expect(page.getByTestId("ob-step-model")).toBeVisible();
  // Step 0 leads with the QualiTaTi account (owner ask 2026-08-29); the provider
  // gallery these specs exercise lives behind the own-key link.
  await expect(page.getByTestId("ob-qualitati")).toBeVisible();
  await page.getByTestId("ob-byok").click();
  await expect(page.getByTestId("ob-provider-gallery")).toBeVisible();
}

for (const [writable, remember, exit] of [
  [false, false, "ob-starter-summarize"],
  [false, false, "ob-start"],
  [true, false, "ob-starter-tidy"],
  [true, true, "ob-start"],
] as const) {
  test(`setup grants the chosen access and remembers only on request (${exit}, edit ${writable}, remember ${remember})`, async ({ page }) => {
    const defaults: unknown[] = [];
    const grants: unknown[] = [];
    await page.route("**/v1/settings/default-folder", (route) => {
      defaults.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true } });
    });
    await page.route("**/v1/sessions/*/roots", (route) => {
      if (route.request().method() === "POST") grants.push(route.request().postDataJSON());
      return route.fallback();
    });
    await openOnboarding(page);
    await page.getByTestId("ob-continue").click();
    await page.getByTestId("ob-continue-tools").click();
    await page.getByTestId("ob-pick-folder").click();
    await expect(page.getByTestId("ob-folder-writable")).not.toBeChecked();
    if (writable) await page.getByTestId("ob-folder-writable").check();
    if (remember) await page.getByTestId("ob-folder-remember").check();
    await page.getByTestId(exit).click();
    await expect(page.getByTestId("onboarding")).toHaveCount(0);
    expect(grants).toEqual([{ path: "/tmp/picked-folder", writable, starter: true }]);
    expect(defaults).toEqual(remember ? [{ path: "/tmp/picked-folder", writable: true }] : []);
    const folder = page.locator(".root-row").filter({ hasText: "picked-folder" });
    await expect(folder).toContainText(writable ? "Read-write" : "Read-only");
    if (exit === "ob-starter-summarize") {
      await expect(page.locator(".composer textarea")).toHaveValue(/give me a short overview/);
    }
  });
}

test("provider gallery: cards wear their state; Next arms off stored credentials", async ({
  page,
}) => {
  await openOnboarding(page);

  // Every card carries its own status with zero clicks (the 2026-07-16 confusion —
  // "is OpenAI already connected?" — is answered by the gallery itself).
  await expect(page.getByTestId("ob-provider-openai")).toContainText("✓ Connected");
  await expect(page.getByTestId("ob-provider-anthropic")).toContainText("✓ Connected");
  await expect(page.getByTestId("ob-provider-zai")).toContainText("Not set up");
  await expect(page.getByTestId("ob-provider-ollama")).toContainText("No key needed");
  // Recognition-first order: anthropic before openai before the OpenAI-compat tail.
  const names = await page
    .getByTestId("ob-provider-gallery")
    .locator("[data-testid^=ob-provider-]")
    .evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")));
  expect(names.indexOf("ob-provider-anthropic")).toBeLessThan(names.indexOf("ob-provider-openai"));
  expect(names.indexOf("ob-provider-openai")).toBeLessThan(names.indexOf("ob-provider-zai"));

  // A configured provider already arms Next — no form visit required.
  await expect(page.getByTestId("ob-continue")).toBeEnabled();
  await page.getByTestId("ob-continue").click();
  await expect(page.getByTestId("ob-step-tools")).toBeVisible();
});

test("key form: Test verifies, saves, and returns to the gallery with the ✓", async ({
  page,
}) => {
  await openOnboarding(page);

  await page.getByTestId("ob-provider-zai").click();
  // The header stays put (§39 fixed frame): the welcome headline is still on screen.
  await expect(page.getByRole("heading", { name: "Welcome to MimiWork" })).toBeVisible();
  // Optional endpoint is a quiet disclosure with no explainer copy (owner call 2026-07-18).
  await expect(page.getByTestId("ob-field-base_url")).toHaveCount(0);
  await page.getByTestId("ob-endpoint-link").click();
  await expect(page.getByTestId("ob-field-base_url")).toHaveValue(/api\.z\.ai/);

  // Bad key: the error is a line, not a navigation.
  await page.getByTestId("ob-field-api_key").fill("bad-key");
  await page.getByTestId("ob-test").click();
  await expect(page.getByText("Invalid API key.")).toBeVisible();

  // Good key: state lands IN the field ("✓ Tested & saved" pill), then the form
  // auto-returns to the gallery where the Z AI card now wears its ✓.
  await page.getByTestId("ob-field-api_key").fill("zk-good");
  await page.getByTestId("ob-test").click();
  await expect(page.getByTestId("ob-saved-pill")).toBeVisible();
  await expect(page.getByTestId("ob-provider-zai")).toContainText("✓ Connected", {
    timeout: 5_000,
  });
  await expect(page.getByTestId("ob-continue")).toBeEnabled();
});

test("key form: revisiting a connected provider shows the in-field saved state; drafts survive switching", async ({
  page,
}) => {
  await openOnboarding(page);

  // Revisit a configured provider: green in-field pill + masked placeholder — the old
  // empty-password-field-reads-as-not-set-up trap (owner complaint 2026-07-16) is gone.
  await page.getByTestId("ob-provider-openai").click();
  await expect(page.getByTestId("ob-saved-pill")).toBeVisible();
  await expect(page.getByTestId("ob-field-api_key")).toHaveAttribute("placeholder", "••••••••");

  // Typed-but-unsaved input survives a peek at another provider (drafts).
  await page.getByTestId("ob-back").click();
  await page.getByTestId("ob-provider-zai").click();
  await page.getByTestId("ob-field-api_key").fill("zk-draft");
  await page.getByTestId("ob-back").click();
  await page.getByTestId("ob-provider-openai").click();
  await expect(page.getByTestId("ob-saved-pill")).toBeVisible();
  await page.getByTestId("ob-back").click();
  await page.getByTestId("ob-provider-zai").click();
  await expect(page.getByTestId("ob-field-api_key")).toHaveValue("zk-draft");

  // Next from a dirty form auto-verifies and saves first (2026-07-12: no hidden
  // Test-then-Continue two-step), then advances.
  await page.getByTestId("ob-field-api_key").fill("zk-good");
  await page.getByTestId("ob-continue").click();
  await expect(page.getByTestId("ob-step-tools")).toBeVisible();
});

test("tools page: informational rows, no sign-in gate, Next always armed", async ({
  page,
}) => {
  await openOnboarding(page);
  await page.getByTestId("ob-continue").click();
  await expect(page.getByTestId("ob-step-tools")).toBeVisible();

  // The page shows what connectors unlock; connecting happens later from the
  // Connectors page with the user's own credentials (no cloud broker).
  await expect(page.getByText("Chat can only advise")).toBeVisible();
  await expect(page.getByTestId("ob-tool-outlook")).toContainText("Stay on top of email");
  await expect(page.getByTestId("ob-tool-outlook").getByRole("button")).toHaveCount(0);
  await expect(page.getByText("Connect them when you need them")).toBeVisible();
  await expect(page.getByText("Sign in for one-click connections")).toHaveCount(0);

  await expect(page.getByTestId("ob-continue-tools")).toBeEnabled();
  await page.getByTestId("ob-continue-tools").click();

  // First-task handoff: the quiet automation CTA lands on the Automations quickstart.
  await expect(page.getByTestId("ob-step-first-task")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Give Mimi her first task" })).toBeVisible();
  await page.getByTestId("ob-cta-automation").click();
  await expect(page.getByTestId("onboarding")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Automations" })).toBeVisible();
});

test("tools page skips cleanly; blank session lands with the panel open", async ({
  page,
}) => {
  await openOnboarding(page);
  await page.getByTestId("ob-continue").click();
  await page.getByTestId("ob-continue-tools").click();
  await expect(page.getByTestId("ob-step-first-task")).toBeVisible();
  await page.getByTestId("ob-start").click();
  await expect(page.getByTestId("onboarding")).toHaveCount(0);
  // §32: "Start working" lands with the rail's Access section expanded (the drawer is gone).
  await expect(page.getByRole("region", { name: "Session access" })).toBeVisible();
});
