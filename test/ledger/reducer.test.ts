import { expect, test } from "bun:test";
import { parseRecord } from "../../src/ledger/records";
import { emptyState, reduce } from "../../src/ledger/reducer";

const env = { v: 1, seq: 1, ts: 100 } as const;
const event = {
  ...env,
  type: "event",
  name: "handover",
  key: "handover:A",
  class: "wake",
  payload: { sha: "a" },
} as const;
const eventState = { ...env, type: "event_state", key: event.key } as const;
const handover = {
  ...env,
  type: "handover",
  agent: "A",
  branch: "topic",
  sha: "a",
  dirty: false,
  status: "complete",
  summary: "ready",
  claims: [],
} as const;

test("a raised episode keeps its original evidence while open and reopens after clear", () => {
  const raised = reduce(emptyState(), event);
  const sent = reduce(raised, { ...eventState, state: "sent", ts: 101 });
  const delivered = reduce(sent, { ...eventState, state: "delivered", ts: 102 });
  expect(reduce(delivered, { ...event, seq: 4, ts: 103 })).toEqual(delivered);
  const cleared = reduce(delivered, { ...eventState, state: "cleared", ts: 104 });
  expect(cleared.advisories[event.key]).toMatchObject({
    state: "cleared",
    deliveredAt: 102,
    sends: 1,
    episode: 1,
  });
  const reopened = reduce(cleared, { ...event, seq: 6, ts: 105, payload: { sha: "b" } });
  expect(reopened.advisories[event.key]).toMatchObject({
    state: "raised",
    sends: 0,
    episode: 2,
    seq: 6,
    payload: { sha: "b" },
  });
  expect(reopened.advisories[event.key]?.deliveredAt).toBeUndefined();
  expect(delivered.advisories[event.key]?.state).toBe("delivered");
});

test("only a delivered, cleared episode can be retracted", () => {
  const raised = reduce(emptyState(), event);
  const cleared = reduce(raised, { ...eventState, state: "cleared" });
  expect(reduce(cleared, { ...eventState, state: "retracted" }).advisories[event.key]?.state).toBe(
    "cleared",
  );
  const delivered = reduce(raised, { ...eventState, state: "delivered" });
  expect(
    reduce(reduce(delivered, { ...eventState, state: "cleared" }), {
      ...eventState,
      state: "retracted",
    }).advisories[event.key]?.state,
  ).toBe("retracted");
});

test("only movement of the hand-over branch before acknowledgement makes it stale", () => {
  const base = reduce(emptyState(), { ...handover, claims: [] });
  const tip = {
    ...env,
    type: "tip",
    worktree: "/repo",
    ref: "refs/heads/topic",
    from: "a",
    to: "b",
  } as const;
  expect(reduce(base, { ...tip, ref: "refs/heads/other" }).agents.A?.handover?.stale).toBe(false);
  expect(reduce(base, tip).agents.A?.handover?.stale).toBe(true);
  const acked = reduce(reduce(base, event), { ...eventState, state: "acked" });
  expect(reduce(acked, tip).agents.A?.handover?.stale).toBe(false);
});

test("lifecycle start resets typed stop evidence; a late settle refines a terminal frame", () => {
  const started = {
    ...env,
    type: "lifecycle",
    agentId: "A",
    agent: "worker",
    status: "started",
    index: 0,
  } as const;
  let state = reduce(emptyState(), started);
  state = reduce(state, {
    ...env,
    type: "progress",
    requests: 2,
    agentId: "A",
    currentTool: "wait",
  });
  expect(state.agents.A?.state).toBe("waiting");
  state = reduce(state, { ...handover, claims: [] });
  const settled = {
    ...env,
    type: "settled",
    agent: "A",
    requests: 2,
    toolCalls: 1,
    stopReason: "stop",
    awaitingAsyncWork: false,
  } as const;
  state = reduce(reduce(state, settled), { ...started, status: "failed" });
  expect(state.agents.A).toMatchObject({ state: "stopped", stop: { reason: "handover" } });
  state = reduce(reduce(state, { ...started, ts: 200 }), { ...started, status: "failed", ts: 201 });
  expect(state.agents.A?.stop?.reason).toBe("crashed");
  state = reduce(state, { ...settled, ts: 201 });
  expect(state.agents.A).toMatchObject({ state: "stopped", stop: { reason: "completed" } });
});

test("parsing distinguishes the agent envelope from the lifecycle payload", () => {
  const checkpoint = { ...env, type: "checkpoint", summary: "ready" } as const;
  expect(parseRecord(JSON.stringify(checkpoint))).toBeNull();
  expect(parseRecord(JSON.stringify({ ...checkpoint, agent: "A" }))).toEqual({
    ...checkpoint,
    agent: "A",
  });
  const lifecycle = {
    ...env,
    type: "lifecycle",
    agentId: "A",
    agent: "worker",
    status: "started",
    index: 0,
  } as const;
  expect(parseRecord(JSON.stringify(lifecycle))).toEqual(lifecycle);
  expect(parseRecord(JSON.stringify({ ...lifecycle, status: "typo" }))).toBeNull();
  expect(parseRecord(JSON.stringify({ ...env, type: "request", agent: "A" }))).toBeNull();
  expect(parseRecord("null")).toBeNull();
});

test("a start frame arriving after its reporter's settle does not erase that settle", () => {
  const settled = reduce(emptyState(), {
    ...env,
    type: "settled",
    agent: "A",
    stopReason: "stop",
    requests: 2,
    toolCalls: 1,
    awaitingAsyncWork: false,
  });
  const frame = { ...env, type: "lifecycle", agentId: "A", agent: "worker", index: 0 } as const;
  const stopped = reduce(reduce(settled, { ...frame, status: "started", ts: 99 }), {
    ...frame,
    status: "failed",
  });
  expect(stopped.agents.A?.stop?.reason).toBe("completed");
});
