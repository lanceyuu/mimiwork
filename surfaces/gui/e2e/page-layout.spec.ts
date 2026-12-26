import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";

// At the minimum desktop size the webview exposes about 654 × 427 CSS pixels at 150% zoom.
const desktop = { width: 1360, height: 900 };
const compact = { width: 654, height: 427 };
test.use({ viewport: desktop, reducedMotion: "reduce" });

async function openPage(page: Page, name: string | RegExp) {
  await page.getByTestId("account-row").click();
  await page.getByTestId("account-menu").getByRole("button", { name, exact: true }).click();
}

async function checkLayout(page: Page) {
  for (const viewport of [desktop, { width: 980, height: 640 }, compact]) {
    await page.setViewportSize(viewport);
    // Allow the sidebar to collapse and canvas observers to run. The file viewer and
    // the diagram are intentionally pannable. Their containing pages must always fit.
    await expect.poll(() => page.evaluate(() => {
      const issues: string[] = [];
      const panes = ".surface-frame, .surface-frame main, .page-subnav, .page-subnav + div, .main-scroll, .mail-reader-pane, .mail-list-pane, .flow-note, textarea";
      for (const pane of document.querySelectorAll(panes)) {
        if (pane.scrollWidth > pane.clientWidth + 2) issues.push("horizontal overflow in " + pane.className);
        if (getComputedStyle(pane).overflowY === "hidden" && pane.scrollHeight > pane.clientHeight + 2)
          issues.push("unreachable content in " + pane.className);
      }
      for (const el of document.querySelectorAll(".surface-frame :is(input, select, button, textarea), .composer textarea")) {
        const rect = el.getBoundingClientRect();
        if (!rect.width || el.closest(".sr-only, .react-flow__viewport")) continue;
        const name = el.getAttribute("data-testid") ?? el.textContent?.slice(0, 30);
        if (rect.left < -1 || rect.right > innerWidth + 1) issues.push("off screen: " + name);
        if (el.matches("select, input[type=time]") && rect.height < 30) issues.push("short field: " + name);
      }
      return issues;
    }), { message: "Window width " + viewport.width }).toEqual([]);
  }
  await page.setViewportSize(desktop);
}

test("chat, projects, activity and keyboard shortcuts fit a short window", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".composer textarea")).toBeVisible();
  await checkLayout(page);
  await page.setViewportSize(compact);
  await page.locator(".main-scroll").evaluate(el => { el.scrollTop = 0; });
  await expect(page.locator(".intro h1")).toBeInViewport({ ratio: 0.99 });
  await page.setViewportSize(desktop);
  await page.getByTestId("projects-new").click();
  await expect(page.getByTestId("project-name")).toBeVisible();
  await checkLayout(page);
  await openPage(page, "Activity");
  await expect(page.getByTestId("activity-empty")).toBeVisible();
  await checkLayout(page);
  await page.keyboard.press("?");
  await page.setViewportSize(compact);
  await expect(page.getByTestId("shortcuts-sheet").getByRole("dialog")).toBeInViewport({ ratio: 0.99 });
});

test("every file action stays in reach when the editor opens", async ({ page }) => {
  await page.route("**/v1/workspace/tree*", route => route.fulfill({ json: {
    root: "/work", path: ".", root_label: "Reports", entries: [{ name: "report.md", path: "report.md", type: "file", size: 1200 }],
  } }));
  await page.route("**/v1/workspace/read*", route => route.fulfill({ json: {
    path: "report.md", content: "Weekly report", full_path: "/work/report.md", total_lines: 1,
  } }));
  await page.goto("/");
  await openPage(page, "Files");
  await page.getByTestId("workspace-entry-report.md").click();
  await page.getByTestId("workspace-edit-btn").click();
  await checkLayout(page);
  await page.setViewportSize(compact);
  await expect(page.getByTestId("workspace-versions-btn")).toBeInViewport({ ratio: 0.99 });
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.getByTestId("workspace-edit-btn")).toBeVisible();
});

test("the Inbox channel field leaves space for Set and Mail actions line up", async ({ page }) => {
  await page.goto("/");
  await openPage(page, /Inbox/);
  await page.getByTestId("inbox-tab-configure").click();
  const routing = page.getByTestId("inbox-mirror-card");
  await expect(routing).toBeVisible();
  await checkLayout(page);
  await page.setViewportSize(compact);
  const channel = await routing.locator("input").boundingBox();
  const set = await routing.getByRole("button", { name: "Set" }).boundingBox();
  expect(channel!.x + channel!.width).toBeLessThan(set!.x);
  await page.setViewportSize(desktop);
  await page.getByTestId("nav-mail").click();
  await page.getByTestId("mail-row").first().click();
  await checkLayout(page);
  await page.setViewportSize(compact);
  const yes = await page.getByTestId("mail-sorting-yes").boundingBox();
  const no = await page.getByTestId("mail-sorting-no").boundingBox();
  expect(yes!.height).toBeCloseTo(no!.height, 0);
});

test("all Settings and Connectors sections stay reachable with More expanded", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("ocw.flag.personas", "1"));
  await page.goto("/");
  await openPage(page, "Settings");
  await page.getByTestId("settings-more").click();
  const nav = page.locator(".page-subnav");
  for (const name of ["General", "Models", "Instructions", "Skills", "Voice input", "Memory", "Transfer guide", "Personas"]) {
    await test.step(name, async () => {
      await page.setViewportSize(compact);
      await nav.getByRole("button", { name, exact: true }).click();
      await checkLayout(page);
    });
  }
  await page.locator('[data-testid^="persona-configure-"]').first().click();
  await checkLayout(page);
  await openPage(page, "Connectors");
  for (const tab of ["connectors", "agents", "mcp"]) {
    await page.getByTestId("connectors-tab-" + tab).click();
    await checkLayout(page);
  }
});

test("Apps, Agents and Automations keep their controls and diagram in view", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("nav-apps").click();
  await page.getByTestId("app-starter-translator").getByText("Add").click();
  await page.getByTestId("app-improve").click();
  await checkLayout(page);
  await page.getByTestId("nav-agents").click();
  await page.getByTestId("agent-pattern-sequence").click();
  const nodes = page.getByTestId("agent-canvas").locator(".ag-node");
  await expect(nodes).toHaveCount(3);
  await page.setViewportSize(compact);
  for (const node of await nodes.all()) await expect(node).toBeInViewport({ ratio: 0.95 });
  await page.getByTestId("agent-add-coding").click();
  await expect(page.getByTestId("node-agent")).toBeVisible();
  await checkLayout(page);
  await page.getByTestId("nav-automations").click();
  await page.locator(".sched-card").first().click();
  await page.getByTestId("flow-node-trigger").click();
  await checkLayout(page);
});

test("long Settings labels wrap and right-to-left chat stays inside the window", async ({ page }) => {
  await page.goto("/");
  await openPage(page, "Settings");
  await page.getByTestId("settings-more").click();
  await page.setViewportSize(compact);
  for (const language of ["de", "no", "ar"]) {
    await page.getByTestId("lang-" + language).click();
    await expect.poll(() => page.locator(".page-subnav").evaluate(nav => nav.scrollWidth - nav.clientWidth)).toBe(0);
  }
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await page.locator(".surface-back-btn").click();
  await page.locator(".composer textarea").fill("please write a file");
  await page.locator(".composer textarea").press("Enter");
  await expect(page.getByTestId("approval-row")).toBeVisible();
  await expect.poll(() => page.evaluate(() => {
    const chat = document.querySelector(".main-scroll")!;
    return [document.documentElement.scrollWidth - innerWidth, chat.scrollWidth - chat.clientWidth];
  })).toEqual([0, 0]);
});
