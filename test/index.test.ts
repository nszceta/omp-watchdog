import { expect, test } from "bun:test";
import watchdog, { pickRole } from "../src/index.ts";
import { createFakeHost } from "./fake-host.ts";

test("the main session leads", () => {
  expect(pickRole({ kind: "main", id: "Main" })).toBe("lead");
});

test("a spawned session is a worker", () => {
  expect(pickRole({ kind: "sub", id: "0-Explore" })).toBe("worker");
});

test("the advisor gets no role", () => {
  expect(pickRole({ kind: "sub", id: "advisor" })).toBeNull();
});

test("the factory stays inert for sessions without an artefacts directory", async () => {
  const host = createFakeHost();
  await watchdog(host.pi);
  expect([...host.handlers.keys()]).toEqual(["session_start"]);

  for (const agent of [
    { kind: "main", id: "Main" },
    { kind: "sub", id: "0-Explore" },
    { kind: "sub", id: "advisor" },
  ] as const) {
    host.agent = { ...host.agent, ...agent };
    expect(await host.emit("session_start")).toEqual([undefined]);
  }
  expect(host.messages).toEqual([]);
  expect(host.userMessages).toEqual([]);
  expect(host.tools).toEqual([]);
  expect(host.commands.size).toBe(0);
  expect(host.activeTools).toEqual([]);
  expect(host.busListeners.size).toBe(0);
  expect(host.timers).toEqual([]);
});
