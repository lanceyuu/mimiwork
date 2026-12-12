import { expect, test } from "./fixtures";

test("returning from Settings restores the draft and file only in their original conversation", async ({ page }) => {
  await page.goto("/");
  const first = page.getByTitle("Weekly plan 1");
  const second = page.getByTitle("Weekly plan 2");
  const box = page.locator(".composer textarea");
  const chips = page.locator(".composer-wrap .attach-chip");
  await first.click();
  await box.fill("Summarize the meeting");
  await page.locator('.composer input[type="file"]').setInputFiles({
    name: "notes.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("Meeting notes"),
  });
  await expect(chips).toContainText("notes.txt");
  await page.getByTestId("account-row").click();
  await page.getByTestId("account-menu").getByRole("button", { name: "Settings" }).click();
  await page.getByTestId("surface-back").click();
  await expect(box).toHaveValue("Summarize the meeting");
  await expect(chips).toContainText("notes.txt");

  await second.click();
  await expect(box).toHaveValue("");
  await expect(chips).toHaveCount(0);
  await box.fill("Prepare my agenda");
  await first.click();
  await expect(box).toHaveValue("Summarize the meeting");
  await expect(chips).toContainText("notes.txt");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("[attachments=notes.txt:text]")).toBeVisible();
  await second.click();
  await expect(box).toHaveValue("Prepare my agenda");
  await expect(chips).toHaveCount(0);
  await first.click();
  await expect(box).toHaveValue("");
  await expect(chips).toHaveCount(0);
});

test("Enter advances the tour without sending the starter prompt", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("account-row").click();
  await page.getByTestId("account-menu").getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Run setup again" }).click();
  await page.getByTestId("ob-continue-language").click();
  await page.getByTestId("ob-byok").click();
  await page.getByTestId("ob-continue").click();
  await page.getByTestId("ob-continue-tools").click();
  await page.getByTestId("ob-starter-email").click();
  const box = page.locator(".composer textarea");
  await expect(page.getByTestId("tour-step-composer")).toBeVisible();
  await expect(box).toHaveValue(/Help me draft an email/);
  await box.press("Enter");
  await expect(page.getByTestId("tour-step-composer")).toHaveCount(0);
  await page.getByTestId("tour-skip").click();
  await expect(box).toHaveValue(/Help me draft an email/);
  await expect(page.getByText(/Echo: Help me draft/)).toHaveCount(0);
});
