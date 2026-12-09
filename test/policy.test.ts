import { expect, test } from "bun:test";
import manifest from "../package.json" with { type: "json" };
import { defaultPolicy, type RunPolicy } from "../src/policy.ts";

const DEFAULTS: RunPolicy = {
  onBudgetStop: "notify",
  maxAutoResumes: 2,
  budgetWarnFraction: 0.8,
  stallMinutes: 5,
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

test("the manifest declares only the live settings with the type and default of the run policy table", () => {
  const declared: Record<string, { type: string; default: unknown; values?: string[] }> =
    manifest.omp.settings;
  const column = (name: "type" | "default" | "values") =>
    Object.fromEntries(Object.entries(declared).map(([key, schema]) => [key, schema[name]]));

  // `enabled` plus the policy keys a consumer reads outside the run policy table.
  expect(Object.keys(declared).sort()).toEqual([
    "enabled",
    "replyGate",
    "stallMinutes",
    "tickSeconds",
    "unsupportedHostAccess",
    "wakeBurst",
    "wakePerTenMinutes",
  ]);
  expect(column("default")).toEqual({
    enabled: true,
    replyGate: "continue",
    stallMinutes: 5,
    tickSeconds: 15,
    unsupportedHostAccess: "off",
    wakeBurst: 2,
    wakePerTenMinutes: 4,
  });
  expect(column("type")).toEqual({
    enabled: "boolean",
    replyGate: "enum",
    stallMinutes: "number",
    tickSeconds: "number",
    unsupportedHostAccess: "enum",
    wakeBurst: "number",
    wakePerTenMinutes: "number",
  });
  expect(column("values")).toEqual({
    replyGate: ["continue", "off"],
    unsupportedHostAccess: ["off", "on"],
  });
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
  expect(policy.stallMinutes).toBe(5);
  expect(policy.tickSeconds).toBe(30);
});
