// Mimi Puppy's daily allowance, warned about before the gateway refuses (owner report
// 2026-09-04: "mimi puppy does not work" was a spent allowance shown as an outage).
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Composer } from "./Composer";

const props = (extra: Partial<Parameters<typeof Composer>[0]> = {}) => ({
  mode: "interactive",
  model: "qualitati:mimi-puppy",
  running: false,
  connected: true,
  sessionId: "s1",
  onSend: vi.fn(),
  onInterrupt: vi.fn(),
  onModeChange: vi.fn(),
  onModelChange: vi.fn(),
  ...extra,
});

afterEach(cleanup);

describe("Composer / Mimi Puppy allowance banner", () => {
  it("shows the daily balance even when plenty remains and hides it for other models", () => {
    const { rerender } = render(<Composer {...props({ freeTier: { cap: 500, remaining: 300, resets_at: "2026-09-05T00:00:00+00:00" } })} />);
    expect(screen.getByTestId("free-tier-banner").textContent).toContain("300 free requests left today");
    expect(screen.getByTestId("free-tier-banner").getAttribute("title")).toContain("daily limit: 500");
    // Hound shares the allowance. Wolf uses its own daily tasks.
    rerender(<Composer {...props({ model: "qualitati:mimi-hound", freeTier: { cap: 500, remaining: 300, resets_at: "2026-09-05T00:00:00+00:00" } })} />);
    expect(screen.getByTestId("free-tier-banner").textContent).toContain("Mimi Hound: 300 free requests left today");
    expect(screen.getByTestId("free-tier-banner").getAttribute("title")).toContain("shared with Mimi Puppy");
    rerender(<Composer {...props({ model: "qualitati:mimi-wolf", freeTier: { cap: 500, remaining: 0, resets_at: "2026-09-05T00:00:00+00:00" } })} />);
    expect(screen.queryByTestId("free-tier-banner")).toBeNull();
  });

  it("warns at the last 10 percent with the count and the reset time", () => {
    render(<Composer {...props({ freeTier: { cap: 500, remaining: 37, resets_at: "2026-09-05T00:00:00+00:00" } })} />);
    const banner = screen.getByTestId("free-tier-banner");
    expect(banner.textContent).toContain("Mimi Puppy: 37 free requests left today");
    expect(banner.getAttribute("title")).toContain("resets at");
    expect(screen.queryByTestId("free-tier-switch")).toBeNull();
  });

  it("when spent, says so and switches to Mimi Wolf in one click", () => {
    const onModelChange = vi.fn();
    render(<Composer {...props({ onModelChange, freeTier: { cap: 500, remaining: 0, resets_at: "2026-09-05T00:00:00+00:00" } })} />);
    expect(screen.getByRole("alert").textContent).toContain("Today's free allowance for Mimi Puppy and Mimi Hound is used up");
    expect(screen.getByRole("alert").textContent).toContain("Mimi Wolf uses account credits.");
    fireEvent.click(screen.getByTestId("free-tier-switch"));
    expect(onModelChange).toHaveBeenCalledWith("qualitati:mimi-wolf");
  });

  it("distinguishes the account balance from free requests and explains multi-step usage", () => {
    render(<Composer {...props({ accountCredits: 420, freeTier: { cap: 500, remaining: 300, resets_at: "2026-09-06T00:00:00Z" } })} />);
    const banner = screen.getByTestId("free-tier-banner");
    expect(banner.textContent).toContain("300 free requests left today");
    expect(banner.getAttribute("title")).toContain("Account credits: 420");
    expect(banner.getAttribute("title")).toContain("One task can use several requests.");
  });

});

describe("Daily model labels", () => {
  const wolf = "qualitati:mimi-wolf";
  const werewolf = "qualitati:mimi-werewolf";
  const models = [wolf, werewolf, "qualitati_cn:mimi-wolf", "other:mimi-wolf"];
  const limits = {
    day: "2026-12-13", resets_at: "2026-12-14T00:00:00Z", max_calls: 12, max_minutes: 60, budget_usd: 1,
  };
  const freeTier = {
    cap: 500, remaining: 0, resets_at: limits.resets_at,
    wolf_daily: { ...limits, remaining: 5, limit: 5 },
    werewolf_daily: { ...limits, remaining: 2, limit: 3 },
  };
  const auto = "qualitati:mimi-auto";
  const spent = {
    ...freeTier,
    wolf_daily: { ...freeTier.wolf_daily, remaining: 0 },
    werewolf_daily: { ...freeTier.werewolf_daily, remaining: 0 },
  };

  it.each([wolf, werewolf])("asks before using credits on %s and consumes approval for one send", (model) => {
    const onSend = vi.fn();
    render(<Composer {...props({ model, models, freeTier: spent, onSend })} />);
    const draft = screen.getByRole("textbox") as HTMLTextAreaElement;
    const check = screen.getByRole("checkbox", { name: "Use credits for this message" }) as HTMLInputElement;
    const send = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(screen.getByText(/local time/).textContent).toContain(
      new Date(limits.resets_at).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" }),
    );
    fireEvent.change(draft, { target: { value: "Compare reports" } });
    fireEvent.keyDown(draft, { key: "Enter" });
    expect(send.disabled).toBe(true);
    expect(onSend).not.toHaveBeenCalled();
    expect(draft.value).toBe("Compare reports");
    fireEvent.click(check);
    fireEvent.click(send);
    expect(onSend).toHaveBeenCalledWith("Compare reports", [], undefined, true);
    expect(check.checked).toBe(false);
    expect(send.disabled).toBe(true);
    fireEvent.change(draft, { target: { value: "One more" } });
    fireEvent.keyDown(draft, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(draft.value).toBe("One more");
  });

  it("only offers free Auto with an eligible, enabled model on this account and keeps the draft on switch", () => {
    const onSend = vi.fn();
    const onModelChange = vi.fn();
    const p = props({ model: wolf, models, freeTier: spent, onSend, onModelChange, autoModels: { [auto]: [wolf, werewolf] } });
    const { rerender } = render(<Composer {...p} />);
    const draft = screen.getByRole("textbox") as HTMLTextAreaElement;
    const option = () => screen.queryByRole("button", { name: "Continue with Auto for free" });
    fireEvent.change(draft, { target: { value: "Draft my reply" } });
    expect(option()).toBeNull();
    const shared = { ...spent, remaining: 12 };
    rerender(<Composer {...p} freeTier={shared} autoModels={{ [auto]: ["qualitati_cn:mimi-puppy", wolf] }} />);
    expect(option()).toBeNull();
    rerender(<Composer {...p} freeTier={shared} autoModels={{ [auto]: ["qualitati:mimi-puppy", wolf] }} />);
    expect(option()).toBeTruthy();
    rerender(<Composer {...p} freeTier={{ ...spent, werewolf_daily: freeTier.werewolf_daily }} />);
    fireEvent.click(option()!);
    expect(onModelChange).toHaveBeenCalledWith(auto);
    expect(onSend).not.toHaveBeenCalled();
    expect(draft.value).toBe("Draft my reply");
  });

  it("keeps the draft and asks again when the account check blocks the send", () => {
    const onSend = vi.fn(() => false);
    render(<Composer {...props({ model: wolf, models, freeTier: spent, onSend })} />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    const check = screen.getByRole("checkbox") as HTMLInputElement;
    fireEvent.change(box, { target: { value: "Compare reports" } });
    fireEvent.click(check);
    fireEvent.keyDown(box, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(check.checked).toBe(false);
    expect(box.value).toBe("Compare reports");
  });

  it("offers a remaining Werewolf task before a paid Wolf when today's requests run out", () => {
    const onModelChange = vi.fn();
    render(<Composer {...props({
      models, onModelChange, freeTier: { ...freeTier, wolf_daily: { ...limits, remaining: 0, limit: 5 } },
    })} />);
    expect(screen.getByRole("alert").textContent).toContain("Mimi Werewolf 2/3 free today");
    fireEvent.click(screen.getByRole("button", { name: "Switch to Mimi Werewolf" }));
    expect(onModelChange).toHaveBeenCalledWith(werewolf);
  });
  it("uses each account's own remaining tasks, including the selected label and daily limit shortcut", () => {
    const { rerender } = render(<Composer {...props({ models, freeTier })} />);
    expect(screen.getByRole("alert").textContent).toContain("Mimi Wolf 5/5 free today");
    expect(screen.getByRole("alert").textContent).not.toContain("uses account credits");
    rerender(<Composer {...props({ model: wolf, models, freeTier })} />);
    fireEvent.click(screen.getByRole("button", { name: /Mimi Wolf 5\/5 free today/ }));
    expect(screen.getByText("2/3 free today")).toBeTruthy();
    expect(screen.getAllByText(/Find errors in a spreadsheet/)[0].closest(".dd-item")?.textContent).toContain("Mimi Wolf");
    expect(screen.getByText(/Cross-check reports/).closest(".dd-item")?.textContent).toContain("Mimi Werewolf");
    expect(screen.getByText("Check allowance").closest(".dd-item")?.textContent).toContain("质见中国");
    expect(screen.getByText("mimi-wolf").closest(".dd-item")?.querySelector(".dd-badge")).toBeNull();
  });

  it("preserves the draft when the allowance is unknown and permits a retry before sending", () => {
    const onRefreshAllowance = vi.fn();
    const onSend = vi.fn();
    const p = props({ model: werewolf, models, onSend, onRefreshAllowance });
    const { rerender } = render(<Composer {...p} />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "Compare reports" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
    expect(onSend).not.toHaveBeenCalled();
    expect(box.value).toBe("Compare reports");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRefreshAllowance).toHaveBeenCalledTimes(1);
    rerender(<Composer {...p} freeTier={freeTier} />);
    fireEvent.keyDown(box, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("Compare reports", [], undefined);
  });

  it("uses the gateway limits and marks exhausted or legacy paid choices clearly", () => {
    const p = props({ model: wolf, models });
    const { rerender } = render(<Composer {...p} freeTier={{ ...freeTier, wolf_daily: undefined }} />);
    expect(screen.getByRole("button", { name: /Mimi Wolf Uses credits/ })).toBeTruthy();
    rerender(<Composer {...p} freeTier={{ ...freeTier, wolf_daily: { ...limits, remaining: 0, limit: 8 } }} />);
    expect(screen.getByRole("button", { name: /Mimi Wolf 0\/8 free, uses credits/ })).toBeTruthy();
    expect(screen.getByText("Free tasks reset daily at 00:00 UTC.")).toBeTruthy();
  });
});

describe("Mimi Auto", () => {
  const model = "qualitati:mimi-auto";
  const china = "qualitati_cn:mimi-auto";
  const tiers = ["qualitati:mimi-puppy", "qualitati:mimi-hound", "qualitati:mimi-wolf"];
  const choices = {
    model, models: tiers, modelLabels: { [model]: "Mimi Auto", [china]: "Mimi Auto (质见中国)" },
    autoModels: { [model]: tiers, [china]: tiers.map((m) => m.replace("qualitati:", "qualitati_cn:")) },
  };
  const permission = () => screen.getByRole("checkbox", { name: /Allow paid models/ }) as HTMLInputElement;

  it("keeps the allowance visible and consumes a paid opt-in once", () => {
    const onSend = vi.fn();
    render(<Composer {...props({
      ...choices, onSend, freeTier: { cap: 500, remaining: 45, resets_at: "" },
    })} />);
    expect(screen.getByTestId("free-tier-banner").textContent).toContain("45 free requests");
    expect(permission().checked).toBe(false);
    fireEvent.click(permission());
    const box = screen.getByRole("textbox");
    for (const text of ["Analyse the slides", "What changed?"]) {
      fireEvent.change(box, { target: { value: text } });
      fireEvent.keyDown(box, { key: "Enter" });
      expect(permission().checked).toBe(false);
    }
    expect(onSend.mock.calls[0]).toEqual(["Analyse the slides", [], undefined, true]);
    expect(onSend.mock.calls[1]).toEqual(["What changed?", [], undefined]);
  });

  it("discards unsent consent when switching accounts, conversations or running a task", () => {
    const { rerender } = render(<Composer {...props(choices)} />);
    fireEvent.click(permission());
    rerender(<Composer {...props({ ...choices, model: china })} />);
    expect(permission().checked).toBe(false);
    fireEvent.click(permission());
    rerender(<Composer {...props({ ...choices, model: china, sessionId: "another" })} />);
    expect(permission().checked).toBe(false);
    rerender(<Composer {...props({ ...choices, running: true })} />);
    expect(screen.queryByText(/Allow paid models/)).toBeNull();
  });

  it("does not offer paid choices or an allowance shortcut when both paid tiers are hidden", () => {
    render(<Composer {...props({
      ...choices, autoModels: { [model]: tiers.slice(0, 2) },
      freeTier: { cap: 500, remaining: 0, resets_at: "" },
    })} />);
    expect(screen.getByRole("alert").textContent).toContain("used up");
    expect(screen.queryByTestId("free-tier-switch")).toBeNull();
    expect(screen.queryByText(/Allow paid models/)).toBeNull();
  });
});
