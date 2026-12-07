import { expect, test } from "bun:test";
import { join } from "node:path";
import { openLog } from "../../src/ledger/log.ts";
import { registerLeadAction, registerStatusSection } from "../../src/tools/lead-tool.ts";
import { sessions } from "../lead-session.ts";

const start = sessions();

registerLeadAction(
  "test_read",
  {
    type: "object",
    properties: { mode: { enum: ["local", "global"] }, name: { type: "string" } },
    required: ["name"],
  },
  () => "old registration",
);
registerStatusSection("test_location", () => ["old section"]);

test("only the lead has an active watchdog tool", async () => {
  const lead = await start(),
    sub = await start({ agent: { kind: "sub", id: "Scout", depth: 1 } });
  expect(lead.host.pi.getActiveTools()).toContain("watchdog");
  expect(sub.host.pi.getActiveTools()).not.toContain("watchdog");
});

test("agent status includes the stop, requests, budget, branch and tip", async () => {
  const s = await start();
  const log = openLog(join(s.dir, "agents", "Scout.jsonl"), s.host.now);
  log.append({
    type: "session",
    kind: "sub",
    name: "Scout",
    agentDef: "scout",
    depth: 1,
    cwd: s.root,
    model: "model",
    sessionFile: "scout",
    budget: 12,
    branch: "topic",
    head: "abc123",
  });
  log.append({
    type: "settled",
    requests: 12,
    toolCalls: 1,
    stopReason: "stop",
    awaitingAsyncWork: false,
  });
  await s.host.advance(15_000);
  const text = await s.action("status", { section: "agents" });
  expect(text).toContain("Scout: settled (budget), requests 12/12, branch topic @ abc123");
});

test("agent status shows the latest checkpoint and hand-over, and whether the lead acknowledged it", async () => {
  const s = await start();
  const log = openLog(join(s.dir, "agents", "Scout.jsonl"), s.host.now);
  log.append({
    type: "session",
    kind: "sub",
    name: "Scout",
    agentDef: "scout",
    depth: 1,
    cwd: s.root,
    model: "model",
    sessionFile: "scout",
    branch: "topic",
    head: "abc123",
  });
  log.append({ type: "checkpoint", summary: "parser\n  done", sha: "c0ffee1" });
  await s.host.advance(15_000);
  const scout = async () =>
    (await s.action("status", { section: "agents" }))
      .split("\n")
      .find((l) => l.startsWith("Scout"));
  const line =
    "Scout: running, requests 0/?, branch topic @ abc123, checkpoint c0ffee1: parser done";
  expect(await scout()).toBe(line);
  log.append({
    type: "handover",
    status: "partial",
    sha: "deadbee",
    branch: "topic",
    dirty: false,
    summary: "x".repeat(200),
    handoverFile: "notes/handover.md",
    claims: [],
  });
  await s.host.advance(15_000);
  const handover = `hand-over partial deadbee: ${"x".repeat(119)}…, file notes/handover.md`;
  expect(await scout()).toBe(`${line}, ${handover}`);
  await s.action("ack", { key: "handover:Scout" });
  expect(await scout()).toBe(`${line}, ${handover.replace("deadbee", "deadbee acknowledged")}`);
});

test("actions and status sections replace by name and see the current session", async () => {
  const input = { name: "existing" };
  const s = await start();
  const description = s.host.tools.find((tool) => tool.name === "watchdog")?.description;
  expect(description?.split("\n")).toContain("test_read: name, mode? (local | global)");
  expect(description).toMatch(
    /^status: section\? \(agents \| decisions \| questions.* \| test_location.*\)$/m,
  );
  expect(await s.action("test_read", input)).toBe("old registration");
  expect(() => registerLeadAction("test_read", { type: "invalid" }, () => "bad")).toThrow(
    /test_read/,
  );
  expect(await s.action("test_read", input)).toBe("old registration");
  registerLeadAction("test_late", { type: "object" }, (_args, rt) => rt.agentId);
  expect(await s.action("test_late")).toBe("Main");
  registerLeadAction(
    "test_read",
    { type: "object", required: ["name"], properties: { name: { type: "string" } } },
    ({ name }, rt) => `${name} at ${rt.ledgerDir}`,
  );
  registerStatusSection("test_location", (_s, rt) => [rt.ledgerDir]);
  registerStatusSection("test_empty", () => []);
  const next = join(s.root, "next");
  s.host.artifactsDir = next;
  await s.host.emit("session_switch");
  expect(await s.action("test_read", { name: "run" })).toBe(`run at ${next}/watchdog`);
  await expect(s.action("test_read")).rejects.toThrow(/required property 'name'/);
  await expect(s.action("nonesuch")).rejects.toThrow(
    /Registered actions: .*status.*ack.*test_read/,
  );
  await expect(s.action("status", { section: "missing" })).rejects.toThrow(/agents.*test_location/);
  const section = `test_location:\n${next}/watchdog`;
  expect(await s.action("status", { section: "test_location" })).toBe(section);
  const all = await s.action("status");
  expect(all.indexOf("agents:")).toBeLessThan(all.indexOf(section));
  expect(all.match(/test_location:/g)).toHaveLength(1);
  expect(all).not.toContain("test_empty");
});

test("policy validates the whole update before appending", async () => {
  const s = await start();
  await s.action("policy", { budgetWarnFraction: 0.5, acceptanceCommands: ["bun test"] });
  expect(s.state().policy).toMatchObject({
    budgetWarnFraction: 0.5,
    acceptanceCommands: ["bun test"],
  });
  const before = s.records();
  for (const args of [
    { budgetWarnFraction: 0 },
    { maxAutoResumes: 1.5 },
    { acceptanceCommands: [1] },
    { onBudgetStop: "off" },
    { tickSeconds: 2, unknown: true },
    {},
  ])
    await expect(s.action("policy", args)).rejects.toThrow("Invalid policy");
  expect(s.records()).toEqual(before);
});

test("decisions, questions and answers have durable ids and preserve the question", async () => {
  const s = await start();
  expect(await s.action("decision", { text: "Ship it" })).toBe("D1");
  expect(await s.action("question", { text: "Which build?" })).toBe("Q1");
  await expect(s.action("answer", { id: "Q2", text: "none" })).rejects.toThrow("Unknown question");
  await s.action("answer", { id: "Q1", text: "nightly" });
  expect(s.records().filter((r) => r.type === "decision" || r.type === "question")).toMatchObject([
    { type: "decision", id: "D1", source: "lead", text: "Ship it" },
    { type: "question", id: "Q1", state: "open", text: "Which build?" },
    { type: "question", id: "Q1", state: "answered", text: "Which build?", answer: "nightly" },
  ]);
  await s.host.emit("session_shutdown");
  const resumed = await start();
  expect(await resumed.action("decision", { text: "next" })).toBe("D2");
});

test("one ask result records only the typed question and chosen answers", async () => {
  const s = await start();
  const result = {
    toolName: "ask",
    toolCallId: "ask-1",
    input: { html: "private" },
    content: [{ type: "text", text: "private" }],
    details: {
      answers: [
        { name: "target", question: "Where?", answer: "staging" },
        { name: "when", question: "When?", answer: "now" },
        { question: "Skipped?", answer: "" },
      ],
      notes: [{ text: "private" }],
    },
  };
  await s.host.emit("tool_result", { ...result, isError: true });
  await s.host.emit("tool_result", { ...result, isError: false, details: { answers: [] } });
  await s.host.emit("tool_result", {
    ...result,
    isError: false,
    details: { ...result.details, timedOut: true },
  });
  expect(s.records().filter((r) => r.type === "decision")).toEqual([]);
  await s.host.emit("tool_result", { ...result, isError: false });
  expect(s.records().filter((r) => r.type === "decision")).toMatchObject([
    { id: "D1", text: "Where?: staging\nWhen?: now", source: "ask" },
  ]);
});

test("ack before or after clear suppresses a pending retraction but an unacknowledged clear retracts once", async () => {
  const s = await start();
  await expect(s.action("ack", { key: "constructor" })).rejects.toThrow("Unknown advisory");
  for (const [i, id] of ["early", "late", "unacked"].entries()) {
    const key = `agent_stopped:${id}`;
    s.lifecycle(id, "failed");
    await Promise.resolve();
    await s.receipt(i);
    expect(s.state().advisories[key]?.state).toBe("delivered");
    if (id === "early") {
      await s.action("ack", { key });
      expect(s.state().advisories[key]).toMatchObject({ state: "acked", ackedAt: s.host.now() });
    }
    s.lifecycle(id, "started");
    if (id === "late") await s.action("ack", { key });
    await Promise.resolve();
    expect(s.state().advisories[key]?.state).toBe("cleared");
    if (id !== "unacked") {
      expect(s.records()).toContainEqual(
        expect.objectContaining({ type: "event_state", key, state: "acked" }),
      );
      expect(s.host.messages).toHaveLength(i + 1);
    }
  }
  expect(s.host.messages[3]?.message).toMatchObject({
    content: expect.stringContaining("retracted"),
  });
  await s.receipt(3);
  await s.host.advance(60_000);
  expect(s.host.messages).toHaveLength(4);
});
