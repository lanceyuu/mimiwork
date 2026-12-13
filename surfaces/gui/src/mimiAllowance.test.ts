import { describe, expect, it } from "vitest";
import { allowanceLabel, allowanceRequest } from "./mimiAllowance";

const t = (text: string) => text;
const daily = {
  day: "2026-12-13", resets_at: "2026-12-14T00:00:00Z",
  remaining: 5, limit: 5, max_calls: 12, max_minutes: 60, budget_usd: 1,
};
const weekly = {
  week: "2026-12-07", resets_at: daily.resets_at,
  remaining: 1, max_calls: 12, max_minutes: 60, budget_usd: 1,
};
const shared = { remaining: 200, cap: 300, resets_at: daily.resets_at };
const auto = "qualitati:mimi-auto";
const wolf = "qualitati:mimi-wolf";
const werewolf = "qualitati:mimi-werewolf";

describe("Chat allowances", () => {
  it("uses the daily balance even when a legacy weekly offer is present", () => {
    const tier = {
      ...shared, wolf_daily: daily, werewolf_daily: { ...daily, limit: 3, remaining: 0 },
      wolf_weekly: weekly, werewolf_weekly: weekly,
    };
    expect(allowanceLabel(wolf, tier, t)).toBe("5/5 free today");
    expect(allowanceLabel(werewolf, tier, t)).toBe("0/3 free, uses credits");
    expect(allowanceLabel(werewolf, tier, t, true)).toBe("0/3 free today");
    expect(allowanceRequest(auto, tier)).toEqual({ day: daily.day, models: ["mimi-wolf"] });
    expect(allowanceRequest(werewolf, tier)).toEqual({});
  });

  it("honours both previous weekly catalogues without inventing a daily allowance", () => {
    const original = { ...shared, werewolf_weekly: weekly };
    expect(allowanceLabel(wolf, original, t)).toBe("Uses credits");
    expect(allowanceLabel(werewolf, original, t)).toBe("1/1 free this week");
    expect(allowanceRequest(auto, original)).toEqual({ week: weekly.week, models: ["mimi-werewolf"] });
    const previous = {
      ...shared, wolf_weekly: { ...weekly, limit: 5, remaining: 4 }, werewolf_weekly: { ...weekly, limit: 3 },
    };
    expect(allowanceLabel(wolf, previous, t)).toBe("4/5 free this week");
    expect(allowanceLabel(werewolf, previous, t)).toBe("1/3 free this week");
    expect(allowanceRequest(auto, previous)).toEqual({ week: weekly.week, models: ["mimi-wolf", "mimi-werewolf"] });
  });

  it("does not combine task offers from different periods", () => {
    expect(allowanceRequest(auto, { ...shared, wolf_daily: daily, werewolf_weekly: weekly })).toEqual({});
    expect(allowanceRequest(auto, {
      ...shared, wolf_daily: daily, werewolf_daily: { ...daily, day: "2026-12-14" },
    })).toEqual({});
    expect(allowanceRequest(wolf, null)).toBeNull();
    expect(allowanceRequest(auto, null)).toEqual({});
    expect(allowanceRequest("other:mimi-wolf", null)).toEqual({});
  });
});

it("skips the exhausted shared pool when Auto can use a remaining premium task", () => {
  expect(allowanceRequest(auto, { ...shared, remaining: 0, wolf_daily: daily })).toEqual({
    day: daily.day, models: ["mimi-wolf"], sharedEmpty: true,
  });
});
