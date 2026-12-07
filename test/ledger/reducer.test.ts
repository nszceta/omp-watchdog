import { expect, test } from "bun:test";
import { parseRecord } from "../../src/ledger/records.ts";
import { emptyState, reduce } from "../../src/ledger/reducer.ts";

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
const session = {
  ...env,
  type: "session",
  agent: "A",
  kind: "sub",
  name: "A",
  agentDef: "worker",
  depth: 1,
  cwd: "/repo",
  model: "test",
  sessionFile: "A.jsonl",
  branch: "topic",
} as const;

test("a newer justification replaces only that agent's cover", () => {
  const fact = {
    ...env,
    type: "justification",
    agent: "A",
    reason: "Waiting for CI",
    minutes: 10,
  } as const;
  const first = reduce(reduce(emptyState(), fact), { ...fact, agent: "B" });
  const next = reduce(first, {
    ...fact,
    seq: 2,
    ts: 200,
    reason: "Waiting for review",
    minutes: 20,
  });
  expect(next.agents.A?.justification).toEqual({
    at: 200,
    reason: "Waiting for review",
    minutes: 20,
  });
  expect(next.agents.B?.justification).toEqual({ at: 100, reason: "Waiting for CI", minutes: 10 });
});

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

test("a pending retraction survives replay without leaking send metadata to the next episode", () => {
  const sent = reduce(reduce(emptyState(), event), {
    ...eventState,
    state: "sent",
    channel: "wake",
  });
  const delivered = reduce(sent, { ...eventState, state: "delivered" });
  const cleared = reduce(delivered, { ...eventState, state: "cleared" });
  const pending = reduce(cleared, { ...eventState, state: "sent", ts: 120, channel: "note" });
  expect(pending.advisories[event.key]).toMatchObject({
    state: "cleared",
    retractionSentAt: 120,
    sends: 1,
    sentChannel: "wake",
  });
  const acked = reduce(pending, { ...eventState, state: "acked" });
  expect(reduce(acked, { ...event, seq: 7 }).advisories[event.key]).toEqual({
    ...event,
    seq: 7,
    episode: 2,
    state: "raised",
    sends: 0,
  });
  expect(
    parseRecord(JSON.stringify({ ...eventState, state: "sent", channel: "other" })),
  ).toBeNull();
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

test("acknowledgement does not reopen a cleared or retracted episode", () => {
  const sent = reduce(reduce(emptyState(), event), { ...eventState, state: "sent" });
  const delivered = reduce(sent, { ...eventState, state: "delivered" });
  const cleared = reduce(delivered, { ...eventState, state: "cleared" });
  for (const ended of [cleared, reduce(cleared, { ...eventState, state: "retracted" })]) {
    const acked = reduce(ended, { ...eventState, state: "acked", ts: 110 });
    expect(acked.advisories[event.key]).toMatchObject({
      state: ended.advisories[event.key]?.state,
      ackedAt: 110,
    });
    expect(reduce(acked, { ...event, ts: 111, seq: 6 }).advisories[event.key]).toMatchObject({
      state: "raised",
      episode: 2,
    });
  }
});

test("late delivery of a sent, cleared episode allows exactly one retraction", () => {
  const sent = reduce(reduce(emptyState(), event), { ...eventState, state: "sent", ts: 101 });
  const cleared = reduce(sent, { ...eventState, state: "cleared", ts: 102 });
  const late = reduce(cleared, { ...eventState, state: "delivered", ts: 103 });
  expect(late.advisories[event.key]).toMatchObject({ state: "cleared", deliveredAt: 103 });
  const retracted = reduce(late, { ...eventState, state: "retracted" });
  expect(
    reduce(retracted, { ...eventState, state: "delivered", ts: 104 }).advisories[event.key],
  ).toMatchObject({ state: "retracted", deliveredAt: 103 });
});

test("a hand-over preserves the observed branch tip separately from the submitted commit", () => {
  const fact = parseRecord(JSON.stringify({ ...handover, tip: "b" }));
  expect(parseRecord(JSON.stringify({ ...handover, tip: 42 }))).toBeNull();
  if (!fact) throw new Error("unreadable hand-over");
  expect(reduce(emptyState(), fact).agents.A?.attempt.handover).toMatchObject({
    sha: "a",
    tip: "b",
  });
});

test("only movement of the hand-over branch before acknowledgement makes it stale", () => {
  const base = reduce(reduce(emptyState(), { ...session, worktree: "/repo" }), {
    ...handover,
    claims: [],
  });
  const tip = {
    ...env,
    type: "tip",
    worktree: "/repo",
    ref: "refs/heads/topic",
    from: "a",
    to: "b",
  } as const;
  expect(reduce(base, { ...tip, ref: "refs/heads/other" }).agents.A?.handover?.stale).toBe(false);
  expect(reduce(base, { ...tip, from: "old", to: handover.sha }).agents.A?.handover?.stale).toBe(
    false,
  );
  expect(reduce(base, tip).agents.A?.handover?.stale).toBe(true);
  const acked = reduce(reduce(base, event), { ...eventState, state: "acked" });
  expect(reduce(acked, tip).agents.A?.handover?.stale).toBe(false);
  const { branch: _branch, ...detached } = handover;
  const offBranch = reduce(base, { ...detached, claims: [] });
  expect(offBranch.agents.A?.branch).toBeUndefined();
  expect(reduce(reduce(offBranch, session), tip).agents.A?.handover?.stale).toBe(false);
});

test("a tip updates only the same branch in its known worktree", () => {
  let state = emptyState();
  for (const record of [
    { ...session, agent: "A", worktree: "/one" },
    { ...session, agent: "B", worktree: "/two" },
    { ...session, agent: "C" },
  ]) {
    state = reduce(reduce(state, record), { ...handover, agent: record.agent, claims: [] });
  }
  state = reduce(state, {
    ...env,
    type: "tip",
    worktree: "/two",
    ref: "topic",
    from: "a",
    to: "b",
  });
  expect(state.agents.B?.tip).toBe("b");
  expect(state.agents.B?.handover?.stale).toBe(true);
  for (const id of ["A", "C"]) {
    expect(state.agents[id]?.tip).toBeUndefined();
    expect(state.agents[id]?.handover?.stale).toBe(false);
  }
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

test("a later boundary does not forget the digest on an older branch", () => {
  const first = { ...env, type: "digest", compactionId: "left", via: "start" } as const;
  const second = { ...first, compactionId: "right" };
  const left = reduce(emptyState(), first);
  expect(reduce(left, second).run).toMatchObject({
    digest: second,
    digestIds: { left: true, right: true },
  });
  expect(left.run.digestIds).toEqual({ left: true });
});

test("service replay keeps declaration, last probe and exit evidence until redeclaration", () => {
  const row = { ...env, type: "service", name: "viewer" } as const;
  const declared = reduce(emptyState(), {
    ...row,
    phase: "declared",
    port: 8080,
    host: "::1",
    cwd: "/repo",
  });
  const probed = reduce(declared, { ...row, phase: "probe", reachable: true });
  const exited = reduce(probed, { ...row, phase: "state", state: "failed", exitReason: "signal" });
  expect(exited.services.viewer).toMatchObject({
    port: 8080,
    host: "::1",
    cwd: "/repo",
    reachable: true,
    state: "failed",
    exitReason: "signal",
  });
  const replacement = { ...row, phase: "declared", cwd: "/new" } as const;
  expect(reduce(exited, replacement).services.viewer).toEqual(replacement);
});
