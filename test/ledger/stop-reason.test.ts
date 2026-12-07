import { expect, test } from "bun:test";
import { classifyStop, type StopFacts } from "../../src/ledger/stop-reason.ts";

const agent = { requests: 1, toolCalls: 1, budget: 10, maxRuntimeMs: 1000 };
const facts: StopFacts = { settled: true, handover: false, aborted: false, runtimeMs: 100 };
test("crashed", () =>
  expect(
    classifyStop(agent, { ...facts, settled: false, lifecycle: "failed", stopReason: "error" }),
  ).toEqual({ reason: "crashed", source: "typed" }));
test("refused", () =>
  expect(
    classifyStop(agent, { ...facts, stopReason: "error", stopDetailsType: "refusal" }),
  ).toEqual({ reason: "refused", source: "typed" }));
test("error", () =>
  expect(classifyStop(agent, { ...facts, stopReason: "error", aborted: true })).toEqual({
    reason: "error",
    source: "typed",
  }));
test("budget", () => {
  expect(classifyStop({ ...agent, requests: 10 }, facts)).toEqual({
    reason: "budget",
    source: "counts",
  });
  expect(
    classifyStop({ ...agent, requests: 15 }, { ...facts, aborted: true, runtimeMs: 1000 }),
  ).toEqual({ reason: "budget", source: "counts" });
  expect(classifyStop({ ...agent, requests: 14 }, { ...facts, aborted: true })).toEqual({
    reason: "aborted",
    source: "typed",
  });
});
test("runtime_limit", () =>
  expect(classifyStop(agent, { ...facts, aborted: true, runtimeMs: 1000 })).toEqual({
    reason: "runtime_limit",
    source: "counts",
  }));
test("aborted", () =>
  expect(classifyStop(agent, { ...facts, lifecycle: "aborted", handover: true })).toEqual({
    reason: "aborted",
    source: "typed",
  }));
test("handover", () =>
  expect(classifyStop(agent, { ...facts, handover: true })).toEqual({
    reason: "handover",
    source: "typed",
  }));
test("no_work", () =>
  expect(classifyStop({ ...agent, toolCalls: 0 }, facts)).toEqual({
    reason: "no_work",
    source: "counts",
  }));
test("completed", () =>
  expect(classifyStop(agent, facts)).toEqual({ reason: "completed", source: "typed" }));
test("hand-over after exceeding budget is handover", () =>
  expect(classifyStop({ ...agent, requests: 20 }, { ...facts, handover: true })?.reason).toBe(
    "handover",
  ));
test("abort without tool calls is aborted", () =>
  expect(classifyStop({ ...agent, toolCalls: 0 }, { ...facts, aborted: true })?.reason).toBe(
    "aborted",
  ));
test("failed frame with a settle since the last start is not crashed", () =>
  expect(classifyStop(agent, { ...facts, lifecycle: "failed" })?.reason).toBe("completed"));
test("budget zero disables the guard even at 500 requests", () =>
  expect(classifyStop({ ...agent, budget: 0, requests: 500 }, facts)?.reason).toBe("completed"));
test("runtime limit zero leaves an abort aborted", () =>
  expect(
    classifyStop({ ...agent, maxRuntimeMs: 0 }, { ...facts, aborted: true, runtimeMs: 1_000_000 })
      ?.reason,
  ).toBe("aborted"));
test("sensitive stop detail is refused", () =>
  expect(
    classifyStop(agent, { ...facts, stopReason: "error", stopDetailsType: "sensitive" })?.reason,
  ).toBe("refused"));
test("running agent has no classified stop", () =>
  expect(classifyStop(agent, { ...facts, settled: false, lifecycle: "started" })).toBeNull());
