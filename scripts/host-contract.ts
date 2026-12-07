import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { Observation } from "../test/host/probe-extension.ts";

const model = process.env.WATCHDOG_SMOKE_MODEL ?? "openai-codex/gpt-6.2-astra";
const extension = resolve("test/host/probe-extension.ts");
// bun run prepends the peer's development CLI; test the operator's installed binary.
const path = process.env.PATH;
assert(path, "Set PATH to locate the installed omp 19.4.8");
const omp = Bun.which("omp", {
  PATH: path
    .split(":")
    .filter((p) => !p.endsWith("/node_modules/.bin"))
    .join(":"),
});
assert(omp, "Install omp 19.4.8 on PATH");
const version = Bun.spawnSync([omp, "--version"]).stdout.toString().trim();
assert.equal(version, "omp/19.4.8", "This contract is pinned to omp 19.4.8");
mkdirSync(".omp", { recursive: true });
const work = mkdtempSync(resolve(".omp/host-contract-"));
console.log(`Observations: ${work}`);
// The packaged CLI cannot resolve all transitive imports of non-public host
// subpaths. Also test the other deployment form: ship that exact peer entry
// with its dependencies and try the same local delivery from inside the host.
await Bun.build({
  entrypoints: [Bun.fileURLToPath(import.meta.resolve("@oh-my-pi/pi-coding-agent/irc/bus"))],
  target: "bun",
  external: ["omp-legacy-pi-modules"],
  outdir: work,
  naming: "peer-irc.mjs",
});
const agentDir = join(work, ".omp", "agents");
mkdirSync(agentDir, { recursive: true });
writeFileSync(
  join(agentDir, "probe-branch.md"),
  `---
name: probe-branch
description: Dispatches a single nested probe
tools: task, wait
spawns: scout
---
Your only action is to invoke task exactly once with one scout named Leaf. Supply context, task and solutionSpace. Its sole assignment is to reply ok. After the result, reply ok; never message peers.
`,
);
writeFileSync(join(work, "edit-target.txt"), "before\n");
writeFileSync(
  join(work, "config.yml"),
  `autoResume: false
task:
  maxRecursionDepth: 2
  maxConcurrency: 12
  workerThreads: 1
  softRequestBudget: 31
  agentSoftRequestBudget: {scout: 17}
  maxRuntimeMs: 135000
  eager: false
  isolation: {enabled: false}
async: {enabled: false}
todo: {eager: false, backend: native}
compaction: {keepRecentTokens: 1, autoContinue: true, asyncEnabled: false}
`,
);
const base = [
  omp,
  "-p",
  "--no-extensions",
  "-e",
  extension,
  "--no-context-files",
  "--no-skills",
  "--no-rules",
  "--no-lsp",
  "--only-mcp=host-contract-none",
  "--no-title",
  "--no-prewalk",
  "--config",
  join(work, "config.yml"),
  "--session-dir",
  join(work, "sessions"),
  "--model",
  model,
  "--smol",
  model,
  "--thinking",
  "low",
  "--auto-approve",
  "--max-time",
  "180",
  "--max-cost",
  "3",
  "--tools",
  "task,wait,read,edit",
];
async function run(scenario: string, args: string[], endpoint?: string) {
  const output = join(work, `${scenario}.json`);
  const proc = Bun.spawn([...base, ...args], {
    cwd: work,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
    env: {
      ...process.env,
      WATCHDOG_PROBE_JSON: output,
      WATCHDOG_PROBE_MODEL: model,
      WATCHDOG_PROBE_SCENARIO: scenario,
      WATCHDOG_PROBE_ENDPOINT: endpoint,
      WATCHDOG_PROBE_PEER_BUS: join(work, "peer-irc.mjs"),
    },
  });
  assert.equal(await proc.exited, 0, `${scenario} failed; see ${work}`);
  return JSON.parse(readFileSync(output, "utf8")) as Observation[];
}
const tree = await run("tree", [
  "--system-prompt",
  "Run the requested local tool calls. Never use agent:// URLs. Reply only ok once finished; after compaction do not repeat completed calls.",
  `Read edit-target.txt, then use edit to replace before with after. Then call task with ${JSON.stringify({ context: "Isolated host contract; read-only.", tasks: [{ agent: "probe-branch", name: "Branch", task: "Spawn Leaf as instructed.", solutionSpace: "One nested task call" }] })}. Wait if necessary.`,
]);
// Nine concurrent runs are the first placement that omp 19.4.8 sends to a worker
// thread. Use a controlled wire refusal instead of hunting for unsafe prompts or
// billing nine remote models. The parser, task sessions, events and timers are real.
const events = [
  {
    type: "message_start",
    message: {
      id: "probe",
      type: "message",
      role: "assistant",
      model: "probe",
      content: [],
      usage: { input_tokens: 1, output_tokens: 0 },
    },
  },
  {
    type: "message_delta",
    delta: {
      stop_reason: "refusal",
      stop_details: { type: "refusal", category: "probe", explanation: "Host contract input" },
    },
    usage: { output_tokens: 0 },
  },
  { type: "message_stop" },
];
const wire = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
let requests = 0;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    if (new URL(req.url).pathname !== "/v1/messages" || req.method !== "POST")
      return new Response(null, { status: 404 });
    requests++;
    return new Response(wire, { headers: { "content-type": "text/event-stream" } });
  },
});
let pressure: Observation[];
try {
  pressure = await run(
    "pressure",
    [
      "--plan-yolo",
      "--plan",
      model,
      "--plan-yolo-into",
      model,
      "--system-prompt",
      "You run a load test. You must call task with the exact supplied batch before any reply. No other tools or actions.",
      `Call task with ${JSON.stringify({ context: "Isolated load test in this print session only. Refusals are expected.", tasks: Array.from("ABCDEFGHI", (c) => ({ name: `Check${c}`, agent: "scout", task: "Reply ok.", solutionSpace: "Single fixed response" })) })}. Then stop.`,
    ],
    server.url.origin,
  );
} finally {
  await server.stop(true);
}

function seen<K extends Observation["event"]>(rows: Observation[], event: K, id?: string) {
  return rows.filter(
    (row): row is Extract<Observation, { event: K }> =>
      row.event === event && (id === undefined || row.id === id),
  );
}

// A setup failure (e.g. no nested spawn, no refused input, no foreground
// compaction) cannot establish a negative result. Leave the prior report intact.
const root = seen(tree, "start", "Main")[0]?.data;
const branch = seen(tree, "start", "Branch")[0]?.data;
const leaf = seen(tree, "start", "Branch.Leaf")[0]?.data;
assert(
  root?.artifacts && branch?.agent.depth === 1 && leaf?.agent.depth === 2 && leaf.file,
  "Expected a real depth-two tree",
);
assert.equal(leaf.agent.parentId, branch.agent.id);
assert.equal(readFileSync(join(work, "edit-target.txt"), "utf8"), "after\n");
const edit = seen(tree, "edit")[0];
assert(edit, "No edit tool_call");
function ids(channel: "lifecycle" | "progress", observer: string) {
  return [...new Set(seen(tree, channel, observer).map((row) => row.data))].sort();
}
const life = ids("lifecycle", "Main"),
  progress = ids("progress", "Main");
assert(life.includes("Branch") && progress.includes("Branch"), "No direct-child control frames");
assert(
  ids("lifecycle", "Branch").includes("Branch.Leaf") &&
    ids("progress", "Branch").includes("Branch.Leaf"),
  "No nested frames at their source",
);
assert.equal(seen(tree, "steer_sent", "Branch").length, 1);
const steered = seen(tree, "context", "Branch").some((r) => r.data.includes("self_steer"));
const compacted = seen(tree, "session_compact", "Main");
assert.equal(compacted.length, 1, "Expected one successful foreground compaction");
const order = tree
  .filter((r) => ["session.compacting", "session_compact", "nextTurn_sent"].includes(r.event))
  .map((r) => r.event);
const resumed = seen(
  tree.slice(tree.findIndex((r) => r.id === "Main" && r.event === "session_compact")),
  "context",
  "Main",
).find((r) => r.data.includes("auto_continue"));
assert(resumed, "No auto-continue provider context after the summary");
const budgets = seen(tree, "budget", "Main")[0]?.data;
const budgetsOK =
  budgets?.softRequestBudget === 31 &&
  budgets.agentSoftRequestBudget.scout === 17 &&
  budgets.maxRuntimeMs === 135000;
const irc = seen(tree, "irc", "Main")[0]?.data;
const ircErrors = seen(tree, "irc_error", "Main").map((r) => r.data);
assert.equal(
  irc?.to,
  branch.agent.id,
  `No receipt for the live local child: ${ircErrors.join("; ")}`,
);

const children = seen(pressure, "start").filter((r) => r.data.agent.kind === "sub");
assert(
  requests >= 9 && children.length === 9,
  "Expected nine restricted scouts and a real refusal input for each",
);
const threaded = children.filter((r) => !r.data.isMainThread);
assert(threaded.length, "No subagent was placed on a worker thread");
const timers = threaded.every((child) =>
  seen(pressure, "interval", child.id).some((r) => !r.data.isMainThread),
);
const firstChild = children[0];
assert(firstChild);
const tools = firstChild.data.tools.toSorted();
const restricted =
  tools.join(",") === "glob,grep,read,web_search" &&
  children.every((r) => r.data.tools.toSorted().join(",") === tools.join(","));
const refusal = seen(pressure, "assistant").find(
  (r) =>
    r.id !== "Main" &&
    r.data.model === "probe" &&
    r.data.stopReason === "error" &&
    r.data.stopDetails?.type === "refusal",
);
const budgetEvidence = budgets ? JSON.stringify(budgets) : seen(tree, "budget_error")[0]?.data;
assert(budgetEvidence, "Budget read did not run");
const safeError = (s: string) => s.replace(/ imported from [\s\S]*|\n[\s\S]*/, "");
const rows: Array<[string, boolean, string]> = [
  [
    "Depth-two getArtifactsDir() returns the root directory",
    leaf.artifacts === root.artifacts,
    `depth=${leaf.agent.depth}, file=<root>/${relative(root.artifacts, leaf.file)}, artifacts=${leaf.artifacts === root.artifacts ? "<root>" : leaf.artifacts}`,
  ],
  [
    "Main receives nested lifecycle and progress",
    life.includes(leaf.agent.id) && progress.includes(leaf.agent.id),
    `Main lifecycle=[${life}], progress=[${progress}]; Branch lifecycle=[${ids("lifecycle", "Branch")}], progress=[${ids("progress", "Branch")}]`,
  ],
  [
    "A subagent can steer itself",
    steered,
    `Branch sent one agent-attributed steer; exact attributed marker in a later provider context: ${steered}`,
  ],
  [
    "Subagent message_end carries refusal stopDetails",
    Boolean(refusal),
    `Wire input: refusal; message_end: ${refusal ? `stopReason=${refusal.data.stopReason}, stopDetails=${JSON.stringify(refusal.data.stopDetails)}` : "no matching refusal details"}`,
  ],
  [
    "A session_compact nextTurn note precedes auto-continue after the summary",
    order.join(",") === "session.compacting,session_compact,nextTurn_sent" &&
      resumed.data.join(",") === "summary,note,auto_continue",
    `${order.join(" → ")}; next auto-continue context: ${resumed.data.join(" → ")}`,
  ],
  [
    "The extension sees all three effective task budget values",
    budgetsOK,
    safeError(budgetEvidence),
  ],
  [
    "ctx.setInterval fires on a subagent worker thread",
    timers,
    `isMainThread=false in ${threaded.length} subagent(s); matching timer callback with isMainThread=false: ${timers}`,
  ],
  [
    "Tool-restricted subagents run extension handlers",
    restricted,
    `--plan-yolo; ${children.length} scout session_start observations, active tools=[${tools}] (unrestricted scout: [${leaf.tools.toSorted()}])`,
  ],
  [
    "Host API reads softRequestBudget, agentSoftRequestBudget and maxRuntimeMs",
    budgetsOK,
    `config/settings.findScopedSettings(ctx.cwd); task/settings cfgTask{SoftRequestBudget,AgentSoftRequestBudget,MaxRuntimeMs}.get(settings): ${safeError(budgetEvidence)}`,
  ],
  [
    "Deep-imported IrcBus.global() shares the live host bus",
    Boolean(irc && irc.outcome !== "failed"),
    `Main → live local Branch: ${ircErrors.map(safeError).join("; ")}${ircErrors.length ? "; bundled peer receipt: " : ""}${JSON.stringify(irc)}`,
  ],
];
mkdirSync("docs", { recursive: true });
writeFileSync(
  "docs/host-contract.md",
  [
    "# Host contract",
    "",
    "Generated by `bun run smoke:host` against the installed print-mode CLI. The tree and both leads used a configured model. For a repeatable refused input, nine concurrent plan-restricted scouts received an Anthropic-format refusal from a loopback endpoint, not a live safety classifier. The host parsed the stream and ran the handlers.",
    "",
    "| Assumption | Result | omp | Observed evidence |",
    "|---|---|---|---|",
    ...rows.map(
      ([statement, holds, evidence]) =>
        `| ${statement} | ${holds ? "holds" : "false"} | 19.4.8 | \`${evidence.replaceAll("|", "\\|")}\` |`,
    ),
    "",
    `The successful single-target \`edit\` call exposed keys: \`${edit.data.toSorted().join(", ")}\`.`,
    "",
  ].join("\n"),
);

let cost = 0;
for (const session of [tree, pressure]) {
  for (const row of seen(session, "assistant")) cost += row.data.usage.cost.total;
  for (const {
    data: { file },
  } of seen(session, "start")) {
    assert(file);
    for (const line of readFileSync(file, "utf8").trimEnd().split("\n")) {
      const entry = JSON.parse(line);
      if (entry.type === "model_usage") cost += entry.usage.cost.total;
    }
  }
}
console.log(
  `Wrote docs/host-contract.md; omp estimated $${cost.toFixed(6)} including ancillary model usage.`,
);
