import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readFrom } from "../src/ledger/log.ts";
import type { LedgerRecord } from "../src/ledger/records.ts";
import { loadState } from "../src/ledger/state.ts";
import { ompOnPath, requireSupported, supportedRange } from "./host-version.ts";

const model = process.env.WATCHDOG_SMOKE_MODEL ?? "opencode-go/deepseek-v4.1-flash";
// One limit for the host's own cut-off and for this script's wait; they must not drift.
const maxTime = 180;
const deadline = maxTime * 1000;

function unsupported(message: string): never {
  console.error(message);
  process.exit(1);
}

// Never assert a version here: the supported range belongs to host-version.ts.
const installed = ompOnPath();
if (!installed)
  unsupported(`Install an omp in ${supportedRange} and configure model credentials on PATH`);
const command = (() => {
  try {
    return requireSupported(installed).command;
  } catch (error) {
    return unsupported(error instanceof Error ? error.message : String(error));
  }
})();

mkdirSync(".omp", { recursive: true });
const work = mkdtempSync(resolve(".omp/stall-"));
const sessions = join(work, "sessions");
const config = join(work, "config.yml");
writeFileSync(
  config,
  "autoResume: false\nadvisor: {enabled: false}\ntask: {eager: false, isolation: {enabled: false}}\nasync: {enabled: false}\ntodo: {eager: false, backend: native}\n",
);
// The plugin reads project overrides, so the run needs no install. Fifteen seconds keeps the ask
// inside the child's first command even though the host backgrounds a long call after a minute.
mkdirSync(join(work, ".omp"), { recursive: true });
writeFileSync(
  join(work, ".omp", "plugin-overrides.json"),
  JSON.stringify({
    settings: { "omp-watchdog": { stallMinutes: 0.25, tickSeconds: 2, replyGate: "off" } },
  }),
);
// Pin the child's model in its definition: the host disables per-call model overrides by default.
const agents = join(work, ".omp", "agents");
mkdirSync(agents, { recursive: true });
writeFileSync(
  join(agents, "stall-child.md"),
  `---\nname: stall-child\ndescription: Stays silent inside one live turn until the watchdog asks for a justification\nmodel: ${JSON.stringify(model)}\n---\nCall bash once with the command \`sleep 70\` and let it finish. Then make no tool call at all until a watchdog message arrives; never call \`wait\`. When the watchdog asks you to justify your stop, your next tool call must be watchdog_justify with the reason "Paused deliberately for the smoke test." and minutes 2. After that call, reply done.\n`,
);
const task = {
  context:
    "Smoke test of the watchdog stall workflow. Do not message the child, do not intervene, and do not stop it.",
  tasks: [
    {
      name: "StallChild",
      agent: "stall-child",
      task: "Go silent as instructed and wait for the watchdog.",
      solutionSpace: "One long bash call, then a justification if the watchdog asks for one",
    },
  ],
};
console.log("Smoke artefacts:", work);
const child = Bun.spawn(
  [
    command,
    "-p",
    "--no-extensions",
    "-e",
    resolve("src/index.ts"),
    "--no-context-files",
    "--no-skills",
    "--no-rules",
    "--no-lsp",
    "--only-mcp=watchdog-smoke-none",
    "--no-title",
    "--no-prewalk",
    "--config",
    config,
    "--session-dir",
    sessions,
    "--model",
    model,
    "--smol",
    model,
    "--thinking",
    "low",
    "--auto-approve",
    "--max-time",
    String(maxTime),
    "--max-cost",
    "3",
    "--tools",
    "task,wait",
    "--system-prompt",
    "Call task exactly as requested, wait for its result, then reply ok. Do not intervene.",
    `Call task with ${JSON.stringify(task)}`,
  ],
  { cwd: work, stdin: "ignore", stdout: "inherit", stderr: "inherit" },
);
let exited = false;
const exit = child.exited.then((code) => {
  exited = true;
  return code;
});
function ledgerOf(): string | undefined {
  if (!statSync(sessions, { throwIfNoEntry: false })) return undefined;
  const [file] = new Bun.Glob("**/watchdog/run.jsonl").scanSync({ cwd: sessions, absolute: true });
  return file ? resolve(file, "..") : undefined;
}
type RaisedEvent = Extract<LedgerRecord, { type: "event" }>;
function events(dir: string): RaisedEvent[] {
  const file = join(dir, "run.jsonl");
  if (!statSync(file, { throwIfNoEntry: false })) return [];
  return readFrom(file, 0).records.filter(
    (record): record is RaisedEvent => record.type === "event",
  );
}
/** The fields a raised event carries when it is about one agent. */
function noteOf(record: RaisedEvent) {
  const { payload } = record;
  return {
    record,
    agentId: "agentId" in payload ? payload.agentId : undefined,
    reason: "reason" in payload ? payload.reason : undefined,
    minutes: "minutes" in payload ? payload.minutes : undefined,
  };
}
const started = Date.now();
let dir: string | undefined;
let justified: RaisedEvent[] = [];
while (true) {
  const found = ledgerOf() ?? dir;
  if (found) {
    dir = found;
    justified = events(found).filter((record) => record.name === "stall_justified");
    if (justified.length) break;
  }
  if (exited || Date.now() - started >= deadline) break;
  await Bun.sleep(1_000);
}
let killed = false;
if (!exited) {
  // A found note still lets the lead finish its turn; a missing one is cut at the deadline.
  if (justified.length) await Promise.race([exit, Bun.sleep(60_000)]);
  if (!exited) {
    killed = true;
    child.kill();
  }
}
const code = await exit;
if (!dir) {
  console.error(`No watchdog ledger under ${sessions}: the run never reached the plugin`);
  process.exit(1);
}
// Report the ledger before asserting, so a failure names the run it inspected.
console.log(`Ledger: ${dir}`);
assert(!killed, `The run was still going after ${maxTime} s and had to be killed; ledger: ${dir}`);
assert.equal(
  code,
  0,
  `omp print run exited ${code} (3 means its own cost or time limit); check model credentials`,
);
assert.equal(
  justified.length,
  1,
  `Expected one stall_justified note in ${join(dir, "run.jsonl")}, found ${justified.length}`,
);
const [note] = justified;
assert(note, "Missing stall_justified record");
const { agentId, reason, minutes } = noteOf(note);
assert(typeof agentId === "string" && agentId !== "", "The note names no child");
assert(
  typeof reason === "string" && reason.trim().length > 0,
  "The justification carries no reason",
);
// The note only matters if it covers the agent; `watchdog_justify` accepts 1 to 60 minutes.
assert(
  typeof minutes === "number" && Number.isInteger(minutes) && minutes >= 1 && minutes <= 60,
  `The justification's minutes are outside 1 to 60: ${String(minutes)}`,
);
const childId = agentId;
// A wake cannot follow inside this window: it is due only after the cover ends plus the answer
// grace, so the run ends first. What the script can prove is that the note covers the agent now.
assert(
  note.ts + minutes * 60_000 > Date.now(),
  "The justification does not cover the agent at the moment it was read",
);
console.log(`Child: ${childId}`);
console.log(`stall_justified: ${JSON.stringify(note)}`);
const state = loadState(dir);
assert(
  state?.agents[childId]?.justification,
  `Missing the child's justification in ${join(dir, "state.json")}`,
);
