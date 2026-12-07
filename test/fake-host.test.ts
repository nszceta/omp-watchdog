import { expect, test } from "bun:test";
import { createFakeHost } from "./fake-host.ts";

test("emit passes the typed event and the context, and returns each handler's result", async () => {
  const host = createFakeHost({ agent: { kind: "sub", id: "0-Explore" } });
  const seen: unknown[] = [];
  host.pi.on("tool_call", (event, ctx) => {
    seen.push([event.type, event.toolName, ctx.agent.id]);
    return undefined;
  });
  host.pi.on("tool_call", async () => ({ additionalContext: "note" }));

  const results = await host.emit("tool_call", { toolName: "bash" });

  expect(seen).toEqual([["tool_call", "bash", "0-Explore"]]);
  expect(results).toEqual([undefined, { additionalContext: "note" }]);
  expect(await host.emit("session_stop")).toEqual([]);
});

test("the settable session values are what the context reports", () => {
  const host = createFakeHost();
  expect(host.ctx.isIdle()).toBe(true);
  expect(host.ctx.sessionManager.getSessionFile()).toBeUndefined();
  expect(host.ctx.sessionManager.getArtifactsDir()).toBeNull();

  host.idle = false;
  host.sessionFile = "/sessions/a.jsonl";
  host.artifactsDir = "/sessions/a";
  host.agent = { kind: "sub", id: "Router", name: "task", depth: 1, parentId: "Main" };

  expect(host.ctx.isIdle()).toBe(false);
  expect(host.ctx.sessionManager.getSessionFile()).toBe("/sessions/a.jsonl");
  expect(host.ctx.sessionManager.getArtifactsDir()).toBe("/sessions/a");
  expect(host.ctx.agent.parentId).toBe("Main");
});

test("the bus delivers to its listeners until they unsubscribe", () => {
  const host = createFakeHost();
  const frames: unknown[] = [];
  const off = host.pi.events.on("task:subagent:lifecycle", (frame) => frames.push(frame));

  host.pi.events.emit("task:subagent:lifecycle", { id: "Router" });
  off();
  host.pi.events.emit("task:subagent:lifecycle", { id: "Viz" });

  expect(frames).toEqual([{ id: "Router" }]);
});

test("advance runs due timers in time order on the fake clock", async () => {
  const host = createFakeHost({ now: 1_000 });
  const fired: string[] = [];
  host.ctx.setInterval(() => fired.push(`tick@${host.now()}`), 15_000);
  host.ctx.setTimeout(() => fired.push(`once@${host.now()}`), 20_000);

  await host.advance(14_999);
  expect(fired).toEqual([]);

  await host.advance(30_001);
  expect(fired).toEqual(["tick@16000", "once@21000", "tick@31000", "tick@46000"]);
  expect(host.now()).toBe(46_000);
  expect(host.intervalsCreated).toBe(1);
  expect(host.timers.map((timer) => timer.kind)).toEqual(["interval"]);
});

test("advance waits for an asynchronous timer, and a cleared timer never runs", async () => {
  const host = createFakeHost();
  const fired: string[] = [];
  host.ctx.setInterval(async () => {
    await Promise.resolve();
    fired.push("slow");
  }, 10);
  const cleared = host.ctx.setInterval(() => fired.push("cleared"), 10);
  host.ctx.clearTimer(cleared);

  await host.advance(10);

  expect(fired).toEqual(["slow"]);
  expect(host.intervalsCreated).toBe(2);
});

test("calls to the recorded host surfaces are kept in order", async () => {
  const host = createFakeHost();
  host.pi.sendMessage({ customType: "x", content: "a", display: true }, { deliverAs: "nextTurn" });
  await host.pi.sendUserMessage("b", { deliverAs: "steer" });
  await host.pi.setActiveTools(["read"]);
  const commandCalls: string[] = [];
  host.pi.registerCommand("watchdog", {
    handler: async (args, ctx) => {
      commandCalls.push(`${args} from ${ctx.agent.id}`);
    },
  });
  await host.commands.get("watchdog")?.handler("doctor", host.ctx);

  expect(host.messages).toEqual([
    {
      message: { customType: "x", content: "a", display: true },
      options: { deliverAs: "nextTurn" },
    },
  ]);
  expect(host.userMessages).toEqual([{ content: "b", options: { deliverAs: "steer" } }]);
  expect(host.activeTools).toEqual([["read"]]);
  expect(commandCalls).toEqual(["doctor from Main"]);
});
