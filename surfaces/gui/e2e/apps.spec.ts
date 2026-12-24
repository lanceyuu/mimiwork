import { test, expect } from "./fixtures";

// Apps (spec 2026-09-03): a sidebar section like Automations. Adding a starter opens it
// running in its own frame; the frame is sandboxed with scripts only — never same-origin.

test("a starter becomes an app that runs in a sandboxed frame, and appears in the sidebar", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("nav-apps").click();
  await expect(page.getByTestId("apps-empty")).toBeVisible();

  // The gallery is grouped by category and each template says what you get.
  const gallery = page.getByTestId("apps-gallery");
  await expect(gallery).toContainText("Writing");
  await expect(gallery).toContainText("Teaching");
  await page.getByTestId("app-starter-translator").getByText("Add").click();
  const frame = page.getByTestId("app-frame");
  await expect(frame).toBeVisible();
  await expect(frame).toHaveAttribute("sandbox", "allow-scripts allow-forms allow-modals allow-downloads");
  await expect(page.getByTestId("app-title")).toHaveText("Translator");
  // The opening line and a chip to try.
  await expect(page.getByTestId("app-intro")).toContainText("Paste the text");
  await expect(page.getByTestId("app-chip")).toHaveText("Into French");
  await expect(page.getByTestId("ask-log")).toContainText("Model calls");
  const shortcut = page.getByTestId("apps-band").getByRole("button", { name: "Translator", exact: true });
  await expect(shortcut).toHaveText("Translator");
  await expect(shortcut.locator("svg")).toBeVisible();

  // Back to the overview: the card is there, delete asks first.
  await page.getByLabel("Back to apps").click();
  await expect(page.getByTestId("apps-empty")).toHaveCount(0);
  await page.getByTestId("app-card-delete").first().click();
  await expect(page.getByTestId("confirm-dialog")).toContainText("Translator");
  await page.getByTestId("confirm-accept").click();
  await expect(page.getByTestId("apps-empty")).toBeVisible();
});

test("describing an app opens a conversation under the mimi-apps skill", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("nav-apps").click();
  await page.getByTestId("apps-wish").fill("a flashcard drill for French verbs");
  await page.getByTestId("apps-build-go").click();
  await expect(page.getByText("Build me an app: a flashcard drill for French verbs", { exact: true })).toBeVisible();
});

// WebKit calls every mistake in a sandboxed page "Script error." unless the script is loaded the
// way AppFrame loads it, so this has to hold in both engines.
test("an imported app that breaks names the mistake and the line, and one click asks Mimi to fix it", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("nav-apps").click();
  const html = '<html><body>\n<button id="go">Count</button>\n<script>\nlet n = 0;\ngo.onclick = () => {\n  n += addUp();\n};\n</script></body></html>';
  await page.getByTestId("apps-import-file").setInputFiles({ name: "Tally.mimiapp.html", mimeType: "text/html", buffer: Buffer.from(html) });
  await expect(page.getByTestId("app-title")).toHaveText("Tally");
  await expect(page.getByTestId("app-fault")).toHaveCount(0);
  await page.frameLocator('[data-testid="app-frame"]').getByText("Count").click();
  await expect(page.getByTestId("app-fault")).toContainText(/ReferenceError: .*addUp/);
  await page.getByText("Ask Mimi to fix it").click();
  await expect(page.getByText(/^Fix Tally: ReferenceError: .*addUp/)).toBeVisible();
});

test("template discovery, changing models and renaming preserve work, copying starts fresh", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("nav-apps").click();
  await page.getByRole("button", { name: "Check a budget" }).click();
  await expect(page.getByTestId("apps-wish")).toHaveValue(/expenses/);
  const search = page.getByRole("searchbox", { name: "Search apps" });
  await search.fill("translator");
  await page.getByLabel("Template category").selectOption("Teaching");
  await expect(page.getByText("No matches.", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Show all", exact: true }).click();
  const starter = page.getByTestId("app-starter-translator");
  await starter.getByText("How it works").click();
  await expect(starter).toContainText("choose the language");
  await starter.getByText("Add", { exact: true }).click();
  const content = page.frameLocator('[data-testid="app-frame"]').locator("textarea");
  await content.fill("Keep these words.");
  const model = page.getByTestId("app-model");
  const target = await model.locator("option").nth(1).getAttribute("value");
  await model.selectOption({ index: 1 });
  await expect(model).toHaveValue(target!);
  await page.getByTestId("app-title").click();
  await page.getByLabel("App name").fill("Translation desk");
  await page.getByLabel("App name").press("Enter");
  await expect(page.getByTestId("app-title")).toHaveText("Translation desk");
  await expect(content).toHaveValue("Keep these words.");
  await page.getByTestId("app-duplicate").click();
  await expect(page.getByTestId("app-title")).toHaveText("Translation desk (copy)");
  await expect(model).toHaveValue(target!);
  await expect(content).toHaveValue("");
  await page.getByTestId("app-improve").click();
  await page.getByText("Add a copy button for the result").click();
  await expect(page.getByTestId("app-note-text")).toHaveValue("Add a copy button for the result");
});
