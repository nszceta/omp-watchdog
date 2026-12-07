/** Run policy of DESIGN §10.4. Defaults come from plugin settings; a `policy` record overrides them for the run. */
export interface RunPolicy {
  onBudgetStop: "notify" | "resume";
  /** Per agent. */
  maxAutoResumes: number;
  /** Of the effective budget. */
  budgetWarnFraction: number;
  stallMinutes: number;
  refusalFallback: "suggest" | "apply";
  /** Ordered model selectors. */
  refusalFallbackModels: string[];
  /** Command prefixes, each one a space-separated argv prefix. */
  acceptanceCommands: string[];
  replyGate: "continue" | "off";
  wakeBurst: number;
  wakePerTenMinutes: number;
  tickSeconds: number;
  unsupportedHostAccess: "off" | "on";
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.find((candidate) => candidate === value) ?? fallback;
}

function integerAtLeast(value: unknown, min: number, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= min ? value : fallback;
}

/** A fraction in (0, 1]. */
function fraction(value: unknown, fallback: number): number {
  return typeof value === "number" && value > 0 && value <= 1 ? value : fallback;
}

function positive(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * A list setting: an array of strings, or one string with the entries separated by commas (the
 * form omp's plugin settings can hold). Entries are trimmed; empty ones are dropped. Anything
 * else, including an array with a non-string entry, gives the fallback.
 */
function list(value: unknown, fallback: readonly string[]): string[] {
  const entries = typeof value === "string" ? value.split(",") : value;
  if (!Array.isArray(entries) || !entries.every((entry) => typeof entry === "string")) {
    return [...fallback];
  }
  return entries.map((entry) => entry.trim()).filter((entry) => entry !== "");
}

/** The run policy from plugin settings. A missing or invalid value falls back to its default. */
export function defaultPolicy(settings: Record<string, unknown>): RunPolicy {
  return {
    onBudgetStop: oneOf(settings.onBudgetStop, ["notify", "resume"], "notify"),
    maxAutoResumes: integerAtLeast(settings.maxAutoResumes, 0, 2),
    budgetWarnFraction: fraction(settings.budgetWarnFraction, 0.8),
    stallMinutes: positive(settings.stallMinutes, 10),
    refusalFallback: oneOf(settings.refusalFallback, ["suggest", "apply"], "suggest"),
    refusalFallbackModels: list(settings.refusalFallbackModels, []),
    acceptanceCommands: list(settings.acceptanceCommands, [
      "kata close",
      "git merge",
      "gh pr merge",
    ]),
    replyGate: oneOf(settings.replyGate, ["continue", "off"], "continue"),
    wakeBurst: integerAtLeast(settings.wakeBurst, 1, 2),
    wakePerTenMinutes: integerAtLeast(settings.wakePerTenMinutes, 1, 4),
    tickSeconds: positive(settings.tickSeconds, 15),
    unsupportedHostAccess: oneOf(settings.unsupportedHostAccess, ["off", "on"], "off"),
  };
}
