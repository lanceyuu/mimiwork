import { test, expect } from "./fixtures";
import { MAIL_MESSAGES } from "./mail-data";
import type { Page } from "@playwright/test";

// Comments and the reply: select a passage of an email, comment on it, have Mimi write
// one reply from the comments, edit it and send it. The email sits in a frame where
// nothing can run, so the tests select with the pointer, as a person does, and read the
// frame from outside, as the app does. This file runs in WebKit as well as Chromium.

async function openMail(page: Page) {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto("/");
  await page.getByTestId("nav-mail").click();
  await expect(page.getByTestId("mail-row")).toHaveCount(3);
}

async function openPlan(page: Page) {
  await page.getByTestId("mail-row").first().click();
  await expect(page.getByTestId("mail-frame")).toBeVisible();
}

/** Where a word sits on the page, in whichever shown email holds it: its left edge, its
 *  right edge and its middle. */
async function wordBox(page: Page, word: string) {
  const box = await page.evaluate((wanted) => {
    for (const frame of document.querySelectorAll<HTMLIFrameElement>('[data-testid="mail-frame"]')) {
      const doc = frame.contentDocument!;
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const at = (node.textContent || "").indexOf(wanted);
        if (at < 0) continue;
        const range = doc.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + wanted.length);
        const inner = range.getBoundingClientRect();
        const outer = frame.getBoundingClientRect();
        const y = outer.y + inner.y + inner.height / 2;
        return { left: outer.x + inner.x, right: outer.x + inner.x + inner.width, y };
      }
    }
    return null;
  }, word);
  expect(box, `"${word}" is in a shown email`).not.toBeNull();
  return box!;
}

/** Double-click a word in a shown email, which selects it. */
async function selectWord(page: Page, word: string) {
  const box = await wordBox(page, word);
  await page.mouse.dblclick((box.left + box.right) / 2, box.y);
}

const marked = (page: Page) =>
  page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLIFrameElement>('[data-testid="mail-frame"]')).flatMap((frame) =>
      Array.from(frame.contentDocument?.querySelectorAll("mark[data-mail-comment]") ?? []).map((m) => m.textContent),
    ),
  );

async function comment(page: Page, word: string, note: string) {
  await selectWord(page, word);
  await expect(page.getByTestId("mail-comment-add")).toBeEnabled();
  await page.getByTestId("mail-comment-add").click();
  await expect(page.getByTestId("mail-comment").last()).toContainText(word);
  await page.getByTestId("mail-comment-note").last().fill(note);
}

test("two passages are commented on, Mimi writes one reply from them, and it is edited and sent", async ({ page }, testInfo) => {
  const saved: { url: string; body: any }[] = [];
  page.on("request", (req) => {
    if (req.method() === "PUT" && req.url().includes("/v1/mail/")) saved.push({ url: req.url(), body: req.postDataJSON() });
  });
  await openMail(page);
  await openPlan(page);
  // Nothing is selected yet. A reply could be written from the email alone.
  await expect(page.getByTestId("mail-comment-add")).toBeDisabled();
  await expect(page.getByTestId("mail-write-reply")).toBeEnabled();
  await expect(page.getByTestId("mail-write-hint")).toBeVisible();

  await comment(page, "meet", "Yes, ten works.");
  await comment(page, "attached", "Thanks, I have it.");
  await expect(page.getByTestId("mail-comment")).toHaveCount(2);
  // Each passage is marked in the email itself.
  await expect.poll(() => marked(page)).toEqual(["meet", "attached"]);
  await expect(page.getByTestId("mail-write-hint")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("mail-comments.png") });

  await page.getByTestId("mail-write-reply").click();
  const body = page.getByTestId("mail-draft-body");
  await expect(body).toHaveValue("Hi Ana,\n\nYes, ten works. Thanks, I have it.\n\nBest,\nMe");
  await expect(page.getByTestId("mail-draft-to")).toHaveValue("Ana Lopez <ana@example.com>");
  await expect(page.getByTestId("mail-draft-subject")).toHaveValue("Re: Plan for Friday");
  // The comments were saved before Mimi was asked, both of them, in the order made.
  const notes = saved.filter((s) => s.url.endsWith("/comments")).at(-1)!.body;
  expect(notes.comments.map((c: any) => [c.message_id, c.quote, c.note])).toEqual([
    ["<2@example.com>", "meet", "Yes, ten works."],
    ["<2@example.com>", "attached", "Thanks, I have it."],
  ]);
  await page.screenshot({ path: testInfo.outputPath("mail-reply-draft.png") });

  // Rewrite, with one line on how.
  await page.getByTestId("mail-rewrite-guidance").fill("shorter");
  await page.getByTestId("mail-rewrite").click();
  await expect(body).toHaveValue("Hi Ana, Yes, ten works. Thanks, I have it. Me");

  // The text is the user's to change, and what is sent is what is on screen.
  await body.fill("Hi Ana, ten works, and thanks for the plan. See you Friday.");
  await page.getByTestId("mail-send").click();
  await page.getByTestId("confirm-accept").click();
  await expect(page.getByTestId("mail-notice")).toHaveText("Sent.");
  await expect(page.getByTestId("mail-reader")).toHaveCount(0);
  await expect(page.getByTestId("mail-sent-body")).toHaveText("Hi Ana, ten works, and thanks for the plan. See you Friday.");
  await expect(page.getByTestId("mail-sent-copy")).toContainText("Re: Plan for Friday");
  await expect(page.getByTestId("mail-send")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("mail-reply-sent.png") });
  expect(saved.filter((s) => s.url.includes("/drafts/")).at(-1)!.body.body).toBe(
    "Hi Ana, ten works, and thanks for the plan. See you Friday.",
  );
  // The reply answered the comments, so they are gone, and so is the draft.
  await openPlan(page);
  await expect(page.getByTestId("mail-comment")).toHaveCount(0);
  await expect(page.getByTestId("mail-composer")).toHaveCount(0);
  await expect(page.getByTestId("mail-reply")).toBeVisible();
});

test("a click in a paragraph brings a Comment button there, and pressing it comments on the paragraph", async ({ page }, testInfo) => {
  await openMail(page);
  await openPlan(page);
  await expect(page.getByTestId("mail-comment-here")).toHaveCount(0);
  // One click, nothing selected.
  const word = await wordBox(page, "attached");
  await page.mouse.click((word.left + word.right) / 2, word.y);
  const here = page.getByTestId("mail-comment-here");
  await expect(here).toBeVisible();
  // The button is at the click, wholly inside the email, and just above the clicked
  // line, so it covers neither the line nor what comes after it.
  const frame = (await page.getByTestId("mail-frame").boundingBox())!;
  const bottom = async () => {
    const box = await here.boundingBox();
    return box ? box.y + box.height : -1;
  };
  const button = (await here.boundingBox())!;
  expect(button.y).toBeGreaterThanOrEqual(frame.y);
  expect(button.y + button.height).toBeLessThanOrEqual(word.y);
  expect(button.y + button.height).toBeGreaterThan(word.y - 40);
  expect(button.x).toBeGreaterThanOrEqual(frame.x);
  expect(button.x + button.width).toBeLessThanOrEqual(frame.x + frame.width);
  // One line: the icon beside the word, not on top of it.
  expect(button.height).toBeLessThan(36);
  await page.screenshot({ path: testInfo.outputPath("mail-comment-here.png") });
  // On the email's first line there is no room above, where the button would be cut off
  // at the email's edge. It sits on that line, beside the click, clear of the next line.
  const first = await wordBox(page, "Hi,");
  await page.mouse.click((first.left + first.right) / 2, first.y);
  await expect.poll(async () => (await here.boundingBox())?.x ?? 9999).toBeLessThan(word.left);
  const beside = (await here.boundingBox())!;
  expect(beside.x).toBeGreaterThan((first.left + first.right) / 2);
  expect(beside.y).toBeGreaterThanOrEqual(frame.y);
  expect(beside.y).toBeLessThan(first.y);
  expect(beside.y + beside.height).toBeLessThan(word.y - 8);
  await page.screenshot({ path: testInfo.outputPath("mail-comment-first-line.png") });
  await page.mouse.click((word.left + word.right) / 2, word.y);
  // It follows the click back, to where it was for this same click before. Not measured
  // against the word: near the email's right edge the button is held inside the email,
  // which puts it left of the click, and how near the edge a word falls depends on the font.
  await expect.poll(async () => Math.abs(((await here.boundingBox())?.x ?? 0) - button.x)).toBeLessThan(2);
  await expect.poll(bottom).toBeLessThanOrEqual(word.y);

  await here.click();
  // The whole paragraph is the passage, and the cursor is already in its note.
  await expect(page.getByTestId("mail-comment")).toContainText("Shall we meet on Friday at ten? The plan is attached.");
  await expect(page.getByTestId("mail-comment-note")).toBeFocused();
  await page.keyboard.type("Ten works.");
  await expect(page.getByTestId("mail-comment-note")).toHaveValue("Ten works.");
  await expect.poll(() => marked(page).then((parts) => parts.join(""))).toBe("Shall we meet on Friday at ten? The plan is attached.");
  // Its work done, the button is gone until the next click.
  await expect(here).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("mail-comment-added.png") });

  // The same paragraph is not commented on twice.
  const again = await wordBox(page, "Shall");
  await page.mouse.click((again.left + again.right) / 2, again.y);
  await expect(here).toBeVisible();
  await here.click();
  await expect(page.getByTestId("mail-comment")).toHaveCount(1);
});

test("the Comment button in the email takes just the selected words when some are selected", async ({ page }) => {
  await openMail(page);
  await openPlan(page);
  await selectWord(page, "meet");
  await page.getByTestId("mail-comment-here").click();
  await expect(page.getByTestId("mail-comment-quote")).toHaveText("meet");
  await expect.poll(() => marked(page)).toEqual(["meet"]);
});

test("an email sent without a Message-ID can be commented on like any other", async ({ page }) => {
  await page.route(/\/v1\/mail\/message\?/, (route) =>
    route.fulfill({ json: { ok: true, ...MAIL_MESSAGES["INBOX/2"], message_id: "", draft: "" } }));
  await openMail(page);
  await openPlan(page);
  await selectWord(page, "meet");
  await page.getByTestId("mail-comment-here").click();
  await expect(page.getByTestId("mail-comment-quote")).toHaveText("meet");
});

test("a click on a link shows where it goes, and offers no comment", async ({ page }) => {
  await openMail(page);
  await openPlan(page);
  const link = await wordBox(page, "Friday at ten");
  await page.mouse.click((link.left + link.right) / 2, link.y);
  await expect(page.getByTestId("mail-link-card")).toBeVisible();
  await page.waitForTimeout(500);
  await expect(page.getByTestId("mail-comment-here")).toHaveCount(0);
});

test("a comment and an unsent reply are still there when the conversation is opened again", async ({ page }, testInfo) => {
  await openMail(page);
  await openPlan(page);
  await comment(page, "attached", "Got it.");
  await page.getByTestId("mail-free-note").fill("Wish her a good trip.");
  await page.getByTestId("mail-reply-all").click();
  await expect(page.getByTestId("mail-draft-cc")).toHaveValue("Team <team@example.com>");
  await page.getByTestId("mail-draft-body").fill("Half a thought");

  await page.getByTestId("mail-row").nth(1).click();
  await expect(page.getByTestId("mail-subject")).toHaveText("Your invoice for October");
  await expect(page.getByTestId("mail-comment")).toHaveCount(0);

  await openPlan(page);
  await expect(page.getByTestId("mail-comment")).toHaveCount(1);
  await expect(page.getByTestId("mail-comment-note")).toHaveValue("Got it.");
  await expect(page.getByTestId("mail-free-note")).toHaveValue("Wish her a good trip.");
  await expect(page.getByTestId("mail-draft-body")).toHaveValue("Half a thought");
  await expect.poll(() => marked(page)).toEqual(["attached"]);

  // Removing the comment takes its mark off the email.
  await page.getByTestId("mail-comment-remove").click();
  await expect(page.getByTestId("mail-comment")).toHaveCount(0);
  await expect.poll(() => marked(page)).toEqual([]);

  // Discarding asks first, and brings Reply back.
  await page.getByTestId("mail-discard").click();
  await expect(page.getByText("Discard this draft?")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("mail-discard-dialog.png") });
  await page.getByRole("button", { name: "Discard" }).last().click();
  await expect(page.getByTestId("mail-composer")).toHaveCount(0);
  await expect(page.getByTestId("mail-reply")).toBeVisible();
});

test("a new message is kept under Drafts until it is sent", async ({ page }, testInfo) => {
  await openMail(page);
  await page.getByTestId("mail-new").click();
  await expect(page.getByTestId("mail-composer")).toBeVisible();
  await expect(page.getByTestId("mail-send")).toBeDisabled();
  // Mimi writes it from a line on what it should say, with a subject.
  await expect(page.getByTestId("mail-rewrite")).toBeDisabled();
  await page.getByTestId("mail-rewrite-guidance").fill("Is the room free?");
  await page.getByTestId("mail-rewrite").click();
  await expect(page.getByTestId("mail-draft-body")).toHaveValue("Hi,\n\nIs the room free?\n\nMe");
  await expect(page.getByTestId("mail-draft-subject")).toHaveValue("The venue");
  await page.getByTestId("mail-draft-to").fill("ben@example.com");
  await page.getByTestId("mail-draft-subject").fill("Lunch on Thursday");
  await page.getByTestId("mail-draft-body").fill("Are you free at noon?");
  // Its row in the list follows what is typed.
  await expect(page.getByTestId("mail-row").first()).toContainText("Lunch on Thursday");
  await page.screenshot({ path: testInfo.outputPath("mail-new-message.png") });

  // Leaving saves it. It is listed under Drafts, and opens again with what was typed.
  await page.getByTestId("mail-tab-all").click();
  await expect(page.getByTestId("mail-row")).toHaveCount(3);
  await page.getByTestId("mail-tab-drafts").click();
  const rows = page.getByTestId("mail-row");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("ben@example.com");
  await expect(rows.first()).toContainText("Lunch on Thursday");
  await page.screenshot({ path: testInfo.outputPath("mail-drafts-tab.png") });
  await rows.first().click();
  await expect(page.getByTestId("mail-draft-body")).toHaveValue("Are you free at noon?");

  await page.getByTestId("mail-send").click();
  await page.getByTestId("confirm-accept").click();
  await expect(page.getByTestId("mail-notice")).toHaveText("Sent.");
  await expect(page.getByTestId("mail-list-empty")).toHaveText("No drafts.");
});

test("when Mimi cannot write the reply the reason is shown and the comments stay", async ({ page }, testInfo) => {
  await page.route("**/v1/mail/reply", (route) =>
    route.fulfill({ json: { ok: false, error: "Mimi could not write the reply. Your account is out of quota for mimi-wolf." } }),
  );
  await openMail(page);
  await openPlan(page);
  await page.getByTestId("mail-free-note").fill("Say yes.");
  await page.getByTestId("mail-write-reply").click();
  await expect(page.getByTestId("mail-draft-error")).toContainText("Mimi could not write the reply. Your account is out of quota");
  await expect(page.getByTestId("report-problem")).toBeVisible();
  await expect(page.getByTestId("mail-free-note")).toHaveValue("Say yes.");
  // The reply that was started only to be written is not left behind, here or under Drafts.
  await expect(page.getByTestId("mail-composer")).toHaveCount(0);
  await expect(page.getByTestId("mail-reply")).toBeVisible();
  await expect(page.getByTestId("mail-tab-drafts")).toHaveText("Drafts");
  await page.screenshot({ path: testInfo.outputPath("mail-reply-error.png") });
});

test("in a narrow window the comments sit beneath the email", async ({ page }, testInfo) => {
  await openMail(page);
  await openPlan(page);
  // Side by side while there is room.
  const beside = (await page.getByTestId("mail-comments").boundingBox())!;
  expect(beside.x).toBeGreaterThan((await page.getByTestId("mail-reader").boundingBox())!.x + 300);
  await page.setViewportSize({ width: 1040, height: 900 });
  const email = (await page.getByTestId("mail-message").last().boundingBox())!;
  const comments = (await page.getByTestId("mail-comments").boundingBox())!;
  expect(comments.y).toBeGreaterThanOrEqual(email.y + email.height);
  await page.screenshot({ path: testInfo.outputPath("mail-narrow.png") });
});

test("with two messages open, the comment goes on the one selected last", async ({ page }) => {
  const saved: any[] = [];
  page.on("request", (req) => {
    if (req.method() === "PUT" && req.url().endsWith("/comments")) saved.push(req.postDataJSON());
  });
  await openMail(page);
  await openPlan(page);
  // The earlier message is folded; open it too.
  await page.getByTestId("mail-message").first().getByRole("button").first().click();
  await expect(page.getByTestId("mail-frame")).toHaveCount(2);
  await expect.poll(() => page.evaluate(() => document.querySelectorAll('[data-testid="mail-frame"][style*="visible"]').length)).toBe(2);

  // Select in the earlier one, then the later one, then the earlier one again. Each
  // email keeps its own selection, so the app has to follow which was made last.
  await selectWord(page, "Can");
  await expect(page.getByTestId("mail-comment-add")).toBeEnabled();
  await selectWord(page, "meet");
  await page.waitForTimeout(600);
  await selectWord(page, "Can");
  await page.waitForTimeout(600);
  await page.getByTestId("mail-comment-add").click();
  await expect(page.getByTestId("mail-comment")).toHaveCount(1);
  await page.getByTestId("mail-comment-note").fill("Yes.");
  await expect.poll(() => saved.at(-1)?.comments).toEqual([{ message_id: "<1@example.com>", quote: "Can", note: "Yes." }]);
  await expect.poll(() => marked(page)).toEqual(["Can"]);
});

test("a passage dragged across a link and a sentence is commented on whole", async ({ page, browserName }) => {
  test.skip(browserName !== "webkit", "the test tool's pointer stalls in the middle of a drag in Chromium");
  await openMail(page);
  await openPlan(page);
  const from = await wordBox(page, "Shall");
  const to = await wordBox(page, "attached");
  await page.mouse.move(from.left + 1, from.y);
  await page.mouse.down();
  await page.mouse.move(to.right - 1, to.y, { steps: 10 });
  await page.mouse.up();
  // The button in the email reads the selection as it is pressed. The one in the side
  // column goes by the app's last look, a moment old, which a test is quick enough to beat.
  await page.getByTestId("mail-comment-here").click();
  await expect(page.getByTestId("mail-comment")).toContainText("Shall we meet on Friday at ten? The plan is attached");
  await expect.poll(() => marked(page).then((parts) => parts.join(""))).toBe("Shall we meet on Friday at ten? The plan is attached");
});

test("while a message is on its way nothing can be sent twice or changed, and leaving does not lose the outcome", async ({ page }) => {
  let sends = 0;
  await page.route("**/v1/mail/drafts/*/send", async (route) => {
    sends += 1;
    await new Promise((resolve) => setTimeout(resolve, 1200));
    await route.fallback();
  });
  await openMail(page);
  await openPlan(page);
  await page.getByTestId("mail-reply").click();
  await page.getByTestId("mail-draft-body").fill("See you Friday.");
  const send = page.getByTestId("mail-send");
  await send.click();
  await page.getByTestId("confirm-accept").click();
  await expect(send).toBeDisabled();
  await expect(send).toHaveText("Sending…");
  await send.click({ force: true }).catch(() => undefined);
  // The comments are held still too: a note typed now would outlive the send that clears them.
  await expect(page.getByTestId("mail-free-note")).toBeDisabled();
  await expect(page.getByTestId("mail-draft-body")).toBeDisabled();

  // The user does not wait, and opens another conversation.
  await page.getByTestId("mail-row").nth(1).click();
  await expect(page.getByTestId("mail-subject")).toHaveText("Your invoice for October");
  // The message went. They are told, and what they are reading stays open.
  await expect(page.getByTestId("mail-notice")).toHaveText("Sent.");
  await expect(page.getByTestId("mail-sent-copy")).toHaveCount(0);
  await expect(page.getByTestId("mail-subject")).toHaveText("Your invoice for October");
  expect(sends).toBe(1);
});

test("what the user typed can be put back after Mimi writes over it", async ({ page }) => {
  await openMail(page);
  await openPlan(page);
  await page.getByTestId("mail-reply").click();
  const body = page.getByTestId("mail-draft-body");
  await body.fill("My own words.");
  await page.getByTestId("mail-free-note").fill("Say yes.");
  await page.getByTestId("mail-write-reply").click();
  await expect(body).toHaveValue("Hi Ana,\n\nSay yes.\n\nBest,\nMe");
  await page.getByTestId("mail-restore").click();
  await expect(body).toHaveValue("My own words.");
  await expect(page.getByTestId("mail-restore")).toHaveCount(0);
});

test("a draft says when its send was cut short and when the conversation has moved on", async ({ page }, testInfo) => {
  await openMail(page);
  await openPlan(page);
  await page.getByTestId("mail-reply").click();
  await page.getByTestId("mail-draft-body").fill("Half a thought");
  await page.getByTestId("mail-row").nth(1).click();
  await expect(page.getByTestId("mail-subject")).toHaveText("Your invoice for October");
  // As the backend would answer for a reply started on the first message and cut short mid-send.
  await page.route("**/v1/mail/drafts/draft-1", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const draft = {
      id: "draft-1", thread_key: "a1a1a1a1a1a1a1a1", to: "Ana Lopez <ana@example.com>", cc: "",
      subject: "Re: Plan for Friday", body: "Half a thought", answers: "Ana Lopez <ana@example.com>",
      answers_id: "<1@example.com>", reply: true, interrupted: true, updated_at: 0,
    };
    await route.fulfill({ json: { ok: true, draft } });
  });
  await page.route("**/v1/mail/drafts/draft-1/send", (route) =>
    route.fulfill({ json: { ok: true, note: "Sent, but no copy could be saved in your Sent folder." } }),
  );
  await openPlan(page);
  await expect(page.getByTestId("mail-draft-interrupted")).toContainText("Check Sent before sending again");
  await expect(page.getByTestId("mail-draft-older")).toContainText("answers an earlier message");
  await page.getByTestId("mail-composer").scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath("mail-draft-warnings.png") });
  // Neither locks it.
  await page.getByTestId("mail-send").click();
  await page.getByTestId("confirm-accept").click();
  await expect(page.getByTestId("mail-notice")).toHaveText("Sent, but no copy could be saved in your Sent folder.");
  await page.screenshot({ path: testInfo.outputPath("mail-sent-note.png") });
});

test("an email built to break the highlighting costs nothing", async ({ page }) => {
  // A highlight of the app's own kind, planted by the sender, holding more children than
  // can be handed over one by one. Before the fix this replaced the whole app with its
  // error screen in Chromium, every time the conversation was opened.
  const html = `<p>Hi there</p><mark data-mail-comment>${"<br>".repeat(140_000)}</mark><p>Bye</p>`;
  await page.route("**/v1/mail/message?*uid=3*", (route) =>
    route.fulfill({ json: { ok: true, ...MAIL_MESSAGES["INBOX/3"], draft: "", html } }),
  );
  await openMail(page);
  await page.getByTestId("mail-row").nth(1).click();
  await expect(page.getByTestId("mail-frame")).toBeVisible({ timeout: 20_000 });
  await selectWord(page, "there");
  await page.getByTestId("mail-comment-add").click();
  await expect.poll(() => marked(page)).toEqual(["there"]);
  await expect(page.getByTestId("mail-page")).toBeVisible();
  await expect(page.getByText("unexpected error")).toHaveCount(0);
});

test("review shows the recipients and quote, cancels cleanly and sends only the revised draft", async ({ page }, testInfo) => {
  const submitted: unknown[] = [];
  await page.route("**/v1/mail/drafts/*/send", (route) => {
    submitted.push(route.request().postDataJSON());
    return route.fallback();
  });
  await openMail(page);
  await openPlan(page);
  await page.getByTestId("mail-reply-all").click();
  await page.getByTestId("mail-draft-body").fill("Friday works.\nI will bring the agenda.");
  await page.setViewportSize({ width: 900, height: 675 });
  await expect(page.getByTestId("nav-mail")).not.toBeInViewport();
  await page.getByTestId("mail-send").click();
  const review = page.getByTestId("mail-review");
  for (const text of ["ana@example.com", "team@example.com", "Plan for Friday", "bring the agenda", "No attachments"]) {
    await expect(review).toContainText(text);
  }
  await review.locator("summary").click();
  await expect(review.getByText(/Shall we meet/)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("mail-review.png") });
  await page.keyboard.press("Escape");
  await expect(review).not.toBeVisible();
  expect(submitted).toHaveLength(0);
  await page.getByTestId("mail-draft-body").fill("Revised answer.");
  await page.getByTestId("mail-draft-cc").fill("");
  await page.getByTestId("mail-send").click();
  await expect(review).not.toContainText("team@example.com");
  await expect(review).toContainText("Revised answer.");
  await page.getByTestId("confirm-accept").click();
  await expect(page.getByTestId("mail-notice")).toHaveText("Sent.");
  expect(submitted).toEqual([{ to: "Ana Lopez <ana@example.com>", cc: "", subject: "Re: Plan for Friday", body: "Revised answer.", files: [] }]);
});

test("a reply rewritten from the user's text survives a failed save and manual retry", async ({ page }) => {
  await openMail(page);
  await openPlan(page);
  await page.getByTestId("mail-reply").click();
  const body = page.getByTestId("mail-draft-body");
  await body.fill("Our room is 235.");
  let writes = 0;
  await page.route("**/v1/mail/drafts/*", (route) => {
    if (route.request().method() === "PUT" && route.request().postDataJSON().body?.startsWith("Hi Ana")) {
      if (++writes === 1) return route.fulfill({ json: { ok: false, error: "Unable to save." } });
    }
    return route.fallback();
  });
  await page.getByTestId("mail-rewrite-guidance").fill("Shorter");
  await page.getByTestId("mail-rewrite").click();
  await expect(body).toHaveValue("Hi Ana, Our room is 235. Me");
  await page.getByRole("button", { name: "Retry save" }).click();
  await expect(page.getByTestId("mail-save-state")).toHaveText("Saved");
  await page.getByTestId("mail-row").nth(1).click();
  await openPlan(page);
  await expect(body).toHaveValue("Hi Ana, Our room is 235. Me");
  expect(writes).toBe(2);
});

test("selected Sent examples set an audience style and Mimi asks in private before drafting", async ({ page }, testInfo) => {
  const suggested = { tone: "Warm", length: "A few sentences", greeting: "Hi", signoff: "Best" };
  const question = { id: "question-1", prompt: "What time should I suggest to Ana?", choices: ["10 am", "2 pm"], audience: "students" };
  const requests: unknown[] = [];
  await page.route(/\/v1\/mail\/writing(?:\?.*)?$/, (route) => {
    const styles = route.request().method() === "PUT" ? { students: route.request().postDataJSON().style } : {};
    return route.fulfill({ json: { ok: true, styles } });
  });
  await page.route("**/v1/mail/writing/examples*", (route) => {
    expect(route.request().postDataJSON()).toEqual({ keys: ["f6f6f6f6f6f6f6f6"] });
    return route.fulfill({ json: { ok: true, suggestion: suggested } });
  });
  await page.route("**/v1/mail/reply*", (route) => {
    requests.push(route.request().postDataJSON());
    const response = requests.length === 1 ? { question } : { text: "Hi Ana, Friday at two works." };
    return route.fulfill({ json: { ok: true, ...response } });
  });

  await openMail(page);
  await page.getByTestId("mail-sorting-no").click();
  await page.getByTestId("mail-sorting").click();
  await page.getByTestId("mail-writing-toggle").click();
  const preferences = page.getByTestId("mail-writing-settings");
  await preferences.getByLabel("Writing style").selectOption("students");
  await preferences.getByText("Choose examples from Sent").click();
  await preferences.getByLabel(/Agenda for the workshop/).check();
  await preferences.getByText(/Suggest preferences/).click();
  await expect(preferences.getByLabel("Tone")).toHaveValue("Warm");
  await preferences.getByLabel("Tone").fill("Encouraging");
  await preferences.getByLabel(/Learn from replies/).check();
  await preferences.getByText("Save style").click();
  await expect(preferences.getByText("Saved.")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("mail-writing-preferences.png") });
  await page.getByTestId("mail-settings-close").click();

  await openPlan(page);
  await page.getByTestId("mail-free-note").fill("Suggest either 10 am or 2 pm on Friday.");
  await page.getByTestId("mail-comments").getByLabel("Writing style").selectOption("students");
  await page.getByTestId("mail-write-reply").click();
  const followUp = page.getByTestId("mail-follow-up");
  await expect(followUp).toContainText(question.prompt);
  await expect(page.getByTestId("mail-draft-body")).toHaveValue("");
  await expect(page.getByTestId("mail-send")).toBeDisabled();
  await page.screenshot({ path: testInfo.outputPath("mail-follow-up.png") });
  // The sidecar keeps the decision separately from the editable message.
  const saved = {
    id: (requests[0] as {id: string}).id, to: "ana@example.com", cc: "", subject: "Re: Plan for Friday",
    thread_key: "a1a1a1a1a1a1a1a1", answers_id: "<2@example.com>", answers: "Ana", reply: true,
    updated_at: Math.floor(Date.now() / 1000), body: "", interrupted: false, question,
  };
  await page.route(/\/v1\/mail\/drafts(?:\/[^?]+)?(?:\?.*)?$/, (route) => {
    if (route.request().method() !== "GET" || requests.length !== 1) return route.fallback();
    const list = new URL(route.request().url()).pathname.endsWith("/drafts");
    return route.fulfill({ json: list ? { ok: true, drafts: [saved] } : { ok: true, draft: saved } });
  });
  await page.getByTestId("mail-tab-drafts").click();
  await expect(page.getByTestId("mail-row")).toContainText(question.prompt);
  await page.getByTestId("mail-row").click();
  await expect(followUp).toContainText(question.prompt);
  await expect(page.getByTestId("mail-send")).toBeDisabled();
  await expect(page.getByTestId("mail-comments").getByLabel("Writing style")).toHaveValue("students");
  await page.screenshot({ path: testInfo.outputPath("mail-question-reopened.png") });
  await followUp.getByText("2 pm").click();
  await expect(followUp).toHaveCount(0);
  await expect(page.getByTestId("mail-draft-body")).toHaveValue("Hi Ana, Friday at two works.");
  await expect(page.getByTestId("mail-send")).toBeEnabled();
  expect(requests).toEqual([
    expect.objectContaining({ audience: "students" }),
    expect.objectContaining({ audience: "students", answers: [{ question: question.prompt, answer: "2 pm" }] }),
  ]);
});

test("only checked Slack excerpts guide the reply and Drive previews stay out of the writing model", async ({ page }, testInfo) => {
  const file = {
    account: "work@example.com", id: "agenda", name: "Agenda.pdf", version: "3", modified: "2026-10-12T10:00:00Z",
  };
  const draft = "Hi Ana, let’s meet in room 3.";
  const requests: string[] = [];
  const writes: unknown[] = [];
  await page.route("**/v1/mail/sources*", (route) => {
    const body = route.request().postDataJSON();
    requests.push(body.action);
    const json = (data: object) => route.fulfill({ json: { ok: true, ...data } });
    switch (body.action) {
      case "connections":
        return json({ drives: ["home@example.com", file.account], slack: true });
      case "channels":
        return json({ team: "T111", channels: [{ id: "C123", name: "workshop" }] });
      case "history":
        expect(body).toMatchObject({ team: "T111", channel: "C123" });
        return json({ messages: [
          { text: "Room 3 is available. https://private.example", ts: "100.120000", date: file.modified },
          { text: "Staff only", ts: "100.130000", date: file.modified },
        ] });
      case "files":
        expect(body.drive).toBe(file.account);
        return json({ files: [{ ...file, folder: false }] });
      case "excerpt":
        expect(body.file).toEqual(file);
        expect(body.preview_only).toBe(true);
        return json({ excerpt: "The meeting is on Friday." });
      default:
        throw new Error("Unexpected request");
    }
  });
  await page.route("**/v1/mail/reply*", (route) => {
    writes.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true, text: draft } });
  });

  await openMail(page);
  await openPlan(page);
  expect(requests).toEqual([]);
  const panel = page.locator(".mail-sources");
  await panel.locator("summary").click();
  await panel.getByLabel("Drive account").selectOption(file.account);
  await panel.getByText("Browse").click();
  await panel.getByRole("button", { name: /Agenda.pdf/ }).click();
  await expect(panel).toContainText("The meeting is on Friday.");
  await expect(panel).toContainText("Drive previews stay here.");
  await expect(page.getByTestId("mail-write-hint")).toBeVisible();
  await panel.getByPlaceholder("Find a channel").fill("workshop");
  await panel.getByRole("button", { name: "Find", exact: true }).click();
  await panel.getByLabel("Slack channel").selectOption("C123");
  await panel.getByLabel(/Room 3 is available/).check();
  await expect(panel.locator("summary")).toContainText("(2)");
  await page.screenshot({ path: testInfo.outputPath("mail-selected-sources.png") });
  await panel.locator("summary").click();
  await page.getByTestId("mail-write-reply").click();
  await expect(page.getByTestId("mail-draft-body")).toHaveValue(draft);
  expect(requests).toEqual(["connections", "files", "excerpt", "channels", "history"]);
  expect(writes).toEqual([expect.objectContaining({ context: expect.stringContaining("Room 3 is available") })]);
  expect(JSON.stringify(writes)).not.toMatch(/https:|Staff only|drive_file|work@example.com|Agenda.pdf|Friday/);
  const review = page.getByTestId("mail-review");
  await page.getByTestId("mail-send").click();
  await expect(review).toContainText("No attachments");
  await page.keyboard.press("Escape");
  await page.getByText("Attach Agenda.pdf").click();
  await expect(page.getByTestId("mail-save-state")).toHaveText("Saved");
  await page.getByTestId("mail-send").click();
  await expect(review).toContainText("Agenda.pdf");
  await expect(review).toContainText("work@example.com");
  await expect(review).not.toContainText("Room 3 is available");
  await page.screenshot({ path: testInfo.outputPath("mail-attachment-review.png") });
});
