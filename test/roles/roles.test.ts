import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectors } from "../../src/detectors/index.ts";
import { createWatchdog } from "../../src/index.ts";
import { readFrom } from "../../src/ledger/log.ts";
import { emptyState, type LedgerState } from "../../src/ledger/reducer.ts";
import { loadState, saveState } from "../../src/ledger/state.ts";
import type { Runtime } from "../../src/runtime.ts";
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
async function start(
  options: FakeHostOptions = {},
  settings: Record<string, unknown> | ((cwd: string) => Promise<Record<string, unknown>>) = {},
  artifacts = root,
) {
  const host = createFakeHost({ cwd: root, model: { provider: "test", id: "model" }, ...options });
  host.artifactsDir = artifacts;
  host.sessionFile = join(artifacts, `${host.agent.id}.jsonl`);
  await createWatchdog({
    settings: typeof settings === "function" ? settings : async () => settings,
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

function relocate(host: FakeHost, next: string) {
  assert(host.artifactsDir);
  renameSync(host.artifactsDir, next);
  host.sessionId = host.ctx.sessionManager.getSessionId();
  host.artifactsDir = next;
  host.sessionFile = `${next}.jsonl`;
  host.cwd = next;
}

test("the next assistant turn follows a silent move without splitting either log", async () => {
  const old = join(root, "old"),
    next = join(root, "new");
  const host = await start({}, {}, old);
  const origin = readFrom(join(old, "watchdog/run.jsonl"), 0).records[0];
  await assistant(host, "toolUse", [{ type: "toolCall" }]);
  await host.advance(15_000);
  relocate(host, next);
  await assistant(host, "length");
  await host.emit("tool_call", tool);
  await host.emit("agent_end", { awaitingAsyncWork: true });
  host.pi.events.emit("task:subagent:lifecycle", {
    id: "Child",
    agent: "task",
    index: 0,
    status: "started",
  });
  const moved = join(next, "watchdog");
  const run = readFrom(join(moved, "run.jsonl"), 0).records;
  expect(run).toMatchObject([origin, { type: "lifecycle", agentId: "Child", seq: 2 }]);
  const facts = readFrom(join(moved, "agents/Main.jsonl"), 0).records;
  expect(facts.map((r) => [r.type, r.seq])).toEqual([
    ["session", 1],
    ["request", 2],
    ["request", 3],
    ["exec", 4],
    ["settled", 5],
  ]);
  expect(facts[2]).toMatchObject({ n: 2, stopReason: "length" });
  expect(facts[3]).toMatchObject({ cwd: next });
  expect(facts[4]).toMatchObject({ requests: 2, toolCalls: 1, awaitingAsyncWork: true });
  expect(host.timers).toHaveLength(1);
  for (const handlers of host.handlers.values()) expect(handlers).toHaveLength(1);
  for (const listeners of host.busListeners.values()) expect(listeners).toHaveLength(1);
  expect(existsSync(old)).toBe(false);
  expect(host.errors).toEqual([]);
});

test("a receipt that arrives after a silent move is credited to the moved ledger", async () => {
  const original = detectors.length;
  const sessions: Runtime[] = [];
  detectors.push({ id: "probe", roles: ["lead"], start: (rt) => void sessions.push(rt) });
  try {
    const old = join(root, "old"),
      next = join(root, "new");
    const host = await start({}, {}, old);
    sessions[0]?.raise({ name: "signal", subject: "child", class: "wake", payload: {} });
    await Promise.resolve();
    const [sent] = host.messages;
    assert(sent && typeof sent.message === "object");
    relocate(host, next);
    await host.emit("message_end", { message: { ...sent.message, role: "custom" } });
    await host.advance(60_000); // four ticks: an unobserved wake would be sent again on the second
    expect(host.messages).toHaveLength(1);
    expect(loadState(join(next, "watchdog"))?.advisories["signal:child"]).toMatchObject({
      state: "delivered",
      sends: 1,
    });
    expect(host.errors).toEqual([]);
  } finally {
    detectors.splice(original);
  }
});

test("a dirty tick discovers a move and saves at the renamed path on that tick", async () => {
  const old = join(root, "old"),
    next = join(root, "new");
  const host = await start({}, {}, old);
  await assistant(host, "error", [], { errorMessage: "prior failure" });
  await host.emit("tool_call", tool);
  await host.emit("agent_end", { awaitingAsyncWork: true });
  host.pi.events.emit("task:subagent:lifecycle", {
    id: "Child",
    agent: "task",
    index: 0,
    status: "started",
  });
  relocate(host, next);
  await host.advance(15_000);
  const state = loadState(join(next, "watchdog"));
  expect(state?.agents.Child?.state).toBe("running");
  expect(state?.agents.Main).toMatchObject({
    state: "settled",
    requests: 1,
    activeExecs: { b1: { tool: "bash" } },
    attempt: { settled: { stopReason: "error", awaitingAsyncWork: true } },
  });
  await host.emit("agent_end");
  expect(readFrom(join(next, "watchdog/agents/Main.jsonl"), 0).records.at(-1)).toMatchObject({
    type: "settled",
    requests: 1,
    stopReason: "error",
    errorMessage: "prior failure",
  });
  expect(existsSync(old)).toBe(false);
  expect(host.errors).toEqual([]);
});

test("a bus frame can be the first fact after a silent move", async () => {
  const old = join(root, "old"),
    next = join(root, "new");
  const entering = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const host = await start(
    {},
    async (cwd) => {
      if (cwd === next) {
        entering.resolve();
        await resume.promise;
      }
      return {};
    },
    old,
  );
  relocate(host, next);
  host.pi.events.emit("task:subagent:lifecycle", {
    id: "Child",
    agent: "task",
    index: 0,
    status: "started",
  });
  await entering.promise;
  host.pi.events.emit("task:subagent:progress", {
    progress: { id: "Child", requests: 3, currentTool: "read" },
  });
  resume.resolve();
  await assistant(host);
  expect(readFrom(join(next, "watchdog/run.jsonl"), 0).records.slice(1)).toMatchObject([
    { type: "lifecycle", agentId: "Child", seq: 2 },
    { type: "progress", requests: 3, seq: 3 },
  ]);
  expect(existsSync(old)).toBe(false);
  expect(host.errors).toEqual([]);
});

test("switching after deletion does not resurrect the old session or carry its origin", async () => {
  const old = join(root, "deleted"),
    next = join(root, "new");
  const host = await start({}, {}, old);
  await assistant(host, "toolUse", [{ type: "toolCall" }]);
  rmSync(old, { recursive: true });
  host.artifactsDir = next;
  host.sessionFile = `${next}.jsonl`;
  await host.emit("session_switch");
  await assistant(host);
  await host.emit("agent_end");
  expect(readFrom(join(next, "watchdog/agents/Main.jsonl"), 0).records.at(-1)).toMatchObject({
    type: "settled",
    requests: 1,
    toolCalls: 0,
    stopReason: "stop",
  });
  expect(readFrom(join(next, "watchdog/run.jsonl"), 0).records).toMatchObject([
    { type: "origin", sessionFile: host.sessionFile, seq: 1 },
  ]);
  expect(existsSync(old)).toBe(false);
  expect(host.errors).toEqual([]);
});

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
  for (const input of [
    { path: "replace.ts", old_string: sentinel, new_string: "new" },
    { path: "patch.ts", edits: [{ op: "create", diff: sentinel }] },
  ])
    await host.emit("tool_result", {
      toolName: "edit",
      toolCallId: input.path,
      input,
      isError: false,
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
  expect(facts.slice(6, 11)).toMatchObject([
    { tool: "edit", toolCallId: "e1", path: "one.ts" },
    { tool: "edit", toolCallId: "e1", path: "two.ts" },
    { tool: "edit", toolCallId: "replace.ts", path: "replace.ts" },
    { tool: "edit", toolCallId: "patch.ts", path: "patch.ts" },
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
  await lead.advance(15_000);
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
  await resumed.advance(15_000);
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
    expect(records("run.jsonl").at(-1)).toMatchObject({
      type: "event_state",
      key: "tick:lead",
      state: "cleared",
    });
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
    expect(host.errors).toMatchObject([{ message: "[watchdog] write agent log" }]);
  });

test("a torn log is quarantined across ticks and restart; other files still reduce", async () => {
  mkdirSync(join(dir, "agents"), { recursive: true });
  const path = join(dir, workerFile);
  writeFileSync(path, '{"seq":1}\n');
  const host = await start();
  await host.advance(15_000);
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
  const restarted = await start();
  await restarted.advance(15_000);
  expect(loadState(dir)?.agents[child.id]).toBeUndefined();
  expect(loadState(dir)?.agents.Main?.reported).toBe(true);
  expect(host.errors).toMatchObject([{ message: `[watchdog] ${workerFile}` }]);
  expect(restarted.errors).toEqual([]);
});

test("a watcher reduces a new worker before the first tick or bus frame", async () => {
  const reduced = Promise.withResolvers<string | undefined>();
  const original = detectors.length;
  detectors.push({
    id: "observer",
    roles: ["lead"],
    start(rt) {
      rt.onRecords((records, state) => {
        if (records.some((r) => r.type === "session" && r.agent === child.id))
          reduced.resolve(state.agents[child.id]?.parentId);
      });
    },
  });
  try {
    await start();
    await start({ agent: child });
    expect(await reduced.promise).toBe("Branch");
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
    expect(host.errors).toMatchObject([
      { message: "[watchdog] onToolResult", details: { error: "Error: detector failed" } },
    ]);
  } finally {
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
    const host = await start();
    await host.advance(15_000);
    expect(loadState(dir)?.advisories[`offline-stop:${child.id}`]).toMatchObject({
      payload: { requests: 1 },
    });
  } finally {
    detectors.splice(original);
  }
});

test("an advisor's tool call and result delivered to the lead are not the lead's facts", async () => {
  const host = await start();
  const advisor = {
    kind: "sub",
    id: "advisor",
    name: "advisor",
    depth: 0,
    parentId: "Main",
  } as const;
  await host.emit("tool_call", tool, advisor);
  await host.emit("tool_result", { ...tool, isError: false }, advisor);
  await host.emit("tool_call", { ...tool, toolCallId: "mine" });
  const execs = records("agents/Main.jsonl").filter((r) => r.type === "exec");
  expect(execs.map((r) => r.toolCallId)).toEqual(["mine"]);
  expect(existsSync(join(dir, "agents/advisor.jsonl"))).toBe(false);
});

test("session facts identify the actual git worktree, commit and branch only in a repository", async () => {
  await close(await start({ agent: child }));
  const [plain] = records(workerFile);
  expect(plain?.type).toBe("session");
  for (const field of ["worktree", "head", "branch"]) expect(plain).not.toHaveProperty(field);
  const repo = join(root, "repository");
  execFileSync("git", ["init", "--quiet", "--initial-branch=probe", repo]);
  execFileSync("git", [
    "-C",
    repo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--quiet",
    "--allow-empty",
    "-m",
    "initial",
  ]);
  const head = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const cwd = join(repo, "subdir");
  mkdirSync(cwd);
  await start({ agent: child, cwd });
  expect(records(workerFile).at(-1)).toMatchObject({
    type: "session",
    cwd,
    worktree: repo,
    branch: "probe",
    head,
  });
});

test("an absent host logger does not redirect errors to the operator's terminal", async () => {
  const host = await start({ agent: child });
  Reflect.deleteProperty(host.pi, "logger");
  const stderr = spyOn(console, "error").mockImplementation(() => {});
  try {
    const path = join(dir, workerFile);
    rmSync(path);
    mkdirSync(path);
    await assistant(host);
    expect(stderr).not.toHaveBeenCalled();
  } finally {
    stderr.mockRestore();
  }
});

test("tool and command errors reach the host without disabling the next invocation", async () => {
  const original = detectors.length;
  const toolError = new Error("Unknown revision"),
    commandError = new Error("Missing argument");
  detectors.push({
    id: "validation",
    roles: ["lead"],
    start(rt) {
      rt.host.registerTool({
        name: "revision",
        label: "Revision",
        description: "Check a revision",
        parameters: { type: "object", properties: {} },
        async execute(callId) {
          if (callId === "bad") throw toolError;
          return { content: [{ type: "text", text: "accepted" }] };
        },
      });
      rt.host.registerCommand("record", {
        async handler(text) {
          if (!text) throw commandError;
          rt.appendRun({ type: "decision", id: "record", source: "lead", text });
        },
      });
    },
  });
  try {
    const host = await start(),
      tool = host.tools.find((t) => t.name === "revision"),
      command = host.commands.get("record");
    assert(tool && command);
    const execute = (id: string) => tool.execute(id, {}, undefined, undefined, host.ctx);
    await assert.rejects(execute("bad"), (error) => error === toolError);
    expect((await execute("good")).content).toEqual([{ type: "text", text: "accepted" }]);
    await assert.rejects(command.handler("", host.ctx), (error) => error === commandError);
    await command.handler("accepted", host.ctx);
    expect(records("run.jsonl").at(-1)).toMatchObject({
      type: "decision",
      id: "record",
      text: "accepted",
    });
    expect(host.errors).toEqual([]);
  } finally {
    detectors.splice(original);
  }
});

for (const change of ["session_switch", "session_branch"])
  test(`${change} moves the complete role, including cached host registrations`, async () => {
    const original = detectors.length;
    detectors.push({
      id: "bindings",
      roles: ["lead"],
      start(rt) {
        rt.host.registerTool({
          name: "directory",
          description: "Report this session's directory",
          label: "Directory",
          parameters: { type: "object", properties: {} },
          async execute() {
            return { content: [{ type: "text", text: rt.ledgerDir }] };
          },
        });
        rt.host.registerCommand("mark", {
          async handler() {
            rt.appendRun({ type: "decision", id: "mark", source: "lead", text: rt.ledgerDir });
          },
        });
        rt.host.registerMessageRenderer("directory", () => rt.ledgerDir);
        return () =>
          rt.appendRun({ type: "decision", id: "stopped", source: "lead", text: rt.ledgerDir });
      },
    });
    try {
      const host = await start(),
        firstFile = host.sessionFile;
      const registered = host.tools.find((t) => t.name === "directory"),
        command = host.commands.get("mark"),
        render = host.renderers.get("directory");
      assert(firstFile && registered && command && render);
      const execute = () => registered.execute("id", {}, undefined, undefined, host.ctx);
      const displayed = () =>
        render(
          { role: "custom", customType: "directory", content: "", display: true, timestamp: 0 },
          { expanded: false },
          {} as Parameters<typeof render>[2],
        );
      expect((await execute()).content).toEqual([{ type: "text", text: dir }]);
      await assistant(host);
      const next = join(root, "next"),
        nextDir = join(next, "watchdog");
      host.artifactsDir = next;
      host.sessionFile = `${next}.jsonl`;
      host.parentSession = firstFile;
      await host.emit(change);
      expect(loadState(dir)?.agents.Main?.requests).toBe(1);
      expect(loadState(dir)?.decisions.stopped?.text).toBe(dir);
      const oldFiles = ["state.json", "run.jsonl", "agents/Main.jsonl"].map((f) => join(dir, f));
      const old = oldFiles.map((f) => readFileSync(f, "utf8"));
      // Tree navigation within this session must not start it again.
      await host.emit("session_tree");
      await host.emit("session_switch");
      await assistant(host);
      host.pi.events.emit("task:subagent:lifecycle", {
        id: "NewChild",
        agent: "task",
        index: 0,
        status: "started",
      });
      await command.handler("", host.ctx);
      expect(displayed()).toBe(nextDir);
      expect((await execute()).content).toEqual([{ type: "text", text: nextDir }]);
      await host.advance(15_000);
      const state = loadState(nextDir);
      expect(state?.run.origin).toMatchObject({
        sessionFile: host.sessionFile,
        forkedFrom: firstFile,
      });
      expect(state?.decisions.mark?.text).toBe(nextDir);
      expect(state?.agents.NewChild?.state).toBe("running");
      expect(readFrom(join(nextDir, "run.jsonl"), 0).records.map((r) => r.type)).toEqual([
        "origin",
        "lifecycle",
        "decision",
      ]);
      expect(readFrom(join(nextDir, "agents/Main.jsonl"), 0).records.map((r) => r.type)).toEqual([
        "session",
        "request",
      ]);
      expect(host.intervalsCreated).toBe(2);
      expect(host.timers.filter((t) => t.kind === "interval")).toHaveLength(1);
      expect(host.tools.filter((t) => t.name === "directory")).toHaveLength(1);
      expect(host.handlers.get("message_end")).toHaveLength(1);
      expect(oldFiles.map((f) => readFileSync(f, "utf8"))).toEqual(old);

      host.artifactsDir = null;
      host.sessionFile = undefined;
      await host.emit("session_switch");
      const log = join(nextDir, "agents/Main.jsonl");
      const before = readFileSync(log, "utf8");
      expect(host.timers).toHaveLength(0);
      expect((await execute()).isError).toBe(true);
      expect(displayed()).toBeUndefined();
      await command.handler("", host.ctx);
      await assistant(host);
      expect(loadState(nextDir)?.decisions.stopped?.text).toBe(nextDir);
      expect(readFileSync(log, "utf8")).toBe(before);
      expect(readFrom(join(nextDir, "run.jsonl"), 0).records.at(-1)).toMatchObject({
        type: "decision",
        id: "stopped",
      });
    } finally {
      detectors.splice(original);
    }
  });

test("worker state reuses an unchanged snapshot and invalidates on either size or mtime", async () => {
  const original = detectors.length;
  const sessions: Runtime[] = [];
  detectors.push({
    id: "snapshot-reader",
    roles: ["worker"],
    start(rt) {
      sessions.push(rt);
    },
  });
  try {
    await start({ agent: child });
    const [rt] = sessions;
    assert(rt);
    const onDisk = emptyState(),
      path = join(dir, "state.json");
    const saveAt = (seconds: number) => {
      saveState(dir, onDisk);
      utimesSync(path, seconds, seconds);
    };
    saveAt(10);
    const first = rt.state();
    expect(rt.state()).toBe(first);
    onDisk.policy.tickSeconds = 16;
    saveAt(11); // same size, newer mtime
    expect(rt.state().policy.tickSeconds).toBe(16);
    onDisk.policy.tickSeconds = 105;
    saveAt(11); // same mtime, different size
    expect(rt.state().policy.tickSeconds).toBe(105);
    rmSync(path);
    expect(rt.state().policy.tickSeconds).toBe(15);
  } finally {
    detectors.splice(original);
  }
});

test("a stale snapshot catches up to uninterrupted reduction without duplicate counts or episodes", async () => {
  const original = detectors.length;
  const sessions: Runtime[] = [];
  let recovered: LedgerState | undefined;
  detectors.push({
    id: "recovery",
    roles: ["lead"],
    start(rt) {
      sessions.push(rt);
      rt.onRecords((batch, state) => {
        if (
          sessions.length === 2 &&
          batch.some((r) => r.type === "event_state" && r.key === "signal:child")
        )
          recovered = state;
      });
    },
  });
  try {
    const host = await start(),
      worker = await start({ agent: child });
    const [rt] = sessions;
    assert(rt);
    await assistant(worker, "toolUse", [{ type: "toolCall" }]);
    const signal = { name: "signal", subject: "child", class: "note", payload: {} } as const;
    rt.raise(signal);
    await host.advance(15_000);
    const file = join(dir, "state.json"),
      saved = readFileSync(file, "utf8");
    await assistant(worker, "toolUse", [{ type: "toolCall" }, { type: "toolCall" }]);
    await worker.emit("agent_end");
    rt.clear("signal:child");
    rt.raise(signal);
    expect(rt.state().advisories["signal:child"]?.episode).toBe(2);
    expect(readFileSync(file, "utf8")).toBe(saved); // no synchronous snapshot per fact
    await close(host);
    const uninterrupted = loadState(dir);
    assert(uninterrupted);
    expect(uninterrupted.agents[child.id]).toMatchObject({
      requests: 2,
      toolCalls: 3,
      state: "settled",
    });
    // A process that died before its next tick would leave this earlier snapshot.
    writeFileSync(file, saved);
    const restarted = await start();
    await restarted.advance(15_000);
    expect(recovered).toEqual(uninterrupted);
    expect(loadState(dir)?.agents[child.id]).toEqual(uninterrupted.agents[child.id]);
    // The former lead noticed the stop while shutting down and could no longer
    // send it. Catch-up neither loses nor repeats an episode, and sends it once.
    const stop = `agent_stopped:${child.id}`;
    const after = loadState(dir)?.advisories;
    expect(uninterrupted.advisories[stop]).toMatchObject({ state: "raised", sends: 0 });
    expect(after?.[stop]).toMatchObject({ state: "sent", sends: 1, sentChannel: "wake" });
    expect(restarted.messages).toHaveLength(1);
    const episodes = (advisories: LedgerState["advisories"] = {}) =>
      Object.values(advisories).map(({ key, episode, seq }) => ({ key, episode, seq }));
    expect(episodes(after)).toEqual(episodes(uninterrupted.advisories));
    expect(after?.["signal:child"]).toEqual(uninterrupted.advisories["signal:child"]);
  } finally {
    detectors.splice(original);
  }
});
