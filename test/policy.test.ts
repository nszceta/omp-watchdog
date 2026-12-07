import { expect, test } from "bun:test";
import manifest from "../package.json" with { type: "json" };
import { defaultPolicy, type RunPolicy } from "../src/policy.ts";

const DEFAULTS: RunPolicy = {
  onBudgetStop: "notify",
  maxAutoResumes: 2,
  budgetWarnFraction: 0.8,
  stallMinutes: 10,
  refusalFallback: "suggest",
  refusalFallbackModels: [],
  acceptanceCommands: ["kata close", "git merge", "gh pr merge"],
  replyGate: "continue",
  wakeBurst: 2,
  wakePerTenMinutes: 4,
  tickSeconds: 15,
  unsupportedHostAccess: "off",
};

test("no settings give the defaults of the run policy table", () => {
  expect(defaultPolicy({})).toEqual(DEFAULTS);
});

test("the manifest declares every policy key, and its defaults give the same policy", () => {
  const declared: Record<string, { default: unknown }> = manifest.omp.settings;
  expect(Object.keys(declared).sort()).toEqual(["enabled", ...Object.keys(DEFAULTS)].sort());
  expect(declared.enabled?.default).toBe(true);

  const settings = Object.fromEntries(
    Object.entries(declared).map(([key, schema]) => [key, schema.default]),
  );
  expect(defaultPolicy(settings)).toEqual(DEFAULTS);
});

test("valid settings override the defaults", () => {
  const policy = defaultPolicy({
    onBudgetStop: "resume",
    maxAutoResumes: 0,
    budgetWarnFraction: 1,
    stallMinutes: 2.5,
    refusalFallback: "apply",
    refusalFallbackModels: " anthropic/claude-opus , @slow ,",
    acceptanceCommands: ["bun run release"],
    replyGate: "off",
    wakeBurst: 1,
    wakePerTenMinutes: 9,
    tickSeconds: 0.5,
    unsupportedHostAccess: "on",
  });
  expect(policy).toEqual({
    onBudgetStop: "resume",
    maxAutoResumes: 0,
    budgetWarnFraction: 1,
    stallMinutes: 2.5,
    refusalFallback: "apply",
    refusalFallbackModels: ["anthropic/claude-opus", "@slow"],
    acceptanceCommands: ["bun run release"],
    replyGate: "off",
    wakeBurst: 1,
    wakePerTenMinutes: 9,
    tickSeconds: 0.5,
    unsupportedHostAccess: "on",
  });
});

test("an empty list setting is an empty list, not the default", () => {
  expect(defaultPolicy({ acceptanceCommands: "" }).acceptanceCommands).toEqual([]);
});

test.each<[keyof RunPolicy, unknown]>([
  // choice
  ["onBudgetStop", "restart"],
  ["refusalFallback", true],
  ["replyGate", "block"],
  ["unsupportedHostAccess", "yes"],
  // whole number
  ["maxAutoResumes", 1.5],
  ["maxAutoResumes", -1],
  ["wakeBurst", 0],
  ["wakePerTenMinutes", "4"],
  // fraction
  ["budgetWarnFraction", 0],
  ["budgetWarnFraction", 1.2],
  // duration
  ["stallMinutes", 0],
  ["tickSeconds", Number.POSITIVE_INFINITY],
  ["tickSeconds", Number.NaN],
  // list
  ["refusalFallbackModels", 7],
  ["acceptanceCommands", ["git merge", 7]],
])("an invalid %s (%p) falls back to its default", (key, value) => {
  expect(defaultPolicy({ [key]: value })).toEqual(DEFAULTS);
});

test("a rejected value does not disturb the valid ones beside it", () => {
  const policy = defaultPolicy({ stallMinutes: -3, tickSeconds: 30 });
  expect(policy.stallMinutes).toBe(10);
  expect(policy.tickSeconds).toBe(30);
});
