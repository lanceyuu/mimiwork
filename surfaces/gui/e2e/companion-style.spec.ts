import { test, expect, mockApi } from "./fixtures";

test("the saved Mimi choice updates the floating pet in another window", async ({ page, context }, testInfo) => {
  // Simulate an existing installation, including a second webview on the old preference.
  await page.addInitScript(() => localStorage.setItem("mimiwork-companion-style", "classic"));
  await page.goto("/");
  await page.getByTestId("account-row").click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const card = page.getByTestId("companion-style-card");
  await expect(card.getByRole("radio", { name: "3D Mimi" })).toBeChecked();
  await expect(card.getByRole("radio")).toHaveCount(3);
  const rows = () => card.locator("label").evaluateAll((choices) =>
    new Set(choices.map((choice) => choice.getBoundingClientRect().top)).size,
  );
  expect(await rows()).toBe(1);
  const viewport = page.viewportSize()!;
  // The navigation rail collapses below 1100px, leaving room for all three
  // choices even at 900px. Exercise a window narrow enough to wrap them.
  await page.setViewportSize({ width: 760, height: viewport.height });
  await expect.poll(rows).toBeGreaterThan(1);
  expect(await card.getByRole("radiogroup").evaluate((group) => group.scrollWidth <= group.clientWidth)).toBe(true);
  await card.screenshot({ path: testInfo.outputPath("narrow-mimi-settings.png") });
  await page.setViewportSize(viewport);

  const pet = await context.newPage();
  await mockApi(pet);
  let pending = 0;
  await pet.route("**/v1/activity", (route) => route.fulfill({ json: { busy: pending > 0, pending_input: pending, running_sessions: 0, running_automations: 0 } }));
  await pet.goto("/#companion");
  const sprite = pet.getByTestId("companion-sprite");
  await expect(sprite).toHaveAttribute("data-style", "3d");
  await expect(sprite).toHaveAttribute("data-phase", "idle");
  await pet.bringToFront();
  await expect(sprite).not.toHaveAttribute("data-frame", "0");
  expect(await sprite.locator("img").evaluate((image) => [image.naturalWidth, image.naturalHeight])).toEqual([1536, 1536]);
  await card.screenshot({ path: testInfo.outputPath("3d-mimi-settings.png") });
  await sprite.screenshot({ path: testInfo.outputPath("3d-mimi.png") });
  await pet.reload();
  await expect(sprite).toHaveAttribute("data-style", "3d");
  await pet.emulateMedia({ reducedMotion: "reduce" });
  await expect(sprite).toHaveAttribute("data-frame", "0");
  await pet.emulateMedia({ reducedMotion: "no-preference" });
  await card.getByRole("radio", { name: "Teal Mimi" }).check();
  await expect(pet.getByTestId("companion-sprite")).toHaveAttribute("data-style", "teal");
  await expect(sprite).toHaveAttribute("data-action", "idle");
  await expect(pet.getByTestId("companion-sprite")).toHaveAttribute("data-row", "0");
  const atlasSize = await pet.getByTestId("companion-sprite").locator(":scope > div").evaluate(async (element) => {
    const image = new Image();
    image.src = getComputedStyle(element).backgroundImage.slice(5, -2);
    await image.decode();
    return [image.naturalWidth, image.naturalHeight];
  });
  expect(atlasSize).toEqual([1536, 2288]);
  await card.screenshot({ path: testInfo.outputPath("mimi-style-settings.png") });
  await pet.getByTestId("companion-pet-zone").screenshot({ path: testInfo.outputPath("teal-mimi.png") });

  pending = 1;
  await pet.reload();
  await expect(sprite).toHaveAttribute("data-action", "alert");
  await expect(pet.getByTestId("companion-sprite")).toHaveAttribute("data-row", "6");
  await expect(pet.getByTestId("companion-bubble")).toContainText("need your OK");
  await expect(pet.getByTestId("companion-zzz")).toHaveCount(0);
  await page.reload();
  await page.getByTestId("account-row").click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("radio", { name: "Teal Mimi" })).toBeChecked();
  await page.getByRole("radio", { name: "Classic Mimi" }).check();
  await expect(pet.getByTestId("companion-sprite")).toHaveAttribute("data-style", "classic");
  await expect(pet.getByTestId("companion-sprite")).toHaveAttribute("data-phase", "alert");
  await pet.reload();
  await expect(sprite).toHaveAttribute("data-style", "classic");
  await card.getByRole("radio", { name: "3D Mimi" }).check();
  await expect(sprite).toHaveAttribute("data-style", "3d");
  await pet.close();
});

test("the gallery plays Classic, 3D and Teal actions and respects reduced motion", async ({ page }, testInfo) => {
  // Hold all tiles at the start while the browser decodes the sheets.
  const start = Date.now();
  await page.clock.install({ time: start });
  await page.clock.pauseAt(start + 60_000);
  await page.goto("/#companion-gallery");
  const dream = page.locator('[data-style="3d"][data-action="dream"]');
  await expect(dream.locator("img")).toHaveCount(3);
  await expect.poll(() => page.locator("[data-style] img").evaluateAll((images) =>
    images.filter((image) => !(image as HTMLImageElement).naturalWidth).map((image) => image.getAttribute("src")),
  )).toEqual([]);
  await page.clock.runFor(100);
  for (const name of ["bluebird", "mapleLeaf", "duckling"]) {
    const sprite = page.locator(`[data-style="classic"][data-scene="${name}"]`);
    const visitor = sprite.locator("img");
    await expect(visitor).toHaveCSS("opacity", "1");
    await expect(visitor).toHaveCSS("pointer-events", "none");
    await expect(visitor).toHaveCSS("width", "1320px");
    await expect(sprite).toHaveCSS("width", "110px");
    await expect(sprite).toHaveCSS("overflow", "hidden");
  }
  for (const [phase, rows] of Object.entries({ idle: 8, sleep: 6, alert: 4, nap: 6, wake: 4 })) {
    const sheet = page.locator(`[data-style="3d"][data-phase="${phase}"] img`);
    await expect(sheet).toHaveCSS("opacity", "1");
    const dimensions = await sheet.evaluate((image: HTMLImageElement) => [image.naturalWidth, image.naturalHeight]);
    expect(dimensions).toEqual([1536, 192 * rows]);
  }
  const actions = page.locator('[data-style="3d"][data-action]');
  await expect(actions).toHaveCount(41);
  const visitors = page.locator('[data-style="3d"] img[src*="mimi-pet/"]');
  await expect(visitors).toHaveCount(3);
  await expect(visitors.first()).toHaveCSS("opacity", "1");
  const teal = page.locator('[data-style="teal"][data-action]');
  await expect(teal).toHaveCount(36);
  const tealDrawings = page.locator('[data-style="teal"][data-action]:not([data-row])');
  await expect(tealDrawings).toHaveCount(27);
  await expect(tealDrawings.locator("img")).toHaveCount(3);
  await expect(page.locator('[data-style="teal"][data-action="dream"] svg').first()).toBeVisible();
  for (const extra of ["follow", "listen", "scamper"]) {
    await expect(page.locator(`[data-style="teal"][data-action="${extra}"]`)).toHaveAttribute("data-row", /^\d+$/);
  }
  // Inspect the six-second dream at 3 s and 5 s.
  await page.clock.fastForward(2900);
  await expect(dream.locator('img[src*="slumber.webp"]')).toHaveCSS("opacity", "1");
  await page.clock.fastForward(2000);
  await expect(dream.locator('img[src*="awaken.webp"]')).toHaveCSS("opacity", "1");
  await page.screenshot({ path: testInfo.outputPath("mimi-gallery.png"), fullPage: true });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(page.locator("[data-scene] img")).toHaveCount(0);
  await expect(visitors).toHaveCount(0);
  await expect(page.locator('[data-style="3d"][data-frame="0"]')).toHaveCount(41);
  await expect(tealDrawings.locator("img")).toHaveCount(0);
  await expect(page.locator('[data-style="teal"][data-action]:not([data-row])[data-frame="0"]')).toHaveCount(27);
});
