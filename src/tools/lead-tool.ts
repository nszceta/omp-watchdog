import Ajv, { type ValidateFunction } from "ajv";
import type { Host } from "../host/host.ts";
import type { LedgerState } from "../ledger/reducer.ts";
import type { RunPolicy } from "../policy.ts";
import type { Runtime } from "../runtime.ts";

type Action = (args: Record<string, unknown>, rt: Runtime) => string | Promise<string>;
const actions = new Map<string, { validate: ValidateFunction; run: Action }>();
const sections = new Map<string, (state: LedgerState, rt: Runtime) => string[]>();
const validator = new Ajv({ ownProperties: true });

// Register actions, status sections and doctor checks at module load, not in
// start(rt): detector imports then populate the catalog before tool registration.
// Same-name registrations replace; handlers receive the current runtime at invocation.
export function registerLeadAction(
  name: string,
  parameters: object,
  run: (args: Record<string, unknown>, rt: Runtime) => string | Promise<string>,
): void {
  let validate: ValidateFunction;
  try {
    validate = validator.compile(parameters);
  } catch (cause) {
    throw new Error(`Invalid schema for watchdog action "${name}": ${cause}`, { cause });
  } finally {
    validator.removeSchema(parameters);
  }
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
function brief(text: string) {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= 120 ? line : `${line.slice(0, 119)}…`;
}
registerStatusSection("agents", (s) =>
  Object.values(s.agents).map((a) => {
    let line = `${a.id}: ${a.state}${a.stop ? ` (${a.stop.reason})` : ""}, requests ${a.requests}/${a.budget ?? "?"}, branch ${a.branch ?? "?"} @ ${a.tip ?? "?"}`;
    if (a.checkpoint) {
      const fact = a.attempt.checkpoint;
      line += `, checkpoint ${a.checkpoint.sha ?? "without commit"}${fact ? `: ${brief(fact.summary)}` : ""}`;
    }
    if (a.handover) {
      const fact = a.attempt.handover;
      const acked = (s.advisories[`handover:${a.id}`]?.ackedAt ?? -Infinity) >= a.handover.at;
      line += `, hand-over ${a.handover.status} ${a.handover.sha}${a.handover.stale ? " stale" : ""}${acked ? " acknowledged" : ""}${fact ? `: ${brief(fact.summary)}` : ""}`;
    }
    const file = a.attempt.handover?.handoverFile ?? a.checkpoint?.handoverFile;
    return file ? `${line}, file ${file}` : line;
  }),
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

function toolDescription() {
  const lines = ["Inspect the run or record facts. Supply action-specific fields inside args:"];
  for (const [name, { validate }] of actions) {
    const { properties = {}, required = [] } = validate.schema as {
      properties?: Record<string, { enum?: unknown[] }>;
      required?: string[];
    };
    const fields = [
      ...required,
      ...Object.keys(properties).filter((key) => !required.includes(key)),
    ];
    const args = fields.map((key) => {
      const choices =
        name === "status" && key === "section" ? [...sections.keys()] : properties[key]?.enum;
      const values = choices?.map((v) => (typeof v === "string" ? v : JSON.stringify(v)));
      return `${key}${required.includes(key) ? "" : "?"}${values?.length ? ` (${values.join(" | ")})` : ""}`;
    });
    lines.push(`${name}: ${args.join(", ") || "(no arguments)"}`);
  }
  return lines.join("\n");
}

export const sessionOffMessage = "Watchdog is off in this session. Use /watchdog on to enable it.";

export function registerLeadTool(host: Host, rt?: Runtime) {
  if (rt) {
    sequences.set(rt, { D: 1, Q: 1 });
    nextId(rt, "D");
    nextId(rt, "Q");
  }
  host.registerTool({
    name: "watchdog",
    label: "Watchdog",
    description: toolDescription(),
    parameters: {
      type: "object",
      properties: { action: string, args: { type: "object", additionalProperties: true } },
      required: ["action"],
      additionalProperties: false,
    },
    async execute(_call, params) {
      if (!rt) return { isError: true, content: [{ type: "text", text: sessionOffMessage }] };
      const { action, args = {} } = params as { action: string; args?: Record<string, unknown> };
      const text = await runAction(action, args, rt);
      return { content: [{ type: "text", text }] };
    },
  });
}
