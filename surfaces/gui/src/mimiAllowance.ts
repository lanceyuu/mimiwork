import type { QualitatiStatus, WeeklyAllowance } from "./api";

type FreeTier = QualitatiStatus["free_tier"];
type Translate = (key: string) => string;

/** Counts come from the selected account. A missing weekly entry on a valid
 * catalogue means this tier costs credits on that version of the gateway. */
export function weeklyAllowance(model: string, tier: FreeTier): WeeklyAllowance | undefined {
  if (model.endsWith(":mimi-wolf")) return tier?.wolf_weekly;
  if (model.endsWith(":mimi-werewolf")) return tier?.werewolf_weekly;
}

export function weeklyLabel(model: string, tier: FreeTier, t: Translate, auto = false) {
  if (!tier) return t("Check allowance");
  const weekly = weeklyAllowance(model, tier);
  if (!weekly) return t("Uses credits");
  const limit = weekly.limit ?? (model.endsWith(":mimi-wolf") ? 5 : 1);
  // Auto skips exhausted tiers unless the user expressly allows credit spending.
  const text = auto || weekly.remaining > 0 ? t("{count} free this week") : t("{count} free, uses credits");
  return text.replace("{count}", `${weekly.remaining}/${limit}`);
}

/** One eligibility decision for the menu, shortcuts and pending chat launches.
 * Return null when a manual selection has no verified billing status. */
export function weeklyRequest(model: string, tier: FreeTier) {
  const match = /^(qualitati|qualitati_cn):(mimi-(?:wolf|werewolf|auto))$/.exec(model);
  if (!match) return {};
  const name = match[2];
  const manual = name !== "mimi-auto";
  if (manual && !tier) return null;
  const offers = [
    { name: "mimi-wolf", pool: tier?.wolf_weekly },
    { name: "mimi-werewolf", pool: tier?.werewolf_weekly },
  ].filter((offer) => (!manual || name === offer.name) && offer.pool && offer.pool.remaining > 0);
  if (!offers.length) return {};
  const week = offers[0].pool?.week;
  if (!week || offers.some((offer) => offer.pool?.week !== week)) return manual ? null : {};
  return { week, models: offers.map((offer) => offer.name) };
}
