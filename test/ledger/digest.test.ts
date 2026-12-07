import { expect, test } from "bun:test";
import { renderDigest } from "../../src/ledger/digest.ts";
import { emptyState, reduce } from "../../src/ledger/reducer.ts";

const env = { v: 1, seq: 1, ts: 0 } as const;
test("large sections retain bounded examples with exact omitted counts", () => {
  let state = emptyState();
  for (let i = 1; i <= 40; i++)
    state = reduce(state, { ...env, type: "progress", agentId: `A${i}`, requests: i });
  for (let i = 1; i <= 30; i++)
    state = reduce(state, {
      ...env,
      type: "claim",
      id: `C${i}`,
      agent: "A",
      kind: "tested",
      subject: "board",
      source: { agent: "A", file: "test", line: i },
    });
  for (let i = 1; i <= 12; i++)
    state = reduce(state, {
      ...env,
      type: "service",
      name: `viewer${i}`,
      port: 8123,
      phase: "state",
      state: "ready",
    });
  const lines = renderDigest(state, 0);
  expect(lines[0]).toStartWith('<watchdog-digest at="00:00:00"');
  expect(lines.at(-1)).toBe("</watchdog-digest>");
  expect(lines.slice(1, -1)).toEqual([
    expect.stringMatching(/^agents: .*A1 running.*\+35 more/),
    expect.stringMatching(/^claims: .*C1 board.*\+25 more/),
    expect.stringMatching(/^services: .*viewer1 :8123 ready.*\+7 more/),
  ]);
});
test("empty state has no content", () => {
  expect(renderDigest(emptyState(), 0)).toEqual([]);
});
test("multiline notes stay on one line and resolved questions disappear", () => {
  let state = reduce(emptyState(), {
    ...env,
    type: "decision",
    id: "D1",
    source: "lead",
    text: "one\nline",
  });
  state = reduce(state, {
    ...env,
    type: "question",
    id: "Q1",
    text: "unknown?",
    state: "answered",
    answer: "no",
  });
  expect(renderDigest(state, 0).join("\n").split("\n").slice(1, -1)).toEqual([
    "decisions: D1 one line",
  ]);
});

test("all ten sections give the lead the open facts in digest order", () => {
  let state = reduce(emptyState(), {
    ...env,
    type: "handover",
    agent: "R",
    branch: "work",
    dirty: false,
    sha: "abcdef0",
    status: "partial",
    summary: "needs review",
    claims: [],
  });
  state = reduce(state, {
    ...env,
    type: "claim",
    id: "C1",
    agent: "R",
    kind: "tested",
    subject: "build",
    source: { agent: "R", file: "build", line: 2 },
  });
  state = reduce(state, { ...env, type: "decision", id: "D1", text: "use copper", source: "lead" });
  state = reduce(state, { ...env, type: "question", id: "Q1", text: "thickness?", state: "open" });
  state = reduce(state, {
    ...env,
    type: "service",
    name: "viewer",
    phase: "state",
    state: "ready",
    port: 8123,
  });
  state = reduce(state, { ...env, type: "invariant", name: "fan", op: "<=", value: 3, bind: [] });
  state = reduce(state, {
    ...env,
    type: "event",
    key: "invariant_violated:fan",
    name: "invariant_violated",
    class: "note",
    payload: { name: "fan", agentId: "R", observed: 4 },
  });
  state = reduce(state, {
    ...env,
    type: "event",
    key: "stale_artefact:old",
    name: "stale_artefact",
    class: "note",
    payload: { path: "old.png", cause: "superseded", newer: { path: "new.png" } },
  });
  state = reduce(state, {
    ...env,
    type: "event",
    key: "path_overlap:tmp",
    name: "path_overlap",
    class: "note",
    payload: { path: "tmp/", agents: ["R", "S"] },
  });
  expect(renderDigest(state, 0).slice(1, -1)).toEqual([
    expect.stringContaining("agents: R running"),
    "handover: R partial abcdef0",
    "claims: open C1 build",
    "decisions: D1 use copper",
    "questions: Q1 thickness?",
    "services: viewer :8123 ready",
    "invariants: fan <= 3 · fan violation (R, 4)",
    "stale: old.png superseded by new.png",
    "overlap: tmp/ shared by R, S",
    "advisories: 0 delivered · 3 pending",
  ]);
});
