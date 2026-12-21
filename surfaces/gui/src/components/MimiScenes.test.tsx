/** The playful scenes' clock: what the sprite and the visitor do at a given second. */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SHEETS, SIZE } from "../mimiSheets";
import { Mimi3DFrame, Mimi3DSprite, sample3DAction, THREE_D_ACTIONS, type ThreeDAction } from "./Mimi3DSprite";
import { MimiScene, SCENES, sampleScene, type SceneName } from "./MimiScenes";

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function sceneClock() {
  let callback: FrameRequestCallback | undefined;
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => { callback = fn; return 1; });
  vi.stubGlobal("cancelAnimationFrame", () => { callback = undefined; });
  return {
    pending: () => Boolean(callback),
    tick(time: number) {
      const fn = callback!;
      callback = undefined;
      act(() => fn(time));
    },
  };
}

describe("3D Mimi", () => {
  const sprite = () => screen.getByTestId("companion-sprite");
  const image = () => sprite().querySelector("img")!;

  it("covers all Classic actions and keeps every sampled cell inside its 3D atlas", () => {
    const cells = {
      idle: 64, working: 48, alert: 32, nap: 48, done: 32, rise: 32,
      thinking: 64, wink: 32, tired: 32, happy: 32, love: 32, tongue: 32, groom: 64,
      yawn: 64, sniff: 48, happyHop: 64, scratch: 32, sleep: 64, wake: 24,
      typing: 80, notes: 80, inspect: 80, stretch: 64, wave: 56, shakeOff: 48, firefly: 80, breathe: 80,
      angry: 48, sad: 48, puzzled: 48,
    };
    const names = Object.keys(THREE_D_ACTIONS) as ThreeDAction[];
    expect(names.sort()).toEqual(Object.keys({ ...cells, ...SCENES }).sort());
    expect(names).toHaveLength(41);
    for (const name of names) {
      const { duration, sheets } = THREE_D_ACTIONS[name];
      const seen = new Set<string>();
      for (let i = 0; i <= duration * 48; i++) {
        const { sheet, frame } = sample3DAction(name, i / 48);
        if (frame > 0) seen.add(sheet);
        expect(Number.isInteger(frame) && frame >= 0 && frame < cells[sheet]).toBe(true);
      }
      expect([...seen]).toEqual(sheets);
      expect(sample3DAction(name, Number.NaN).frame).toBe(0);
    }
  });

  it("keeps the eyes closed from yawn 50 through a slow breath and opens them before resting", () => {
    for (const [time, sheet, frame] of [
      [2.19, "yawn", 50], [2.2, "sleep", 0], [2.7, "sleep", 16], [3.7, "sleep", 48],
      [4.2, "wake", 0], [5.79, "wake", 23], [5.8, "yawn", 0],
    ] as const) {
      expect(sample3DAction("dream", time)).toMatchObject({ sheet, frame });
    }
  });

  it.each([["rise", "nap"], ["wake", "slumber"]] as const)(
    "holds the previous sleeping pose until the %s animation decodes", (action, previous) => {
      render(<Mimi3DFrame action={action} time={0} />);
      expect(sprite().style.backgroundImage).toContain(`/${previous}.webp`);
      fireEvent.load(image());
      expect(sprite().style.backgroundImage).toBe("");
      expect(image().style.opacity).toBe("1");
    },
  );

  it.each([true, false])("retries a loaded sleep sheet once, recovery %s", async (recover) => {
    render(<Mimi3DFrame action="sleep" time={1} />);
    const sheet = image();
    Object.defineProperties(sheet, { complete: { value: true }, naturalWidth: { value: 1536 } });
    const decode = vi.fn<() => Promise<void>>().mockRejectedValue(new Error("decode failed"));
    if (recover) decode.mockRejectedValueOnce(new Error("busy")).mockResolvedValueOnce();
    sheet.decode = decode;
    await act(async () => { fireEvent.load(sheet); });
    expect(decode).toHaveBeenCalledTimes(2);
    if (recover) expect(image().style.opacity).toBe("1");
    else expect(sprite().querySelector("img")).toBeNull();
  });

  it("loops upright sleep without a pause between breaths", () => {
    const { tick } = sceneClock();
    const onDone = vi.fn();
    render(<Mimi3DSprite action="sleep" onDone={onDone} />);
    fireEvent.load(image());
    tick(0);
    tick(3999);
    expect(sprite().dataset.frame).toBe("63");
    tick(4000);
    expect(sprite().dataset.frame).toBe("0");
    expect(onDone).not.toHaveBeenCalled();
  });

  it("seeks across visitor cues at studio size without a second clock or a body transform", () => {
    const { pending } = sceneClock();
    const view = render(<Mimi3DFrame action="bluebird" size={192} time={2.25} />);
    const layers = [...sprite().querySelectorAll("img")];
    expect(layers).toHaveLength(4);
    layers.forEach((layer) => fireEvent.load(layer));
    expect(sprite().style.width).toBe("192px");
    expect(sprite().style.transform).toBe("");
    expect(layers[1].src).toContain("/wink.webp");
    expect(layers.map((layer) => layer.style.opacity)).toEqual(["0", "1", "0", "1"]);
    expect(layers[3].style.transform).toBe("translate(-1152px, -768px)");
    view.rerender(<Mimi3DFrame action="bluebird" size={192} time={4.5} />);
    expect(layers.map((layer) => layer.style.opacity)).toEqual(["0", "0", "1", "1"]);
    view.rerender(<Mimi3DFrame action="bluebird" size={192} time={0} />);
    expect(layers.map((layer) => layer.style.opacity)).toEqual(["1", "0", "0", "0"]);
    expect(pending()).toBe(false);
  });

  it.each(["angry", "sad", "puzzled", "starlight", "ball", "paperPlane"] as const)(
    "pairs %s with 3D body movement and vector details", (action) => {
      render(<Mimi3DFrame action={action} time={2.5} />);
      const layers = [...sprite().querySelectorAll("img")];
      layers.forEach((layer) => fireEvent.load(layer));
      const sheet = sample3DAction(action, 2.5).sheet;
      if (["angry", "sad", "puzzled"].includes(action)) expect(sheet).toBe(action);
      expect(layers.find((layer) => layer.style.opacity === "1")?.src).toContain(`/mimi-3d/${sheet}.webp`);
      expect(sprite().querySelector("svg path")).toBeTruthy();
      expect(sprite().style.transform).toBe("");
    },
  );

  it("waits for the entire visit, continues after a missing visitor and finishes once", () => {
    const { tick, pending } = sceneClock();
    const onDone = vi.fn();
    render(<Mimi3DSprite phase="idle" action="duckling" onDone={onDone} />);
    const [happy, hop, guest] = sprite().querySelectorAll("img");
    fireEvent.load(happy);
    fireEvent.error(guest);
    expect(pending()).toBe(false);
    fireEvent.load(hop);
    tick(0);
    tick(2750);
    expect(sprite().dataset.sheet).toBe("happyHop");
    expect(hop.style.opacity).toBe("1");
    tick(6000);
    expect(onDone).toHaveBeenCalledOnce();
    expect(pending()).toBe(false);
  });

  it("keeps the preview visible until the webview can draw the decoded sheet", async () => {
    const { pending } = sceneClock();
    render(<Mimi3DSprite phase="idle" onDone={vi.fn()} />);
    let decoded!: () => void;
    image().decode = () => new Promise<void>((resolve) => { decoded = resolve; });
    fireEvent.load(image());
    expect(sprite().style.backgroundImage).toContain("preview.png");
    expect(pending()).toBe(false);
    await act(async () => decoded());
    expect(image().style.opacity).toBe("1");
    expect(pending()).toBe(true);
  });

  it.each([
    ["idle", "idle", 64], ["sleep", "working", 48], ["nap", "nap", 48], ["alert", "alert", 32],
  ] as const)("loops the %s sheet at 16 fps after it loads", (phase, filename, frames) => {
    const { tick, pending } = sceneClock();
    const onDone = vi.fn();
    render(<Mimi3DSprite phase={phase} action={filename} onDone={onDone} />);
    expect(image().src).toContain(`/${filename}.webp`);
    expect(image().style.opacity).toBe("0");
    expect(pending()).toBe(false);
    fireEvent.load(image());
    expect(image().style.opacity).toBe("1");
    tick(0);
    tick((frames - 1) * 62.5);
    expect(sprite().dataset.frame).toBe(String(frames - 1));
    expect(image().style.transform).toBe(`translate(${-7 * SIZE}px, ${-(frames / 8 - 1) * SIZE}px)`);
    tick(frames * 62.5);
    expect(sprite().dataset.frame).toBe("0");
    expect(onDone).not.toHaveBeenCalled();
  });

  it("rotates through work without reporting completion, then yields to an approval", () => {
    const { tick } = sceneClock();
    const onDone = vi.fn();
    const view = render(<Mimi3DSprite phase="sleep" onDone={onDone} />);
    let now = 0;
    for (const action of ["working", "typing", "inspect", "notes"]) {
      expect(sprite().dataset.action).toBe(action);
      sprite().querySelectorAll("img").forEach((img) => fireEvent.load(img));
      tick(now);
      tick(now += 6000);
    }
    expect(sprite().dataset.action).toBe("working");
    view.rerender(<Mimi3DSprite phase="alert" onDone={onDone} />);
    expect(sprite().dataset.action).toBe("alert");
    expect(onDone).not.toHaveBeenCalled();
  });

  it("plays each new idle gesture once across visits, with quiet pauses", () => {
    const { tick } = sceneClock();
    const onDone = vi.fn();
    const view = render(<Mimi3DSprite phase="idle" onDone={onDone} />);
    let now = 0;
    const play = () => {
      sprite().querySelectorAll("img").forEach((img) => fireEvent.load(img));
      tick(now);
      tick(now += 6000);
    };
    const seen = new Set();
    for (let i = 0; i < 4; i++) {
      expect(sprite().dataset.action).toBe("idle");
      play();
      expect(sprite().dataset.action).toBe("breathe");
      play();
      seen.add(sprite().dataset.action);
      view.rerender(<Mimi3DSprite phase="idle" action="wink" onDone={onDone} />);
      view.rerender(<Mimi3DSprite phase="idle" onDone={onDone} />);
    }
    expect(seen).toEqual(new Set(["wave", "stretch", "firefly", "shakeOff"]));
    expect(onDone).not.toHaveBeenCalled();
  });

  it("holds the last celebration frame for a full beat and finishes once", () => {
    const { tick, pending } = sceneClock();
    const onDone = vi.fn();
    render(<Mimi3DSprite phase="wake" onDone={onDone} />);
    fireEvent.load(image());
    tick(0);
    tick(1999);
    expect(sprite().dataset.frame).toBe("31");
    expect(onDone).not.toHaveBeenCalled();
    tick(2000);
    expect(onDone).toHaveBeenCalledOnce();
    expect(pending()).toBe(false);
  });

  it("lands an interrupted celebration before perking up without completing the old action", () => {
    const { tick, pending } = sceneClock();
    const onDone = vi.fn();
    const view = render(<Mimi3DSprite phase="wake" onDone={onDone} />);
    fireEvent.load(image());
    tick(0);
    tick(1000);
    view.rerender(<Mimi3DSprite phase="alert" onDone={onDone} />);
    expect(pending()).toBe(false);
    expect(sprite().dataset.frame).toBe("16");
    expect(sprite().style.backgroundImage).toContain("wake.webp");
    sprite().querySelectorAll("img").forEach((img) => fireEvent.load(img));
    tick(2500);
    tick(2650);
    expect(sprite().dataset.sheet).toBe("done");
    expect(Number(sprite().dataset.frame)).toBeGreaterThan(16);
    tick(3000);
    expect(sprite().dataset.sheet).toBe("perk");
    tick(4000);
    expect(sprite().dataset.sheet).toBe("alert");
    expect(sprite().querySelectorAll("img")).toHaveLength(1);
    expect(onDone).not.toHaveBeenCalled();
    view.unmount();
    expect(pending()).toBe(false);
  });

  it("finishes a glance, opens the book once and puts it away before celebrating", () => {
    const { tick } = sceneClock();
    const onDone = vi.fn();
    const load = () => sprite().querySelectorAll("img").forEach((img) => fireEvent.load(img));
    const view = render(<Mimi3DSprite phase="idle" onDone={onDone} />);
    load();
    tick(0);
    tick(1250);
    view.rerender(<Mimi3DSprite phase="sleep" onDone={onDone} />);
    expect(sprite().dataset.frame).toBe("20");
    expect(sprite().style.backgroundImage).toContain("idle.webp");
    load();
    tick(1500);
    tick(1650);
    expect(Number(sprite().dataset.frame)).toBeGreaterThan(20);
    tick(2000);
    expect(sprite().dataset.sheet).toBe("openBook");
    tick(2500);
    expect(sprite().dataset.sheet).toBe("working");
    tick(5400);
    expect(sprite().dataset.sheet).toBe("working");
    view.rerender(<Mimi3DSprite phase="wake" onDone={onDone} />);
    load();
    tick(5500);
    tick(5700);
    expect(sprite().dataset.sheet).toBe("openBook");
    tick(6300);
    expect(sprite().dataset.sheet).toBe("done");
    expect(onDone).not.toHaveBeenCalled();
    tick(8200);
    expect(onDone).toHaveBeenCalledOnce();
  });

  it("can wake halfway through settling without dropping all the way to the floor", () => {
    const { tick } = sceneClock();
    const onDone = vi.fn();
    const view = render(<Mimi3DSprite phase="idle" onDone={onDone} />);
    fireEvent.load(image());
    view.rerender(<Mimi3DSprite phase="nap" onDone={onDone} />);
    sprite().querySelectorAll("img").forEach((img) => fireEvent.load(img));
    tick(0);
    tick(700);
    expect(sprite().dataset.sheet).toBe("settle");
    expect(sprite().dataset.frame).toBe("12");
    view.rerender(<Mimi3DSprite phase="idle" action="rise" onDone={onDone} />);
    expect(sprite().style.backgroundImage).toContain("settle.webp");
    fireEvent.load(image());
    tick(750);
    expect(sprite().dataset.sheet).toBe("rise");
    expect(sprite().dataset.frame).toBe("13");
    tick(2000);
    expect(onDone).toHaveBeenCalledOnce();
  });

  it("skips a missing transition and keeps the requested loop running", () => {
    const { tick } = sceneClock();
    const onDone = vi.fn();
    const view = render(<Mimi3DSprite phase="idle" onDone={onDone} />);
    fireEvent.load(image());
    view.rerender(<Mimi3DSprite phase="nap" onDone={onDone} />);
    fireEvent.load(image());
    fireEvent.error(sprite().querySelector('img[src*="settle"]')!);
    tick(0);
    tick(250);
    expect(sprite().dataset.sheet).toBe("nap");
    expect(sprite().dataset.frame).toBe("4");
    expect(onDone).not.toHaveBeenCalled();
  });

  it("preserves the remaining celebration time when motion is reduced and the window hides", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const { tick, pending } = sceneClock();
    let change = () => {};
    const media = {
      matches: false,
      addEventListener: vi.fn((_event, callback) => { change = callback; }),
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal("matchMedia", () => media);
    const onDone = vi.fn();
    render(<Mimi3DSprite phase="wake" onDone={onDone} />);
    fireEvent.load(image());
    tick(0);
    tick(1000);
    media.matches = true;
    act(() => change());
    expect(sprite().dataset.frame).toBe("0");
    expect(pending()).toBe(false);
    act(() => vi.advanceTimersByTime(500));
    hidden.mockReturnValue(true);
    fireEvent(document, new Event("visibilitychange"));
    act(() => vi.advanceTimersByTime(6000));
    hidden.mockReturnValue(false);
    fireEvent(document, new Event("visibilitychange"));
    act(() => vi.advanceTimersByTime(499));
    expect(onDone).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(onDone).toHaveBeenCalledOnce();
  });

  it.each(["reduced motion", "a missing atlas"])("finishes a still celebration with %s", (reason) => {
    vi.useFakeTimers();
    const reduced = reason === "reduced motion";
    vi.stubGlobal("matchMedia", () => ({ matches: reduced, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const onDone = vi.fn();
    render(<Mimi3DSprite phase="wake" onDone={onDone} />);
    if (reduced) fireEvent.load(image());
    else {
      fireEvent.error(image());
      expect(image()).toBeNull();
      expect(sprite().style.backgroundImage).toContain("preview.png");
    }
    act(() => vi.advanceTimersByTime(1999));
    expect(sprite().dataset.frame).toBe("0");
    expect(onDone).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(onDone).toHaveBeenCalledOnce();
  });
});

describe("sampleScene", () => {
  it.each(["bored", "angry", "sad", "dream", "delight", "puzzled"] as const)(
    "%s plays its expressions in order, returns to neutral and finishes once",
    (name) => {
      expect(SCENES[name].duration).toBe(6);
      const observed = new Set<string>();
      for (let frame = 0; frame < 144; frame++) {
        const sample = sampleScene(name, frame / 24);
        expect(sample.frame).toBeGreaterThanOrEqual(0);
        expect(sample.frame).toBeLessThan(SHEETS[sample.sheet].frames);
        if (sample.frame > 0) observed.add(sample.sheet);
      }
      expect([...observed]).toEqual(SCENES[name].sheets);
      for (const time of [0, 6]) {
        const sample = sampleScene(name, time);
        expect(sample.frame).toBe(0);
        expect(sample.visitor.opacity).toBe(0);
        expect(sample.lean).toBeCloseTo(0);
      }
      const { tick, pending } = sceneClock();
      const onDone = vi.fn();
      render(<MimiScene name={name} onDone={onDone} />);
      tick(0);
      const sprite = screen.getByTestId("companion-sprite");
      const details = sprite.querySelector("svg")!;
      expect(details.getAttribute("aria-hidden")).toBe("true");
      expect(details.childElementCount).toBe(0);
      tick(2500);
      expect(details.childElementCount).toBeGreaterThan(0);
      expect(sprite.dataset.sheet).toBe(sampleScene(name, 2.5).sheet);
      tick(6000);
      expect(details.childElementCount).toBe(0);
      expect(onDone).toHaveBeenCalledOnce();
      expect(pending()).toBe(false);
    },
  );

  it("yawns, breathes twice in her sleep and wakes to a neutral face", () => {
    expect(sampleScene("dream", 1).sheet).toBe("yawn");
    expect(sampleScene("dream", 2.19)).toMatchObject({ sheet: "yawn", frame: 37 });
    for (const t of [2.2, 3.2]) {
      expect(sampleScene("dream", t)).toMatchObject({ sheet: "sleep", frame: 0 });
      expect(sampleScene("dream", t + 0.5)).toMatchObject({ sheet: "sleep", frame: 4 });
    }
    expect(sampleScene("dream", 4.2)).toMatchObject({ sheet: "wake", frame: 0 });
    expect(sampleScene("dream", 5.79)).toMatchObject({ sheet: "wake", frame: 15 });
    expect(sampleScene("dream", 5.8)).toMatchObject({ sheet: "yawn", frame: 0 });
  });

  it("tilts both ways when puzzled and keeps the tear aligned when sad", () => {
    expect(sampleScene("puzzled", 1.4).lean).toBe(-3);
    expect(sampleScene("puzzled", 3.9).lean).toBe(3.5);
    expect(sampleScene("sad", 3.9).lean).toBe(0);
  });

  it("butterfly: notice, investigate, delight — the visitor arrives, perches and leaves", () => {
    expect(sampleScene("butterfly", 0).visitor.opacity).toBe(0);
    expect(sampleScene("butterfly", 1).sheet).toBe("thinking");
    expect(sampleScene("butterfly", 3).sheet).toBe("sniff");
    expect(sampleScene("butterfly", 5).sheet).toBe("happy");
    const perched = sampleScene("butterfly", 2.5).visitor;
    expect(Math.round(perched.x)).toBe(49);
    expect(Math.round(perched.y)).toBe(40);
    expect(sampleScene("butterfly", SCENES.butterfly.duration).visitor.opacity).toBe(0);
    // Neutral cell 0 outside the expression window: no drift when a sheet takes over.
    expect(sampleScene("butterfly", 2.25).frame).toBe(0);
    expect(sampleScene("butterfly", 4.3).frame).toBe(0);
  });

  it("bubble: drifts in, pops at 2.35 s, a wink follows", () => {
    expect(sampleScene("bubble", 1).visitor.opacity).toBe(1);
    expect(sampleScene("bubble", 2.3).visitor.pop).toBe(0);
    expect(sampleScene("bubble", 2.9).visitor.pop).toBe(1);
    expect(sampleScene("bubble", 3).visitor.opacity).toBe(0);
    expect(sampleScene("bubble", 2.5).sheet).toBe("wink");
    expect(sampleScene("bubble", 2.5).frame).toBeGreaterThan(0);
    expect(sampleScene("bubble", 99).time).toBe(SCENES.bubble.duration);
  });

  it("the ball settles at her paw before her nudge sends it away", () => {
    const resting = sampleScene("ball", 3.2);
    expect(resting.visitor.x).toBe(25);
    expect(resting.visitor.y).toBe(89);
    expect(sampleScene("ball", 3.8).lean).toBeLessThan(0);
    expect(sampleScene("ball", 4.4).lift).toBeGreaterThan(0);
    expect(sampleScene("ball", 5.5).visitor.x).toBeGreaterThan(75);
  });

  it("the airplane completes its loop before flying away", () => {
    const start = sampleScene("paperPlane", 2.3).visitor;
    const opposite = sampleScene("paperPlane", 3.5).visitor;
    const end = sampleScene("paperPlane", 4.7).visitor;
    expect(start.x).toBeCloseTo(end.x);
    expect(start.y).toBeCloseTo(end.y);
    expect(opposite.x).toBeLessThan(start.x - 30);
    expect(sampleScene("paperPlane", 5).sheet).toBe("happy");
  });

  it.each([
    ["bluebird", "thinking", "wink", "happy"],
    ["mapleLeaf", "thinking", "sniff", "wink"],
    ["duckling", "happy", "happyHop", "happyHop"],
  ] as const)("%s follows the visitor's timing without moving the whole viewport", (name, first, middle, last) => {
    expect([1, 2.4, 5].map((time) => sampleScene(name, time).sheet)).toEqual([first, middle, last]);
    expect(SCENES[name].duration).toBe(6);
    for (let frame = 0; frame < 144; frame++) {
      const sample = sampleScene(name, (frame + 0.5) / 24);
      expect(sample.visitor.frame).toBe(frame);
      expect(sample.lift).toBe(0);
      expect(sample.lean).toBe(0);
    }
    for (const time of [0, 6, 100]) {
      const sample = sampleScene(name, time);
      expect(sample.frame).toBe(0);
      expect(sample.visitor.opacity).toBe(0);
      expect(sample.visitor.frame).toBe(time === 0 ? 0 : 143);
    }
  });

  it("waits for the visitor, pauses both layers while hidden and finishes only once", () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const { pending, tick } = sceneClock();
    const onDone = vi.fn();
    render(<MimiScene name="bluebird" onDone={onDone} />);
    const sprite = screen.getByTestId("companion-sprite");
    const atlas = sprite.querySelector("img")!;
    expect(pending()).toBe(false);
    expect(atlas.style.opacity).toBe("0");
    fireEvent.load(atlas);
    tick(0);
    tick(2250);
    expect(sprite.dataset.sheet).toBe("wink");
    expect(atlas.style.transform).toBe(`translate(${-6 * SIZE}px, ${-4 * SIZE}px)`);
    hidden.mockReturnValue(true);
    fireEvent(document, new Event("visibilitychange"));
    expect(pending()).toBe(false);
    hidden.mockReturnValue(false);
    fireEvent(document, new Event("visibilitychange"));
    tick(30000);
    expect(sprite.dataset.sheet).toBe("wink");
    tick(33750);
    expect(onDone).toHaveBeenCalledOnce();
    expect(atlas.style.opacity).toBe("0");
    expect(pending()).toBe(false);
  });

  it("completes the expressions even if a visitor image is unavailable", () => {
    const { tick } = sceneClock();
    const onDone = vi.fn();
    render(<MimiScene name="mapleLeaf" onDone={onDone} />);
    const sprite = screen.getByTestId("companion-sprite");
    fireEvent.error(sprite.querySelector("img")!);
    expect(sprite.querySelector("img")).toBeNull();
    tick(0);
    tick(2500);
    expect(sprite.dataset.sheet).toBe("sniff");
    tick(6000);
    expect(onDone).toHaveBeenCalledOnce();
  });

  it("skips loading the visitor atlas entirely under reduced motion", () => {
    vi.useFakeTimers();
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const onDone = vi.fn();
    render(<MimiScene name="duckling" onDone={onDone} />);
    const sprite = screen.getByTestId("companion-sprite");
    expect(sprite.querySelector("img")).toBeNull();
    act(() => vi.advanceTimersByTime(3000));
    expect(sprite.dataset.sheet).toBe("happy");
    act(() => vi.advanceTimersByTime(3000));
    expect(onDone).toHaveBeenCalledOnce();
  });

  it.each(["ball", "paperPlane"] as SceneName[])("%s stays in the pet window and returns to a neutral pose", (name) => {
    for (let t = 0; t < SCENES[name].duration; t += 0.025) {
      const { visitor } = sampleScene(name, t);
      expect(visitor.x).toBeGreaterThanOrEqual(8);
      expect(visitor.x).toBeLessThanOrEqual(92);
      expect(visitor.y).toBeGreaterThanOrEqual(8);
      expect(visitor.y).toBeLessThanOrEqual(90);
      expect(Object.values(visitor).every(Number.isFinite)).toBe(true);
    }
    const end = sampleScene(name, SCENES[name].duration);
    expect(end.visitor.opacity).toBe(0);
    expect(end.frame).toBe(0);
    expect(end.lean).toBe(0);
    expect(end.lift).toBe(0);
  });

  it("stays still when reduced motion is enabled during a scene and still finishes", () => {
    vi.useFakeTimers();
    let change = () => {};
    const media = {
      matches: false,
      addEventListener: vi.fn((_event, callback) => { change = callback; }),
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal("matchMedia", () => media);
    const onDone = vi.fn();
    render(<MimiScene name="ball" onDone={onDone} />);
    act(() => vi.advanceTimersByTime(1200));
    media.matches = true;
    act(() => change());
    expect(screen.getByTestId("companion-sprite").querySelector("svg > g")?.getAttribute("opacity")).toBe("0");
    act(() => vi.advanceTimersByTime(6600));
    expect(onDone).toHaveBeenCalledTimes(1);
  });
});
