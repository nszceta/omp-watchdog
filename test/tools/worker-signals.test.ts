import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWatchdog } from "../../src/index.ts";
import { readFrom } from "../../src/ledger/log.ts";
import { createFakeHost } from "../fake-host.ts";

test("worker tools report progress and observed git facts without changing another tool's activation", async () => {
  const root = mkdtempSync(join(tmpdir(), "worker-signals-")),
    cwd = join(root, "repo");
  mkdirSync(cwd);
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.org",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd, encoding: "utf8" },
    ).trim();
  const worker = createFakeHost({ cwd, agent: { kind: "sub", id: "Child", depth: 1 } }),
    lead = createFakeHost({ cwd });
  const names = ["watchdog_checkpoint", "watchdog_handover", "watchdog_justify"];
  try {
    git("init", "-q", "-b", "topic");
    git("commit", "--allow-empty", "-qm", "one");
    const sha = git("rev-parse", "HEAD");
    git("commit", "--allow-empty", "-qm", "two");
    const tip = git("rev-parse", "HEAD");
    writeFileSync(join(cwd, "untracked"), "dirty");
    for (const host of [worker, lead]) {
      await host.pi.setActiveTools(host === lead ? ["read", ...names] : ["read"]);
      host.artifactsDir = root;
      await createWatchdog({
        settings: async () => ({}),
        budgets: () => ({ softRequestBudget: 20, agentSoftRequestBudget: {}, maxRuntimeMs: 10000 }),
        now: host.now,
      })(host.pi);
      await host.emit("session_start");
      expect(host.pi.getActiveTools().includes("read")).toBe(true);
      for (const name of names)
        expect(host.pi.getActiveTools().includes(name)).toBe(host === worker);
    }
    const call = (name: string, data: object) => {
      const tool = worker.tools.find((t) => t.name === name);
      assert(tool);
      return tool.execute("call", data, undefined, undefined, worker.ctx);
    };
    const file = join(root, "watchdog/agents/Child.jsonl"),
      run = join(root, "watchdog/run.jsonl");
    const claims = [{ kind: "measured", subject: "count", value: 3, unit: "items" }];
    await call("watchdog_checkpoint", { summary: "count: 3", claims });
    await lead.advance(15000);
    expect(readFrom(file, 0).records.at(-1)).toMatchObject({
      type: "checkpoint",
      summary: "count: 3",
      claims,
    });
    expect(readFrom(run, 0).records.filter((r) => r.type === "event")).toMatchObject([
      { name: "checkpoint", class: "ledger" },
    ]);
    expect(lead.messages).toEqual([]);
    const report = {
      status: "partial" as const,
      sha: "HEAD~1",
      summary: "count: 3",
      claims: Array.from({ length: 40 }, (_, i) => ({
        kind: "verified" as const,
        subject: `measurement ${i}`,
        value: i,
        unit: "items",
        paths: [`src/item-${i}.ts`],
        evidence: { path: "measurements.txt", line: i + 1, command: "bun test" },
      })),
      handoverFile: "report.txt",
    };
    const before = readFileSync(file);
    expect((await call("watchdog_handover", { ...report, sha: "unknown-sha" })).isError).toBe(true);
    expect(readFileSync(file)).toEqual(before);
    expect((await call("watchdog_handover", report)).content).toMatchObject([
      { text: expect.stringContaining("not the branch tip") },
    ]);
    await lead.advance(15000);
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    const payload = { ...report, sha, tip, branch: "topic", dirty: true };
    const fact = readFrom(file, 0).records.at(-1);
    expect(fact).toEqual({
      type: "handover",
      agent: "Child",
      seq: expect.any(Number),
      ts: expect.any(Number),
      v: 1,
      ...payload,
    });
    expect(
      readFrom(run, 0).records.filter((r) => r.type === "event" && r.name === "handover"),
    ).toEqual([
      {
        type: "event",
        key: "handover:Child",
        name: "handover",
        v: 1,
        ts: expect.any(Number),
        seq: expect.any(Number),
        class: "wake",
        payload: { ...payload, agentId: "Child", factSeq: fact?.seq },
      },
    ]);
    expect(lead.messages).toHaveLength(1);
    expect(lead.messages).toMatchObject([
      {
        options: { triggerTurn: true },
        message: {
          details: {
            events: [
              { key: "handover:Child", retraction: false, payload: { claims: report.claims } },
            ],
          },
        },
      },
    ]);
    await call("watchdog_checkpoint", { summary: "next task" });
    await worker.emit("agent_end");
    expect(readFrom(file, 0).records.slice(-2)).toMatchObject([
      { type: "checkpoint", summary: "next task" },
      { type: "settled" },
    ]);
    git("checkout", "--detach", "-q", "HEAD");
    await call("watchdog_handover", { ...report, sha: "HEAD" });
    const detached = readFrom(file, 0).records.at(-1);
    expect(detached).toMatchObject({ type: "handover", sha: tip, tip });
    expect(detached).not.toHaveProperty("branch");
    const reason = "Waiting for CI";
    const beforeJustifying = readFileSync(file);
    for (const data of [
      { reason: "too short", minutes: 10 },
      ...[0, 61, 1.5].map((minutes) => ({ reason, minutes })),
    ])
      expect((await call("watchdog_justify", data)).isError).toBe(true);
    expect(readFileSync(file)).toEqual(beforeJustifying);
    expect((await call("watchdog_justify", { reason, minutes: 10 })).content).toMatchObject([
      { text: expect.stringMatching(/^[^\n]+$/) },
    ]);
    expect(readFrom(file, 0).records.filter((r) => r.type === "justification")).toMatchObject([
      { reason, minutes: 10 },
    ]);
  } finally {
    for (const host of [lead, worker]) await host.emit("session_shutdown");
    rmSync(root, { recursive: true, force: true });
  }
  expect(worker.errors).toEqual([]);
  expect(lead.errors).toEqual([]);
});
