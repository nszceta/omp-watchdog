import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readFrom } from "../src/ledger/log.ts";
import { loadState } from "../src/ledger/state.ts";

const model = process.env.WATCHDOG_SMOKE_MODEL ?? "openai-codex/gpt-6.2-astra";
const omp = Bun.which("omp", {
  PATH:
    process.env.PATH?.split(":")
      .filter((p) => !p.endsWith("/node_modules/.bin"))
      .join(":") ?? "",
});
assert(omp, "Install omp 19.4.8 and configure model credentials");
assert.equal(Bun.spawnSync([omp, "--version"]).stdout.toString().trim(), "omp/19.4.8");
mkdirSync(".omp", { recursive: true });
const work = mkdtempSync(resolve(".omp/smoke-"));
const sessions = join(work, "sessions");
const config = join(work, "config.yml");
writeFileSync(
  config,
  "autoResume: false\nadvisor: {enabled: false}\ntask: {eager: false, isolation: {enabled: false}}\nasync: {enabled: false}\ntodo: {eager: false, backend: native}\n",
);
// Pin the child's model in its definition: the host disables per-call model overrides by default.
const agents = join(work, ".omp", "agents");
mkdirSync(agents, { recursive: true });
writeFileSync(
  join(agents, "smoke-child.md"),
  `---\nname: smoke-child\ndescription: Replies to the smoke probe\nmodel: ${JSON.stringify(model)}\ntools: read\n---\nReply ok without tools.\n`,
);
console.log("Smoke artefacts:", work);
const task = {
  context: "Smoke test. Do not use tools.",
  tasks: [
    { name: "Child", agent: "smoke-child", task: "Reply ok.", solutionSpace: "One fixed reply" },
  ],
};
const child = Bun.spawn(
  [
    omp,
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
    "180",
    "--max-cost",
    "3",
    "--tools",
    "task,wait",
    "--system-prompt",
    "Call task exactly as requested. Wait if necessary. Reply ok.",
    `Call task with ${JSON.stringify(task)}`,
  ],
  { cwd: work, stdin: "ignore", stdout: "inherit", stderr: "inherit" },
);
assert.equal(await child.exited, 0, "omp print run failed; check model credentials");
let cost = 0;
for (const file of new Bun.Glob("**/*.jsonl").scanSync({ cwd: sessions })) {
  if (file.split("/").includes("watchdog")) continue;
  for (const line of readFileSync(join(sessions, file), "utf8").trimEnd().split("\n")) {
    const entry = JSON.parse(line);
    if (entry.type === "message" && entry.message.role === "assistant")
      cost += entry.message.usage.cost.total;
    else if (entry.type === "model_usage") cost += entry.usage.cost.total;
  }
}
console.log(`omp estimated $${cost.toFixed(6)}`);
const [file] = new Bun.Glob("**/watchdog/agents/Child.jsonl").scanSync({
  cwd: sessions,
  absolute: true,
});
assert(file, "Missing child reporter log");
assert(
  readFrom(file, 0).records.some((r) => r.type === "settled" && r.agent === "Child"),
  "Child did not settle",
);
assert(
  loadState(resolve(file, "../.."))?.agents.Child?.reported,
  "Missing child reporter in state.json",
);
