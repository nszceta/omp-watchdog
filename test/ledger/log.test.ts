import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readFrom } from "../../src/ledger/log.ts";
import { emptyState, reduce } from "../../src/ledger/reducer.ts";
import { loadState, replay, saveState } from "../../src/ledger/state.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "watchdog-ledger-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const clock = () => 123;
const origin = { type: "origin", sessionId: "lead", sessionFile: "/run/lead.jsonl" } as const;
const checkpoint = { type: "checkpoint", summary: "prêt" } as const;

test("two writers have independent sequences and UTF-8 byte cursors", () => {
  const agent = join(dir, "agents", "Router%2F1.jsonl");
  const run = join(dir, "run.jsonl");
  openLog(agent, clock).append(checkpoint);
  openLog(run, clock).append(origin);
  const first = readFrom(agent, 0);
  expect(first.records).toEqual([{ ...checkpoint, v: 1, agent: "Router/1", ts: 123, seq: 1 }]);
  expect(first.nextOffset).toBe(statSync(agent).size);
  expect(readFrom(run, 0).records).toEqual([{ ...origin, v: 1, ts: 123, seq: 1 }]);
  openLog(agent, () => 456).append({ type: "checkpoint", summary: "next" });
  expect(readFrom(agent, first.nextOffset)).toEqual({
    records: [{ type: "checkpoint", summary: "next", agent: "Router/1", seq: 2, ts: 456, v: 1 }],
    nextOffset: statSync(agent).size,
  });
});

test("a partial last line is returned exactly once after completion", () => {
  const path = join(dir, "run.jsonl");
  openLog(path, clock).append(origin);
  const offset = statSync(path).size;
  const second = { ...origin, v: 1, seq: 2, ts: 124 } as const;
  appendFileSync(path, JSON.stringify(second));
  expect(readFrom(path, 0)).toEqual({
    records: [{ ...origin, v: 1, seq: 1, ts: clock() }],
    nextOffset: offset,
  });
  expect(readFrom(path, offset).records).toEqual([]);
  appendFileSync(path, "\n");
  const result = readFrom(path, offset);
  expect(result.records).toEqual([second]);
  expect(readFrom(path, result.nextOffset).records).toEqual([]);
});

test("writer restart discards only the torn tail and preserves a reader's cursor", () => {
  const path = join(dir, "run.jsonl");
  const first = openLog(path, clock).append(origin);
  appendFileSync(path, '{"v":');
  const { nextOffset } = readFrom(path, 0);
  const second = openLog(path, clock).append({
    type: "decision",
    id: "D1",
    text: "ready",
    source: "lead",
  });
  expect(second.seq).toBe(2);
  expect(readFrom(path, 0)).toEqual({ records: [first, second], nextOffset: statSync(path).size });
  expect(readFrom(path, nextOffset).records).toEqual([second]);
});

test("a first append interrupted before its newline is replaced at sequence one", () => {
  const path = join(dir, "run.jsonl");
  writeFileSync(path, '{"v":1');
  const first = openLog(path, clock).append(origin);
  expect(first.seq).toBe(1);
  expect(readFrom(path, 0)).toEqual({ records: [first], nextOffset: statSync(path).size });
});

test("writer restart leaves a malformed newline-terminated record untouched", () => {
  const path = join(dir, "run.jsonl");
  writeFileSync(path, "{bad json\n");
  expect(() => openLog(path, clock)).toThrow(SyntaxError);
  expect(readFileSync(path, "utf8")).toBe("{bad json\n");
});

test("a gap after a saved cursor reports the expected sequence and pins the offset", () => {
  const path = join(dir, "run.jsonl");
  openLog(path, clock).append(origin);
  const offset = statSync(path).size;
  appendFileSync(path, `${JSON.stringify({ ...origin, v: 1, seq: 3, ts: 124 })}\n`);
  expect(readFrom(path, 0).records).toHaveLength(1);
  const result = readFrom(path, offset);
  expect(result.records).toEqual([]);
  expect(result.nextOffset).toBe(offset);
  expect(result.torn).toMatchObject({ expected: 2, actual: 3 });
});

test("oversize agent records store content-addressed UTF-8 text under the root ledger", () => {
  const path = join(dir, "agents", "A.jsonl");
  const summary = "á".repeat(2100);
  openLog(path, clock).append({ ...checkpoint, summary });
  const line = readFileSync(path, "utf8");
  expect(Buffer.byteLength(line)).toBeLessThanOrEqual(4096);
  const hash = JSON.parse(line).summary.blob;
  expect(hash).toMatch(/^[a-f0-9]{64}$/);
  expect(readFileSync(join(dir, "blobs", `${hash}.txt`), "utf8")).toBe(summary);
  expect(readFrom(path, 0).records).toEqual([
    { ...checkpoint, summary, agent: "A", ts: 123, seq: 1, v: 1 },
  ]);
});

test("inline and externalized event data preserve literal text markers and map-named keys", () => {
  const agent = join(dir, "agents", "A.jsonl");
  openLog(agent, clock).append({ ...checkpoint, summary: "other record's secret".repeat(300) });
  const existing = JSON.parse(readFileSync(agent, "utf8")).summary;
  const missing = { blob: "0".repeat(64) };
  const path = join(dir, "run.jsonl"),
    writer = openLog(path, clock);
  const input = { type: "event", key: "sample:A", name: "sample", class: "ledger" } as const;
  const literal = { note: existing, textBlobs: [missing], jsonBlobs: { "a/b.c": existing } };
  const first = writer.append({ ...input, payload: { note: existing } });
  const second = writer.append({ ...input, payload: { note: missing } });
  const third = writer.append({
    ...input,
    payload: {
      ...literal,
      "a/b.c": [{ "x/~.y": "ñ".repeat(2500) }],
      a: { b: { c: missing } },
    },
  });
  expect(readFrom(path, 0)).toEqual({
    records: [first, second, third],
    nextOffset: statSync(path).size,
  });
});

test("legacy lines without a text map still resolve nested inline text references", () => {
  const agent = join(dir, "agents", "A.jsonl"),
    summary = "legacy text".repeat(500);
  openLog(agent, clock).append({ ...checkpoint, summary });
  const marker = JSON.parse(readFileSync(agent, "utf8")).summary;
  const path = join(dir, "run.jsonl");
  const legacy = {
    v: 1,
    ts: 3,
    seq: 1,
    type: "event",
    key: "sample:A",
    name: "sample",
    class: "ledger",
    payload: { note: marker },
  } as const;
  writeFileSync(path, `${JSON.stringify(legacy)}\n`);
  expect(readFrom(path, 0)).toEqual({
    records: [{ ...legacy, payload: { note: summary } }],
    nextOffset: statSync(path).size,
  });
});

test("packing both JSON and text accounts for map bytes and preserves the whole record", () => {
  const path = join(dir, "agents", "A.jsonl");
  const fact = openLog(path, clock).append({
    ...checkpoint,
    summary: "large text".repeat(600),
    claims: Array.from({ length: 150 }, (_, i) => ({ kind: "tested", subject: `item ${i}` })),
  });
  const wire = readFileSync(path);
  expect(wire.byteLength).toBeLessThanOrEqual(4096);
  const { textBlobs, jsonBlobs } = JSON.parse(wire.toString());
  expect(textBlobs).toEqual([["summary"]]);
  expect(jsonBlobs.claims).toMatch(/^[a-f0-9]{64}$/);
  expect(readFrom(path, 0)).toEqual({ records: [fact], nextOffset: wire.byteLength });
});

test("long escaped keys cannot make a text path map overflow a packed line", () => {
  const path = join(dir, "run.jsonl");
  const key = '"/é'.repeat(400);
  const row = openLog(path, clock).append({
    type: "event",
    key: "sample:A",
    name: "sample",
    class: "ledger",
    payload: { [key]: "x".repeat(3200), other: "y".repeat(1300) },
  });
  expect(statSync(path).size).toBeLessThanOrEqual(4096);
  expect(readFrom(path, 0).records).toEqual([row]);
});

test("oversize arrays round-trip without changing the input, and a damaged blob pins the cursor", () => {
  const path = join(dir, "agents", "A.jsonl");
  const writer = openLog(path, clock);
  writer.append(checkpoint);
  const offset = statSync(path).size;
  const paths = Array.from({ length: 1200 }, (_, index) => `p${index}`);
  const claims = [{ kind: "tested" as const, subject: "sources", paths }];
  const fact = { ...checkpoint, claims };
  const original = JSON.stringify(fact);
  writer.append(fact);
  expect(JSON.stringify(fact)).toBe(original);
  const size = statSync(path).size;
  expect(size - offset).toBeLessThanOrEqual(4096);
  const line = JSON.parse(readFileSync(path).subarray(offset).toString());
  const blob = join(dir, "blobs", `${line.jsonBlobs.claims}.json`);
  expect(JSON.parse(readFileSync(blob, "utf8"))).toEqual(claims);
  expect(readFrom(path, offset)).toEqual({
    records: [{ ...fact, v: 1, seq: 2, ts: 123, agent: "A" }],
    nextOffset: size,
  });
  for (const damage of ["corrupt", "missing"]) {
    if (damage === "corrupt") writeFileSync(blob, "[]");
    else rmSync(blob);
    expect(readFrom(path, offset)).toEqual({
      records: [],
      nextOffset: offset,
      torn: { expected: 2, message: "Invalid record" },
    });
  }
});

test("incremental processing across a snapshot matches replay of both files", () => {
  const agent = "agents/A.jsonl",
    run = "run.jsonl";
  openLog(join(dir, agent), () => 1).append(checkpoint);
  openLog(join(dir, run), () => 2).append({ type: "resume", agentId: "A", n: 1, mode: "sent" });
  const batch = readFrom(join(dir, agent), 0);
  const state = batch.records.reduce(reduce, emptyState());
  state.cursors[agent] = batch.nextOffset;
  saveState(dir, state);
  const saved = loadState(dir);
  if (!saved) throw new Error("missing snapshot");
  const next = readFrom(join(dir, run), 0);
  const final = next.records.reduce(reduce, saved);
  final.cursors[run] = next.nextOffset;
  expect(final.agents.A?.resumes).toBe(1);
  expect(replay(dir)).toEqual(final);
});

test("corrupt snapshot loads as null and replay restores the durable state", () => {
  expect(loadState(dir)).toBeNull();
  openLog(join(dir, "run.jsonl"), clock).append({
    type: "decision",
    id: "D1",
    text: "Ship",
    source: "lead",
  });
  writeFileSync(join(dir, "state.json"), "{broken");
  expect(loadState(dir)).toBeNull();
  const state = replay(dir);
  expect(state.decisions.D1?.text).toBe("Ship");
  expect(state.cursors["run.jsonl"]).toBe(statSync(join(dir, "run.jsonl")).size);
  saveState(dir, state);
  expect(loadState(dir)).toEqual(state);
});
