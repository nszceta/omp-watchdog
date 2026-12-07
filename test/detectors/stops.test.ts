import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectors } from "../../src/detectors/index.ts";
import { createWatchdog } from "../../src/index.ts";
import { openLog, readFrom } from "../../src/ledger/log.ts";
import { loadState } from "../../src/ledger/state.ts";
import type { AgentChange } from "../../src/runtime.ts";
import { createFakeHost, type FakeHost, type FakeHostOptions } from "../fake-host.ts";

let root: string;
let host: FakeHost;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "watchdog-stops-"));
});
afterEach(async () => {
  await host.emit("session_shutdown");
  rmSync(root, { recursive: true, force: true });
  expect(host.errors).toEqual([]);
});
async function start(options: FakeHostOptions = {}) {
  host = createFakeHost({ ...options, cwd: root });
  host.artifactsDir = root;
  await createWatchdog({ settings: async () => ({}), now: host.now })(host.pi);
  await host.emit("session_start");
}
function lifecycle(id: string, status: string, parentToolCallId?: string) {
  host.pi.events.emit("task:subagent:lifecycle", {
    id,
    agent: "task",
    index: 0,
    status,
    parentToolCallId,
  });
}
const stopped = () =>
  readFrom(join(root, "watchdog", "run.jsonl"), 0)
    .records.filter((r) => r.type === "event")
    .filter((r) => r.name === "agent_stopped");
function writer(id: string) {
  let at = host.now() - 50;
  return openLog(join(root, "watchdog", "agents", `${id}.jsonl`), () => ++at);
}
const settled = {
  type: "settled",
  requests: 1,
  toolCalls: 1,
  stopReason: "stop",
  awaitingAsyncWork: false,
} as const;
const call = {
  toolName: "task",
  toolCallId: "call",
  input: { tasks: [{ name: "Worker", task: "report" }] },
};
const result = (id: string) => ({ id, requests: 1, exitCode: 1 });

test("a failed lifecycle without a settled reporter wakes the lead with a typed crash", async () => {
  await start();
  lifecycle("Worker", "failed");
  expect(stopped()).toMatchObject([
    {
      key: "agent_stopped:Worker",
      class: "wake",
      payload: { agentId: "Worker", reason: "crashed", source: "typed", requests: 0 },
    },
  ]);
  await host.emit("agent_end");
  await host.advance(15000);
  expect(stopped()).toHaveLength(1); // The lead's own reporter must not wake itself.
});

test("a single scan preserves settle, revive and settle as distinct stop episodes", async () => {
  const batches: AgentChange[][] = [];
  detectors.push({
    id: "observe-transitions",
    roles: ["lead"],
    start(rt) {
      rt.onRecords((_records, _state, changes) => {
        const worker = changes.filter((change) => change.agentId === "Nested");
        if (worker.length) batches.push(worker);
      });
    },
  });
  try {
    await start();
  } finally {
    detectors.pop();
  }
  const log = writer("Nested");
  log.append(settled);
  log.append({ type: "request", n: 2, stopReason: "toolUse", toolCalls: 1 });
  log.append({ ...settled, requests: 2 });
  await host.advance(15000);
  expect(
    batches.map((batch) =>
      batch.map((c) => [c.before?.state, c.record.type, c.after.state, c.after.stop?.reason]),
    ),
  ).toEqual([
    [
      [undefined, "settled", "settled", "completed"],
      ["settled", "request", "running", undefined],
      ["running", "settled", "settled", "completed"],
    ],
  ]);
  expect(stopped()).toMatchObject([
    { class: "wake", payload: { requests: 1 } },
    { class: "wake", payload: { requests: 2 } },
  ]);
  expect(loadState(join(root, "watchdog"))?.advisories["agent_stopped:Nested"]?.episode).toBe(2);
});

test("only the owning task result receives the held text, using the allocated id, not the requested name", async () => {
  await start();
  await host.emit("tool_call", call);
  lifecycle("Worker2", "failed", "call");
  expect(stopped()).toHaveLength(0);
  expect(
    await host.emit("tool_result", { ...call, toolCallId: "other", details: { results: [] } }),
  ).toEqual([undefined]);
  const inline = await host.emit("tool_result", {
    ...call,
    details: { results: [result("Worker2")] },
  });
  expect(inline).toEqual([{ additionalContext: expect.stringMatching(/Worker2.*crashed/) }]);
  expect(stopped()).toMatchObject([
    { class: "ledger", payload: { agentId: "Worker2", reason: "crashed" } },
  ]);
});

test("a missing result row or an abandoned task without any result releases its stop", async () => {
  await start();
  await host.emit("tool_call", call);
  lifecycle("Missing", "failed", "call");
  expect(
    await host.emit("tool_result", { ...call, details: { results: [result("Other")] } }),
  ).toEqual([undefined]);
  await host.emit("tool_call", { ...call, toolCallId: "lost" });
  lifecycle("Lost", "failed", "lost");
  await host.emit("agent_end");
  expect(stopped()).toMatchObject([
    { key: "agent_stopped:Missing", class: "wake" },
    { key: "agent_stopped:Lost", class: "wake" },
  ]);
});

test("only live task jobs or pending delivery of their actual job ids qualify for a note", async () => {
  const running = {
    id: "unique-job-id",
    agentId: "Running",
    type: "task",
    status: "running",
    startTime: 1,
    label: "run",
  } as const;
  const pending = { ...running, id: "job.1", agentId: "Pending", status: "completed" } as const;
  const recent = { ...pending, id: "job.2", agentId: "Delivered" };
  const wrongType = { ...running, id: "Shell", agentId: "Shell", type: "bash" } as const;
  await start({
    asyncJobs: () => ({
      running: [running, wrongType],
      recent: [pending, recent],
      delivery: { pendingJobIds: [pending.id], queued: 1, delivering: false },
    }),
  });
  for (const id of ["Running", "Pending", "Delivered", "Shell"]) lifecycle(id, "failed");
  expect(stopped().map((e) => e.class)).toEqual(["note", "note", "wake", "wake"]);
});

test("only typed refusal evidence changes the reason; an error message is carried verbatim as detail", async () => {
  await start();
  const log = writer("Refused");
  log.append({
    type: "session",
    kind: "sub",
    name: "R",
    agentDef: "task",
    cwd: root,
    depth: 1,
    model: "test",
    sessionFile: "R.jsonl",
    budget: 7,
    head: "abc",
  });
  log.append({ type: "checkpoint", summary: "work", handoverFile: "notes.txt" });
  log.append({ ...settled, stopReason: "error", stopDetailsType: "refusal" });
  writer("Error").append({
    ...settled,
    stopReason: "error",
    errorMessage: "transport refusal (not a typed refusal)",
  });
  await host.advance(15000);
  expect(stopped().map((e) => e.payload)).toEqual(
    expect.arrayContaining([
      {
        agentId: "Refused",
        reason: "refused",
        source: "typed",
        requests: 1,
        budget: 7,
        tip: "abc",
        handoverFile: "notes.txt",
      },
      {
        agentId: "Error",
        reason: "error",
        source: "typed",
        requests: 1,
        detail: "transport refusal (not a typed refusal)",
      },
    ]),
  );
});

test("late reporter evidence corrects a crash, but confirming the same stop does not repeat it", async () => {
  await start();
  lifecycle("Worker", "failed");
  writer("Worker").append({ ...settled, stopReason: "error", stopDetailsType: "refusal" });
  await host.advance(15000);
  lifecycle("Worker", "failed");
  expect(stopped().map((e) => e.payload)).toEqual([
    { agentId: "Worker", reason: "crashed", source: "typed", requests: 0 },
    { agentId: "Worker", reason: "refused", source: "typed", requests: 1 },
  ]);
});

test("a lead rebuilding its snapshot does not repeat historical stop episodes", async () => {
  await start();
  const log = writer("Worker");
  log.append(settled);
  log.append({ type: "request", n: 2, stopReason: "toolUse", toolCalls: 1 });
  log.append({ ...settled, requests: 2 });
  await host.advance(15000);
  await host.emit("session_shutdown");
  rmSync(join(root, "watchdog", "state.json"));
  await start();
  await host.advance(15000);
  expect(stopped().map((e) => e.payload)).toEqual([
    { agentId: "Worker", reason: "completed", source: "typed", requests: 1 },
    { agentId: "Worker", reason: "completed", source: "typed", requests: 2 },
  ]);
});

test("replay recovers the second stop when only the first receipt in a batch reached disk", async () => {
  let time = 0;
  const dir = join(root, "watchdog");
  const log = openLog(join(dir, "agents", "Worker.jsonl"), () => ++time);
  log.append(settled);
  log.append({ type: "request", n: 2, stopReason: "toolUse", toolCalls: 1 });
  log.append({ ...settled, requests: 2 });
  openLog(join(dir, "run.jsonl"), () => ++time).append({
    type: "event",
    name: "agent_stopped",
    key: "agent_stopped:Worker",
    class: "wake",
    payload: { agentId: "Worker", reason: "completed", source: "typed", requests: 1 },
  });
  await start();
  await host.advance(15000);
  expect(stopped().map((e) => e.payload)).toEqual([
    { agentId: "Worker", reason: "completed", source: "typed", requests: 1 },
    { agentId: "Worker", reason: "completed", source: "typed", requests: 2 },
  ]);
  expect(loadState(dir)?.advisories["agent_stopped:Worker"]?.episode).toBe(2);
});
