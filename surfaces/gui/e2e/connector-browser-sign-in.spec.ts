import { type Page } from "@playwright/test";
import { expect, test } from "./fixtures";

async function openConnectors(page: Page) {
  await page.goto("/");
  await page.getByTestId("account-row").click();
  await page.getByRole("button", { name: "Connectors", exact: true }).click();
}

const common = {
  auth: "oauth", available: true, browser_auth: true, browser_configured: true,
  brand_color: "#611f69", fields: [{ key: "access_token", secret: true, label: "Token" }],
  instructions: [], tools: [], allowed_users: [], connected: false, enabled: false,
};

test("Slack connects in the browser and offers sending without listener controls", async ({ page }) => {
  let connected = false;
  await page.route("**/v1/connectors", (route) => route.fulfill({ json: { connectors: [{
    ...common, name: "slack", title: "Slack", logo: "slack", connected, enabled: connected,
    two_way: !connected, channels: !connected, mode: connected ? "browser" : "",
    account: connected ? "Dana, Team Alpha" : null,
    tools: [{ name: "slack_send_message", label: "Send a message", kind: "write", enabled: true }],
  }] } }));
  await page.route("**/v1/connectors/slack/browser-connect", (route) => {
    expect(route.request().method()).toBe("POST");
    return route.fulfill({ json: { ok: true, flow_id: "alpha" } });
  });
  await page.route("**/v1/connectors/slack/browser-connect/alpha", (route) => {
    expect(route.request().method()).toBe("GET");
    connected = true;
    return route.fulfill({ json: { ok: true, status: "connected" } });
  });
  await openConnectors(page);
  const row = page.getByTestId("connector-slack");
  await row.getByRole("button", { name: "Connect" }).click();
  const modal = page.getByTestId("add-connection-modal");
  await expect(modal.locator("input:not([type=checkbox])")).toHaveCount(0);
  await expect(modal.getByRole("checkbox", { name: /channel history/ })).not.toBeChecked();
  await modal.getByRole("button", { name: "Sign in with Slack" }).click();
  await expect(modal.getByRole("status")).toContainText("your browser");
  await expect(modal).toHaveCount(0);
  await expect(row).toContainText("Dana, Team Alpha");
  await expect(row).not.toContainText("Live");
  await row.click();
  await expect(page.getByText("Send a message", { exact: true })).toBeVisible();
  await expect(page.getByTestId("slack-manual-card")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Reconnect" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Disconnect" })).toBeVisible();
});

test("channel history is a separate opt-in when signing into Slack", async ({ page }) => {
  await page.route("**/v1/connectors", (route) => route.fulfill({ json: { connectors: [{
    ...common, name: "slack", title: "Slack", logo: "slack",
  }] } }));
  await page.route("**/v1/connectors/slack/browser-connect?history=true", (route) =>
    route.fulfill({ json: { ok: false, error: "Channel history requested" } }));
  await openConnectors(page);
  await page.getByTestId("connector-slack").getByRole("button", { name: "Connect" }).click();
  const modal = page.getByTestId("add-connection-modal");
  await modal.getByRole("checkbox", { name: /channel history/ }).check();
  await modal.getByRole("button", { name: "Sign in with Slack" }).click();
  await expect(modal.getByRole("alert")).toHaveText("Channel history requested");
});

test("Gmail lets a mailbox renew access after a denied attempt without changing the default", async ({ page }) => {
  let expired = true;
  let attempts = 0;
  await page.route("**/v1/connectors", (route) => route.fulfill({ json: { connectors: [{
    ...common, name: "gmail", title: "Gmail", logo: "gmail",
    connected: true, enabled: true, account: "work@example.org",
    accounts: [
      { email: "work@example.org", default: true, needs_reauth: false },
      { email: "study@example.org", default: false, needs_reauth: expired },
    ],
  }] } }));
  await page.route("**/v1/connectors/gmail/browser-connect", (route) =>
    route.fulfill({ json: { ok: true, flow_id: String(++attempts) } }));
  await page.route("**/v1/connectors/gmail/browser-connect/*", (route) => {
    if (attempts === 1) {
      return route.fulfill({ json: { ok: false, status: "failed", error: "Google sign-in cancelled." } });
    }
    expired = false;
    return route.fulfill({ json: { ok: true, status: "connected" } });
  });
  await openConnectors(page);
  await page.getByTestId("connector-gmail").click();
  const reconnect = page.getByTestId("gmail-account-study@example.org").getByRole("button", { name: "Sign in again" });
  await reconnect.click();
  const modal = page.getByRole("dialog", { name: "Sign in again as study@example.org" });
  await modal.getByTestId("browser-sign-in").click();
  await expect(modal.getByRole("alert")).toHaveText("Google sign-in cancelled.");
  await expect(page.getByTestId("gmail-account-work@example.org")).toContainText("Default");
  await modal.getByTestId("browser-sign-in").click();
  await expect(modal).toHaveCount(0);
  await expect(reconnect).toHaveCount(0);
  await expect(page.getByTestId("gmail-account-study@example.org")).toBeVisible();
  await expect(page.getByTestId("gmail-account-work@example.org")).toContainText("Default");
});

test("Drive waits for each new browser sign-in even when the first account is connected", async ({ page }) => {
  let count = 0;
  let attempts = 0;
  await page.route("**/v1/connectors", (route) => route.fulfill({ json: { connectors: [{
    ...common, name: "google_drive", title: "Google Drive", logo: "google_drive",
    connected: count > 0, enabled: count > 0, account: count > 0 ? "work@example.org" : null,
    accounts: ["work@example.org", "study@example.org"].slice(0, count).map((email, i) => ({
      name: email, account_id: email, default: i === 0,
    })),
  }] } }));
  await page.route("**/v1/connectors/google_drive/browser-connect", (route) =>
    route.fulfill({ json: { ok: true, flow_id: String(++attempts) } }));
  let authorizing = true;
  await page.route("**/v1/connectors/google_drive/browser-connect/*", (route) => {
    const id = Number(route.request().url().split("/").pop());
    if (id === 2 && authorizing) {
      authorizing = false;
      return route.fulfill({ json: { ok: true, status: "authorizing" } });
    }
    count = id;
    return route.fulfill({ json: { ok: true, status: "connected" } });
  });
  await openConnectors(page);
  await page.getByTestId("connector-google_drive").click();
  await page.getByTestId("available-connect").click();
  const modal = page.getByTestId("add-connection-modal");
  await expect(modal.locator("input")).toHaveCount(0);
  await modal.getByRole("button", { name: "Sign in with Google" }).click();
  await expect(page.getByTestId("account-work@example.org")).toBeVisible();
  await page.getByTestId("add-account-btn").click();
  await expect(modal.locator("input")).toHaveCount(0);
  await modal.getByRole("button", { name: "Sign in with Google" }).click();
  await expect(page.getByTestId("account-study@example.org")).toBeVisible({ timeout: 8000 });
  await expect(page.getByTestId("account-work@example.org")).toContainText("Default");
  await expect(modal).toHaveCount(0);
});
