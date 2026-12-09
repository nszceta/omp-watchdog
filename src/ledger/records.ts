import type { RunPolicy } from "../policy.ts";

// A single description of the wire fields drives both the discriminated union and
// the reader. Optional fields are absent, not present with an undefined value.
type Guard<T> = (value: unknown) => value is T;
type Value<G> = G extends Guard<infer T> ? T : never;
type Fields = Record<string, Guard<unknown>>;
type Row<S extends Fields> = {
  [K in keyof S as undefined extends Value<S[K]> ? never : K]: Value<S[K]>;
} & {
  [K in keyof S as undefined extends Value<S[K]> ? K : never]?: Exclude<Value<S[K]>, undefined>;
};
const text = (v: unknown): v is string => typeof v === "string";
const shortError = (v: unknown): v is string => text(v) && v.length <= 300;
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const bool = (v: unknown): v is boolean => typeof v === "boolean";
const obj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const opt =
  <T>(g: Guard<T>): Guard<T | undefined> =>
  (v): v is T | undefined =>
    v === undefined || g(v);
const list =
  <T>(g: Guard<T>): Guard<T[]> =>
  (v): v is T[] =>
    Array.isArray(v) && v.every(g);
const one =
  <const T extends string[]>(...items: T): Guard<T[number]> =>
  (v): v is T[number] =>
    text(v) && items.includes(v);
function shape<S extends Fields>(fields: S): Guard<Row<S>> {
  const entries = Object.entries(fields);
  return (v): v is Row<S> => obj(v) && entries.every(([k, g]) => g(v[k]));
}
const scalar = (v: unknown): v is string | number | boolean => text(v) || num(v) || bool(v);
const scalars = list(scalar);
const invariantValue = (v: unknown): v is Value<typeof scalar> | Value<typeof scalars> =>
  scalar(v) || scalars(v);
const claimFields = {
  kind: one("unchanged", "measured", "verified", "tested"),
  subject: text,
  value: opt((v: unknown): v is number | string => num(v) || text(v)),
  unit: opt(text),
  paths: opt(list(text)),
  base: opt(text),
  evidence: opt(shape({ path: opt(text), line: opt(num), command: opt(text) })),
};
export type Claim = Row<typeof claimFields>;
const claims = list(shape(claimFields));
const assistantStop = one("stop", "length", "toolUse", "error", "aborted");
const stopFields = { stopReason: assistantStop, stopDetailsType: opt(text), toolCalls: num };
const agentTypes = {
  session: shape({
    kind: one("main", "sub"),
    name: text,
    agentDef: text,
    depth: num,
    parentId: opt(text),
    cwd: text,
    model: text,
    sessionFile: text,
    worktree: opt(text),
    branch: opt(text),
    head: opt(text),
    budget: opt(num),
    maxRuntimeMs: opt(num),
    isolated: opt(bool),
  }),
  started: shape({}),
  request: shape({ n: num, ...stopFields }),
  settled: shape({
    ...stopFields,
    errorMessage: opt(shortError),
    requests: num,
    awaitingAsyncWork: bool,
  }),
  exec: shape({
    toolCallId: text,
    tool: one("bash", "eval"),
    cwd: text,
    phase: one("start", "end"),
    isError: opt(bool),
  }),
  write: shape({ toolCallId: text, tool: text, path: text }),
  observed: shape({
    invariant: text,
    value: invariantValue,
    toolCallId: opt(text),
    path: opt(text),
    line: opt(num),
  }),
  budget_warned: shape({ requests: num, budget: num }),
  justification: shape({ reason: text, minutes: num }),
  checkpoint: shape({
    summary: text,
    handoverFile: opt(text),
    sha: opt(text),
    claims: opt(claims),
  }),
  handover: shape({
    status: one("complete", "partial", "blocked"),
    sha: text,
    branch: opt(text),
    dirty: bool,
    summary: text,
    handoverFile: opt(text),
    claims,
    tip: opt(text),
  }),
};
const bindFlag = shape({ flag: text }),
  bindEnv = shape({ env: text }),
  bindKey = shape({ file: text, key: text }),
  bindAssign = shape({ file: text, assign: text });
const binding = (
  v: unknown,
): v is Value<typeof bindFlag | typeof bindEnv | typeof bindKey | typeof bindAssign> =>
  bindFlag(v) || bindEnv(v) || bindKey(v) || bindAssign(v);
const declaration = shape({
  name: text,
  op: one("<=", ">=", "==", "in", "subset"),
  value: invariantValue,
  unit: opt(text),
  bind: list(binding),
});
const removal = shape({ name: text, removed: (v: unknown): v is true => v === true });
const policyFields = {
  onBudgetStop: opt(one("notify", "resume")),
  maxAutoResumes: opt(num),
  budgetWarnFraction: opt(num),
  stallMinutes: opt(num),
  refusalFallback: opt(one("suggest", "apply")),
  refusalFallbackModels: opt(list(text)),
  acceptanceCommands: opt(list(text)),
  replyGate: opt(one("continue", "off")),
  wakeBurst: opt(num),
  wakePerTenMinutes: opt(num),
  tickSeconds: opt(num),
  unsupportedHostAccess: opt(one("off", "on")),
} satisfies { [K in keyof RunPolicy]: Guard<RunPolicy[K] | undefined> };
const runTypes = {
  origin: shape({ sessionId: text, sessionFile: text, forkedFrom: opt(text) }),
  lifecycle: shape({
    agentId: text,
    agent: text,
    status: one("started", "completed", "failed", "aborted"),
    index: num,
    parentToolCallId: opt(text),
    sessionFile: opt(text),
  }),
  progress: shape({
    agentId: text,
    requests: num,
    currentTool: opt(text),
    currentToolStartMs: opt(num),
    contextTokens: opt(num),
  }),
  task_result: shape({
    agentId: text,
    exitCode: num,
    aborted: bool,
    requests: num,
    abortReason: opt(text),
    error: opt(shortError),
  }),
  service: shape({
    name: text,
    phase: one("declared", "state", "probe"),
    state: opt(text),
    exitCode: opt(num),
    cwd: opt(text),
    port: opt(num),
    reachable: opt(bool),
    exitReason: opt(text),
    host: opt(text),
  }),
  tip: shape({ worktree: text, ref: text, from: text, to: text }),
  memory: shape({
    level: one("normal", "warn", "critical"),
    availablePercent: num,
    psiSome10: opt(num),
  }),
  artefact: shape({
    path: text,
    mtimeMs: num,
    family: text,
    producer: opt(text),
    producerTip: opt(text),
  }),
  policy: shape(policyFields),
  invariant: (v: unknown): v is Value<typeof declaration | typeof removal> =>
    declaration(v) || removal(v),
  decision: shape({ id: text, text, source: one("lead", "ask") }),
  question: shape({ id: text, text, state: one("open", "answered"), answer: opt(text) }),
  claim: shape({
    ...claimFields,
    id: text,
    agent: text,
    source: shape({ agent: text, toolCallId: opt(text), file: text, line: num }),
  }),
  claim_status: shape({
    id: text,
    status: one("open", "verified", "refuted", "waived", "contradicted"),
    evidence: opt(
      shape({
        toolCallId: opt(text),
        via: opt(one("delegate")),
        paths: opt(list(text)),
        path: opt(text),
        line: opt(num),
        command: opt(text),
      }),
    ),
    reason: opt(text),
  }),
  resume: shape({ agentId: text, n: num, mode: one("sent", "suggested", "failed") }),
  handover_seen: shape({ agentId: text, sha: text, source: one("kata") }),
  digest: shape({ compactionId: text, via: one("compacting", "compact", "start") }),
  event: shape({
    key: text,
    name: text,
    class: one("wake", "note", "inline", "ledger"),
    payload: (v: unknown): v is object => v !== null && typeof v === "object",
  }),
  event_state: shape({
    key: text,
    state: one("sent", "delivered", "cleared", "retracted", "acked"),
    channel: opt(one("wake", "note")),
  }),
};

type Variants<S extends Fields> = { [K in keyof S]: { type: K } & Value<S[K]> }[keyof S];
interface Envelope {
  v: 1;
  seq: number;
  ts: number;
}
export type AgentRecordInput = Variants<typeof agentTypes>;
export type RunRecordInput = Variants<typeof runTypes>;
export type AgentRecord = Envelope & { agent: string } & AgentRecordInput;
export type RunRecord = Envelope & RunRecordInput;
export type LedgerRecord = AgentRecord | RunRecord;
export type Fact<K extends LedgerRecord["type"]> = Extract<LedgerRecord, { type: K }>;

export function isAgentType(type: string): type is AgentRecord["type"] {
  return Object.hasOwn(agentTypes, type);
}
export function isLedgerRecord(value: unknown): value is LedgerRecord {
  if (
    !obj(value) ||
    value.v !== 1 ||
    !num(value.seq) ||
    !Number.isSafeInteger(value.seq) ||
    value.seq < 1 ||
    !num(value.ts) ||
    !text(value.type)
  )
    return false;
  if (isAgentType(value.type)) return text(value.agent) && agentTypes[value.type](value);
  if ("agent" in value && value.type !== "lifecycle" && value.type !== "claim") return false;
  return (
    Object.hasOwn(runTypes, value.type) && runTypes[value.type as keyof typeof runTypes](value)
  );
}
export function parseRecord(line: string): LedgerRecord | null {
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  return isLedgerRecord(record) ? record : null;
}
