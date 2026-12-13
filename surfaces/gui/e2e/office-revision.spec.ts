import { test, expect } from "./fixtures";

for (const word of [true, false]) {
  const format = word ? "Word" : "PowerPoint";
  test(`${format} review links a verified change and keeps unanswered comments available`, async ({ page }, testInfo) => {
    const ext = word ? ".docx" : ".pptx";
    const original = "Interviews" + ext;
    const revised = "Interviews revised" + ext;
    const location = word ? "Paragraph" : "Slide";
    const block = (n: number, text: string) => word
      ? `<p data-p="${n - 1}">${text}</p>`
      : `<section class="slide" data-slide="${n}"><div class="slide-no">Slide ${n}</div><p>${text}</p></section>`;
    let result = false;
    await page.route("**/v1/sessions/*/artifacts", (route) => route.fulfill({ json: {
      artifacts: (result ? [revised, original] : [original]).map((path) => ({
        name: path, path, abs_path: "/work/" + path, kind: "office", size: 4000, modified_at: 4,
      })),
    } }));
    await page.route("**/v1/sessions/*/artifacts/read?*", (route) => {
      const path = new URL(route.request().url()).searchParams.get("path")!;
      const updated = path.endsWith(revised);
      return route.fulfill({ json: {
        path, ok: true, abs_path: "/work/" + (updated ? revised : original), kind: word ? "docx" : "slides",
        content: block(1, updated ? "We interviewed 28 participants." : "We interviewed participants.")
          + block(2, "All interviews took place in Paris.") + block(3, "We used thematic analysis."),
      } });
    });
    let sent = "";
    await page.routeWebSocket(/\/ws\/session\//, (ws) => {
      const send = (type: string, data = {}) => ws.send(JSON.stringify({ type, data }));
      send("ready", { running: false });
      ws.onMessage((raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type !== "user_message") return;
        sent = msg.text;
        send("turn_start", { input: sent });
        result = true;
        send("assistant_message", { text:
          `[Review changes](artifact:${encodeURIComponent(revised)})\n1. ${location} 1, Added the sample size “28 participants”\n2. Question, Which month were the interviews conducted?`,
        });
        send("turn_done");
      });
    });
    await page.goto("/");
    await page.getByTitle("Weekly plan 1").first().click();
    await page.getByText(original).first().click();
    for (const [paragraph, comment] of [
      ["We interviewed participants.", "Add the sample size."],
      ["All interviews took place in Paris.", "Include the month."],
      ["We used thematic analysis.", "Explain the coding procedure."],
    ]) {
      await page.locator(".artifact-doc p").filter({ hasText: paragraph }).click({ position: { x: 8, y: 8 } });
      await page.getByTestId("artifact-draft-text").fill(comment);
      await page.getByTestId("artifact-draft-add").click();
    }
    await page.getByTestId("artifact-send-all").click();
    const panel = page.getByTestId("revision-review");
    await panel.getByRole("button", { name: /Review changes/ }).click();
    expect(sent).toContain("Feedback on `/work/" + original + "`");
    await expect(panel).toContainText("1 addressed, 1 needs clarification, 1 open");
    await expect(panel).toContainText("Explain the coding procedure.");
    await panel.getByRole("button", { name: location + " 1" }).click();
    await expect(page.locator(".revision-target")).toContainText("28 participants");
    await page.locator(".artifact-viewer").screenshot({ path: testInfo.outputPath(format + "-review.png") });
    await panel.getByRole("button", { name: "Reply" }).click();
    await expect(page.getByTestId("artifact-draft-text")).toHaveValue("Include the month.\n");
    await page.getByTestId("artifact-draft-text").fill("Include the month. It was May.");
    await page.getByTestId("artifact-draft-add").click();
    await expect(page.getByTestId("artifact-pin-row")).toContainText("It was May.");
  });
}
