// Settings ▸ Models key flows on the shared provider gallery (§39 components, UX-021 page):
// bad key fails in place, a passing Test auto-saves and slides home to the gallery where the
// card wears its ✓. Providers are seeded in three states (OpenAI configured+used, Anthropic
// configured-unused, Z AI unconfigured w/ a prefilled endpoint behind the disclosure). The
// mock's /verify fails on a key containing "bad"; POST /v1/providers flips `configured`.
import { expect } from "@playwright/test";
import { test } from "./fixtures";

async function openModels(page) {
  await page.goto("/");
  await page.getByTestId("account-row").click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Models", exact: true }).click();
  await expect(page.getByTestId("set-provider-openai")).toBeVisible();
}

test("Test with a bad key fails in place; a good key saves and returns to the gallery", async ({
  page,
}) => {
  await openModels(page);
  await page.getByTestId("set-provider-zai").click();

  await page.getByTestId("set-field-api_key").fill("sk-bad-key");
  await page.getByTestId("set-test").click();
  await expect(page.getByText("Invalid API key.")).toBeVisible();

  // A good key: Test verifies AND saves (§39) — the in-field pill confirms, then the form
  // slides home and the card wears its ✓.
  await page.getByTestId("set-field-api_key").fill("sk-glm-realkey");
  await page.getByTestId("set-test").click();
  await expect(page.getByTestId("set-saved-pill")).toContainText("Tested & saved");
  await expect(page.getByTestId("set-provider-zai")).toContainText("✓ Connected", {
    timeout: 5_000,
  });

  // State-restore regression (owner catch 2026-07-19): revisiting the just-saved provider
  // must show the masked placeholder + saved pill — never the typed key restored as a draft
  // (the auto-return used to stash the saved key and replay it on the next open).
  await page.getByTestId("set-provider-zai").click();
  await expect(page.getByTestId("set-field-api_key")).toHaveValue("");
  await expect(page.getByTestId("set-field-api_key")).toHaveAttribute("placeholder", "••••••••");
  await expect(page.getByTestId("set-saved-pill")).toContainText("Tested & saved");
});

test("a configured provider's form opens with the saved state, no plaintext key", async ({
  page,
}) => {
  await openModels(page);
  await page.getByTestId("set-provider-openai").click();
  // Stored credentials show as the in-field saved pill + masked placeholder — never the key.
  await expect(page.getByTestId("set-saved-pill")).toContainText("Tested & saved");
  await expect(page.getByTestId("set-field-api_key")).toHaveValue("");
  await expect(page.getByTestId("set-field-api_key")).toHaveAttribute("placeholder", "••••••••");
});

test("refreshing available models keeps saved choices and lets people select new ones", async ({ page }, testInfo) => {
  const provider = {
    name: "ollama", title: "Ollama", needs_key: false, configured: true, model_refresh: true,
    fields: [], values: {}, suggested_models: ["old-model"],
  };
  await page.route("**/v1/providers", (route) => route.fulfill({ json: [
    provider, { ...provider, name: "vertex", title: "Vertex", model_refresh: false },
    { ...provider, name: "openai", title: "OpenAI", needs_key: true, configured: false },
  ] }));
  const settings = {
    model: "ollama:llama3.2:3b", models: ["ollama:llama3.2:3b", "ollama:local-analysis"],
    model_ready: true, onboarded: true,
  };
  await page.route("**/v1/settings", (route) => route.fulfill({ json: settings }));
  await page.route("**/v1/settings/models/add", (route) => {
    settings.models.push(route.request().postDataJSON().model);
    return route.fulfill({ json: { ok: true, ...settings } });
  });
  let success = true;
  const models = [
    "llama3.2:3b", "gemma3:12b", "qwen3:8b", "qwen3-coder:30b", "mistral:7b",
    "deepseek-r1:8b", "llama3.1:8b", "gemma3:4b", "phi4:14b", "qwen3:14b",
  ];
  await page.route("**/v1/providers/ollama/models/refresh", (route) => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().postData()).toBeNull();
    return route.fulfill({ json: success ? {ok: true, models} : {ok: false, models: [], error: "Ollama is offline."} });
  });
  await openModels(page);
  const refresh = page.getByRole("button", { name: "Refresh models" });
  for (const id of ["openai", "vertex"]) {
    await page.getByTestId("set-provider-" + id).click();
    await expect(refresh).toHaveCount(0);
    await page.getByTestId("set-back").click();
  }
  await page.getByTestId("set-provider-ollama").click();
  await expect(page.getByText("old-model", {exact: true})).toBeVisible();
  await refresh.click();
  await expect(page.getByText("Found 10 models.")).toBeVisible();
  await expect(page.getByTestId("mlist-more")).toHaveText("Show more");
  await expect(page.locator(".mlist-row").filter({hasText: "local-analysis"})).toContainText("Saved");
  await expect(page.locator(".mlist-row").filter({hasText: "llama3.2:3b"})).not.toContainText("Saved");
  await expect(page.getByText("old-model", {exact: true})).toHaveCount(0);
  await expect(page.getByLabel("llama3.2:3b")).toBeChecked();
  await expect(page.getByLabel("llama3.2:3b")).toBeDisabled();
  await expect(page.getByLabel("local-analysis")).toBeChecked();
  expect(settings.models).toHaveLength(2);
  await page.getByTestId("provider-models").screenshot({ path: testInfo.outputPath("provider-models.png") });
  await page.getByRole("searchbox", { name: "Filter models" }).fill("PHI");
  await page.getByLabel("phi4:14b").click();
  await expect(page.getByLabel("phi4:14b")).toBeChecked();
  expect(settings.models.at(-1)).toBe("ollama:phi4:14b");
  await page.getByTestId("set-back").click();
  await page.getByTestId("set-provider-ollama").click();
  await expect(page.getByLabel("gemma3:12b")).toBeVisible();
  success = false;
  await refresh.click();
  await expect(page.getByRole("alert")).toContainText("Ollama is offline. Keeping the previous list.");
  await expect(page.getByLabel("gemma3:12b")).toBeVisible();
  await expect(page.getByLabel("phi4:14b")).toBeChecked();
});

test("non-secret fields blur-save on a configured provider (ollama endpoint)", async ({
  page,
}) => {
  // Owner-hit 2026-07-23 (as the thinking-budget field, since folded into a default):
  // the Test button was the form's only save path — typing into a non-secret field and
  // leaving Settings silently discarded it. Blur now saves.
  await openModels(page);
  await page.getByTestId("set-provider-ollama").click();
  const endpoint = page.getByTestId("set-field-base_url");
  await endpoint.fill("http://127.0.0.1:9999");
  await endpoint.blur();
  await expect(page.getByTestId("set-field-saved-base_url")).toBeVisible();

  // Leave and come back: the value survived (served from the provider's stored values).
  await page.getByTestId("set-back").click();
  await page.getByTestId("set-provider-ollama").click();
  await expect(page.getByTestId("set-field-base_url")).toHaveValue("http://127.0.0.1:9999");
});
