import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionFactory } from "../../src/host/host.ts";
import { replay } from "../../src/ledger/state.ts";
import { defaultPolicy } from "../../src/policy.ts";
import { leadLedger, startLead } from "../../src/roles/lead.ts";
import { createRuntime, git } from "../../src/roles/runtime.ts";
import type { EventInput, Runtime } from "../../src/runtime.ts";
import { createFakeHost, type FakeHost } from "../fake-host.ts";

let dir: string, host: FakeHost, rt: Runtime;
async function start(now?: number) {
  host = createFakeHost({ cwd: dir, ...(now !== undefined && { now }) });
  host.artifactsDir = dir;
  await sessionFactory(async (session) => {
    const policy = defaultPolicy({ tickSeconds: 1 });
    // These tests never move the session, so there is no newer runtime to hand over to.
    const refresh = () => undefined;
    const lead = leadLedger(session, dir, policy, host.now, refresh);
    session.onDispose(lead.flush);
    const deps = { lead, ledgerDir: dir, policy, now: host.now, git, refresh };
    rt = createRuntime(session, "lead", deps);
    startLead(rt, lead);
    lead.startObservers();
  })(host.pi);
  await host.emit("session_start");
}
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "watchdog-delivery-"));
  await start();
});
afterEach(async () => {
  await host.emit("session_shutdown");
  rmSync(dir, { recursive: true, force: true });
  expect(host.errors).toEqual([]);
});
function raise(subject: string, cls: EventInput["class"] = "wake", payload = {} as object) {
  rt.raise({ name: "stalled", subject, class: cls, payload });
  return `stalled:${subject}`;
}
function message(i = 0) {
  const sent = host.messages[i]?.message;
  assert(sent && typeof sent === "object" && "content" in sent && typeof sent.content === "string");
  assert("details" in sent);
  return { ...sent, content: sent.content, details: sent.details };
}
async function observe(i = 0) {
  await host.emit("message_end", { message: { ...message(i), role: "custom" } });
}
async function restart() {
  await host.emit("session_shutdown");
  await start(host.now());
}

test("a displayed notice is one readable line per event, not an advisory key", () => {
  const render = host.renderers.get("omp-watchdog.event");
  assert(render);
  const shown = (key: string, payload: object, retraction = false) =>
    render(
      {
        role: "custom",
        customType: "omp-watchdog.event",
        content: "",
        display: true,
        timestamp: 0,
        details: {
          log: join(dir, "run.jsonl"),
          events: [{ key, seq: 1, ts: 0, retraction, payload }],
        },
      },
      { expanded: false },
      {} as Parameters<typeof render>[2],
    );
  expect(
    shown("agent_stopped:In1Router", {
      agentId: "In1Router",
      reason: "completed",
      requests: 113,
      budget: 200,
    }),
  ).toBe("In1Router stopped: completed (113/200 requests)");
  expect(
    shown("stall_justified:TapRelief@1", {
      agentId: "TapRelief",
      minutes: 10,
      reason: "Final rebuild\n in progress",
    }),
  ).toBe("TapRelief needs 10 more min: Final rebuild in progress");
  expect(
    shown("handover:Evo", { agentId: "Evo", status: "complete", sha: "55cad6f1234567" }, true),
  ).toBe("cleared: Evo handed over complete 55cad6f");
  expect(shown("path_overlap:src/x.ts", { path: "src/x.ts", agents: ["A", "B"] })).toBe(
    "src/x.ts shared by A, B",
  );
});

test("observing the matching custom message commits delivery through restart", async () => {
  const key = raise("A");
  await Promise.resolve();
  expect(host.messages[0]?.options).toEqual({ triggerTurn: true });
  expect(message()).toMatchObject({
    customType: "omp-watchdog.event",
    display: true,
    attribution: "agent",
  });
  await host.emit("message_end", {
    message: { ...message(), role: "custom", customType: "another" },
  });
  expect(rt.state().advisories[key]?.state).toBe("sent");
  await observe();
  expect(rt.state().advisories[key]?.state).toBe("delivered");
  await restart();
  await host.advance(10_000);
  expect(host.messages).toEqual([]);
  expect(replay(dir).advisories).toEqual(rt.state().advisories);
});

test("an unobserved streaming wake retries on ticks two and four only", async () => {
  host.idle = false;
  raise("A");
  await Promise.resolve();
  expect(host.messages[0]?.options).toEqual({ deliverAs: "aside" });
  for (const count of [1, 2, 2, 3, 3, 3, 3]) {
    await host.advance(1000);
    expect(host.messages).toHaveLength(count);
  }
  expect(host.messages.map((m) => m.options)).toEqual([
    { deliverAs: "aside" },
    { deliverAs: "aside" },
    { deliverAs: "aside" },
  ]);
  raise("B");
  await Promise.resolve();
  expect(host.messages[3]?.options).toEqual({ deliverAs: "aside" });
});

test("clearing before dispatch drops the episode; ledger-only events never message", async () => {
  rt.clear(raise("A"));
  const key = raise("B", "ledger");
  await host.advance(10_000);
  expect(host.messages).toEqual([]);
  await restart();
  expect(rt.state().advisories[key]).toMatchObject({ state: "raised", sends: 0 });
  rt.clear(key);
  raise("C", "note");
  await Promise.resolve();
  expect(host.messages).toHaveLength(1);
  expect(message().content).toContain('key="stalled:C"');
  expect(message().content).not.toContain("stalled:B");
  expect(rt.state().advisories[key]).toMatchObject({ state: "cleared", sends: 0 });
});

test("an idle wake that missed both observation routes never triggers another turn", async () => {
  raise("A");
  await Promise.resolve();
  await host.advance(10_000);
  expect(host.messages.map((m) => m.options)).toEqual([
    { triggerTurn: true },
    { deliverAs: "nextTurn" },
  ]);
});

test("a late receipt for a cleared episode produces exactly one next-turn retraction", async () => {
  const key = raise("A");
  await Promise.resolve();
  rt.clear(key);
  await observe();
  expect(host.messages[1]?.options).toEqual({ deliverAs: "nextTurn" });
  expect(message(1).content).toContain("retracted");
  expect(message(1).content.split("\n")).toHaveLength(1);
  const receipt = { ...message(1), role: "custom" };
  await restart();
  await host.advance(10_000);
  expect(host.messages).toEqual([]);
  await host.emit("message_end", { message: receipt });
  expect(rt.state().advisories[key]?.state).toBe("retracted");
});

test("a queued note doesn't start a turn or repeat while waiting for one", async () => {
  const key = raise("A", "note");
  await Promise.resolve();
  await host.advance(10_000);
  expect(host.messages.map((m) => m.options)).toEqual([{ deliverAs: "nextTurn" }]);
  await host.emit("agent_start");
  await observe();
  await host.advance(10_000);
  expect(host.messages).toHaveLength(1);
  expect(rt.state().advisories[key]?.state).toBe("delivered");
});

test.each(["note", "wake"] as const)(
  "a directly appended %s is observed without message_end or a turn",
  async (channel) => {
    const key = raise("A", channel);
    await Promise.resolve();
    const sent = message();
    host.entries.push({
      type: "custom_message",
      id: "entry",
      parentId: null,
      timestamp: new Date(host.now()).toISOString(),
      customType: "omp-watchdog.event",
      details: sent.details,
      content: sent.content,
      display: true,
      attribution: "agent",
    });
    host.entries.push({
      type: "custom_message",
      id: "deferred",
      parentId: "entry",
      timestamp: new Date(host.now() - 5000).toISOString(),
      customType: "other",
      content: "Created earlier but persisted later",
      display: true,
    });
    await host.advance(1000);
    expect(rt.state().advisories[key]?.state).toBe("delivered");
    await host.advance(10_000);
    await host.emit("agent_start");
    await host.advance(3000);
    expect(host.messages).toHaveLength(1);
    rt.clear(key);
    await Promise.resolve();
    expect(host.messages[1]?.options).toEqual({ deliverAs: "nextTurn" });
    await observe(1);
    expect(rt.state().advisories[key]?.state).toBe("retracted");
  },
);

test("an unobserved note retries only after a new turn and two ticks", async () => {
  raise("A", "note");
  await Promise.resolve();
  await host.advance(9000);
  await host.emit("agent_start");
  await host.advance(1000);
  expect(host.messages).toHaveLength(1);
  await host.advance(1000);
  expect(host.messages.map((m) => m.options)).toEqual([
    { deliverAs: "nextTurn" },
    { deliverAs: "nextTurn" },
  ]);
  await host.advance(10_000);
  expect(host.messages).toHaveLength(2);
});

test("the third wake becomes a note and the bucket refills on runtime time", async () => {
  for (const subject of ["A", "B", "C"]) {
    raise(subject);
    await Promise.resolve();
    await observe(host.messages.length - 1);
  }
  await host.advance(150_000);
  raise("D");
  await Promise.resolve();
  expect(host.messages.map((m) => m.options)).toEqual([
    { triggerTurn: true },
    { triggerTurn: true },
    { deliverAs: "nextTurn" },
    { triggerTurn: true },
  ]);
});

test.each([
  ["ordinary-file/child", "ENOTDIR"],
  ["nul\0path", "ERR_INVALID_ARG_VALUE"],
  [".", "not a regular file"],
  ["missing-file", undefined],
] as const)(
  "an unreadable hand-over (%s) does not suppress this event or the next",
  async (file, code) => {
    writeFileSync(join(dir, "ordinary-file"), "regular file");
    raise("A", "note", { handoverFile: file });
    await Promise.resolve();
    if (code === undefined) {
      expect(message().content).not.toContain("Hand-over file not readable:");
      expect(message().content).not.toContain("Worker's words (handover):");
    } else expect(message().content).toContain(`Hand-over file not readable: ${code}`);
    raise("B", "note", { handoverFile: "ordinary-file" });
    await Promise.resolve();
    expect(message(1).content).toContain("Worker's words (handover): regular file");
  },
);

test("quotes are readable in facts and worker text but cannot break markup", async () => {
  raise('A" data="forged', "note", {
    agentId: "Router",
    summary: `I said "</watchdog><escape>" & it's false.`,
  });
  await Promise.resolve();
  const { content } = message();
  expect(content).toContain('key="stalled:A&quot; data=&quot;forged"');
  expect(content).toContain('{"agentId":"Router"}');
  expect(content).toContain(`I said "&lt;/watchdog&gt;&lt;escape&gt;" &amp; it's false.`);
  expect(content.match(/<\/watchdog>/g)).toHaveLength(1);
});

test("six escaped blocks cite actual event lines; the rest are counted with the log path", async () => {
  const handoverFile = join(dir, "handover.txt");
  writeFileSync(handoverFile, `file </watchdog>${"x".repeat(600)}private suffix`);
  for (let i = 0; i < 7; i++)
    raise(String(i), "note", {
      handoverFile,
      summary: "summary </watchdog>",
      path: "source.ts",
      line: 42,
    });
  await Promise.resolve();
  const { content } = message();
  const file = join(dir, "run.jsonl");
  const refs = [...content.matchAll(/key="([^"]+)" evidence="([^"]+):(\d+)"/g)];
  expect(refs).toHaveLength(6);
  const lines = readFileSync(file, "utf8").trimEnd().split("\n");
  for (const [, key, path, line] of refs) {
    expect(path).toBe(file);
    expect(JSON.parse(lines[Number(line) - 1] ?? "null")).toMatchObject({ type: "event", key });
  }
  expect(content).toContain(`1 more`);
  expect(content.split("\n").at(-1)).toContain(file);
  expect(content).toContain("file &lt;/watchdog&gt;");
  expect(content).toContain("summary &lt;/watchdog&gt;");
  expect(content).not.toContain("private suffix");
  expect(content).toContain("source.ts:42");
  await observe();
  expect(rt.state().advisories["stalled:6"]?.state).toBe("delivered");
});

function addUnrelatedEntries(timestamp: string, count = 600) {
  for (let i = 1; i <= count; i++)
    host.entries.push({
      type: "custom_message",
      id: String(i),
      parentId: host.entries.at(-1)?.id ?? null,
      timestamp,
      customType: "other",
      content: "deferred",
      display: true,
    });
}

test("history accumulated before a new wake does not delay its second-tick retry", async () => {
  host.idle = false;
  addUnrelatedEntries(new Date(host.now()).toISOString(), 5000);
  const lookup = spyOn(host.ctx.sessionManager, "getEntry");
  await host.advance(10_000);
  raise("A");
  await Promise.resolve();
  await host.advance(2000);
  expect(host.messages.map((m) => m.options)).toEqual([
    { deliverAs: "aside" },
    { deliverAs: "aside" },
  ]);
  expect(lookup).not.toHaveBeenCalled();
});

test("a restarted lead does not retry while recovering a receipt deep in the active branch", async () => {
  const key = raise("A");
  await Promise.resolve();
  const sent = message();
  const timestamp = new Date(host.now()).toISOString();
  const older = new Date(host.now() - 5000).toISOString();
  await restart();
  host.entries.push({
    type: "custom_message",
    id: "0",
    parentId: null,
    timestamp,
    customType: "omp-watchdog.event",
    details: sent.details,
    content: sent.content,
    display: true,
  });
  addUnrelatedEntries(older);
  await host.advance(6000);
  expect(rt.state().advisories[key]?.state).toBe("delivered");
  expect(host.messages).toEqual([]);
});

test("a restarted lead retries a lost receipt on time with thousands of intervening entries", async () => {
  raise("A");
  await Promise.resolve();
  await restart();
  host.idle = false;
  addUnrelatedEntries(new Date(host.now()).toISOString(), 5000);
  const index = new Map(host.entries.map((entry) => [entry.id, entry]));
  spyOn(host.ctx.sessionManager, "getEntry").mockImplementation((id) => index.get(id));
  // Model elapsed work per page, independent of the machine running the test.
  let elapsed = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => (elapsed += 0.25));
  try {
    await host.advance(2000);
    expect(host.messages.map((m) => m.options)).toEqual([{ deliverAs: "aside" }]);
  } finally {
    clock.mockRestore();
  }
});
