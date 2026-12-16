import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TealMimiSprite } from "./TealMimiSprite";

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

  it("spaces a gaze sweep, listening tilt and scamper between quiet blinks", () => {
    vi.useFakeTimers();
    const onDone = vi.fn();
    render(<TealMimiSprite phase="idle" onDone={onDone} />);
    const rows: number[] = [];
    const moves: string[] = [];
    for (let step = 0; step < 120; step++) {
      const row = Number(sprite().dataset.row);
      if (row !== rows[rows.length - 1]) rows.push(row);
      if (row === 1 || row === 2) moves.push((sprite().firstElementChild as HTMLElement).style.transform);
      act(() => vi.advanceTimersToNextTimer());
    }
    expect(rows).toEqual([0, 10, 9, 0, 8, 0, 10, 2, 10, 0, 9, 1, 9, 0]);
    expect(new Set(moves).size).toBe(8);
    expect(onDone).not.toHaveBeenCalled();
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
