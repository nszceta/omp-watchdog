import Ajv, { type ValidateFunction } from "ajv";
import type { LedgerState } from "../ledger/reducer.ts";
import type { RunPolicy } from "../policy.ts";
import type { Runtime } from "../runtime.ts";

type Action = (args: Record<string, unknown>, rt: Runtime) => string | Promise<string>;
const actions = new Map<string, { validate: ValidateFunction; run: Action }>();
const sections = new Map<string, (state: LedgerState, rt: Runtime) => string[]>();
const validator = new Ajv({ ownProperties: true });

export function registerLeadAction(
  name: string,
  parameters: object,
  run: (args: Record<string, unknown>, rt: Runtime) => string | Promise<string>,
): void {
  const validate = validator.compile(parameters);
  validator.removeSchema(parameters);
  actions.set(name, { validate, run });
}
export function registerStatusSection(
  name: string,
  render: (state: LedgerState, rt: Runtime) => string[],
): void {
  sections.set(name, render);
}
export function runAction(name: string, args: Record<string, unknown>, rt: Runtime) {
  const action = actions.get(name);
  if (!action)
    throw new Error(
      `Unknown action ${name}. Registered actions: ${[...actions.keys()].join(", ")}`,
    );
  if (!action.validate(args))
    throw new Error(`Invalid ${name} arguments: ${validator.errorsText(action.validate.errors)}`);
  return action.run(args, rt);
}
const string = { type: "string", minLength: 1 };
function object(properties: Record<string, object>, ...required: string[]) {
  return { type: "object", properties, required, additionalProperties: false };
}
registerStatusSection("agents", (s) =>
  Object.values(s.agents).map(
    (a) =>
      `${a.id}: ${a.state}${a.stop ? ` (${a.stop.reason})` : ""}, requests ${a.requests}/${a.budget ?? "?"}, branch ${a.branch ?? "?"} @ ${a.tip ?? "?"}`,
  ),
);
registerStatusSection("decisions", (s) =>
  Object.values(s.decisions).map((d) => `${d.id}: ${d.text}`),
);
registerStatusSection("questions", (s) =>
  Object.values(s.questions).map(
    (q) => `${q.id} (${q.state}): ${q.text}${q.answer === undefined ? "" : ` — ${q.answer}`}`,
  ),
);
registerLeadAction("status", object({ section: string }), ({ section }, rt) => {
  const state = rt.state();
  const output: string[] = [];
  if (typeof section === "string" && !sections.has(section))
    throw new Error(
      `Unknown section ${section}. Registered sections: ${[...sections.keys()].join(", ")}`,
    );
  for (const [name, render] of sections) {
    if (section !== undefined && section !== name) continue;
    const lines = render(state, rt);
    if (lines.length) output.push(`${name}:\n${lines.join("\n")}`);
  }
  return output.join("\n") || "Nothing recorded.";
});
registerLeadAction("ack", object({ key: string }, "key"), (args, rt) => {
  const key = args.key as string;
  if (!Object.hasOwn(rt.state().advisories, key)) throw new Error(`Unknown advisory ${key}`);
  rt.appendRun({ type: "event_state", key, state: "acked" });
  return `Acknowledged ${key}`;
});

// Rows are never removed. Start at the first unused sequential id on replay, then
// advance only past newly used ids (including ones another action allocated).
const sequences = new WeakMap<Runtime, { D: number; Q: number }>();
function nextId(rt: Runtime, prefix: "D" | "Q") {
  const rows = prefix === "D" ? rt.state().decisions : rt.state().questions;
  const sequence = sequences.get(rt);
  if (!sequence) throw new Error("Watchdog tool not initialized");
  while (Object.hasOwn(rows, `${prefix}${sequence[prefix]}`)) sequence[prefix]++;
  return `${prefix}${sequence[prefix]}`;
}
export function recordDecision(rt: Runtime, text: string, source: "lead" | "ask") {
  const id = nextId(rt, "D");
  rt.appendRun({ type: "decision", id, text, source });
  return id;
}
registerLeadAction("decision", object({ text: string }, "text"), (args, rt) =>
  recordDecision(rt, args.text as string, "lead"),
);
registerLeadAction("question", object({ text: string }, "text"), (args, rt) => {
  const id = nextId(rt, "Q");
  rt.appendRun({ type: "question", id, text: args.text as string, state: "open" });
  return id;
});
registerLeadAction("answer", object({ id: string, text: string }, "id", "text"), (args, rt) => {
  const id = args.id as string;
  const rows = rt.state().questions;
  if (!Object.hasOwn(rows, id)) throw new Error(`Unknown question ${id}`);
  const question = rows[id];
  if (question?.state !== "open") throw new Error(`Question ${id} is not open`);
  rt.appendRun({
    type: "question",
    id,
    text: question.text,
    state: "answered",
    answer: args.text as string,
  });
  return id;
});
const strings = { type: "array", items: { type: "string" } };
const positive = { type: "number", exclusiveMinimum: 0 };
const count = { type: "integer", minimum: 1 };
const policyFields = {
  onBudgetStop: { enum: ["notify", "resume"] },
  maxAutoResumes: { type: "integer", minimum: 0 },
  budgetWarnFraction: { ...positive, maximum: 1 },
  stallMinutes: positive,
  refusalFallback: { enum: ["suggest", "apply"] },
  refusalFallbackModels: strings,
  acceptanceCommands: strings,
  replyGate: { enum: ["continue", "off"] },
  wakeBurst: count,
  wakePerTenMinutes: count,
  tickSeconds: positive,
  unsupportedHostAccess: { enum: ["off", "on"] },
} satisfies Record<keyof RunPolicy, object>;
registerLeadAction("policy", { ...object(policyFields), minProperties: 1 }, (args, rt) => {
  rt.appendRun({ type: "policy", ...(args as Partial<RunPolicy>) });
  return `Updated policy: ${JSON.stringify(args)}`;
});

export function registerLeadTool(rt: Runtime) {
  sequences.set(rt, { D: 1, Q: 1 });
  nextId(rt, "D");
  nextId(rt, "Q");
  rt.host.registerTool({
    name: "watchdog",
    label: "Watchdog",
    description:
      "Inspect run status (optional section), acknowledge an advisory (ack: key), record a decision or question (text), answer (id, text), or set policy (policy keys). Supply action-specific fields inside args.",
    parameters: {
      type: "object",
      properties: { action: string, args: { type: "object", additionalProperties: true } },
      required: ["action"],
      additionalProperties: false,
    },
    async execute(_call, params) {
      const { action, args = {} } = params as { action: string; args?: Record<string, unknown> };
      const text = await runAction(action, args, rt);
      return { content: [{ type: "text", text }] };
    },
  });
}
