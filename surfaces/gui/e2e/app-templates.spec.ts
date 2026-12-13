import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect } from "./fixtures";

// Load the shipped pages in the actual frame. Only the sidecar and the model are simulated.
const root = join(dirname(fileURLToPath(import.meta.url)), "../../../coworker/apps/starters");
const templates = readdirSync(root).filter((file) => file.endsWith(".mimiapp.html")).map((file) => {
  const packed = readFileSync(join(root, file), "utf8");
  const block = packed.match(/<script type="application\/json" id="mimi-app">([\s\S]*?)<\/script>/)!;
  return { ...JSON.parse(block[1]), name: file.split(".")[0], html: packed.replace(block[0], "") };
});
const answers: Record<string, unknown> = {
  flashcards: [{ q: "Sample result", a: "Answer" }],
  "rubric-grader": { rows: [{ criterion: "Clarity", score: 3, max: 4, feedback: "Sample result" }], note: "Clear." },
  "interview-coder": [{ code: "Sample result", quote: "I like this.", note: "Preference" }],
  "survey-previewer": [{ question: "Why?", better: "Sample result", issue: "Ambiguous", options: [] }],
};

for (const { name } of templates) {
  test(`the bundled ${name} template guides empty input and handles a request`, async ({ page }, testInfo) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/v1/apps/builtin", (route) => route.fulfill({ json: templates }));
    let asks = 0;
    await page.route("**/v1/apps/*/ask", (route) => {
      asks++;
      const text = answers[name] ? JSON.stringify(answers[name]) : "Sample result";
      return route.fulfill({ json: { ok: true, text } });
    });
    await page.goto("/");
    await page.getByTestId("nav-apps").click();
    const card = page.getByTestId("app-starter-" + name);
    await expect(card).toBeAttached();
    if (name === "flashcards") await page.screenshot({ path: testInfo.outputPath("app-templates.png") });
    await card.getByRole("button", { name: "Add", exact: true }).click();
    const frame = page.frameLocator('[data-testid="app-frame"]');
    if (name === "radio") {
      // Do not request or play a live stream.
      await frame.locator("#askBtn").click();
      await expect(frame.locator("#note")).toContainText("Describe");
      expect(asks).toBe(0);
    } else {
      await frame.locator("#go").click();
      await expect(frame.locator("#status")).toHaveText(/Add|Paste/);
      expect(asks).toBe(0);
      if (name === "rubric-grader") {
        await frame.locator("#rubric").fill("Clarity, 4 points.");
        await frame.locator("#go").click();
        await expect(frame.locator("#status")).toContainText("student work");
      }
      const input = frame.locator(name === "rubric-grader" ? "#work" : "#src");
      await input.fill("I like this.");
      await input.press("Control+Enter");
      await expect(frame.locator(name === "flashcards" ? "#card" : "#out")).toContainText("Sample result");
      expect(asks).toBe(1);
      if (name === "translator") {
        await page.setViewportSize({ width: 820, height: 680 });
        await expect(page.getByTestId("nav-apps")).not.toBeInViewport();
        await expect(frame.locator("#hist")).toContainText("I like this.");
        await page.screenshot({ path: testInfo.outputPath("app-translator.png") });
        expect(await page.getByTestId("app-page").evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
      }
    }
    expect(errors).toEqual([]);
  });
}
