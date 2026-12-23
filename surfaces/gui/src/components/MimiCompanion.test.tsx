/** The floating companion: busy → sleeping, done → wake, click → restore. */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let activityHandler: ((msg: { type: string; data?: Record<string, unknown> }) => void) | null =
  null;
const getActivity = vi.fn();

vi.mock("../api", () => ({
  getActivity: (...args: unknown[]) => getActivity(...args),
  connectEvents: (h: (msg: { type: string; data?: Record<string, unknown> }) => void) => {
    activityHandler = h;
    return () => {
      activityHandler = null;
    };
  },
}));

import { COMPANION_TIMING, IDLE_ACTIONS, TEAL_IDLE_ACTIONS, THREE_D_IDLE_ACTIONS, MimiCompanion } from "./MimiCompanion";
import { MimiGallery } from "./MimiGallery";
import { SCENES } from "./MimiScenes";
import { TEAL_ACTIONS } from "./TealMimiSprite";
import { COMPANION_STYLE_KEY, setCompanionStyle } from "../companionStyle";

// Drive the animation clock independently of the companion's idle timers.
function animationClock() {
  let callback: FrameRequestCallback | undefined;
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => { callback = fn; return 1; });
  vi.stubGlobal("cancelAnimationFrame", () => { callback = undefined; });
  return (time: number) => {
    const fn = callback!;
    callback = undefined;
    act(() => fn(time));
  };
}

describe("MimiCompanion", () => {
  beforeEach(() => {
    localStorage.removeItem(COMPANION_STYLE_KEY);
    activityHandler = null;
    getActivity.mockReset();
  });
  afterEach(() => {
    cleanup();
    localStorage.removeItem(COMPANION_STYLE_KEY);
    localStorage.removeItem("mimiwork-companion-style");
    delete (globalThis as any).__TAURI__;
  });

  it.each(["classic", "teal"] as const)("starts on 3D after upgrading from %s and remembers a new choice", async (style) => {
    localStorage.setItem("mimiwork-companion-style", style);
    getActivity.mockResolvedValue({ busy: false, running_sessions: 0, running_automations: 0 });
    const first = render(<MimiCompanion />);
    const appearance = () => screen.getByTestId("companion-sprite").dataset.style;
    await waitFor(() => expect(appearance()).toBe("3d"));
    act(() => setCompanionStyle(style));
    first.unmount();
    render(<MimiCompanion />);
    await waitFor(() => expect(appearance()).toBe(style));
  });

  it("changes pet styles live while preserving busy and approval state", async () => {
    getActivity.mockResolvedValue({ busy: true, running_sessions: 1, running_automations: 0 });
    render(<MimiCompanion />);
    await waitFor(() => expect(screen.getByTestId("companion-sprite").dataset.phase).toBe("sleep"));
    expect(localStorage.getItem(COMPANION_STYLE_KEY)).toBeNull();
    expect(screen.getByTestId("companion-sprite").dataset.style).toBe("3d");
    expect(screen.getByTestId("companion-sprite").querySelector("img")?.src).toContain("working.webp");
    act(() => setCompanionStyle("teal"));
    expect(screen.getByTestId("companion-sprite").dataset.row).toBe("7");
    expect(screen.queryByTestId("companion-zzz")).toBeNull();
    act(() => activityHandler?.({ type: "activity", data: { busy: true, pending_input: 1 } }));
    expect(screen.getByTestId("companion-sprite").dataset.row).toBe("6");
    expect(screen.getByTestId("companion-bubble").textContent).toContain("need your OK");
    act(() => setCompanionStyle("3d"));
    expect(screen.getByTestId("companion-sprite").dataset.phase).toBe("alert");
    expect(screen.getByTestId("companion-sprite").querySelector("img")?.src).toContain("alert.webp");
    act(() => setCompanionStyle("classic"));
    expect(screen.getByTestId("companion-sprite").dataset.style).toBe("classic");
    expect(screen.getByTestId("companion-sprite").dataset.phase).toBe("alert");
  });

  it("loads the saved pet and follows style changes from another window", async () => {
    localStorage.setItem(COMPANION_STYLE_KEY, "teal");
    getActivity.mockResolvedValue({ busy: false, running_sessions: 0, running_automations: 0 });
    render(<MimiCompanion />);
    await waitFor(() => expect(screen.getByTestId("companion-sprite").dataset.style).toBe("teal"));
    act(() => {
      localStorage.setItem(COMPANION_STYLE_KEY, "unknown-future-pet");
      window.dispatchEvent(new StorageEvent("storage", { key: COMPANION_STYLE_KEY }));
    });
    expect(screen.getByTestId("companion-sprite").dataset.style).toBe("3d");
  });

  it("keeps a Classic choice in the current window when writing settings fails", async () => {
    getActivity.mockResolvedValue({ busy: false, running_sessions: 0, running_automations: 0 });
    const read = vi.spyOn(Object.getPrototypeOf(localStorage), "getItem").mockImplementationOnce(() => { throw new Error("blocked"); });
    const write = vi.spyOn(Object.getPrototypeOf(localStorage), "setItem").mockImplementationOnce(() => { throw new Error("full"); });
    try {
      render(<MimiCompanion />);
      const sprite = () => screen.getByTestId("companion-sprite").dataset.style;
      await waitFor(() => expect(sprite()).toBe("3d"));
      act(() => setCompanionStyle("classic"));
      expect(sprite()).toBe("classic");
      expect(localStorage.getItem(COMPANION_STYLE_KEY)).toBeNull();
      act(() => window.dispatchEvent(new StorageEvent("storage", { key: null })));
      expect(sprite()).toBe("3d");
    } finally {
      read.mockRestore();
      write.mockRestore();
    }
  });

  it("thinks while the coworker is busy — no zzz, that is for a real nap", async () => {
    setCompanionStyle("classic");
    getActivity.mockResolvedValue({ busy: true, running_sessions: 1, running_automations: 0 });
    render(<MimiCompanion />);
    await waitFor(() =>
      expect(screen.getByTestId("companion-sprite").dataset.phase).toBe("sleep"),
    );
    expect(screen.getByTestId("companion-sprite").dataset.sheet).toBe("thinking");
    expect(screen.getByTestId("companion-working")).toBeTruthy(); // the typing dots
    expect(screen.queryByTestId("companion-zzz")).toBeNull();
    expect(screen.getByTestId("companion-bubble").textContent).toContain("Working on");
  });

  it("plays QualiTaTi's idle vignettes in sequence, and naps after a long quiet spell", async () => {
    setCompanionStyle("classic");
    getActivity.mockResolvedValue({ busy: false, running_sessions: 0, running_automations: 0 });
    const saved = { ...COMPANION_TIMING };
    Object.assign(COMPANION_TIMING, { idleActionMin: 20, idleActionMax: 20, napMin: 250, napMax: 250 });
    try {
      render(<MimiCompanion />);
      await waitFor(() => expect(screen.getByTestId("companion-sprite").dataset.phase).toBe("idle"));
      await waitFor(() => expect(screen.getByTestId("companion-sprite").dataset.scene).toBe(IDLE_ACTIONS[0]));
      expect(screen.getByTestId("companion-sprite").dataset.phase).toBe("idle"); // a vignette is not a state
      await waitFor(() => expect(screen.getByTestId("companion-sprite").dataset.phase).toBe("nap"), { timeout: 4000 });
      expect(screen.getByTestId("companion-sprite").dataset.sheet).toBe("sleep");
      expect(screen.getByTestId("companion-zzz")).toBeTruthy();
      fireEvent.pointerEnter(screen.getByTestId("companion-pet-zone"));
      await waitFor(() => expect(screen.getByTestId("companion-sprite").dataset.phase).toBe("idle"));
    } finally {
      Object.assign(COMPANION_TIMING, saved);
    }
  });

  it("spaces out the new visitors and yields immediately when work arrives", async () => {
    setCompanionStyle("classic");
    for (const scene of ["bluebird", "mapleLeaf", "duckling"] as const) {
      expect(IDLE_ACTIONS.filter((action) => action === scene)).toHaveLength(1);
      expect(IDLE_ACTIONS[IDLE_ACTIONS.indexOf(scene) + 1] in SCENES).toBe(false);
    }
    getActivity.mockResolvedValue({ busy: false, running_sessions: 0, running_automations: 0 });
    vi.useFakeTimers();
    try {
      render(<MimiCompanion />);
      await act(async () => { await vi.advanceTimersByTimeAsync(COMPANION_TIMING.idleActionMax); });
      const sprite = () => screen.getByTestId("companion-sprite");
      expect(sprite().dataset.scene).toBe("bluebird");
      fireEvent.load(sprite().querySelector("img")!);
      act(() => vi.advanceTimersByTime(2000));
      getActivity.mockResolvedValue({ busy: true, running_sessions: 1, running_automations: 0 });
      act(() => activityHandler?.({ type: "activity", data: { busy: true } }));
      expect(sprite().dataset.sheet).toBe("thinking");
      expect(sprite().querySelector("img")).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(6500); });
      expect(sprite().dataset.phase).toBe("sleep");
    } finally {
      vi.useRealTimers();
    }
  });

  it("plays delight between quiet gestures and keeps other moods available for deliberate playback", () => {
    const index = IDLE_ACTIONS.indexOf("delight");
    expect(index).toBeGreaterThan(0);
    expect(IDLE_ACTIONS.filter((name) => name === "delight")).toHaveLength(1);
    expect(IDLE_ACTIONS[index - 1] in SCENES).toBe(false);
    expect(IDLE_ACTIONS[index + 1] in SCENES).toBe(false);
    expect(IDLE_ACTIONS).toContain("tired");
    for (const mood of ["bored", "angry", "sad", "dream", "puzzled"]) {
      expect(SCENES).toHaveProperty(mood);
      expect(IDLE_ACTIONS).not.toContain(mood);
      expect(THREE_D_IDLE_ACTIONS).not.toContain(mood);
      expect(TEAL_IDLE_ACTIONS).not.toContain(mood);
    }
  });

  it("shows all 36 Teal actions beside the Classic and 3D animations", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    try {
      const { container } = render(<MimiGallery />);
      const tiles = container.querySelectorAll<HTMLElement>('[data-style="teal"][data-action]');
      const names = Array.from(tiles, (tile) => tile.dataset.action);
      expect(names).toHaveLength(36);
      expect(names.sort()).toEqual(Object.keys(TEAL_ACTIONS).sort());
      expect(names).toEqual(expect.arrayContaining(["follow", "listen", "scamper", "dream", "sad", "rise"]));
      expect(container.querySelectorAll('[data-style="3d"][data-action]')).toHaveLength(41);
      expect(container.querySelector('[data-style="classic"][data-scene="bluebird"]')).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("follows a Teal visit with an original gesture and yields immediately to work and approvals", async () => {
    expect(TEAL_IDLE_ACTIONS).toEqual(expect.arrayContaining(THREE_D_IDLE_ACTIONS));
    for (const extra of ["follow", "listen", "scamper"]) {
      expect(TEAL_IDLE_ACTIONS.filter((name) => name === extra)).toHaveLength(1);
    }
    setCompanionStyle("teal");
    getActivity.mockResolvedValue({ busy: false, running_sessions: 0, running_automations: 0 });
    const saved = { ...COMPANION_TIMING };
    Object.assign(COMPANION_TIMING, { idleActionMin: 100, idleActionMax: 100 });
    vi.useFakeTimers();
    const tick = animationClock();
    try {
      render(<MimiCompanion />);
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      const sprite = () => screen.getByTestId("companion-sprite");
      expect(sprite().dataset.action).toBe("bluebird");
      sprite().querySelectorAll("img").forEach((img) => fireEvent.load(img));
      tick(0);
      tick(TEAL_ACTIONS.bluebird.duration * 1000);
      expect(sprite().dataset.action).toBe("idle");
      act(() => vi.advanceTimersByTime(100));
      expect(sprite().dataset.action).toBe("follow");
      act(() => activityHandler?.({ type: "activity", data: { busy: true } }));
      expect(sprite().dataset.action).toBe("working");
      act(() => activityHandler?.({ type: "activity", data: { busy: true, pending_input: 1 } }));
      act(() => vi.advanceTimersByTime(5000));
      expect(sprite().dataset.action).toBe("alert");
      expect(screen.getByTestId("companion-bubble").textContent).toContain("need your OK");
    } finally {
      Object.assign(COMPANION_TIMING, saved);
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("plays 3D visits on the idle timer and cancels them for approvals or style changes", async () => {
    expect(THREE_D_IDLE_ACTIONS).toEqual(expect.arrayContaining(["scratch", "tongue", "starlight", "delight"]));
    setCompanionStyle("3d");
    getActivity.mockResolvedValue({ busy: false, running_sessions: 0, running_automations: 0 });
    const saved = { ...COMPANION_TIMING };
    Object.assign(COMPANION_TIMING, { idleActionMin: 100, idleActionMax: 100 });
    vi.useFakeTimers();
    const tick = animationClock();
    try {
      render(<MimiCompanion />);
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      const sprite = () => screen.getByTestId("companion-sprite");
      expect(sprite().dataset.action).toBe("bluebird");
      sprite().querySelectorAll("img").forEach((img) => fireEvent.load(img));
      tick(0);
      tick(2400);
      expect(sprite().dataset.sheet).toBe("wink");
      act(() => activityHandler?.({ type: "activity", data: { busy: true, pending_input: 1 } }));
      expect(sprite().dataset.action).toBe("alert");
      expect(sprite().querySelector('img[src*="bluebird"]')).toBeNull();
      expect(sprite().dataset.sheet).toBe("wink");
      sprite().querySelectorAll("img").forEach((img) => fireEvent.load(img));
      tick(2500);
      tick(3500);
      expect(sprite().dataset.sheet).toBe("alert");
      act(() => vi.advanceTimersByTime(5000));
      expect(sprite().dataset.action).toBe("alert");
      act(() => activityHandler?.({ type: "activity", data: { busy: true } }));
      expect(sprite().dataset.action).toBe("working");
      act(() => activityHandler?.({ type: "activity", data: { busy: false } }));
      expect(sprite().dataset.action).toBe("done");
      sprite().querySelectorAll("img").forEach((img) => fireEvent.load(img));
      tick(7500);
      tick(10200);
      expect(sprite().dataset.action).toBe("idle");
      act(() => vi.advanceTimersByTime(100));
      expect(sprite().dataset.action).toBe("wink");
      act(() => setCompanionStyle("classic"));
      expect(sprite().dataset.sheet).toBe("idle");
      act(() => setCompanionStyle("3d"));
      expect(sprite().dataset.action).toBe("idle");
    } finally {
      Object.assign(COMPANION_TIMING, saved);
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("counts time spent watching a visitor toward the original nap deadline", async () => {
    setCompanionStyle("classic");
    getActivity.mockResolvedValue({ busy: false, running_sessions: 0, running_automations: 0 });
    const saved = { ...COMPANION_TIMING };
    Object.assign(COMPANION_TIMING, { idleActionMin: 100, idleActionMax: 100, napMin: 250, napMax: 250 });
    vi.useFakeTimers();
    try {
      render(<MimiCompanion />);
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      const sprite = () => screen.getByTestId("companion-sprite");
      expect(sprite().dataset.scene).toBe("bluebird");
      fireEvent.load(sprite().querySelector("img")!);
      act(() => vi.advanceTimersByTime(149));
      expect(sprite().dataset.phase).toBe("idle");
      act(() => vi.advanceTimersByTime(1));
      expect(sprite().dataset.phase).toBe("nap");
      expect(sprite().dataset.sheet).toBe("sleep");
    } finally {
      Object.assign(COMPANION_TIMING, saved);
      vi.useRealTimers();
    }
  });

  describe("waking from a nap on hover", () => {
    const saved = { ...COMPANION_TIMING };
    const sprite = () => screen.getByTestId("companion-sprite").dataset;
    beforeEach(() => {
      getActivity.mockResolvedValue({ busy: false, running_sessions: 0, running_automations: 0 });
      Object.assign(COMPANION_TIMING, { napMin: 50, napMax: 50 });
      vi.useFakeTimers();
    });
    afterEach(() => {
      Object.assign(COMPANION_TIMING, saved);
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });
    const hoverAfterNap = async (input: "pointer" | "focus" = "pointer") => {
      render(<MimiCompanion />);
      await act(async () => { await vi.advanceTimersByTimeAsync(50); });
      expect(sprite().phase).toBe("nap");
      if (input === "focus") fireEvent.focus(screen.getByTestId("companion-dismiss"));
      else fireEvent.pointerEnter(screen.getByTestId("companion-pet-zone"));
      expect(sprite().phase).toBe("idle");
      expect(screen.queryByTestId("companion-zzz")).toBeNull();
      expect(screen.queryByTestId("companion-bubble")).toBeNull();
    };

    it("plays Classic's wake sheet once without announcing a completed task", async () => {
      setCompanionStyle("classic");
      await hoverAfterNap();
      expect(sprite().sheet).toBe("wake");
      act(() => vi.advanceTimersByTime(1599));
      expect(sprite().sheet).toBe("wake");
      act(() => vi.advanceTimersByTime(1));
      expect(sprite().sheet).toBe("idle");
      expect(screen.queryByTestId("companion-bubble")).toBeNull();
    });

    it("skips the wake sheet under reduced motion", async () => {
      setCompanionStyle("classic");
      vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
      await hoverAfterNap();
      expect(sprite().sheet).toBe("idle");
    });

    it.each(["pointer", "focus"] as const)("rises quietly in Teal on %s and returns to idle", async (input) => {
      const tick = animationClock();
      setCompanionStyle("teal");
      await hoverAfterNap(input);
      expect(sprite().action).toBe("rise");
      expect(sprite().row).toBe("5");
      tick(0);
      tick(TEAL_ACTIONS.rise.duration * 1000);
      expect(sprite().action).toBe("idle");
      expect(sprite().row).toBe("0");
      expect(screen.queryByTestId("companion-bubble")).toBeNull();
    });

    it("rises gently in 3D and leaves the celebration for finished work", async () => {
      const tick = animationClock();
      setCompanionStyle("3d");
      await hoverAfterNap();
      expect(sprite().action).toBe("rise");
      const img = screen.getByTestId("companion-sprite").querySelector("img")!;
      expect(img.src).toContain("/rise.webp");
      fireEvent.load(img);
      tick(0);
      tick(2100);
      expect(sprite().action).toBe("idle");
      expect(screen.queryByTestId("companion-bubble")).toBeNull();
    });

    it.each(["3d", "teal"] as const)("skips %s rise and idle actions under reduced motion", async (style) => {
      setCompanionStyle(style);
      vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
      await hoverAfterNap();
      expect(sprite().action).toBe("idle");
      await act(async () => { await vi.advanceTimersByTimeAsync(COMPANION_TIMING.idleActionMax); });
      expect(sprite().action).toBe("idle");
    });

    it.each([[0, "sleep", "thinking"], [1, "alert", "happy"]] as const)(
      "yields to activity with %i pending approvals and stays interrupted",
      async (pending, phase, sheet) => {
        setCompanionStyle("classic");
        await hoverAfterNap();
        expect(sprite().sheet).toBe("wake");
        act(() => vi.advanceTimersByTime(400));
        act(() => activityHandler?.({ type: "activity", data: { busy: true, pending_input: pending } }));
        expect(sprite().sheet).toBe(sheet);
        act(() => vi.advanceTimersByTime(1300));
        expect(sprite().phase).toBe(phase);
        expect(screen.getByTestId("companion-bubble").textContent).toContain(pending ? "need your OK" : "Working on");
      },
    );
  });

  it("wakes up when the work finishes", async () => {
    getActivity.mockResolvedValue({ busy: true, running_sessions: 1, running_automations: 0 });
    render(<MimiCompanion />);
    await waitFor(() =>
      expect(screen.getByTestId("companion-sprite").dataset.phase).toBe("sleep"),
    );
    act(() => {
      activityHandler?.({ type: "activity", data: { busy: false } });
    });
    expect(screen.getByTestId("companion-sprite").dataset.phase).toBe("wake");
    expect(screen.getByTestId("companion-bubble").textContent).toContain("All done");
    expect(screen.queryByTestId("companion-zzz")).toBeNull();
  });

  it("asks for attention when MimiWork needs the user", async () => {
    getActivity.mockResolvedValue({
      busy: true, running_sessions: 1, running_automations: 0, pending_input: 1,
    });
    render(<MimiCompanion />);
    await waitFor(() =>
      expect(screen.getByTestId("companion-sprite").dataset.phase).toBe("alert"),
    );
    expect(screen.getByTestId("companion-bubble").textContent).toContain("need your OK");
    expect(screen.queryByTestId("companion-zzz")).toBeNull(); // not napping — asking
  });

  it("idles when nothing was ever running", async () => {
    getActivity.mockResolvedValue({ busy: false, running_sessions: 0, running_automations: 0 });
    render(<MimiCompanion />);
    await waitFor(() =>
      expect(screen.getByTestId("companion-sprite").dataset.phase).toBe("idle"),
    );
    expect(screen.queryByTestId("companion-zzz")).toBeNull();
  });

  it("clicking Mimi restores the main window via the shell", async () => {
    getActivity.mockResolvedValue({ busy: false, running_sessions: 0, running_automations: 0 });
    const invoke = vi.fn();
    (globalThis as any).__TAURI__ = { core: { invoke } };
    render(<MimiCompanion />);
    fireEvent.click(screen.getByTestId("companion-pet-zone"));
    expect(invoke).toHaveBeenCalledWith("companion_restore");
  });

  /** jsdom has no PointerEvent, so fireEvent.pointerDown drops init props (button/clientX);
   *  dispatch a hand-built bubbling event so React's synthetic handler sees real values. */
  function pointerDownAt(el: Element, x: number, y: number, screen?: { x: number; y: number }) {
    const ev = new Event("pointerdown", { bubbles: true });
    Object.assign(ev, {
      button: 0,
      clientX: x,
      clientY: y,
      screenX: screen?.x ?? x,
      screenY: screen?.y ?? y,
    });
    fireEvent(el, ev);
  }

  it("pressing her starts an OS window drag; dropping far away does not restore the app", async () => {
    getActivity.mockResolvedValue({ busy: false, running_sessions: 0, running_automations: 0 });
    const invoke = vi.fn();
    const startDragging = vi.fn();
    (globalThis as any).__TAURI__ = {
      core: { invoke },
      window: { getCurrentWindow: () => ({ startDragging }) },
    };
    render(<MimiCompanion />);
    const pet = screen.getByTestId("companion-pet-zone");
    pointerDownAt(pet, 10, 10);
    expect(startDragging).toHaveBeenCalledOnce();
    // Drop far from where the press started: a drag, not a click.
    fireEvent.click(pet, { clientX: 120, clientY: 90, screenX: 120, screenY: 90 });
    expect(invoke).not.toHaveBeenCalledWith("companion_restore");
  });

  it("dropping an OS window drag does not open the app, even though the pointer never moved inside the window", async () => {
    // The window travels WITH the cursor during startDragging(), so the drop
    // lands on the same client coordinates as the press — only the SCREEN
    // position moved. Measuring client-only used to open the app on every drop.
    getActivity.mockResolvedValue({ busy: false, running_sessions: 0, running_automations: 0 });
    const invoke = vi.fn();
    (globalThis as any).__TAURI__ = {
      core: { invoke },
      window: { getCurrentWindow: () => ({ startDragging: vi.fn() }) },
    };
    render(<MimiCompanion />);
    const pet = screen.getByTestId("companion-pet-zone");
    pointerDownAt(pet, 55, 60, { x: 400, y: 300 });
    fireEvent.click(pet, { clientX: 55, clientY: 60, screenX: 760, screenY: 520 });
    expect(invoke).not.toHaveBeenCalledWith("companion_restore");
  });

  it("tells the shell a drag has begun, so where she lands is remembered", async () => {
    getActivity.mockResolvedValue({ busy: false, running_sessions: 0, running_automations: 0 });
    const invoke = vi.fn();
    const startDragging = vi.fn();
    (globalThis as any).__TAURI__ = {
      core: { invoke },
      window: { getCurrentWindow: () => ({ startDragging }) },
    };
    render(<MimiCompanion />);
    pointerDownAt(screen.getByTestId("companion-pet-zone"), 10, 10);
    expect(invoke).toHaveBeenCalledWith("companion_drag_begin");
    expect(startDragging).toHaveBeenCalledOnce();
  });

  it("a window-moved event from the shell also marks the gesture a drag", async () => {
    getActivity.mockResolvedValue({ busy: false, running_sessions: 0, running_automations: 0 });
    const invoke = vi.fn();
    let onMovedCb: (() => void) | null = null;
    const unlisten = vi.fn();
    (globalThis as any).__TAURI__ = {
      core: { invoke },
      window: {
        getCurrentWindow: () => ({
          startDragging: vi.fn(),
          onMoved: (cb: () => void) => {
            onMovedCb = cb;
            return Promise.resolve(unlisten);
          },
        }),
      },
    };
    render(<MimiCompanion />);
    await waitFor(() => expect(onMovedCb).toBeTruthy());
    const pet = screen.getByTestId("companion-pet-zone");
    pointerDownAt(pet, 55, 60, { x: 400, y: 300 });
    act(() => onMovedCb?.()); // the shell moved the window under the cursor
    fireEvent.click(pet, { clientX: 55, clientY: 60, screenX: 400, screenY: 300 });
    expect(invoke).not.toHaveBeenCalledWith("companion_restore");

    // …and the next real click, with no move in between, still opens the app.
    pointerDownAt(pet, 55, 60, { x: 400, y: 300 });
    fireEvent.click(pet, { clientX: 55, clientY: 60, screenX: 400, screenY: 300 });
    expect(invoke).toHaveBeenCalledWith("companion_restore");
  });

  it("a click that barely moves after the press still restores the app", async () => {
    getActivity.mockResolvedValue({ busy: false, running_sessions: 0, running_automations: 0 });
    const invoke = vi.fn();
    const startDragging = vi.fn();
    (globalThis as any).__TAURI__ = {
      core: { invoke },
      window: { getCurrentWindow: () => ({ startDragging }) },
    };
    render(<MimiCompanion />);
    const pet = screen.getByTestId("companion-pet-zone");
    pointerDownAt(pet, 10, 10);
    fireEvent.click(pet, { clientX: 12, clientY: 11, screenX: 12, screenY: 11 });
    expect(invoke).toHaveBeenCalledWith("companion_restore");
  });

  it("hides the \u2715 until the mouse is on Mimi", async () => {
    getActivity.mockResolvedValue({ busy: false, running_sessions: 0, running_automations: 0 });
    render(<MimiCompanion />);
    const x = screen.getByTestId("companion-dismiss");
    expect(x.dataset.visible).toBe("false");
    fireEvent.pointerEnter(screen.getByTestId("companion-pet-zone"));
    expect(x.dataset.visible).toBe("true");
    fireEvent.pointerLeave(screen.getByTestId("companion-pet-zone"));
    expect(x.dataset.visible).toBe("false");
    // Keyboard users still reach it: focus reveals it too.
    fireEvent.focus(x);
    expect(x.dataset.visible).toBe("true");
  });

  it("clicking what Mimi said dismisses that message without opening the app", async () => {
    getActivity.mockResolvedValue({ busy: true, running_sessions: 1, running_automations: 0 });
    const invoke = vi.fn();
    (globalThis as any).__TAURI__ = { core: { invoke } };
    render(<MimiCompanion />);
    await waitFor(() => expect(screen.getByTestId("companion-bubble")).toBeTruthy());
    fireEvent.click(screen.getByTestId("companion-bubble"));
    expect(screen.queryByTestId("companion-bubble")).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith("companion_restore");
    // The pet is still there, and the next thing she says shows up again.
    expect(screen.getByTestId("companion-sprite")).toBeTruthy();
    act(() => {
      activityHandler?.({ type: "activity", data: { busy: false } });
    });
    expect(screen.getByTestId("companion-bubble").textContent).toContain("All done");
  });

  it("the \u2715 dismisses without restoring the app", async () => {
    getActivity.mockResolvedValue({ busy: false, running_sessions: 0, running_automations: 0 });
    const invoke = vi.fn();
    (globalThis as any).__TAURI__ = { core: { invoke } };
    render(<MimiCompanion />);
    fireEvent.click(screen.getByTestId("companion-dismiss"));
    expect(invoke).toHaveBeenCalledWith("companion_dismiss");
    expect(invoke).not.toHaveBeenCalledWith("companion_restore");
  });

  it("ignores the empty air around her", async () => {
    // The window is a transparent box; only the dog is a control (owner ask 2026-08-24).
    getActivity.mockResolvedValue({ busy: false, running_sessions: 0, running_automations: 0 });
    const invoke = vi.fn();
    const startDragging = vi.fn();
    (globalThis as any).__TAURI__ = {
      core: { invoke },
      window: { getCurrentWindow: () => ({ startDragging }) },
    };
    render(<MimiCompanion />);
    const window_ = await screen.findByTestId("mimi-companion");
    pointerDownAt(window_, 10, 10);
    fireEvent.click(window_, { clientX: 10, clientY: 10, screenX: 10, screenY: 10 });
    expect(startDragging).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith("companion_restore");

    // …while the dog herself still opens the app.
    fireEvent.click(screen.getByTestId("companion-pet-zone"));
    expect(invoke).toHaveBeenCalledWith("companion_restore");
  });

  it("tells the shell where she actually is, so the rest of the window lets clicks through", async () => {
    getActivity.mockResolvedValue({ busy: true, running_sessions: 1, running_automations: 0 });
    const invoke = vi.fn();
    (globalThis as any).__TAURI__ = { core: { invoke } };
    // jsdom gives every element a zero rect; stand in for a real layout so the union means
    // something: the pet near the bottom, her bubble above it.
    const rects: Record<string, DOMRect> = {
      "companion-pet-zone": { left: 65, top: 140, right: 175, bottom: 250 } as DOMRect,
      "companion-bubble": { left: 20, top: 40, right: 220, bottom: 100 } as DOMRect,
    };
    const original = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (this: Element) {
      const id = this.getAttribute("data-testid") || "";
      return rects[id] ?? (original.call(this) as DOMRect);
    };
    try {
      render(<MimiCompanion />);
      await waitFor(() =>
        expect(invoke).toHaveBeenCalledWith(
          "companion_hot_rect",
          // The union of what is alive: bubble on top, pet at the bottom.
          { x: 20, y: 40, width: 200, height: 210 },
        ),
      );
    } finally {
      Element.prototype.getBoundingClientRect = original;
    }
  });
});

describe("MimiCompanion — a finish you have already seen", () => {
  beforeEach(() => {
    activityHandler = null;
    getActivity.mockReset();
  });
  afterEach(() => {
    cleanup();
    delete (globalThis as any).__TAURI__;
  });

  const finish = async () => {
    getActivity.mockResolvedValue({ busy: true, running_sessions: 1, running_automations: 0 });
    render(<MimiCompanion />);
    await waitFor(() =>
      expect(screen.getByTestId("companion-sprite").dataset.phase).toBe("sleep"),
    );
    act(() => {
      activityHandler?.({ type: "activity", data: { busy: false } });
    });
    expect(screen.getByTestId("companion-bubble").textContent).toContain("All done");
  };

  it("stops celebrating once you open the app to look", async () => {
    // Clicking Mimi restores the window — that IS "I have seen it". She kept cheering
    // anyway, so a finish the user had already reviewed and closed was still being
    // announced (owner report 2026-09-02).
    const restore = vi.fn();
    (globalThis as any).__TAURI__ = { core: { invoke: restore } };
    await finish();

    fireEvent.click(screen.getByTestId("companion-pet-zone"));

    expect(restore).toHaveBeenCalledWith("companion_restore");
    await waitFor(() =>
      expect(screen.queryByTestId("companion-bubble")).toBeNull(),
    );
    expect(screen.getByTestId("companion-sprite").dataset.phase).toBe("idle");
  });

  it("does not start cheering again on the next activity frame", async () => {
    (globalThis as any).__TAURI__ = { core: { invoke: vi.fn() } };
    await finish();
    fireEvent.click(screen.getByTestId("companion-pet-zone"));
    await waitFor(() => expect(screen.queryByTestId("companion-bubble")).toBeNull());

    // The 15s poll and the socket both re-assert "not busy" forever after.
    act(() => {
      activityHandler?.({ type: "activity", data: { busy: false } });
      activityHandler?.({ type: "activity", data: { busy: false } });
    });

    expect(screen.queryByTestId("companion-bubble")).toBeNull();
    expect(screen.getByTestId("companion-sprite").dataset.phase).toBe("idle");
  });

  it("still celebrates the NEXT finish", async () => {
    // "wake" used to be a one-way door, so acknowledging one finish must not cost the
    // user the next one.
    (globalThis as any).__TAURI__ = { core: { invoke: vi.fn() } };
    await finish();
    fireEvent.click(screen.getByTestId("companion-pet-zone"));
    await waitFor(() => expect(screen.queryByTestId("companion-bubble")).toBeNull());

    act(() => {
      activityHandler?.({ type: "activity", data: { busy: true } });
    });
    expect(screen.getByTestId("companion-sprite").dataset.phase).toBe("sleep");
    act(() => {
      activityHandler?.({ type: "activity", data: { busy: false } });
    });

    expect(screen.getByTestId("companion-sprite").dataset.phase).toBe("wake");
    expect(screen.getByTestId("companion-bubble").textContent).toContain("All done");
  });
});

describe("MimiCompanion — the done bubble's own lifetime", () => {
  beforeEach(() => {
    activityHandler = null;
    getActivity.mockReset();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    delete (globalThis as any).__TAURI__;
  });

  const finishWithFakeTimers = async () => {
    getActivity.mockResolvedValue({ busy: true, running_sessions: 1, running_automations: 0 });
    render(<MimiCompanion />);
    // Let the initial getActivity promise settle under fake timers.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId("companion-sprite").dataset.phase).toBe("sleep");
    act(() => {
      activityHandler?.({ type: "activity", data: { busy: false } });
    });
    expect(screen.getByTestId("companion-bubble").textContent).toContain("All done");
  };

  it("expires on its own after 45s, even though the wake animation ends in 1.6s", async () => {
    // Before: the timer was keyed on phase; the Sprite's onDone flipped phase to idle
    // ~1.6s in, the effect cleanup cancelled the timer, and "All done!" never expired.
    await finishWithFakeTimers();

    act(() => {
      vi.advanceTimersByTime(3000); // past the wake sheet — phase may now be idle
    });
    expect(screen.getByTestId("companion-bubble").textContent).toContain("All done");

    act(() => {
      vi.advanceTimersByTime(45000);
    });
    expect(screen.queryByTestId("companion-bubble")).toBeNull();
  });

  it("stays dismissed across the wake→idle animation flip", async () => {
    // Clicking the bubble away in its first second used to be undone: the phase flip
    // reset the dismissal and the same bubble popped straight back.
    await finishWithFakeTimers();
    fireEvent.click(screen.getByTestId("companion-bubble"));
    expect(screen.queryByTestId("companion-bubble")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.queryByTestId("companion-bubble")).toBeNull();
  });
});
