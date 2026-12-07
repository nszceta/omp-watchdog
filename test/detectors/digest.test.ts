import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectors } from "../../src/detectors/index.ts";
import { sessionFactory } from "../../src/host/host.ts";
import { readFrom } from "../../src/ledger/log.ts";
import { defaultPolicy } from "../../src/policy.ts";
import { leadLedger } from "../../src/roles/lead.ts";
import { createRuntime, git } from "../../src/roles/runtime.ts";
import type { Runtime } from "../../src/runtime.ts";
import { createFakeHost, type FakeHost } from "../fake-host.ts";

let dir: string, host: FakeHost, rt: Runtime;
async function start() {
  host = createFakeHost({ cwd: dir });
  host.artifactsDir = dir;
  await sessionFactory(async (session) => {
    const policy = defaultPolicy({ tickSeconds: 1 });
    const refresh = () => undefined;
    const lead = leadLedger(session, dir, policy, host.now, refresh);
    session.onDispose(lead.flush);
    rt = createRuntime(session, "lead", {
      lead,
      ledgerDir: dir,
      policy,
      now: host.now,
      git,
      refresh,
    });
    for (const detector of detectors) if (detector.id === "digest") detector.start(rt);
    lead.startObservers();
  })(host.pi);
  await host.emit("session_start");
}
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "watchdog-digest-"));
  await start();
});
afterEach(async () => {
  await host.emit("session_shutdown");
  rmSync(dir, { recursive: true, force: true });
  expect(host.errors).toEqual([]);
});
const seed = () => rt.appendRun({ type: "question", id: "Q1", text: "Ready?", state: "open" });
function compaction(id: string, parentId: string | null = null) {
  return {
    type: "compaction",
    id,
    parentId,
    timestamp: new Date(host.now()).toISOString(),
    summary: "Summary",
    firstKeptEntryId: "first",
    tokensBefore: 500,
  } as const;
}
const prepare = async () => (await host.emit("before_agent_start")).filter(Boolean);
async function publish(results: unknown[]) {
  for (const result of results) {
    if (result && typeof result === "object" && "message" in result)
      await host.emit("message_start", {
        message: { ...(result.message as object), role: "custom" },
      });
  }
}
async function turn() {
  const results = await prepare();
  await publish(results);
  return results;
}
const records = () =>
  readFrom(join(dir, "run.jsonl"), 0).records.filter((r) => r.type === "digest");
const hidden = {
  customType: "omp-watchdog.digest",
  display: false,
  content: expect.stringContaining("questions: Q1 Ready?"),
};

test("an empty ledger contributes no context, messages or injection records", async () => {
  const entry = compaction("empty");
  host.entries.push(entry);
  expect((await host.emit("session.compacting")).filter(Boolean)).toEqual([]);
  await host.emit("session_compact", { compactionEntry: entry });
  expect(await turn()).toEqual([]);
  expect(host.messages).toEqual([]);
  expect(records()).toEqual([]);
});
test("summary context and one hidden next-turn message cover a successful compaction", async () => {
  seed();
  const [result] = await host.emit("session.compacting");
  const file = readFileSync(join(dir, "digest.md"), "utf8").trimEnd();
  expect(file).toContain("questions: Q1 Ready?");
  expect(result).toEqual({ context: file.split("\n") });
  expect(records()).toEqual([]); // An aborted attempt has no boundary to record.
  const entry = compaction("summary");
  host.entries.push(entry);
  for (let i = 0; i < 2; i++) await host.emit("session_compact", { compactionEntry: entry });
  expect(host.messages).toMatchObject([
    { message: { ...hidden, content: file }, options: { deliverAs: "nextTurn" } },
  ]);
  expect(records()).toMatchObject([{ compactionId: "summary", via: "compact" }]);
  expect(await turn()).toEqual([]);
});
test("a retried preparation records only the digest the host publishes", async () => {
  seed();
  host.entries.push(compaction("retry"));
  expect(await prepare()).toMatchObject([{ message: hidden }]); // Discarded policy attempt.
  expect(records()).toEqual([]);
  const accepted = await prepare();
  expect(accepted).toMatchObject([{ message: hidden }]);
  expect(records()).toEqual([]);
  await publish(accepted);
  expect(records()).toMatchObject([{ compactionId: "retry", via: "start" }]);
  expect(await turn()).toEqual([]);
});
test("discarded context cannot commit on an unrelated turn or a different boundary", async () => {
  seed();
  const original = compaction("cancelled");
  host.entries.push(original);
  const discarded = await prepare();
  expect(discarded).toMatchObject([{ message: hidden }]);
  await host.emit("agent_start"); // An unrelated continuation, no accepted digest.
  expect(records()).toEqual([]);
  host.entries.push(compaction("other"));
  await publish(discarded);
  expect(records()).toEqual([]);
  host.entries.push(original);
  expect(await turn()).toMatchObject([{ message: hidden }]);
  expect(records()).toMatchObject([{ compactionId: "cancelled", via: "start" }]);
});
test("resume injects once on this branch, including reset, and remembers both across restart", async () => {
  seed();
  const a = compaction("older");
  // The current leaf is an ordinary entry; an unrelated branch's newer
  // boundary in the journal must not win over its parent chain.
  const leaf = {
    type: "custom",
    customType: "fixture",
    id: "leaf",
    parentId: a.id,
    timestamp: a.timestamp,
  } as const;
  host.entries.push(a, compaction("other"), leaf);
  expect(await turn()).toMatchObject([{ message: hidden }]);
  expect(await turn()).toEqual([]);
  const b = {
    type: "reset_boundary",
    id: "reset",
    parentId: null,
    timestamp: a.timestamp,
  } as const;
  host.entries.push(b);
  expect(await turn()).toMatchObject([{ message: hidden }]);
  expect(records()).toMatchObject([
    { compactionId: "older", via: "start" },
    { compactionId: "reset", via: "start" },
  ]);
  await host.emit("session_shutdown");
  expect(host.errors).toEqual([]);
  await start();
  host.entries.push(b, a);
  expect(await turn()).toEqual([]);
  await host.emit("session_compact", { compactionEntry: a });
  expect(host.messages).toEqual([]);
  expect(records()).toHaveLength(2);
});
test("digest.md changes only when the displayed facts change", async () => {
  seed();
  await host.advance(1000);
  const path = join(dir, "digest.md");
  const before = readFileSync(path, "utf8");
  expect(before).toContain("Q1 Ready?");
  utimesSync(path, 123, 123);
  seed(); // New record and wall clock, same displayed facts.
  await host.advance(5000);
  expect(statSync(path).mtimeMs).toBe(123000);
  rt.appendRun({ type: "question", id: "Q1", text: "Ready?", state: "answered", answer: "Yes" });
  await host.advance(1000);
  expect(readFileSync(path, "utf8")).not.toContain("Q1");
});
