import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectors } from "../../src/detectors/index.ts";
import { createWatchdog } from "../../src/index.ts";
import { openLog, readFrom } from "../../src/ledger/log.ts";
import { createFakeHost } from "../fake-host.ts";

test("each signal has its own episode; acknowledgement and renewed activity clear hand-overs", async () => {
  const root = mkdtempSync(join(tmpdir(), "handover-"));
  const dir = join(root, "watchdog"),
    run = join(dir, "run.jsonl");
  const host = createFakeHost({ cwd: root });
  host.artifactsDir = root;
  let acknowledge!: () => void;
  const start = async () => {
    await createWatchdog({ settings: async () => ({}), now: host.now })(host.pi);
    detectors.push({
      id: "acknowledge",
      roles: ["lead"],
      start(rt) {
        acknowledge = () =>
          rt.appendRun({ type: "event_state", key: "handover:Worker", state: "acked" });
      },
    });
    try {
      await host.emit("session_start");
    } finally {
      detectors.pop();
    }
  };
  const log = openLog(join(dir, "agents/Worker.jsonl"), host.now);
  const settled = {
    type: "settled",
    requests: 1,
    toolCalls: 1,
    stopReason: "stop",
    awaitingAsyncWork: false,
  } as const;
  const handover = {
    type: "handover",
    status: "complete",
    sha: "abc",
    branch: "topic",
    dirty: false,
    summary: "done",
    claims: [],
  } as const;
  const events = () => readFrom(run, 0).records.filter((r) => r.type === "event");
  const clears = () =>
    readFrom(run, 0).records.filter(
      (r) => r.type === "event_state" && r.key === "handover:Worker" && r.state === "cleared",
    );
  try {
    await start();
    for (let i = 0; i < 2; i++) {
      log.append({ type: "checkpoint", summary: "progress" });
      log.append({ ...handover, sha: `revision-${i}`, summary: `summary ${i}`, claims: [] });
    }
    await host.advance(15000);
    expect(events().map((r) => [r.name, r.class])).toEqual([
      ["checkpoint", "ledger"],
      ["handover", "wake"],
      ["checkpoint", "ledger"],
      ["handover", "wake"],
    ]);
    expect(clears()).toHaveLength(1);
    const wake = (sha: string, summary: string) => ({
      options: { triggerTurn: true },
      message: {
        details: {
          events: [{ key: "handover:Worker", retraction: false, payload: { sha, summary } }],
        },
      },
    });
    expect(host.messages).toMatchObject([wake("revision-1", "summary 1")]);
    await host.emit("message_end", {
      message: { ...(host.messages[0]?.message as object), role: "custom" },
    });
    log.append({ ...handover, claims: [] });
    await host.advance(15000);
    expect(host.messages).toMatchObject([wake("revision-1", "summary 1"), wake("abc", "done")]);
    await host.emit("message_end", {
      message: { ...(host.messages[1]?.message as object), role: "custom" },
    });
    acknowledge();
    await host.advance(15000);
    expect(clears()).toHaveLength(3);
    log.append({ ...handover, claims: [] });
    log.append(settled);
    await host.advance(1);
    log.append({ type: "request", n: 2, toolCalls: 1, stopReason: "toolUse" });
    openLog(join(dir, "agents/NoSignal.jsonl"), host.now).append(settled);
    await host.advance(15000);
    expect(clears()).toHaveLength(4);
    expect(events().find((r) => r.key === "agent_stopped:NoSignal")).toMatchObject({
      payload: { reason: "completed" },
    });
    await host.emit("session_shutdown");
    rmSync(join(dir, "state.json"));
    const before = events();
    const restarted = createFakeHost({ cwd: root, now: host.now() });
    restarted.artifactsDir = root;
    await createWatchdog({ settings: async () => ({}), now: restarted.now })(restarted.pi);
    await restarted.emit("session_start");
    expect(events().filter((r) => r.name === "checkpoint" || r.name === "handover")).toEqual(
      before.filter((r) => r.name === "checkpoint" || r.name === "handover"),
    );
    await restarted.emit("session_shutdown");
    expect(restarted.errors).toEqual([]);
  } finally {
    await host.emit("session_shutdown");
    rmSync(root, { recursive: true, force: true });
  }
  expect(host.errors).toEqual([]);
});
