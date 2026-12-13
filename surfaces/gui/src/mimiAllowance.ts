import type { AllowanceRequest, DailyAllowance, QualitatiStatus, WeeklyAllowance } from "./api";

type FreeTier = QualitatiStatus["free_tier"];
type Translate = (key: string) => string;
type TaskAllowance = DailyAllowance | WeeklyAllowance;

/** Prefer the daily offer, even when it has zero left. A gateway advertising
 * both formats must never grant a second pool of tasks through the old one. */
export function taskAllowance(model: string, tier: FreeTier): TaskAllowance | undefined {
  if (model.endsWith(":mimi-wolf")) return tier?.wolf_daily ?? tier?.wolf_weekly;
  if (model.endsWith(":mimi-werewolf")) return tier?.werewolf_daily ?? tier?.werewolf_weekly;
}

export function resetLabel(pool: TaskAllowance, t: Translate) {
  return "day" in pool ? t("Free tasks reset daily at 00:00 UTC.") : t("Free tasks reset Monday at 00:00 UTC.");
}

export function allowanceLabel(model: string, tier: FreeTier, t: Translate, auto = false) {
  if (!tier) return t("Check allowance");
  const pool = taskAllowance(model, tier);
  if (!pool) return t("Uses credits");
  const daily = "day" in pool;
  const limit = pool.limit ?? (model.endsWith(":mimi-wolf") ? 5 : daily ? 3 : 1);
  // Auto skips exhausted tiers unless the user expressly allows credit spending.
  const text = !auto && pool.remaining === 0 ? t("{count} free, uses credits")
    : daily ? t("{count} free today") : t("{count} free this week");
  return text.replace("{count}", `${pool.remaining}/${limit}`);
}

/** One eligibility decision for the menu, shortcuts and pending chat launches.
 * Return null when a manual selection has no verified billing status. */
export function allowanceRequest(model: string, tier: FreeTier): AllowanceRequest | null {
  const match = /^(qualitati|qualitati_cn):(mimi-(?:wolf|werewolf|auto))$/.exec(model);
  if (!match) return {};
  const name = match[2];
  const manual = name !== "mimi-auto";
  if (manual && !tier) return null;
  const models: string[] = [];
  let day: string | undefined;
  let week: string | undefined;
  for (const id of manual ? [name] : ["mimi-wolf", "mimi-werewolf"]) {
    const pool = taskAllowance(`${match[1]}:${id}`, tier);
    if (!pool || pool.remaining === 0) continue;
    // One turn can carry a single period. Reject inconsistent catalogue dates.
    if ("day" in pool) {
      if (!pool.day || week || (day && day !== pool.day)) return manual ? null : {};
      day = pool.day;
    } else {
      if (!pool.week || day || (week && week !== pool.week)) return manual ? null : {};
      week = pool.week;
    }
    models.push(id);
  }
  const skipShared = !manual && tier?.remaining === 0 ? { sharedEmpty: true } : {};
  if (day) return { day, models, ...skipShared };
  if (week) return { week, models, ...skipShared };
  return {};
}

export function manualCreditsRequired(model: string, offer: AllowanceRequest | null) {
  return !!offer && !offer.day && !offer.week && /^qualitati(_cn)?:mimi-(wolf|werewolf)$/.test(model);
}
