import type { CodingAgent } from "../../api";

type Translate = (s: string) => string;

/** An empty list means no separate effort flag. Only custom names and aliases need the fallback. */
export function effortsFor(a: CodingAgent, model = a.model): string[] {
  return a.models.find((m) => m.id === (model || a.latest))?.efforts ?? a.efforts ?? [];
}

function lastUsed(label: string, model: string | undefined, t: Translate): string {
  return model ? `${label} (${t("last used {model}").replace("{model}", model)})` : label;
}

export function modelOption(m: CodingAgent["models"][number], t: Translate): string {
  return lastUsed(t(m.label), m.resolved, t);
}

/** The first option follows the CLI. A named option pins a model or family alias. */
export function firstModelOption(a: CodingAgent, t: Translate): string {
  if (a.key === "opencode")
    return a.latest ? t("Latest free model (currently {model})").replace("{model}", a.latest) : t("opencode's choice");
  if (a.key === "claude_code") return lastUsed(t("Latest"), a.latest, t);
  if (a.key === "codex" && a.latest) return `${t("Recommended")} (${a.latest})`;
  return a.latest ? t("Default: {model}").replace("{model}", a.latest) : t("Default");
}

export function modelListSource(a: CodingAgent, t: Translate): string {
  if (a.bundled) return t("Bundled with {agent}").replace("{agent}", a.label);
  if (a.key === "claude_code" || a.key === "gemini") return t("Model families");
  if (a.key === "opencode") return t("Configured providers");
  return t("From your {agent} account").replace("{agent}", a.label);
}
