import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TEAL_ACTIONS, TealMimiFrame, TealMimiSprite, type TealAction } from "./TealMimiSprite";
import { THREE_D_ACTIONS } from "./Mimi3DSprite";
import { sampleScene } from "./MimiScenes";
import { tealPose } from "./tealMotion";

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("Teal Mimi animation", () => {
  it("plays the completion jump once and never enters the removed wave row", () => {
    vi.useFakeTimers();
    const onDone = vi.fn();
    render(<TealMimiSprite phase="wake" onDone={onDone} />);
    expect(screen.getByTestId("companion-sprite").dataset.row).toBe("4");
    act(() => vi.advanceTimersByTime(560));
    expect(screen.getByTestId("companion-sprite").dataset.frame).toBe("4");
    expect(onDone).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(280));
    expect(onDone).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(2000));
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("keeps a still pose with reduced motion but still completes the transition", () => {
    vi.useFakeTimers();
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const onDone = vi.fn();
    render(<TealMimiSprite phase="wake" onDone={onDone} />);
    act(() => vi.advanceTimersByTime(840));
    expect(screen.getByTestId("companion-sprite").dataset.frame).toBe("0");
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("cancels a pending completion when the sprite is unmounted", () => {
    vi.useFakeTimers();
    const onDone = vi.fn();
    const view = render(<TealMimiSprite phase="wake" onDone={onDone} />);
    view.unmount();
    act(() => vi.advanceTimersByTime(2000));
    expect(onDone).not.toHaveBeenCalled();
  });
});

describe("Teal Mimi at rest", () => {
  const sprite = () => screen.getByTestId("companion-sprite");

  it("keeps the blink loop quiet until the companion requests an idle action", () => {
    vi.useFakeTimers();
    const onDone = vi.fn();
    render(<TealMimiSprite phase="idle" onDone={onDone} />);
    for (let step = 0; step < 48; step++) {
      expect(sprite().dataset.row).toBe("0");
      expect(Number(sprite().dataset.frame)).toBe(step % 6);
      act(() => vi.advanceTimersToNextTimer());
    }
    expect(onDone).not.toHaveBeenCalled();
  });

  it("keeps the original gaze sweep, listening tilt and scamper as separate cuts", () => {
    const view = render(<TealMimiFrame action="idle" time={0} />);
    const rows: number[] = [];
    const moves = new Set<string>();
    for (const action of ["follow", "listen", "scamper"] as const) {
      for (let step = 0; step <= TEAL_ACTIONS[action].duration * 25; step++) {
        view.rerender(<TealMimiFrame action={action} time={step / 25} />);
        const row = Number(sprite().dataset.row);
        if (row !== rows[rows.length - 1]) rows.push(row);
        if (row === 1 || row === 2) moves.add((sprite().firstElementChild as HTMLElement).style.transform);
      }
    }
    expect(rows).toEqual([10, 9, 0, 8, 0, 10, 2, 10, 0, 9, 1, 9, 0]);
    expect(moves.size).toBe(8);
  });

  it("curls up for a nap and resumes work immediately when a task starts", () => {
    vi.useFakeTimers();
    const onDone = vi.fn();
    const view = render(<TealMimiSprite phase="nap" onDone={onDone} />);
    expect(sprite().dataset.row).toBe("5");
    expect(sprite().dataset.frame).toBe("3");
    act(() => vi.advanceTimersByTime(1650));
    expect(sprite().dataset.frame).toBe("4");
    view.rerender(<TealMimiSprite phase="sleep" onDone={onDone} />);
    expect(sprite().dataset.row).toBe("7");
    expect(sprite().dataset.frame).toBe("0");
    act(() => vi.advanceTimersByTime(2500));
    expect(sprite().dataset.row).toBe("7");
    expect(onDone).not.toHaveBeenCalled();
  });

  it("pauses a partly played jump while hidden and resumes only its remaining time", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const visibility = (value: boolean) => {
      hidden.mockReturnValue(value);
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    };
    try {
      const onDone = vi.fn();
      render(<TealMimiSprite phase="wake" onDone={onDone} />);
      act(() => vi.advanceTimersByTime(600));
      visibility(true);
      expect(vi.getTimerCount()).toBe(0);
      act(() => vi.advanceTimersByTime(10000));
      expect(onDone).not.toHaveBeenCalled();
      visibility(false);
      act(() => vi.advanceTimersByTime(239));
      expect(onDone).not.toHaveBeenCalled();
      act(() => vi.advanceTimersByTime(1));
      expect(onDone).toHaveBeenCalledTimes(1);
      visibility(true);
      visibility(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      hidden.mockRestore();
    }
  });

  it("leaves both idle and resting still without timers under reduced motion", () => {
    vi.useFakeTimers();
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const view = render(<TealMimiSprite phase="idle" onDone={vi.fn()} />);
    expect(sprite().dataset.row).toBe("0");
    expect(vi.getTimerCount()).toBe(0);
    view.rerender(<TealMimiSprite phase="nap" onDone={vi.fn()} />);
    expect(sprite().dataset.row).toBe("5");
    expect(sprite().dataset.frame).toBe("3");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("Teal Mimi's expressions", () => {
  it("includes the shared library and shows distinct poses for every motion", () => {
    const only3D = ["typing", "notes", "inspect", "stretch", "wave", "shakeOff", "firefly", "breathe"];
    const shared = Object.keys(THREE_D_ACTIONS).filter(name => !only3D.includes(name));
    expect(Object.keys(TEAL_ACTIONS).sort()).toEqual([...shared, "follow", "listen", "scamper"].sort());
    const view = render(<TealMimiFrame action="idle" time={0} />);
    for (const action of Object.keys(TEAL_ACTIONS) as TealAction[]) {
      const poses = new Set<string>();
      const duration = TEAL_ACTIONS[action].duration;
      for (let frame = 0; frame <= 8; frame++) {
        view.rerender(<TealMimiFrame action={action} time={duration * frame / 8} />);
        const sprite = screen.getByTestId("companion-sprite");
        expect(sprite.dataset.action).toBe(action);
        expect(sprite.dataset.row).not.toBe("3");
        const pose = sprite.firstElementChild!.outerHTML;
        expect(pose).not.toMatch(/NaN|Infinity/);
        poses.add(pose);
      }
      expect(poses.size, action).toBeGreaterThan(1);
    }
  });

  it("keeps both eyelids closed through the dream and stays awake after the final cue", () => {
    const at = (time: number) => tealPose({ action: "dream", progress: time / 6, sample: sampleScene("dream", time) });
    for (const time of [2.19, 2.2, 3.2, 4.19, 4.2]) expect(at(time).blink).toBeCloseTo(1, 2);
    for (const time of [5.79, 5.8, 5.99, 6]) expect(at(time).blink).toBe(0);
    expect(at(5.99)).toEqual(at(0));
  });

  it("works the eyelids, tongue, hind paw and two jumps independently", () => {
    const wink = tealPose({ action: "wink", progress: .5 });
    expect(wink.wink).toBe(1);
    expect(wink.blink).toBe(0);
    expect(tealPose({ action: "groom", progress: .25 }).lick).toBe(-1);
    expect(tealPose({ action: "groom", progress: .7 }).lick).toBe(1);
    expect(tealPose({ action: "scratch", progress: .5 }).scratch).toBe(1);
    expect([0, .28, .5, .72, 1].map(progress => tealPose({ action: "happyHop", progress }).lift)).toEqual([0, 1, 0, 1, 0]);
  });

  it("keeps the visitor and puppy on the same clock, including when seeking backward", () => {
    const { rerender } = render(<TealMimiFrame action="bluebird" time={2} />);
    const sprite = screen.getByTestId("companion-sprite");
    expect(sprite.dataset.sheet).toBe("wink");
    expect(sprite.querySelector("img")!.style.transform).toBe("translate(0px, -440px)");
    rerender(<TealMimiFrame action="bluebird" time={.5} />);
    expect(sprite.dataset.sheet).toBe("thinking");
    expect(sprite.querySelector("img")!.style.transform).toBe("translate(0px, -110px)");
  });
});
