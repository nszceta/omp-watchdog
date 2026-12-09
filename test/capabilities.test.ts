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

test("host_budget_settings requires a session cwd and a successful settings read", () => {
  const { pi, ctx } = createFakeHost();
  const readBudgets = () => ({
    softRequestBudget: 31,
    agentSoftRequestBudget: { scout: 17 },
    maxRuntimeMs: 135000,
  });
  expect(probeCapabilities(pi, ctx, readBudgets).host_budget_settings.status).toBe("available");
  const failed = probeCapabilities(pi, ctx, () => {
    throw new Error("budget settings unavailable");
  }).host_budget_settings;
  expect(failed.status).toBe("missing");
  expect(failed.reason).toContain("budget settings unavailable");
  Reflect.deleteProperty(ctx, "cwd");
  const noScope = probeCapabilities(pi, ctx, readBudgets).host_budget_settings;
  expect(noScope.status).toBe("missing");
  expect(noScope.reason).toContain("cwd");
});

test("message_agent explains how to probe a new session without assuming its policy", () => {
  const { pi, ctx } = createFakeHost();
  const unprobed = probeCapabilities(pi, ctx).message_agent;
  expect(unprobed.status).toBe("missing");
  expect(unprobed.reason).toContain("probeUnsupportedHostAccess");
});

test("message_agent distinguishes disabled, failed and resolved private bus access", async () => {
  const { pi, ctx } = createFakeHost();
  await probeUnsupportedHostAccess(pi, "off");
  expect(probeCapabilities(pi, ctx).message_agent).toEqual({
    status: "missing",
    reason: "unsupportedHostAccess is off",
  });
  const missingBus = () => Promise.reject(new Error("module not installed"));
  await probeUnsupportedHostAccess(pi, "on", missingBus);
  const unavailable = probeCapabilities(pi, ctx).message_agent;
  expect(unavailable.status).toBe("missing");
  expect(unavailable.reason).toContain("module not installed");
  await probeUnsupportedHostAccess(pi, "on");
  const loaded = probeCapabilities(pi, ctx).message_agent;
  expect(loaded.status).toBe("degraded");
  expect(loaded.reason).toContain("shared instance unverified");
  await probeUnsupportedHostAccess(pi, "off");
  expect(probeCapabilities(pi, ctx).message_agent.reason).toMatch(/off/);
});

test("probing reports working surfaces without registering a timer, subscription or message", () => {
  const host = createFakeHost();
  const seen = probeCapabilities(host.pi, host.ctx);
  expect(seen.subagent_bus.status).toBe("available");
  expect(seen.self_steer.status).toBe("available");
  expect(seen.nested_bus.status).toBe("missing");
  expect(seen.nested_bus.reason).toContain("docs/host-contract.md");
  expect(seen.nested_bus.reason).toContain("parent session only");
  expect(host.intervalsCreated).toBe(0);
  expect(host.busListeners.size).toBe(0);
  expect(host.userMessages).toEqual([]);
});
