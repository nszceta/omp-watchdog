import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readFrom } from "./log.ts";
import { emptyState, type LedgerState, reduce, STATE_VERSION } from "./reducer.ts";

export function saveState(dir: string, state: LedgerState): void {
  mkdirSync(dir, { recursive: true });
  // Only the lead writes state. A crash before rename leaves the previous
  // snapshot intact; the next save overwrites the abandoned temporary file.
  const temp = join(dir, "state.json.tmp");
  writeFileSync(temp, JSON.stringify(state));
  renameSync(temp, join(dir, "state.json"));
}
export function loadState(dir: string): LedgerState | null {
  let text: string;
  try {
    text = readFileSync(join(dir, "state.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const value = JSON.parse(text);
    if (value?.v !== STATE_VERSION) return null;
    for (const key of [
      "run",
      "agents",
      "services",
      "tips",
      "artefacts",
      "claims",
      "invariants",
      "decisions",
      "questions",
      "advisories",
      "policy",
      "cursors",
    ]) {
      if (!value[key] || typeof value[key] !== "object" || Array.isArray(value[key])) return null;
    }
    return value;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}
export function replay(dir: string): LedgerState {
  let state = emptyState();
  const files: string[] = [];
  try {
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      if (file.isFile() && file.name === "run.jsonl") files.push(file.name);
      if (file.isDirectory() && file.name === "agents") {
        for (const agent of readdirSync(join(dir, "agents"), { withFileTypes: true })) {
          if (agent.isFile() && agent.name.endsWith(".jsonl")) files.push(`agents/${agent.name}`);
        }
      }
    }
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === "ENOENT" &&
      (error as NodeJS.ErrnoException).path === dir
    )
      return state;
    throw error;
  }
  // Merge on timestamp without ever reordering the sequence within a log,
  // even if the wall clock stepped backwards. Ties use the sorted filename.
  const streams = files.sort().map((file) => {
    const { records, nextOffset, torn } = readFrom(join(dir, file), 0);
    state.cursors[file] = nextOffset;
    if (torn) {
      state.run.torn ??= {};
      state.run.torn[file] = torn;
    }
    return { records, i: 0 };
  });
  while (true) {
    let winner: (typeof streams)[number] | undefined,
      ts = Infinity;
    for (const stream of streams) {
      const head = stream.records[stream.i];
      if (head && head.ts < ts) {
        winner = stream;
        ts = head.ts;
      }
    }
    if (!winner) return state;
    const record = winner.records[winner.i++];
    if (record) state = reduce(state, record);
  }
}
