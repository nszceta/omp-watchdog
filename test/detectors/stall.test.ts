import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWatchdog } from "../../src/index.ts";
import { openLog, readFrom } from "../../src/ledger/log.ts";
import { createFakeHost, type FakeHost } from "../fake-host.ts";

const minute = 60_000;
let root: string;
let host: FakeHost;
async function start(now?: number) {
  host = createFakeHost({ cwd: root, ...(now !== undefined && { now }) });
  host.artifactsDir = root;
  await createWatchdog({
    settings: async () => ({ stallMinutes: 2, tickSeconds: 60 }),
    now: host.now,
  })(host.pi);
  await host.emit("session_start");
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

test("long tools stall once, waiting agents do not, and progress resets the episode", async () => {
  progress("Builder", "bash");
  progress("Waiting", "wait");
  await host.advance(minute);
  expect(stalls()).toEqual([]);
  await host.advance(minute);
  expect(stalls()).toMatchObject([
    {
      key: "stalled:Builder",
      class: "wake",
      payload: { agentId: "Builder", minutes: 2, currentTool: "bash" },
    },
  ]);
  await host.advance(10 * minute);
  expect(stalls()).toHaveLength(1);
  progress("Builder", "eval");
  await host.advance(minute);
  expect(clears()).toHaveLength(1);
  await host.advance(minute);
  expect(stalls()).toMatchObject([
    { payload: { currentTool: "bash" } },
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
  await host.advance(minute);
  expect(stalls()).toEqual([]);
  await host.advance(minute);
  expect(stalls()).toMatchObject([{ key: "stalled:Builder", payload: { minutes: 2 } }]);
});

test("restart preserves an open stall and recognizes activity written while offline", async () => {
  progress("Builder", "bash");
  await host.advance(2 * minute);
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
  await start(at + 5 * minute);
  await host.advance(minute);
  expect(clears()).toHaveLength(1);
  expect(stalls()).toMatchObject([{ payload: { minutes: 2 } }, { payload: { minutes: 3 } }]);
});

test("the lead is not woken by its own long-running tool", async () => {
  await host.emit("agent_start");
  await host.emit("tool_call", {
    toolName: "bash",
    toolCallId: "build",
    input: { command: "build" },
  });
  await host.advance(3 * minute);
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
