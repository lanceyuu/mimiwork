const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium, webkit } = require("../../surfaces/gui/node_modules/playwright");
const file = path.resolve(process.argv[2] || "MimiWork.html");
const shots = process.argv[3];
const shared = [
  "duckling", "bluebird", "mapleLeaf", "butterfly", "bubble", "starlight", "ball", "paperPlane",
  "bored", "angry", "sad", "puzzled", "delight", "happy", "love", "tired", "yawn", "sleep",
  "dream", "wake", "nap", "rise", "idle", "thinking", "sniff", "wink", "tongue", "groom",
  "happyHop", "scratch", "working", "alert", "done",
];
const work = shared.indexOf("working");
const solid = [
  ...shared.slice(0, 8), "firefly", ...shared.slice(8, work),
  "breathe", "wave", "stretch", "shakeOff", "working", "typing", "inspect", "notes", "alert", "done",
];
const teal = [...shared.slice(0, work), "follow", "listen", "scamper", ...shared.slice(work)];

// Advance browser time without waiting for several minutes of playback. Keep
// real image decoding, React state changes and the actual production renderer.
function clock() {
  let stamp = 0, token = 0;
  const calls = new Map();
  window.requestAnimationFrame = callback => { calls.set(++token, callback); return token; };
  window.cancelAnimationFrame = id => calls.delete(id);
  const channel = new MessageChannel();
  const waiting = [];
  channel.port1.onmessage = () => waiting.shift()();
  const turn = () => new Promise(resolve => { waiting.push(resolve); channel.port2.postMessage(0); });
  window.tick = async (ms = 0) => {
    stamp += ms;
    const batch = [...calls.values()];
    calls.clear();
    batch.forEach(callback => callback(stamp));
    await turn();
    await turn();
  };
  window.click = async target => {
    const button = document.querySelector(target)
      || [...document.querySelectorAll("button")].find(node => node.textContent.trim() === target);
    if (!button || button.disabled) throw Error("Unavailable control " + target);
    button.click();
    await turn();
    await turn();
  };
  window.check = (ok, message) => { if (!ok) throw Error(message); };
  window.position = () => Number(document.querySelector("#progress").value);
  window.seek = async ms => {
    const input = document.querySelector("#progress");
    const { set } = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
    set.call(input, String(ms));
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await turn();
  };
}

async function playEveryClip({ style, order }) {
  const sprite = () => document.querySelector("[data-testid=companion-sprite]");
  const current = () => document.querySelector(".stage").dataset.name;
  const queue = () => [...document.querySelectorAll(".queue li")].map(li => li.dataset.name);
  await click("#" + style);
  await click("Select all");
  check(String(queue()) === String(order), "Wrong selection order");
  await click("Clear");
  await click("#all");
  for (const name of order) {
    check(current() === name, "Expected " + name + ", got " + current());
    const body = sprite();
    const images = [...body.querySelectorAll("img")];
    const is3d = style === "solid";
    check(body.dataset.action === name && body.dataset.style === (is3d ? "3d" : "teal"), "Wrong renderer for " + name);
    await Promise.all(images.map(image => image.decode()));
    for (const image of images) {
      const columns = parseFloat(image.style.width) / 100;
      const rows = parseFloat(image.style.height) / 100;
      const cell = columns === 12 ? 256 : 192;
      check(image.naturalWidth === columns * cell && image.naturalHeight === rows * cell, "Sheet dimensions for " + name);
      check(image.complete && image.src.startsWith("data:image/"), "Missing embedded sheet for " + name);
    }
    const drawings = new Set();
    if (!is3d) {
      const background = body.firstElementChild.style.backgroundImage;
      if (name === "idle") {
        check(background.startsWith('url("data:image/'), "Missing Teal atlas");
        const image = new Image();
        image.src = background.slice(5, -2);
        await image.decode();
        check(image.naturalWidth === 1536 && image.naturalHeight === 2288, "Teal sheet dimensions");
      }
      check(background || body.querySelector("svg"), "Missing Teal pose for " + name);
    }
    await tick();
    const frames = new Set();
    const ms = Number(document.querySelector("#progress").max);
    for (let i = 1; i < 16; i++) {
      await tick(ms / 16);
      check(current() === name && position() > 0, "Unexpected timing for " + name);
      frames.add([body.dataset.sheet, body.dataset.row, body.dataset.frame].join());
      if (is3d) check(images.some(i => i.style.opacity === "1"), "Invisible body " + name);
      else if (body.firstElementChild.tagName === "svg") drawings.add(body.firstElementChild.outerHTML);
      if (i === 8 && ["duckling", "bluebird", "mapleLeaf"].includes(name)) {
        check(images.at(-1).style.width === "1200%" && +images.at(-1).style.opacity > 0, "Hidden visitor " + name);
      }
    }
    check(frames.size > 1, "Frozen " + name);
    check(drawings.size !== 1, "Static Teal drawing for " + name);
    await tick(ms / 16 + 1);
    await tick();
  }
  check(current() === order[0], "Did not loop " + style);
}

async function controls(style) {
  const $ = selector => document.querySelector(selector);
  const current = () => $(".stage").dataset.name;
  const queue = () => [...document.querySelectorAll(".queue li")].map(node => node.dataset.name).join();
  await click("#" + style);
  if (!$(".transport input").checked) await click(".transport input");
  await tick();
  await tick(850);
  await click("#playback");
  await tick(900);
  check(position() === 850, "Pause moved");
  await click("#actual");
  const width = () => Math.round($("[data-testid=companion-sprite]").getBoundingClientRect().width);
  check(width() === 110 && position() === 850, "App size reset");
  await click("#large");
  check(width() === (style === "solid" ? 240 : 208), "Large size");
  await seek(2650);
  check(position() === 2650, "Seek to duckling hop");
  if (style === "solid") check($(".artwork > div").dataset.sheet === "happyHop", "Seek to 3D hop");
  $("#progress").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  await tick();
  check(position() === Math.round(2650 + 1000 / (style === "solid" ? 16 : 24)), "Keyboard seek");
  await click("#replay");
  check(position() === 0, "Replay failed");
  await tick();
  await tick(520);
  for (const hidden of [true, false]) {
    Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
    document.dispatchEvent(new Event("visibilitychange"));
    await tick(20000);
    check(position() === 520, "Hidden tab advanced");
  }
  delete document.hidden;
  await tick(320);
  check(position() === 840, "Did not resume");
  await click("#still");
  await tick(2000);
  check(position() === 840 && $("#playback").disabled, "Still mode failed");
  await click("#still");
  await click("Sleep");
  await click(".scene[data-name=nap]");
  const sleeping = $("[data-testid=companion-sprite]").firstElementChild;
  await tick();
  await tick(Number($("#progress").max) + 1);
  check(current() === "nap" && position() === 0 && sleeping === $("[data-testid=companion-sprite]").firstElementChild, "Nap repeat reloaded");
  await click(".scene[data-name=rise]");
  check(current() === "rise" && Number($("#progress").max) > 0, "Gentle rise");
  await click(".transport input");
  await click("Try bedtime");
  check(queue() === "tired,yawn,sleep,wake", "Bedtime order");
  for (const name of queue().split(",")) {
    await tick();
    check(current() === name && $(".queue [aria-current]").dataset.name === name, "Bedtime " + name);
    if (name === "sleep") check($("#progress").max === (style === "solid" ? "8000" : "2000"), "Missing second breath");
    await tick(Number($("#progress").max) + 1);
    await tick();
  }
  check(current() === "wake" && position() === Number($("#progress").max) && $("#playback").textContent.trim() === "Play", "Repeat off");
  await click("#playback");
  check(current() === "tired", "Restart mix");
  await click("Clear");
  await click("Feelings");
  await click("[data-add=sad]");
  await click("[data-add=happy]");
  await click("[data-add=sad]");
  await click(".queue li:nth-child(2) [aria-label$=earlier]");
  check(queue() === "happy,sad,sad", "Move earlier");
  await click("Play mix");
  for (const name of queue().split(",")) {
    await tick();
    check(current() === name && position() === 0, "Repeated entry " + name);
    await tick(Number($("#progress").max) + 1);
    await tick();
  }
  await click("Shuffle");
  check(queue() !== "happy,sad,sad", "Shuffle");
  await click(".queue li [aria-label^=Remove]");
  const saved = queue();
  await click(style === "solid" ? "#teal" : "#solid");
  check(!queue(), "Shared queue");
  await click("#" + style);
  check(saved.split(",").length === 2 && queue() === saved, "Lost " + style + " mix");
  await click("Clear");
}

async function checkScamper() {
  await click("#teal");
  await click("Gestures");
  await click(".scene[data-name=scamper]");
  const stage = document.querySelector(".stage").getBoundingClientRect();
  const sprite = document.querySelector("[data-testid=companion-sprite]");
  for (const mode of ["#actual", "#large"]) {
    await click(mode);
    const ms = Number(document.querySelector("#progress").max);
    for (let i = 0; i <= 32; i++) {
      await seek(Math.floor(i * ms / 32));
      const pose = sprite.firstElementChild.getBoundingClientRect();
      check(pose.left >= stage.left && pose.right <= stage.right, "Clipped scamper at " + innerWidth + " px");
    }
  }
  await seek(1050);
}

async function test(engine) {
  const browser = await engine.launch();
  try {
    const errors = [];
    // WebKit's offline flag also blocks file://. Reject all network requests
    // explicitly in both engines, including any attempted by embedded assets.
    const page = await browser.newPage({ viewport: { width: 1250, height: 840 } });
    await page.route(/^https?:/, route => route.abort());
    page.on("pageerror", e => errors.push(e.message));
    page.on("request", r => { if (/^https?:/.test(r.url())) errors.push(r.url()); });
    await page.goto(pathToFileURL(file).href);
    await page.waitForFunction(() => Number(document.querySelector("#progress")?.value) > 1200
      && Number(document.querySelector("[data-action=duckling]")?.dataset.frame) > 0);
    if (shots) {
      fs.mkdirSync(shots, { recursive: true });
      await page.screenshot({ path: path.join(shots, engine.name() + "-playing.png") });
    }
    await page.getByRole("button", { name: "Pause" }).click();
    const pausedAt = await page.locator("#progress").inputValue();
    await page.getByRole("button", { name: "App size" }).click();
    assert.equal(await page.locator("#progress").inputValue(), pausedAt);
    await page.addInitScript(clock);
    await page.reload();
    await page.waitForSelector(".stage");
    assert.equal(await page.locator("nav a").getAttribute("href"), "./Classic.html");
    assert.equal(await page.locator(".stage").getAttribute("data-name"), "duckling");
    assert.equal(await page.locator("#teal").getAttribute("aria-pressed"), "true");
    assert.equal(await page.evaluate(async () => {
      await document.fonts.ready;
      return [...document.fonts].some(font => font.status === "loaded" && font.family.includes("Public Sans"));
    }), true);
    await page.evaluate(playEveryClip, { style: "solid", order: solid });
    await page.evaluate(playEveryClip, { style: "teal", order: teal });
    await page.evaluate(controls, "solid");
    await page.evaluate(controls, "teal");
    for (const width of [1250, 800, 390, 320]) {
      await page.setViewportSize({ width, height: 840 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "Overflow " + width);
      if (width === 320) await page.evaluate(checkScamper);
      if (shots && width !== 320) {
        await page.evaluate(async width => {
          await click(width === 800 ? "#solid" : "#teal");
          if (width === 390) await click("Try bedtime");
          await seek(1200);
          await Promise.all([...document.images].map(image => image.decode()));
          await tick();
        }, width);
      }
      if (shots) {
        await page.screenshot({ path: path.join(shots, engine.name() + "-" + width + ".png"), fullPage: true });
      }
    }
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.reload();
    await page.waitForSelector(".stage");
    await page.evaluate(async () => {
      await tick();
      await tick(800);
      check(position() === 0 && document.querySelector("#still:checked:disabled"), "System reduced motion");
      await seek(1800);
      await tick(1200);
      check(position() === 1800, "Reduced-motion frame selection");
    });
    assert.deepEqual(errors, []);
    console.log(engine.name(), "passed 41 3D animations, 36 Teal animations, controls, mixes, layout and reduced motion");
  } finally {
    await browser.close();
  }
}

(async () => {
  for (const engine of [chromium, webkit]) await test(engine);
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
