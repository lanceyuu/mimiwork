import { test, expect } from "./fixtures";
import { MAIL_THREADS } from "./mail-data";
import type { Page } from "@playwright/test";

// Mail as a reader: the inbox as conversations, an email shown as it was sent, an
// attachment saved, a conversation archived, and search reaching mail outside the inbox.

async function openMail(page: Page) {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto("/");
  await page.getByTestId("nav-mail").click();
  await expect(page.getByTestId("mail-row")).toHaveCount(3);
}

// The email sits in a frame where nothing can run, so the test reads and clicks it the
// way the app does: from outside.
const frameText = (page: Page) =>
  page.evaluate(() => {
    const frame = document.querySelector<HTMLIFrameElement>('[data-testid="mail-frame"]');
    return frame?.contentDocument?.body?.innerText ?? "";
  });

async function clickInFrame(page: Page, selector: string) {
  const point = await page.evaluate((sel) => {
    const frame = document.querySelector<HTMLIFrameElement>('[data-testid="mail-frame"]')!;
    const target = frame.contentDocument!.querySelector(sel)!;
    target.scrollIntoView({ block: "center" });
    const outer = frame.getBoundingClientRect();
    const inner = target.getBoundingClientRect();
    return { x: outer.x + inner.x + inner.width / 2, y: outer.y + inner.y + inner.height / 2 };
  }, selector);
  await page.mouse.click(point.x, point.y);
}

test("the inbox lists conversations, and one opens, saves its attachment and is archived", async ({ page }, testInfo) => {
  await openMail(page);
  const rows = page.getByTestId("mail-row");
  await expect(rows.first()).toContainText("Ana Lopez");
  await expect(rows.first()).toContainText("Plan for Friday");
  await expect(rows.first()).toHaveClass(/unread/);
  await expect(page.getByTestId("mail-sync-line")).toContainText("me@example.com");
  await expect(page.getByTestId("mail-sync-line")).toContainText("Last synced");
  await page.screenshot({ path: testInfo.outputPath("mail-list.png") });

  await rows.first().click();
  await expect(page.getByTestId("mail-subject")).toHaveText("Plan for Friday");
  // Two messages; the newest, unread one is open and the earlier one is folded.
  await expect(page.getByTestId("mail-message")).toHaveCount(2);
  await expect(page.getByTestId("mail-frame")).toBeVisible();
  await expect.poll(() => frameText(page)).toContain("Friday at ten");
  // Opening it marks it read, and the list follows.
  await expect(rows.first()).not.toHaveClass(/unread/);
  await page.screenshot({ path: testInfo.outputPath("mail-reader.png") });

  await page.getByTestId("mail-attachment-save").click();
  await expect(page.getByTestId("mail-attachments")).toContainText("Saved to /Users/me/Downloads/plan.pdf");

  await page.getByTestId("mail-archive").click();
  await expect(rows).toHaveCount(2);
  await expect(page.getByTestId("mail-reader")).toHaveCount(0);
  await expect(rows.first()).toContainText("Your invoice for October");
});

test("a clicked link is not followed: the app shows where it goes and offers to open it", async ({ page }, testInfo) => {
  await openMail(page);
  await page.getByTestId("mail-row").first().click();
  await expect(page.getByTestId("mail-frame")).toBeVisible();
  await expect(page.getByTestId("mail-link-card")).toHaveCount(0);

  await clickInFrame(page, "#agenda");
  await expect(page.getByTestId("mail-link-address")).toHaveText("https://example.com/agenda");
  await expect(page.getByTestId("mail-link-open")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("mail-link-card.png") });
  // Still the email, not the page the link points at.
  expect(await frameText(page)).toContain("Friday at ten");

  await page.getByTestId("mail-link-card").getByRole("button", { name: "Close" }).click();
  await expect(page.getByTestId("mail-link-card")).toHaveCount(0);
  // Closing lets go of the link, so clicking the same one again shows its address again.
  await clickInFrame(page, "#agenda");
  await expect(page.getByTestId("mail-link-address")).toHaveText("https://example.com/agenda");
});

test("search reaches mail outside the inbox and opens it alone, without Archive or Bin", async ({ page }, testInfo) => {
  await openMail(page);
  await page.getByTestId("mail-search").fill("invoice");
  await page.getByTestId("mail-search").press("Enter");
  const rows = page.getByTestId("mail-row");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Invoice January");
  await expect(rows.first()).toContainText("Archive");

  await rows.first().click();
  await expect(page.getByTestId("mail-frame")).toBeVisible();
  await expect.poll(() => frameText(page)).toContain("Paid in full.");
  await expect(page.getByTestId("mail-subject")).toHaveText("Invoice January");
  await expect(page.getByTestId("mail-archive")).toHaveCount(0);
  await expect(page.getByTestId("mail-bin")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("mail-search.png") });

  await page.getByTestId("mail-search-clear").click();
  await expect(rows).toHaveCount(3);
});

test("what was sent is under its own tab, named for who it went to, and opens in the same reader", async ({ page }, testInfo) => {
  await openMail(page);
  await page.getByTestId("mail-tab-sent").click();
  const rows = page.getByTestId("mail-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("To: Ben Carter");
  await expect(rows.first()).toContainText("Lunch on Thursday");
  await expect(rows.nth(1)).toContainText("To: Ana Lopez, Li Chen");
  // Nothing you sent is waiting to be read.
  await expect(page.locator(".mail-row.unread")).toHaveCount(0);

  await rows.first().click();
  await expect(page.getByTestId("mail-subject")).toHaveText("Lunch on Thursday");
  await expect(page.getByTestId("mail-frame")).toBeVisible();
  await expect.poll(() => frameText(page)).toContain("lunch on Thursday at noon");
  // It is not in the inbox, so it cannot be archived or binned; it can be followed up.
  await expect(page.getByTestId("mail-archive")).toHaveCount(0);
  await expect(page.getByTestId("mail-bin")).toHaveCount(0);
  await expect(page.getByTestId("mail-reply")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("mail-sent.png") });

  // A conversation you wrote in twice opens whole, the newest message unfolded.
  await rows.nth(1).click();
  await expect(page.getByTestId("mail-message")).toHaveCount(2);
  await expect.poll(() => frameText(page)).toContain("we start at nine");

  await page.getByTestId("mail-tab-all").click();
  await expect(rows).toHaveCount(3);
  await expect(page.getByTestId("mail-reader")).toHaveCount(0);
});

test("a mailbox with no Sent folder says so under Sent, not that nothing was sent", async ({ page }, testInfo) => {
  await page.route("**/v1/mail/status", (route) =>
    route.fulfill({
      json: {
        ok: true, connected: true, address: "me@example.com", syncing: false, revision: 1,
        last_sync: Math.floor(Date.now() / 1000) - 60, last_error: "", can_archive: true, can_bin: true,
        has_sent: false, sorting: false, sorting_asked: true,
      },
    }),
  );
  await openMail(page);
  await page.getByTestId("mail-tab-sent").click();
  await expect(page.getByTestId("mail-list-empty")).toHaveText("Mail could not find a Sent folder in this mailbox.");
  // The tab's underline fades across; the picture is taken with it where it ends up.
  await page.screenshot({ path: testInfo.outputPath("mail-no-sent-folder.png"), animations: "disabled" });
});

test("a question about the open conversation opens a chat that is handed the conversation", async ({ page }, testInfo) => {
  await openMail(page);
  await page.getByTestId("mail-row").first().click();
  await expect(page.getByTestId("mail-subject")).toHaveText("Plan for Friday");
  await expect.poll(() => frameText(page)).toContain("Friday at ten");
  await page.getByTestId("mail-ask").click();
  await expect(page.getByTestId("mail-ask-scope")).toContainText("the conversation you have open");
  await page.getByTestId("mail-ask-question").fill("What does Ana want from me?");
  await page.screenshot({ path: testInfo.outputPath("mail-ask.png"), animations: "disabled" });
  await page.getByTestId("mail-ask-question").press("Enter");

  // Mail gives way to a new chat, with the question asked once and the conversation beside it.
  await expect(page.getByTestId("mail-page")).toHaveCount(0);
  const bubble = page.locator(".bubble-user");
  await expect(bubble).toHaveCount(1);
  await expect(bubble).toContainText("What does Ana want from me?");
  await expect(bubble.locator(".msg-file")).toContainText("Plan for Friday.txt");
  const sent = (page as any).userMessages as { text: string; attachments?: { kind: string; text: string }[] }[];
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0].text).toBe("What does Ana want from me?");
  expect(sent[0].attachments).toHaveLength(1);
  expect(sent[0].attachments![0].kind).toBe("text");
  // Both messages of the conversation, the earlier one first.
  const handed = sent[0].attachments![0].text;
  expect(handed).toContain("From: Ana Lopez <ana@example.com>");
  expect(handed.indexOf("Can we plan Friday?")).toBeGreaterThan(-1);
  expect(handed.indexOf("Can we plan Friday?")).toBeLessThan(handed.indexOf("Friday at ten"));
  await page.screenshot({ path: testInfo.outputPath("mail-ask-chat.png"), animations: "disabled" });
});

test("a question asked with nothing open tells Mimi to look in the mailbox, and hands over no mail", async ({ page }, testInfo) => {
  await openMail(page);
  await expect(page.getByTestId("mail-ask-panel")).toHaveCount(0);
  await page.getByTestId("mail-ask").click();
  await expect(page.getByTestId("mail-ask-scope")).toContainText("look in your mailbox");
  await expect(page.getByTestId("mail-ask-send")).toBeDisabled();
  await page.getByTestId("mail-ask-question").fill("What did Ana ask me for last week?");
  await page.screenshot({ path: testInfo.outputPath("mail-ask-mailbox.png"), animations: "disabled" });
  await page.getByTestId("mail-ask-send").click();

  await expect(page.getByTestId("mail-page")).toHaveCount(0);
  await expect(page.locator(".bubble-user")).toContainText("What did Ana ask me for last week?");
  const sent = (page as any).userMessages as { text: string; attachments?: unknown[] }[];
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0].text).toBe("What did Ana ask me for last week?\n\nLook in my mailbox to answer this.");
  expect(sent[0].attachments).toBeUndefined();
});

test("with no mailbox connected, Mail says what to connect and where", async ({ page }, testInfo) => {
  await page.route("**/v1/mail/status", (route) =>
    route.fulfill({
      json: {
        ok: true, connected: false, address: "", syncing: false, revision: 0,
        last_sync: 0, last_error: "", can_archive: false, can_bin: false,
      },
    }),
  );
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto("/");
  await page.getByTestId("nav-mail").click();
  const welcome = page.getByTestId("mail-not-connected");
  await expect(welcome).toContainText("Connectors, Email");
  await expect(welcome).toContainText("app password");
  await page.screenshot({ path: testInfo.outputPath("mail-not-connected.png") });

  await page.getByTestId("mail-open-connectors").click();
  await expect(page.getByTestId("mail-page")).toHaveCount(0);
});

test("a long inbox scrolls in its own pane, and the window itself has nowhere to scroll to", async ({ page }, testInfo) => {
  // Every row is unread and has an attachment, so each carries the two labels that only a
  // screen reader reads out. Those labels once sat outside the list's own scrolling, which
  // made the whole window as tall as the list: scrolling on past the end of an email then
  // slid the app up out of its window.
  const threads = Array.from({ length: 200 }, (_, i) => ({
    ...MAIL_THREADS[1], key: `x${i}`.padEnd(16, "0"), subject: `Invoice ${i}`, unread: true, has_attachments: true,
    category: "", summary: "",
  }));
  await page.route(/\/v1\/mail\/threads(\?.*)?$/, (route) => route.fulfill({ json: { ok: true, threads } }));
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto("/");
  await page.getByTestId("nav-mail").click();
  await expect(page.getByTestId("mail-row")).toHaveCount(200);

  const windowHeight = () => page.evaluate(() => document.documentElement.scrollHeight);
  expect(await windowHeight()).toBe(900);

  // The list still reaches its last row, by scrolling itself and nothing else.
  await page.getByTestId("mail-row").last().scrollIntoViewIfNeeded();
  await expect(page.getByTestId("mail-row").last()).toBeInViewport();
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  expect(await windowHeight()).toBe(900);
  await page.screenshot({ path: testInfo.outputPath("mail-long-inbox.png") });
});

test("switching mailboxes clears the open thread and binds draft edits and review to the sender", async ({ page }, testInfo) => {
  const home = "me@example.com", work = "work+research@example.com";
  const writes: string[] = [];
  await page.route(/\/v1\/mail\/status(\?.*)?$/, (route) => {
    const id = new URL(route.request().url()).searchParams.get("account") || home;
    return route.fulfill({ json: {
      ok: true, connected: true, address: id, accounts: [home, work], account_id: id,
      syncing: false, revision: 1, last_sync: 0, last_error: "", can_archive: true,
      can_bin: true, sorting: false, sorting_asked: true,
    } });
  });
  page.on("request", (req) => {
    const url = new URL(req.url());
    if (url.pathname.includes("/v1/mail/drafts") && req.method() !== "GET") {
      writes.push(url.searchParams.get("account") || "");
    }
  });
  await openMail(page);
  await page.getByTestId("mail-row").first().click();
  await expect(page.getByTestId("mail-reader")).toBeVisible();
  await page.getByTestId("mail-account").selectOption(work);
  await expect(page.getByTestId("mail-account")).toHaveValue(work);
  await expect(page.getByTestId("mail-reader")).toHaveCount(0);
  await page.getByTestId("mail-new").click();
  await page.getByTestId("mail-draft-to").fill("ana@example.com");
  await page.getByTestId("mail-draft-body").fill("This belongs to my work mailbox.");
  await page.getByTestId("mail-send").click();
  await expect(page.getByTestId("mail-review")).toContainText(work);
  await page.screenshot({ path: testInfo.outputPath("mail-account.png") });
  await page.getByTestId("confirm-cancel").click();
  await page.getByTestId("mail-account").selectOption(home);
  await expect(page.getByTestId("mail-account")).toHaveValue(home);
  await expect(page.getByTestId("mail-composer")).toHaveCount(0);
  await expect.poll(() => writes.length).toBeGreaterThan(1);
  expect(new Set(writes)).toEqual(new Set([work]));
});

test("Mail opens the email connector to add a second account and reviews local removal", async ({ page }) => {
  const personal = "me@example.com", work = "work@example.com";
  const addresses = [personal];
  let selected = personal;
  await page.route(/\/v1\/mail\/status(\?.*)?$/, (route) => route.fulfill({ json: {
    ok: true, connected: true, address: personal, accounts: addresses, account_id: personal,
    syncing: false, revision: 1, last_sync: 0, last_error: "", can_archive: true,
    can_bin: true, sorting: false, sorting_asked: true,
  } }));
  await page.route("**/v1/connectors", (route) => route.fulfill({ json: { connectors: [{
    name: "email", title: "Email (IMAP)", logo: "email", auth: "app_password", available: true,
    connected: true, enabled: true, account: selected, instructions: [], tools: [],
    fields: [
      { key: "address", label: "Email address", required: true, placeholder: "you@example.com" },
      { key: "app_password", label: "App password", required: true, secret: true },
    ],
    accounts: addresses.map((id) => ({ account_id: id, name: id, default: id === selected })),
  }] } }));
  await page.route("**/v1/connectors/email/connect", (route) => {
    addresses.push(route.request().postDataJSON().fields.address);
    return route.fulfill({ json: { ok: true } });
  });
  await page.route("**/v1/connectors/email/accounts/*/*", (route) => {
    const [id, action] = new URL(route.request().url()).pathname.split("/").slice(-2);
    if (action === "default") selected = decodeURIComponent(id);
    else {
      addresses.splice(addresses.indexOf(decodeURIComponent(id)), 1);
      selected = addresses[0];
    }
    return route.fulfill({ json: { ok: true } });
  });
  await openMail(page);
  await page.getByTestId("mail-account").selectOption("");
  await expect(page.getByTestId("accounts-detail")).toContainText("Email (IMAP)");
  await page.getByTestId("add-account-btn").click();
  await page.getByPlaceholder("you@example.com").fill(work);
  await page.getByLabel("App password").fill("test-only");
  await page.getByTestId("accounts-manual-add").getByRole("button", { name: "Connect", exact: true }).click();
  await expect(page.getByTestId("account-" + personal)).toContainText("Default");
  await page.getByTestId("account-make-default-" + work).click();
  await expect(page.getByTestId("account-" + work)).toContainText("Default");
  await page.getByTestId("account-disconnect-" + work).click();
  await expect(page.getByTestId("confirm-dialog")).toContainText(work);
  expect(addresses).toEqual([personal, work]);
  await page.getByTestId("confirm-accept").click();
  await expect(page.getByTestId("account-" + work)).toHaveCount(0);
  await expect(page.getByTestId("account-" + personal)).toContainText("Default");
});

async function openAllAccounts(page: Page) {
  const home = "home@example.com", work = "work+research@example.com";
  const accounts = [home, work];
  const saved: string[] = [];
  const address = (url: string) => new URL(url).searchParams.get("account") || home;
  const draft = (id: string) => ({
    id: "shared", thread_key: "", to: "ana@example.com", cc: "", subject: id === home ? "Lunch tomorrow" : "Course schedule",
    body: id === home ? "See you tomorrow." : "Can we meet on Friday?",
    answers: "", answers_id: "", reply: false, interrupted: false, updated_at: Math.floor(Date.now() / 1000),
  });
  await page.route(/\/v1\/mail\/status(\?.*)?$/, (route) => {
    const id = address(route.request().url());
    return route.fulfill({ json: {
      ok: true, connected: true, address: id, accounts, account_id: id,
      syncing: false, revision: 1, draft_revision: 1, last_sync: 0, last_error: "", can_archive: true,
      can_bin: true, has_sent: true, sorting: false, sorting_asked: true,
    } });
  });
  await page.route(/\/v1\/mail\/threads(\?.*)?$/, (route) => {
    const url = new URL(route.request().url());
    const threads = url.searchParams.get("tab") === "sent"
      ? [{ ...MAIL_THREADS[0], unread: false, awaiting_reply: true, key: "sent", to: "Li Chen", subject: "Workshop feedback" }]
      : MAIL_THREADS;
    return route.fulfill({ json: { ok: true, threads } });
  });
  await page.route(/\/v1\/mail\/drafts(\/shared)?(\?.*)?$/, (route) => {
    const request = route.request();
    const id = address(request.url());
    if (request.method() !== "GET") saved.push(id);
    return route.fulfill({ json: { ok: true, drafts: [draft(id)], draft: draft(id) } });
  });

  await openMail(page);
  await page.getByTestId("mail-account").selectOption("all");
  const rows = page.getByTestId("mail-row");
  await expect(rows).toHaveCount(8);
  return { home, work, saved, rows };
}

test("All accounts keeps the sender and unsaved edits with their own draft across identical IDs", async ({ page }, testInfo) => {
  const { home, work, saved, rows } = await openAllAccounts(page);
  await page.getByTestId("mail-tab-attention").click();
  await expect(rows).toHaveCount(2);
  await rows.filter({ hasText: work }).click();
  await expect(page.getByTestId("mail-open-account")).toHaveText(work);
  await page.getByTestId("mail-tab-waiting").click();
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("Li Chen");
  await page.getByTestId("mail-tab-review").click();
  await rows.filter({ hasText: work }).click();
  await expect(page.getByTestId("mail-draft-body")).toHaveValue("Can we meet on Friday?");
  await page.screenshot({ path: testInfo.outputPath("all-accounts.png") });
  await page.getByTestId("mail-draft-body").fill("Friday works for us.");
  await rows.filter({ hasText: home }).click();
  await expect(page.getByTestId("mail-draft-body")).toHaveValue("See you tomorrow.");
  await expect.poll(() => saved[0]).toBe(work);
  await page.getByTestId("mail-send").click();
  await expect(page.getByTestId("mail-review")).toContainText(home);
  await page.screenshot({ path: testInfo.outputPath("unified-mail.png") });
  await page.getByTestId("confirm-cancel").click();
  await page.getByTestId("mail-new").click();
  await page.getByTestId("mail-choose-account").getByRole("button", { name: work }).click();
  await expect(page.getByTestId("mail-open-account")).toHaveText(work);
  expect(saved.at(-1)).toBe(work);
});

test("All accounts scopes writing preferences and resets Drive choices when the sender changes", async ({ page }) => {
  const { home, work, rows } = await openAllAccounts(page);
  const saved: string[] = [];
  await page.route(/\/v1\/mail\/writing(\?.*)?$/, (route) => {
    const request = route.request();
    const account = new URL(request.url()).searchParams.get("account");
    if (request.method() === "PUT") saved.push(account ?? "");
    const style = { tone: account === work ? "Academic" : "Personal", greeting: "", length: "", signoff: "", learn: false };
    return route.fulfill({ json: { ok: true, styles: { default: style } } });
  });
  const sourceRequests: (string | null)[] = [];
  await page.route(/\/v1\/mail\/sources(\?.*)?$/, (route) => {
    sourceRequests.push(new URL(route.request().url()).searchParams.get("account"));
    return route.fulfill({ json: { ok: true, drives: [home, work] } });
  });
  await page.getByTestId("mail-tab-review").click();
  await rows.filter({ hasText: work }).click();
  await page.getByTestId("mail-sorting").click();
  await page.getByTestId("mail-writing-toggle").click();
  const style = page.getByTestId("mail-writing-settings");
  await expect(style).toContainText(work);
  await expect(style.getByLabel("Tone")).toHaveValue("Academic");
  await style.getByLabel("Tone").fill("Concise");
  await style.getByRole("button", { name: "Save style" }).click();
  await expect.poll(() => saved).toEqual([work]);
  await page.getByTestId("mail-settings-close").click();
  const sources = page.locator(".mail-sources > summary");
  await sources.click();
  await page.getByLabel("Drive account").selectOption(work);
  await rows.filter({ hasText: home }).click();
  await expect(page.getByTestId("mail-open-account")).toHaveText(home);
  await expect(page.getByLabel("Drive account")).toHaveCount(0);
  await sources.click();
  await expect.poll(() => sourceRequests).toEqual([work, home]);
  await page.getByTestId("mail-sorting").click();
  await page.getByTestId("mail-writing-toggle").click();
  await expect(style).toContainText(home);
  await expect(style.getByLabel("Tone")).toHaveValue("Personal");
});

test("All accounts shows the reviewed copy from the sending mailbox and clears it on a switch", async ({ page }, testInfo) => {
  const { home, work, rows } = await openAllAccounts(page);
  await page.route(/\/v1\/mail\/drafts\/shared\/send(\?.*)?$/, route => route.fulfill({ json: { ok: true } }));
  await page.getByTestId("mail-tab-review").click();
  await rows.filter({ hasText: work }).click();
  await page.getByTestId("mail-draft-cc").fill("ben@example.com");
  await page.getByTestId("mail-draft-body").fill("Hi Ana,\n\nFriday works.\nThanks!");
  await page.getByTestId("mail-send").click();
  await page.getByTestId("confirm-accept").click();
  const copy = page.getByTestId("mail-sent-copy");
  for (const text of [work, "ana@example.com", "ben@example.com", "Course schedule"]) {
    await expect(copy).toContainText(text);
  }
  await expect(page.getByTestId("mail-sent-body")).toHaveText("Hi Ana,\n\nFriday works.\nThanks!");
  await expect(page.getByTestId("mail-send")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("unified-sent-copy.png") });
  await page.getByTestId("mail-account").selectOption(home);
  await expect(copy).toHaveCount(0);
});
