const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium, webkit } = require("../../surfaces/gui/node_modules/playwright");
const file = path.resolve(process.argv[2] || "MimiWork.html");
const shots = process.argv[3];
const solid = [
  "duckling", "bluebird", "mapleLeaf", "butterfly", "bubble", "starlight", "ball", "paperPlane",
  "bored", "angry", "sad", "puzzled", "delight", "happy", "love", "tired", "yawn", "sleep",
  "dream", "wake", "nap", "rise", "idle", "thinking", "sniff", "wink", "tongue", "groom",
  "happyHop", "scratch", "working", "alert", "done",
];
const teal = ["follow", "listen", "scamper", "nap", "idle", "working", "alert", "done"];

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
  const sprite = () => document.querySelector(".artwork > div");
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
    if (is3d) {
      check(body.dataset.action === name && images.length > 0, "Missing 3D motion " + name);
      await Promise.all(images.map(image => image.decode()));
      for (const image of images) {
        const columns = parseFloat(image.style.width) / 100;
        const rows = parseFloat(image.style.height) / 100;
        const cell = columns === 12 ? 256 : 192;
        check(image.naturalWidth === columns * cell && image.naturalHeight === rows * cell, "Sheet dimensions for " + name);
      }
      check(images.every(i => i.complete && i.naturalWidth && i.src.startsWith("data:image/")), "Incomplete " + name);
    } else {
      check(body.dataset.style === "teal", "Missing Teal poses");
      if (name === order[0]) {
        const image = new Image();
        image.src = body.firstElementChild.style.backgroundImage.slice(5, -2);
        await image.decode();
        check(image.naturalWidth === 1536 && image.naturalHeight === 2288, "Teal sheet dimensions");
      }
    }
    await tick();
    const frames = new Set();
    const ms = Number(document.querySelector("#progress").max);
    for (let i = 1; i < 16; i++) {
      await tick(ms / 16);
      check(current() === name && position() > 0, "Unexpected timing for " + name);
      frames.add([body.dataset.sheet, body.dataset.row, body.dataset.frame].join());
      if (is3d) check(images.some(i => i.style.opacity === "1"), "Invisible body " + name);
      if (i === 8 && ["duckling", "bluebird", "mapleLeaf"].includes(name)) {
        check(images.at(-1).style.width === "1200%" && +images.at(-1).style.opacity > 0, "Hidden visitor " + name);
      }
    }
    check(frames.size > 1, "Frozen " + name);
    await tick(ms / 16 + 1);
    await tick();
  }
  check(current() === order[0], "Did not loop " + style);
}

async function controls() {
  const $ = selector => document.querySelector(selector);
  const current = () => $(".stage").dataset.name;
  const queue = () => [...document.querySelectorAll(".queue li")].map(node => node.dataset.name).join();
  await click("#solid");
  await tick();
  await tick(850);
  await click("#playback");
  await tick(900);
  check(position() === 850, "Pause moved");
  await click("#actual");
  check($(".artwork > div").offsetWidth === 110 && position() === 850, "App size reset");
  await click("#large");
  check($(".artwork > div").offsetWidth === 240, "Large size");
  await seek(2650);
  check(position() === 2650 && $(".artwork > div").dataset.sheet === "happyHop", "Seek to duckling hop");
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
  const sleeping = $(".artwork img");
  await tick();
  await tick(3100);
  check(current() === "nap" && position() === 0 && sleeping === $(".artwork img"), "Nap repeat reloaded");
  await click(".scene[data-name=rise]");
  check(current() === "rise" && $("#progress").max === "2000", "Gentle rise");
  await click(".transport input");
  await click("Try bedtime");
  check(queue() === "tired,yawn,sleep,wake", "Bedtime order");
  for (const name of queue().split(",")) {
    await tick();
    check(current() === name && $(".queue [aria-current]").dataset.name === name, "Bedtime " + name);
    if (name === "sleep") check($("#progress").max === "2000", "Missing second breath");
    await tick(Number($("#progress").max) + 1);
    await tick();
  }
  check(current() === "wake" && position() === 1500 && $("#playback").textContent.trim() === "Play", "Repeat off");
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
  await click("#teal");
  check(!queue(), "Shared queue");
  await click("#solid");
  check(saved.split(",").length === 2 && queue() === saved, "Lost 3D mix");
  await click("Clear");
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
    await page.waitForFunction(() => Number(document.querySelector("#progress")?.value) > 900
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
    assert.equal(await page.evaluate(async () => {
      await document.fonts.ready;
      return [...document.fonts].some(font => font.status === "loaded" && font.family.includes("Public Sans"));
    }), true);
    await page.evaluate(playEveryClip, { style: "solid", order: solid });
    await page.evaluate(playEveryClip, { style: "teal", order: teal });
    await page.evaluate(controls);
    for (const width of [1250, 800, 390, 320]) {
      await page.setViewportSize({ width, height: 840 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "Overflow " + width);
      if (shots) {
        await page.evaluate(async width => {
          await click(width === 800 ? "#teal" : "#solid");
          if (width === 390) await click("Try bedtime");
          if (width === 320) await click("Clear");
          await seek(1200);
          await Promise.all([...document.images].map(image => image.decode()));
          await tick();
        }, width);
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
    console.log(engine.name(), "passed 33 3D animations, 8 Teal animations, controls, mixes, layout and reduced motion");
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
