import { expect, test } from "bun:test";
import {
  type CapabilityName,
  probeCapabilities,
  probeUnsupportedHostAccess,
} from "../src/host/capabilities.ts";
import { createFakeHost, type FakeHost } from "./fake-host.ts";

const cases: [CapabilityName, (host: FakeHost) => void][] = [
  ["subagent_bus", ({ pi }) => Reflect.deleteProperty(pi, "events")],
  ["nested_bus", ({ pi }) => Reflect.deleteProperty(pi.events, "on")],
  ["self_steer", ({ pi }) => Reflect.deleteProperty(pi, "sendUserMessage")],
  ["stop_details", ({ pi }) => Reflect.deleteProperty(pi, "on")],
  ["host_budget_settings", ({ ctx }) => Reflect.deleteProperty(ctx, "cwd")],
  ["worker_timers", ({ ctx }) => Reflect.deleteProperty(ctx, "setInterval")],
  ["compaction_note", ({ pi }) => Reflect.deleteProperty(pi, "sendMessage")],
];
test.each(cases)("%s is missing with an explanation without its surface", (name, remove) => {
  const host = createFakeHost();
  remove(host);
  const status = probeCapabilities(host.pi, host.ctx)[name];
  expect(status.status).toBe("missing");
  expect(status.reason).toMatch(/\S/);
});

test("message_agent distinguishes disabled access from an opted-in host without the private bus", async () => {
  const { pi, ctx } = createFakeHost();
  expect(probeCapabilities(pi, ctx).message_agent).toEqual({
    status: "missing",
    reason: "unsupportedHostAccess is off",
  });
  const missingBus = () => Promise.reject(new Error("module not installed"));
  await probeUnsupportedHostAccess(pi, "on", missingBus);
  const unavailable = probeCapabilities(pi, ctx).message_agent;
  expect(unavailable.status).toBe("missing");
  expect(unavailable.reason).toContain("module not installed");
  await probeUnsupportedHostAccess(pi, "off");
  expect(probeCapabilities(pi, ctx).message_agent.reason).toMatch(/off/);
});

test("probing reports working surfaces without registering a timer, subscription or message", () => {
  const host = createFakeHost();
  const seen = probeCapabilities(host.pi, host.ctx);
  expect(seen.subagent_bus.status).toBe("available");
  expect(seen.self_steer.status).toBe("available");
  expect(seen.nested_bus.status).toBe("degraded");
  expect(host.intervalsCreated).toBe(0);
  expect(host.busListeners.size).toBe(0);
  expect(host.userMessages).toEqual([]);
});
