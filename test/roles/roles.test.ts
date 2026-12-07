import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectors } from "../../src/detectors/index.ts";
import { createWatchdog } from "../../src/index.ts";
import { readFrom } from "../../src/ledger/log.ts";
import { loadState } from "../../src/ledger/state.ts";
import { createFakeHost, type FakeHost, type FakeHostOptions } from "../fake-host.ts";

let root: string, dir: string;
const hosts = new Set<FakeHost>();
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "watchdog-role-"));
  dir = join(root, "watchdog");
});
afterEach(async () => {
  for (const host of hosts) await host.emit("session_shutdown");
  hosts.clear();
  rmSync(root, { recursive: true, force: true });
});
async function start(options: FakeHostOptions = {}, settings: Record<string, unknown> = {}) {
  const host = createFakeHost({ cwd: root, model: { provider: "test", id: "model" }, ...options });
  host.artifactsDir = root;
  host.sessionFile = join(root, `${host.agent.id}.jsonl`);
  await createWatchdog({
    settings: async () => settings,
    now: host.now,
    budgets: () => ({
      softRequestBudget: 240,
      agentSoftRequestBudget: { reviewer: 12 },
      maxRuntimeMs: 9999,
    }),
  })(host.pi);
  await host.emit("session_start");
  hosts.add(host);
  return host;
}
async function close(host: FakeHost) {
  await host.emit("session_shutdown");
  hosts.delete(host);
}
const child = {
  kind: "sub",
  id: "Leaf/Test",
  name: "scout",
  depth: 2,
  parentId: "Branch",
} as const;
const records = (file: string) => readFrom(join(dir, file), 0).records;
const workerFile = `agents/${encodeURIComponent(child.id)}.jsonl`;
const sentinel = "PRIVATE-COMMAND-OR-CONTENT";
const tool = { toolCallId: "b1", toolName: "bash", input: { command: sentinel } };
async function assistant(
  host: FakeHost,
  stopReason = "stop",
  content: object[] = [],
  extra: object = {},
) {
  return host.emit("message_end", {
    message: { role: "assistant", stopReason, content, ...extra },
  });
}

test("a worker records only typed session, stop, exec and successful per-target write facts", async () => {
  const host = await start({ agent: child, sessionInit: { agent: "reviewer", isolated: true } });
  await host.emit("message_end", { message: { role: "user", content: sentinel } });
  await assistant(host, "toolUse", [
    { type: "toolCall" },
    { type: "toolCall" },
    { type: "text", text: sentinel },
  ]);
  for (const toolName of ["bash", "eval"]) {
    await host.emit("tool_call", { ...tool, toolName });
    await host.emit("tool_result", { ...tool, toolName, isError: toolName === "eval" });
  }
  await host.emit("agent_end", { willContinue: true, awaitingAsyncWork: true });
  for (const isError of [true, false])
    await host.emit("tool_result", {
      toolName: "edit",
      toolCallId: "e1",
      input: { paths: ["one.ts", "two.ts"], input: sentinel },
      isError,
    });
  await host.emit("tool_result", {
    toolName: "write",
    toolCallId: "w1",
    input: { path: "three.ts", content: sentinel },
    isError: false,
  });
  await assistant(host, "error", [], {
    stopDetails: { type: "refusal", explanation: sentinel },
    errorMessage: "e".repeat(400),
  });
  await host.emit("agent_end", { willContinue: false, awaitingAsyncWork: false });
  const facts = records(workerFile);
  expect(facts.map((r) => r.type)).toEqual([
    "session",
    "request",
    "exec",
    "exec",
    "exec",
    "exec",
    "write",
    "write",
    "write",
    "request",
    "settled",
  ]);
  expect(facts[0]).toMatchObject({
    type: "session",
    agent: child.id,
    kind: "sub",
    name: "scout",
    agentDef: "reviewer",
    depth: 2,
    parentId: "Branch",
    budget: 12,
    maxRuntimeMs: 9999,
    isolated: true,
    cwd: root,
    model: "test/model",
    sessionFile: host.sessionFile,
  });
  expect(facts[1]).toMatchObject({ n: 1, stopReason: "toolUse", toolCalls: 2 });
  for (const [index, name] of ["bash", "eval"].entries()) {
    expect(facts[2 + index * 2]).toMatchObject({
      tool: name,
      toolCallId: "b1",
      phase: "start",
      cwd: root,
    });
    expect(facts[3 + index * 2]).toMatchObject({
      tool: name,
      toolCallId: "b1",
      phase: "end",
      cwd: root,
      isError: name === "eval",
    });
  }
  expect(facts.slice(6, 9)).toMatchObject([
    { tool: "edit", toolCallId: "e1", path: "one.ts" },
    { tool: "edit", toolCallId: "e1", path: "two.ts" },
    { tool: "write", toolCallId: "w1", path: "three.ts" },
  ]);
  expect(facts.at(-2)).toMatchObject({ n: 2, stopDetailsType: "refusal", toolCalls: 0 });
  expect(facts.at(-1)).toMatchObject({
    stopReason: "error",
    stopDetailsType: "refusal",
    errorMessage: "e".repeat(300),
    requests: 2,
    toolCalls: 2,
    awaitingAsyncWork: false,
  });
  for (const file of readdirSync(dir, { recursive: true, withFileTypes: true }))
    if (file.isFile())
      expect(readFileSync(join(file.parentPath, file.name), "utf8")).not.toContain(sentinel);
  expect(host.intervalsCreated).toBe(0);
});

test("advisor and disabled sessions leave the artefacts untouched", async () => {
  for (const host of [
    await start({ agent: { ...child, id: "advisor" } }),
    await start({}, { enabled: false }),
  ]) {
    await assistant(host);
    await host.emit("tool_result", { ...tool, isError: false });
    expect(host.intervalsCreated).toBe(0);
  }
  expect(existsSync(dir)).toBe(false);
});

test("lead tails a bus-invisible grandchild, samples direct frames and resumes from saved byte cursors", async () => {
  const lead = await start(),
    nested = await start({ agent: child });
  await assistant(nested);
  await nested.emit("agent_end");
  const bus = lead.pi.events;
  bus.emit("task:subagent:lifecycle", {
    id: "Branch",
    agent: "task",
    index: 0,
    status: "started",
    parentToolCallId: "t",
    sessionFile: "branch.jsonl",
  });
  const progress = (requests: number, currentTool: string) =>
    bus.emit("task:subagent:progress", {
      progress: { id: "Branch", requests, currentTool, currentToolStartMs: 4, contextTokens: 50 },
    });
  progress(1, "read");
  progress(2, "read");
  progress(3, "wait");
  await lead.advance(30_000);
  progress(4, "wait");
  await lead.emit("tool_result", {
    toolName: "task",
    details: {
      results: [
        { id: "Branch", exitCode: 0, requests: 9, output: sentinel },
        {
          id: "Other",
          exitCode: 1,
          aborted: true,
          requests: 4,
          abortReason: "limit",
          error: "e".repeat(301),
        },
      ],
    },
  });
  const state = loadState(dir);
  assert(state);
  expect(state.agents[child.id]).toMatchObject({
    depth: 2,
    parentId: "Branch",
    budget: 100,
    state: "settled",
    reported: true,
    requests: 1,
  });
  expect(state.agents.Main?.session?.kind).toBe("main");
  expect(state.agents.Branch?.attempt).toMatchObject({
    lifecycle: { parentToolCallId: "t", agent: "task" },
    progress: { currentTool: "wait", requests: 4 },
    taskResult: { exitCode: 0, aborted: false, requests: 9 },
  });
  expect(state.agents.Other?.attempt.taskResult).toMatchObject({
    exitCode: 1,
    aborted: true,
    abortReason: "limit",
    error: "e".repeat(300),
  });
  expect(
    records("run.jsonl")
      .filter((r) => r.type === "progress")
      .map((r) => r.requests),
  ).toEqual([1, 3, 4]);
  expect(lead.intervalsCreated).toBe(1);
  await close(lead);
  // Destroy an already-consumed record without moving any subsequent byte.
  // A full replay would now stop on line 1 and lose the nested session.
  const path = join(dir, workerFile);
  const bytes = readFileSync(path);
  bytes[0] = 33;
  writeFileSync(path, bytes);
  await assistant(nested);
  const resumed = await start();
  const after = loadState(dir);
  assert(after);
  expect(after.agents[child.id]).toMatchObject({ depth: 2, requests: 2 });
  const offset = state.cursors[workerFile];
  assert(typeof offset === "number");
  expect(after.cursors[workerFile]).toBeGreaterThan(offset);
  expect(after.run.torn).toBeUndefined();
  expect(records("run.jsonl").filter((r) => r.type === "origin")).toHaveLength(1);
  expect(resumed.intervalsCreated).toBe(1);
});

test("registered detectors consume reduced records, share one tick, join inline context and gate one reply", async () => {
  const original = detectors.length;
  detectors.push({
    id: "probe",
    roles: ["lead"],
    start(rt) {
      rt.onRecords((records, state) => {
        for (const r of records)
          if (r.type === "session")
            rt.raise({
              name: "reported",
              subject: r.agent,
              class: "ledger",
              payload: { depth: state.agents[r.agent]?.depth },
            });
      });
      rt.every(15, () => rt.raise({ name: "tick", subject: "lead", class: "note", payload: {} }));
      for (const tag of ["a", "b"]) {
        rt.onToolCall((call) => `${tag}:${call.toolName}`);
        rt.onToolResult((result) => `${tag}:${result.isError}`);
        rt.onReply((reply) => `${tag}:${reply.text}`);
      }
      rt.onToolResult((r) => {
        if (r.toolName === "clear") rt.clear("tick:lead");
        if (r.toolName === "gate-off") rt.appendRun({ type: "policy", replyGate: "off" });
      });
    },
  });
  try {
    const host = await start();
    expect(await host.emit("tool_call", tool)).toEqual([{ additionalContext: "a:bash\nb:bash" }]);
    expect(await host.emit("tool_result", { ...tool, isError: false })).toEqual([
      { additionalContext: "a:false\nb:false" },
    ]);
    await host.advance(30_000);
    expect(loadState(dir)?.advisories["reported:Main"]).toMatchObject({ payload: { depth: 0 } });
    expect(
      records("run.jsonl").filter((r) => r.type === "event" && r.key === "tick:lead"),
    ).toHaveLength(1);
    await host.emit("tool_result", { toolName: "clear" });
    expect(loadState(dir)?.advisories["tick:lead"]?.state).toBe("cleared");
    await host.advance(15_000);
    expect(loadState(dir)?.advisories["tick:lead"]?.episode).toBe(2);
    const reply = {
      turn_id: 7,
      last_assistant_message: { role: "assistant", content: [{ type: "text", text: "reply" }] },
    };
    expect(await host.emit("session_stop", reply)).toEqual([
      { continue: true, additionalContext: "a:reply\nb:reply" },
    ]);
    expect(await host.emit("session_stop", reply)).toEqual([undefined]);
    expect(host.intervalsCreated).toBe(1);
    // The run policy, not just the original settings, disables continuations.
    await host.emit("tool_result", { toolName: "gate-off" });
    expect(await host.emit("session_stop", { ...reply, turn_id: 8 })).toEqual([undefined]);
  } finally {
    detectors.splice(original);
  }
});

for (const failure of ["open", "append"] as const)
  test(`writer ${failure} failure disables that writer, not the session`, async () => {
    const path = join(dir, workerFile);
    if (failure === "open") {
      mkdirSync(join(dir, "agents"), { recursive: true });
      writeFileSync(path, "not JSON\n");
    }
    const report = spyOn(console, "error").mockImplementation(() => {});
    try {
      const host = await start({ agent: child });
      if (failure === "append") {
        rmSync(path);
        mkdirSync(path);
        await assistant(host);
      }
      rmSync(path, { recursive: true });
      await assistant(host);
      await host.emit("agent_end");
      expect(existsSync(path)).toBe(false);
      expect(report).toHaveBeenCalledTimes(1);
    } finally {
      report.mockRestore();
    }
  });

test("a torn log is quarantined across ticks and restart; other files still reduce", async () => {
  mkdirSync(join(dir, "agents"), { recursive: true });
  const path = join(dir, workerFile);
  writeFileSync(path, '{"seq":1}\n');
  const report = spyOn(console, "error").mockImplementation(() => {});
  try {
    const host = await start();
    expect(loadState(dir)?.run.torn?.[workerFile]).toMatchObject({
      expected: 1,
      message: "Invalid record",
    });
    writeFileSync(
      path,
      `${JSON.stringify({
        v: 1,
        seq: 1,
        ts: 1,
        agent: child.id,
        type: "request",
        n: 1,
        toolCalls: 0,
        stopReason: "stop",
      })}\n`,
    );
    await host.advance(30_000);
    await close(host);
    await start();
    expect(loadState(dir)?.agents[child.id]).toBeUndefined();
    expect(loadState(dir)?.agents.Main?.reported).toBe(true);
    expect(report).toHaveBeenCalledTimes(1);
  } finally {
    report.mockRestore();
  }
});

test("a watcher reduces a new worker before the first tick or bus frame", async () => {
  const reduced = Promise.withResolvers<void>();
  const original = detectors.length;
  detectors.push({
    id: "observer",
    roles: ["lead"],
    start(rt) {
      rt.onRecords((records) => {
        if (records.some((r) => r.type === "session" && r.agent === child.id)) reduced.resolve();
      });
    },
  });
  try {
    await start();
    await start({ agent: child });
    await reduced.promise;
    expect(loadState(dir)?.agents[child.id]?.parentId).toBe("Branch");
  } finally {
    detectors.splice(original);
  }
});

test("a rejected detector hook is recorded once without suppressing sibling hooks or reports", async () => {
  const original = detectors.length;
  detectors.push({
    id: "broken",
    roles: ["worker"],
    start(rt) {
      rt.onToolResult(async () => {
        throw new Error("detector failed");
      });
      rt.onToolResult(() => "still active");
    },
  });
  const report = spyOn(console, "error").mockImplementation(() => {});
  try {
    const host = await start({ agent: child });
    for (const path of ["first", "second"]) {
      expect(
        await host.emit("tool_result", {
          toolName: "write",
          toolCallId: path,
          input: { path },
          isError: false,
        }),
      ).toEqual([{ additionalContext: "still active" }]);
    }
    expect(
      records(workerFile)
        .filter((r) => r.type === "write")
        .map((r) => r.path),
    ).toEqual(["first", "second"]);
    expect(report).toHaveBeenCalledTimes(1);
  } finally {
    report.mockRestore();
    detectors.splice(original);
  }
});

test("a new lead notifies detectors of worker records written while it was offline", async () => {
  const worker = await start({ agent: child });
  await assistant(worker);
  await worker.emit("agent_end");
  const original = detectors.length;
  detectors.push({
    id: "late-reader",
    roles: ["lead"],
    start(rt) {
      rt.onRecords((batch, state) => {
        for (const r of batch)
          if (r.type === "settled") {
            rt.raise({
              name: "offline-stop",
              subject: r.agent,
              class: "note",
              payload: { requests: state.agents[r.agent]?.requests },
            });
          }
      });
    },
  });
  try {
    await start();
    expect(loadState(dir)?.advisories[`offline-stop:${child.id}`]).toMatchObject({
      payload: { requests: 1 },
    });
  } finally {
    detectors.splice(original);
  }
});
