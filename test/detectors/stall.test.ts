import { afterEach, beforeEach, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWatchdog } from "../../src/index.ts";
import { openLog, readFrom } from "../../src/ledger/log.ts";
import { loadState } from "../../src/ledger/state.ts";
import { createFakeHost, type FakeHost } from "../fake-host.ts";

const minute = 60_000;
let root: string;
let host: FakeHost;
async function launch(target: FakeHost) {
  target.artifactsDir = root;
  await createWatchdog({
    settings: async () => ({}),
    budgets: () => ({ softRequestBudget: 100, agentSoftRequestBudget: {}, maxRuntimeMs: 100000 }),
    now: target.now,
  })(target.pi);
  await target.emit("session_start");
  return target;
}
async function start(now?: number, worker = false, steer = true) {
  host = createFakeHost({
    cwd: root,
    ...(now !== undefined && { now }),
    ...(worker && { agent: { kind: "sub", id: "Builder", depth: 1 } }),
  });
  if (!steer) Reflect.deleteProperty(host.pi, "sendUserMessage");
  await launch(host);
}
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "watchdog-stall-"));
  await start();
});
afterEach(async () => {
  await host.emit("session_shutdown");
  rmSync(root, { recursive: true, force: true });
  expect(host.errors).toEqual([]);
});
function progress(id: string, currentTool: string) {
  host.pi.events.emit("task:subagent:progress", { progress: { id, currentTool, requests: 1 } });
}
const records = () => readFrom(join(root, "watchdog", "run.jsonl"), 0).records;
const stalls = () => records().filter((r) => r.type === "event" && r.name === "stalled");
const clears = () =>
  records().filter(
    (r) => r.type === "event_state" && r.state === "cleared" && r.key === "stalled:Builder",
  );

test("running and waiting workers get one wake after the answer window; progress resets the episode", async () => {
  progress("Builder", "bash");
  progress("Waiting", "wait");
  await host.advance(6 * minute);
  expect(stalls()).toEqual([]);
  await host.advance(minute);
  expect(stalls()).toMatchObject([
    {
      key: "stalled:Builder",
      class: "wake",
      payload: { agentId: "Builder", minutes: 7, currentTool: "bash" },
    },
    {
      key: "stalled:Waiting",
      class: "wake",
      payload: { agentId: "Waiting", minutes: 7, currentTool: "wait" },
    },
  ]);
  await host.advance(10 * minute);
  expect(stalls()).toHaveLength(2);
  progress("Builder", "eval");
  await host.advance(minute);
  expect(clears()).toHaveLength(1);
  await host.advance(6 * minute);
  expect(stalls()).toMatchObject([
    { payload: { currentTool: "bash" } },
    { payload: { currentTool: "wait" } },
    { payload: { currentTool: "eval" } },
  ]);
  expect(host.intervalsCreated).toBe(1);
});

test("the session mtime postpones a stall without another progress frame", async () => {
  const file = join(root, "worker.jsonl");
  writeFileSync(file, "");
  host.pi.events.emit("task:subagent:lifecycle", {
    id: "Builder",
    agent: "task",
    index: 0,
    status: "started",
    sessionFile: file,
  });
  await host.advance(minute);
  utimesSync(file, new Date(host.now()), new Date(host.now()));
  await host.advance(6 * minute);
  expect(stalls()).toEqual([]);
  await host.advance(minute);
  expect(stalls()).toMatchObject([{ key: "stalled:Builder", payload: { minutes: 7 } }]);
});

test("restart preserves an open stall and recognizes activity written while offline", async () => {
  progress("Builder", "bash");
  await host.advance(7 * minute);
  const at = host.now();
  await host.emit("session_shutdown");
  expect(host.errors).toEqual([]);
  await start(at + minute);
  await host.advance(minute);
  expect(stalls()).toHaveLength(1);
  expect(clears()).toHaveLength(0);
  await host.emit("session_shutdown");
  expect(host.errors).toEqual([]);
  openLog(join(root, "watchdog", "agents", "Builder.jsonl"), () => at + 3 * minute).append({
    type: "checkpoint",
    summary: "still building",
  });
  await start(at + 10 * minute);
  await host.advance(minute);
  expect(clears()).toHaveLength(1);
  expect(stalls()).toMatchObject([{ payload: { minutes: 7 } }, { payload: { minutes: 7 } }]);
});

test("the lead is not woken by its own long-running tool", async () => {
  await host.emit("agent_start");
  await host.emit("tool_call", {
    toolName: "bash",
    toolCallId: "build",
    input: { command: "build" },
  });
  await host.advance(10 * minute);
  expect(host.userMessages).toEqual([]);
  expect(stalls()).toEqual([]);
  expect(host.messages).toEqual([]);
});

test("startup clears a self-stall left open by an earlier lead", async () => {
  await host.emit("session_shutdown");
  expect(host.errors).toEqual([]);
  const key = `stalled:${host.agent.id}`;
  const log = openLog(join(root, "watchdog", "run.jsonl"), host.now);
  log.append({
    type: "event",
    name: "stalled",
    key,
    class: "wake",
    payload: { agentId: host.agent.id, minutes: 2 },
  });
  log.append({ type: "event_state", key, state: "sent", channel: "wake" });
  await start(host.now() + minute);
  expect(records()).toContainEqual(
    expect.objectContaining({ type: "event_state", key, state: "cleared" }),
  );
  expect(host.messages).toEqual([]);
});

test("a justification notifies the lead and defers its wake until two minutes after expiry", async () => {
  progress("Builder", "bash");
  await host.advance(6 * minute);
  const at = host.now();
  const reason = "Waiting for build results";
  const log = openLog(join(root, "watchdog/agents/Builder.jsonl"), host.now);
  log.append({ type: "justification", reason, minutes: 10 });
  await host.advance(12 * minute - 1);
  const notes = () => records().filter((r) => r.type === "event" && r.name === "stall_justified");
  expect(notes()).toMatchObject([
    {
      key: `stall_justified:Builder@${at}`,
      class: "note",
      payload: { agentId: "Builder", reason, minutes: 10 },
    },
  ]);
  expect(stalls()).toEqual([]);
  await host.advance(1);
  expect(stalls()).toMatchObject([
    { key: "stalled:Builder", payload: { justification: { at, reason, minutes: 10 } } },
  ]);
  await host.emit("session_shutdown");
  expect(host.errors).toEqual([]);
  await start(host.now());
  await host.advance(minute);
  expect(notes()).toHaveLength(1);
  expect(stalls()).toHaveLength(1);
  log.append({ type: "justification", reason: "Build is still running", minutes: 10 });
  await host.advance(minute);
  expect(clears()).toHaveLength(1);
  expect(notes()).toHaveLength(2);
});

test("a settled or stopped agent does not stall", async () => {
  progress("StillWaiting", "wait");
  progress("Settled", "bash");
  openLog(join(root, "watchdog/agents/Settled.jsonl"), host.now).append({
    type: "settled",
    requests: 1,
    toolCalls: 1,
    stopReason: "stop",
    awaitingAsyncWork: false,
  });
  host.pi.events.emit("task:subagent:lifecycle", {
    id: "Stopped",
    agent: "task",
    status: "completed",
    index: 0,
  });
  await host.advance(20 * minute);
  expect(stalls()).toMatchObject([{ key: "stalled:StillWaiting" }]);
});

// A subagent finishes and is parked; focusing it rebuilds its session without a turn.
async function parkAndRebuild() {
  const parked = { cwd: root, agent: { kind: "sub", id: "Parked", depth: 1 } } as const;
  const finished = await launch(createFakeHost({ ...parked, now: host.now() }));
  await finished.emit("agent_start");
  await finished.emit("message_end", {
    message: { role: "assistant", stopReason: "stop", content: [] },
  });
  await finished.emit("agent_end", { willContinue: false });
  await finished.emit("session_shutdown");
  expect(finished.errors).toEqual([]);
  await host.advance(minute);
  return launch(createFakeHost({ ...parked, now: host.now() }));
}

test("a parked subagent rebuilt without a turn stays stopped until its next turn starts", async () => {
  const rebuilt = await parkAndRebuild();
  await host.advance(20 * minute);
  expect(stalls()).toEqual([]);
  const notice = records().filter((r) => "key" in r && r.key === "agent_stopped:Parked");
  expect(notice[0]).toMatchObject({ type: "event", name: "agent_stopped" });
  expect(notice.some((r) => r.type === "event_state" && r.state === "cleared")).toBe(false);

  await rebuilt.advance(20 * minute);
  await rebuilt.emit("agent_start"); // A message revives it.
  await host.advance(7 * minute - 15_000);
  expect(stalls()).toEqual([]);
  await host.advance(15_000);
  expect(stalls()).toMatchObject([{ key: "stalled:Parked", payload: { minutes: 7 } }]);
  await rebuilt.emit("session_shutdown");
  expect(rebuilt.errors).toEqual([]);
});

test("a snapshot that counted a rebuild as a run is replayed and its stall retracted", async () => {
  await (await parkAndRebuild()).emit("session_shutdown");
  await host.advance(15_000);
  await host.emit("session_shutdown");
  // What 0.1.1 left behind: the rebuild revived the agent, and its silence woke the lead.
  const run = openLog(join(root, "watchdog/run.jsonl"), host.now);
  const key = "stalled:Parked";
  run.append({
    type: "event",
    key,
    name: "stalled",
    class: "wake",
    payload: { agentId: "Parked" },
  });
  run.append({ type: "event_state", key, state: "sent", channel: "wake" });
  run.append({ type: "event_state", key, state: "delivered" });
  const file = join(root, "watchdog/state.json");
  const snapshot = JSON.parse(readFileSync(file, "utf8"));
  snapshot.v = 1;
  snapshot.agents.Parked.state = "running";
  delete snapshot.agents.Parked.stop;
  writeFileSync(file, JSON.stringify(snapshot));

  await start(host.now());
  await host.advance(15_000);
  const state = loadState(join(root, "watchdog"));
  expect(state?.agents.Parked?.state).toBe("settled");
  // Cleared after delivery: the lead is sent a retraction.
  expect(state?.advisories[key]).toMatchObject({
    state: "cleared",
    retractionSentAt: expect.any(Number),
  });
});

async function worker(steer = true) {
  await host.emit("session_shutdown");
  expect(host.errors).toEqual([]);
  await start(host.now(), true, steer);
}

test("relocating a worker counts silence from restart only if a turn is in progress", async () => {
  await worker();
  host.idle = false;
  await host.emit("agent_start");
  await host.advance(2 * minute);
  host.artifactsDir = join(root, "relocated");
  await host.advance(15_000); // The managed tick restarts the role after the move.
  await host.advance(5 * minute - 1);
  expect(host.userMessages).toEqual([]);
  await host.advance(1);
  expect(host.userMessages).toHaveLength(1);

  await host.emit("agent_end");
  host.idle = true;
  host.artifactsDir = join(root, "idle");
  await host.advance(10 * minute);
  expect(host.userMessages).toHaveLength(1);
});

test("a sub-minute stall names the elapsed seconds in its prompt", async () => {
  const command = host.commands.get("watchdog");
  assert(command);
  await command.handler("policy stallMinutes 0.25", host.ctx);
  await worker();
  await host.emit("agent_start");
  await host.advance(15_000);
  expect(host.userMessages).toMatchObject([{ content: expect.stringContaining("15 seconds") }]);
});

test("a stall after off-tick activity reports completed minutes", async () => {
  await worker();
  await host.emit("agent_start");
  await host.advance(1234);
  await host.emit("tool_call", { toolName: "read", toolCallId: "a", input: {} });
  await host.advance(5 * minute);
  expect(host.userMessages).toEqual([]);
  await host.advance(15_000);
  expect(host.userMessages).toMatchObject([{ content: expect.stringContaining("for 5 minutes.") }]);
});

test("a subagent gets one steer per silent period during a continuing turn", async () => {
  await worker();
  await host.advance(6 * minute);
  expect(host.userMessages).toEqual([]);
  await host.emit("agent_start");
  await host.emit("agent_end", { willContinue: true });
  await host.advance(5 * minute - 1);
  expect(host.userMessages).toEqual([]);
  await host.advance(1);
  expect(host.userMessages).toMatchObject([
    {
      content: expect.stringMatching(
        /5 minutes.*watchdog_justify.*reason.*minutes.*ignore.*working again/i,
      ),
      options: { deliverAs: "steer", attribution: "agent" },
    },
  ]);
  await host.advance(5 * minute);
  expect(host.userMessages).toHaveLength(1);
  await host.emit("tool_call", { toolName: "read", toolCallId: "a", input: {} });
  await host.advance(5 * minute);
  expect(host.userMessages).toHaveLength(2);
  await host.emit("tool_result", { toolName: "read", toolCallId: "a", input: {}, isError: false });
  await host.advance(5 * minute);
  expect(host.userMessages).toHaveLength(3);
  await host.emit("message_end", { message: { role: "user", content: "continue" } });
  await host.advance(5 * minute - 1);
  expect(host.userMessages).toHaveLength(3);
  await host.advance(1);
  expect(host.userMessages).toHaveLength(4);
  await host.emit("agent_end");
  await host.advance(10 * minute);
  expect(host.userMessages).toHaveLength(4);
});

test("worker cover survives a restart without a lead and expires once", async () => {
  await worker();
  await host.emit("agent_start");
  const tool = host.tools.find((t) => t.name === "watchdog_justify");
  assert(tool);
  await tool.execute(
    "id",
    { reason: "Waiting for review", minutes: 15 },
    undefined,
    undefined,
    host.ctx,
  );
  await host.advance(6 * minute);
  expect(host.userMessages).toEqual([]);
  await worker();
  await host.emit("agent_start");
  await host.advance(9 * minute - 1);
  expect(host.userMessages).toEqual([]);
  await host.advance(1);
  expect(host.userMessages).toHaveLength(1);
  await host.advance(5 * minute);
  expect(host.userMessages).toHaveLength(1);
});

test("restricted tools or unavailable self-steering prevent a worker prompt", async () => {
  await worker();
  await host.pi.setActiveTools(["read"]);
  await host.emit("agent_start");
  await host.advance(10 * minute);
  expect(host.userMessages).toEqual([]);
  await host.pi.setActiveTools(["read", "watchdog_justify"]);
  await host.advance(minute);
  expect(host.userMessages).toHaveLength(1);
  await worker(false);
  await host.emit("agent_start");
  await host.advance(10 * minute);
  expect(host.userMessages).toEqual([]);
});
