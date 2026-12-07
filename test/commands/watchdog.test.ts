import { expect, test } from "bun:test";
import { mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { registerDoctorCheck } from "../../src/commands/watchdog.ts";
import { probeCapabilities } from "../../src/host/capabilities.ts";
import { sessions } from "../lead-session.ts";

const start = sessions();

test("doctor prints each capability and its reason and only unhealthy detector checks", async () => {
  registerDoctorCheck("test_probe", () => ({ status: "missing", reason: "old" }));
  const s = await start();
  registerDoctorCheck("test_probe", (rt) => ({ status: "degraded", reason: rt.ledgerDir }));
  registerDoctorCheck("test_ok", () => ({ status: "available" }));
  s.host.artifactsDir = join(s.root, "new");
  await s.host.emit("session_switch");
  const lines = (await s.command("doctor")).split("\n");
  for (const [id, { status, reason }] of Object.entries(probeCapabilities(s.host.pi, s.host.ctx))) {
    expect(lines.filter((line) => line.startsWith(`${id}:`))).toEqual([
      `${id}: ${status}${reason ? ` — ${reason}` : ""}`,
    ]);
  }
  expect(lines.filter((line) => line.startsWith("test_probe:"))).toEqual([
    `test_probe: degraded — ${s.root}/new/watchdog`,
  ]);
  expect(lines.some((line) => line.startsWith("test_ok:"))).toBe(false);
});

test("status and policy use the same actions as the lead tool", async () => {
  const s = await start();
  expect(await s.command("")).toBe(await s.action("status"));
  await s.command("policy stallMinutes 5");
  await s.command('policy acceptanceCommands ["bun test", "git merge"]');
  await s.command("policy onBudgetStop resume");
  expect(s.state().policy).toMatchObject({
    stallMinutes: 5,
    acceptanceCommands: ["bun test", "git merge"],
    onBudgetStop: "resume",
  });
  const before = s.records();
  await expect(s.command("policy stallMinutes nope")).rejects.toThrow("Invalid policy");
  await expect(s.command("policy tickSeconds 5x")).rejects.toThrow("Usage: /watchdog");
  expect(s.records()).toEqual(before);
});

test("off pauses only the lead; on catches up without redelivering old episodes or duplicating observers", async () => {
  const s = await start();
  s.lifecycle("before", "failed");
  await Promise.resolve();
  await s.receipt(0);
  expect(await s.command("off")).toContain("off");
  const records = s.records();
  expect(s.host.pi.getActiveTools()).toContain("watchdog");
  const tool = s.host.tools.find((t) => t.name === "watchdog");
  const result = await tool?.execute(
    "paused",
    { action: "decision", args: { text: "ignored" } },
    undefined,
    undefined,
    s.host.ctx,
  );
  expect(result).toMatchObject({
    isError: true,
    content: [
      { type: "text", text: "Watchdog is off in this session. Use /watchdog on to enable it." },
    ],
  });
  expect(s.host.timers).toHaveLength(0);
  expect(await s.command("")).toContain("off");
  expect(await s.command("doctor")).toContain("notes: missing");
  s.lifecycle("absent", "failed");
  await s.host.emit("tool_result", {
    toolName: "ask",
    isError: false,
    details: { answers: [{ question: "Private?", answer: "yes" }] },
  });
  await s.host.advance(60_000);
  expect(s.records()).toEqual(records);
  expect(s.host.messages).toHaveLength(1);
  const worker = await start({ agent: { kind: "sub", id: "Nested", depth: 2 } });
  await worker.host.emit("agent_end", { willContinue: false });
  expect(await s.command("on")).toContain("on");
  await Promise.resolve();
  expect(s.host.messages).toHaveLength(2);
  expect(s.host.messages[1]?.message).toMatchObject({
    content: expect.stringContaining('key="agent_stopped:Nested"'),
  });
  await s.receipt(1);
  await s.host.advance(60_000);
  expect(s.host.messages).toHaveLength(2);
  expect(s.host.pi.getActiveTools()).toContain("watchdog");
  expect(s.host.timers).toHaveLength(1);
  for (const handlers of s.host.handlers.values()) expect(handlers).toHaveLength(1);
  for (const listeners of s.host.busListeners.values()) expect(listeners).toHaveLength(1);
});

test("resuming preserves the tool restrictions imposed by the host while paused", async () => {
  const s = await start();
  await s.command("off");
  await s.host.pi.setActiveTools(["read"]);
  await s.command("on");
  expect(s.host.pi.getActiveTools()).toEqual(["read"]);
  expect(await s.command("")).toContain("agents:");
});

test("hooks and bus frames arriving as a paused lead starts are delivered once", async () => {
  let block = false;
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const s = await start({}, async () => {
    if (block) {
      started.resolve();
      await release.promise;
    }
    return {};
  });
  await s.command("off");
  block = true;
  const on = s.command("on");
  await started.promise;
  const ask = s.host.emit("tool_result", {
    toolName: "ask",
    isError: false,
    details: { answers: [{ question: "Queued", answer: "yes" }] },
  });
  s.lifecycle("QueuedWorker", "started");
  release.resolve();
  await Promise.all([on, ask]);
  expect(
    s.records().filter((r) => r.type === "lifecycle" && r.agentId === "QueuedWorker"),
  ).toHaveLength(1);
  expect(s.records().filter((r) => r.type === "decision")).toMatchObject([
    { source: "ask", text: "Queued: yes" },
  ]);
});

test("the pause survives process restart and relocation, not a new session", async () => {
  const first = await start();
  await first.command("off");
  await first.host.emit("session_shutdown");
  const s = await start();
  expect(await s.command("")).toContain("off");
  expect(s.host.timers).toHaveLength(0);
  const moved = join(s.root, "moved");
  mkdirSync(moved);
  renameSync(s.dir, join(moved, "watchdog"));
  s.host.artifactsDir = moved;
  expect(await s.command("")).toContain("off");
  rmSync(join(moved, "watchdog", "off"));
  expect(await s.command("on")).toContain("on");
  expect(await s.command("")).toContain("agents:");
  await s.command("off");
  s.host.artifactsDir = join(s.root, "fresh");
  await s.host.emit("session_switch");
  expect(await s.command("")).toContain("agents:");
});
