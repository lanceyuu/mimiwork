import { test, expect } from "./fixtures";
import type { Page } from "@playwright/test";

async function openControls(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Attach", exact: true }).click();
  await page.getByRole("button", { name: "Browser and computer" }).click();
}

test("only an explicit choice shares one window and Stop stays available with the panel hidden", async ({ page }, testInfo) => {
  const calls: string[] = [];
  let enabled = false;
  const target = { app: "Notes", title: "Workshop outline", id: "w-3" };
  await page.route("**/v1/sessions/*/computer/windows", (route) => {
    expect(route.request().headers()["x-mimiwork-window"]).toBe("user");
    calls.push("list");
    return route.fulfill({ json: { windows: [target] } });
  });
  await page.route("**/v1/sessions/*/computer", (route) => {
    const req = route.request();
    if (req.method() === "POST") {
      expect(req.headers()["x-mimiwork-window"]).toBe("user");
      const id = req.postDataJSON().window_id;
      enabled = !!id;
      calls.push(id);
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ json: { supported: true, enabled, ...target, window_id: enabled ? target.id : "" } });
  });
  await openControls(page);
  const panel = page.getByTestId("computer-controls");
  await expect(panel).toContainText("Each screenshot");
  expect(calls).toEqual([]);
  await panel.getByRole("button", { name: "Choose a window" }).click();
  const share = panel.getByRole("button", { name: "Share window" });
  await expect(share).toBeDisabled();
  await panel.getByRole("combobox").selectOption(target.id);
  await expect(share).toBeEnabled();
  expect(calls).toEqual(["list"]);
  await page.screenshot({ path: testInfo.outputPath("window-picker.png"), animations: "disabled" });
  await share.click();
  const banner = page.getByTestId("computer-sharing");
  await expect(banner).toContainText("Workshop outline");
  await page.getByRole("button", { name: "Hide side panel" }).click();
  const box = page.locator(".composer textarea");
  await box.fill("Please inspect my shared window");
  await box.press("Enter");
  await expect(page.getByText("Allow once", { exact: true })).toBeVisible();
  await expect(page.getByText("✓ approved", { exact: true })).toHaveCount(0);
  await page.getByText("Send a window screenshot to the model").last().click();
  await page.keyboard.press("a");
  await page.keyboard.press("y");
  await page.screenshot({ path: testInfo.outputPath("screenshot-approval.png"), animations: "disabled" });
  await page.getByRole("button", { name: "Allow once" }).click();
  await expect(page.getByText("Done via computer_screenshot [decision=once]")).toBeVisible();
  await box.fill("Please inspect my shared window again");
  await box.press("Enter");
  await page.getByRole("button", { name: "Deny", exact: true }).click();
  await expect(page.getByText("Understood — skipped it.")).toBeVisible();
  await banner.getByRole("button", { name: "Stop sharing" }).click();
  await expect(banner).toHaveCount(0);
  expect(calls).toEqual(["list", "w-3", ""]);
});

test("browser status and close stay with the chat that owns the window", async ({ page }) => {
  let open = true;
  let session = "";
  await page.route("**/v1/browser/*?*", (route) => {
    const url = new URL(route.request().url());
    const id = url.searchParams.get("session_id") || "";
    expect(id).not.toBe("");
    if (!session) session = id;
    if (url.pathname.endsWith("/close")) {
      expect(id).toBe(session);
      open = false;
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ json: { available: true, open: open && id === session, title: "Conference programme" } });
  });
  await openControls(page);
  const browser = page.getByTestId("browser-controls");
  await expect(browser).toContainText("Conference programme");
  await browser.getByRole("button", { name: "Close browser" }).click();
  await expect(browser).toContainText("Ask Mimi to open");
  open = true;
  await browser.getByRole("button", { name: "Refresh browser status" }).click();
  await expect(browser).toContainText("Conference programme");
  const toggle = page.getByTestId("access-section").getByRole("switch").first();
  open = false;
  await toggle.click();
  await expect(browser).toHaveCount(0);
  open = true;
  await toggle.click();
  await expect(browser).toContainText("Conference programme");
  await page.getByTitle("Weekly plan 1").click();
  await page.getByTestId("access-toggle").click();
  await expect(browser).toContainText("Ask Mimi to open");
  await expect(browser).not.toContainText("Conference programme");
});
