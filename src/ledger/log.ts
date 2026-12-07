import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  type AgentRecordInput,
  isAgentType,
  isLedgerRecord,
  type LedgerRecord,
  parseRecord,
  type RunRecordInput,
} from "./records.ts";

const MAX_LINE = 4096; // Including the newline; byte offsets are never JS string indices.
export interface Torn {
  expected: number;
  actual?: number;
  message: string;
}
interface Batch {
  records: LedgerRecord[];
  nextOffset: number;
  torn?: Torn;
}
function location(path: string) {
  const parent = dirname(path);
  const agent =
    basename(parent) === "agents" ? decodeURIComponent(basename(path, ".jsonl")) : undefined;
  return { agent, blobs: join(agent === undefined ? parent : dirname(parent), "blobs") };
}
function openReader(path: string, flags: "r" | "r+" = "r") {
  try {
    return openSync(path, flags);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

// At a saved byte cursor, inspect just the preceding (bounded) line, not the
// entire already-reduced prefix. Its seq is needed to detect a gap at the cursor.
function precedingSeq(fd: number, offset: number): number {
  if (offset === 0) return 0;
  const start = Math.max(0, offset - MAX_LINE - 1);
  const buf = Buffer.allocUnsafe(offset - start);
  const n = readSync(fd, buf, 0, buf.length, start);
  if (n !== buf.length || buf[n - 1] !== 10)
    throw new Error(`Not a complete line boundary: ${offset}`);
  const prev = n === 1 ? -1 : buf.lastIndexOf(10, n - 2);
  if (prev < 0 && start !== 0) throw new Error(`Oversize line before byte ${offset}`);
  const value: unknown = JSON.parse(buf.toString("utf8", prev + 1, n - 1));
  if (
    !value ||
    typeof value !== "object" ||
    !("seq" in value) ||
    typeof value.seq !== "number" ||
    !Number.isSafeInteger(value.seq) ||
    value.seq < 1
  )
    throw new Error(`Invalid sequence before byte ${offset}`);
  return value.seq;
}

function pack(record: LedgerRecord, blobs: string): string {
  let line = JSON.stringify(record);
  if (Buffer.byteLength(line) + 1 <= MAX_LINE) return `${line}\n`;
  // Work on a JSON copy only on the overflow path; never modify the caller's payload.
  const wire: Record<string, unknown> = JSON.parse(line);
  while (Buffer.byteLength(line) + 1 > MAX_LINE) {
    let longest = 0;
    let candidate: { parent: Record<string, unknown>; key: string; text: string } | undefined;
    function visit(parent: Record<string, unknown>) {
      for (const [key, value] of Object.entries(parent)) {
        if (typeof value === "string") {
          const size = Buffer.byteLength(JSON.stringify(value));
          if (size > longest) {
            longest = size;
            candidate = { parent, key, text: value };
          }
        } else if (
          value &&
          typeof value === "object" &&
          !("blob" in value && Object.keys(value).length === 1)
        )
          visit(value as Record<string, unknown>);
      }
    }
    visit(wire);
    if (!candidate || longest <= 75)
      throw new Error("Record cannot fit in 4 KiB by externalizing strings");
    const hash = createHash("sha256").update(candidate.text).digest("hex");
    mkdirSync(blobs, { recursive: true });
    const path = join(blobs, `${hash}.txt`);
    if (!existsSync(path)) {
      // Distinct writers may externalize the same text at the same time.
      const temp = join(blobs, `.${randomUUID()}.tmp`);
      writeFileSync(temp, candidate.text);
      renameSync(temp, path);
    }
    candidate.parent[candidate.key] = { blob: hash };
    line = JSON.stringify(wire);
  }
  return `${line}\n`;
}

// Only the writer repairs the log. Readers never consume bytes past the last newline.
function repairTail(fd: number): number {
  const size = fstatSync(fd).size;
  if (size === 0) return 0;
  const buf = Buffer.allocUnsafe(Math.min(MAX_LINE, size));
  let end = size;
  while (end > 0) {
    const count = Math.min(buf.length, end);
    const start = end - count;
    if (readSync(fd, buf, 0, count, start) !== count)
      throw new Error("Short read repairing log tail");
    const newline = buf.subarray(0, count).lastIndexOf(10);
    if (newline >= 0) {
      end = start + newline + 1;
      break;
    }
    end = start;
  }
  if (end !== size) ftruncateSync(fd, end);
  return end;
}

export function openLog(path: string, clock: () => number) {
  const { agent, blobs } = location(path);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openReader(path, "r+");
  let seq = 0;
  if (fd !== null) {
    try {
      seq = precedingSeq(fd, repairTail(fd));
    } finally {
      closeSync(fd);
    }
  }
  return {
    append(input: AgentRecordInput | RunRecordInput): LedgerRecord {
      if (isAgentType(input.type) !== (agent !== undefined))
        throw new Error(`Record ${input.type} belongs in a different log: ${path}`);
      const envelope = { v: 1 as const, seq: seq + 1, ts: clock() };
      const record =
        agent === undefined
          ? { ...(input as RunRecordInput), ...envelope }
          : { ...(input as AgentRecordInput), ...envelope, agent };
      if (!isLedgerRecord(record)) throw new Error(`Invalid ${input.type} record`);
      appendFileSync(path, pack(record, blobs));
      seq++;
      return record;
    },
  };
}

function unpack(line: string, blobs: string): LedgerRecord | null {
  if (!line.includes('"blob"')) return parseRecord(line);
  let value: unknown;
  try {
    value = JSON.parse(line, (_key, item: unknown) => {
      if (
        item &&
        typeof item === "object" &&
        "blob" in item &&
        typeof item.blob === "string" &&
        /^[0-9a-f]{64}$/.test(item.blob) &&
        Object.keys(item).length === 1
      )
        return readFileSync(join(blobs, `${item.blob}.txt`), "utf8");
      return item;
    });
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  return isLedgerRecord(value) ? value : null;
}

export function readFrom(path: string, byteOffset: number): Batch {
  if (!Number.isSafeInteger(byteOffset) || byteOffset < 0)
    throw new RangeError("Invalid byte offset");
  const batch: Batch = { records: [], nextOffset: byteOffset };
  const fd = openReader(path);
  if (fd === null) {
    if (byteOffset !== 0) throw new Error(`Missing log at byte ${byteOffset}: ${path}`);
    return batch;
  }
  try {
    const end = fstatSync(fd).size;
    if (byteOffset === end) return batch;
    let expected = precedingSeq(fd, byteOffset) + 1;
    const { blobs } = location(path);
    const buffer = Buffer.allocUnsafe(Math.min(end - byteOffset, 64 * 1024));
    let position = byteOffset,
      remaining = 0;
    while (position < end) {
      const n = readSync(
        fd,
        buffer,
        remaining,
        Math.min(buffer.length - remaining, end - position),
        position,
      );
      if (n === 0) break;
      position += n;
      const bytes = buffer.subarray(0, remaining + n);
      let start = 0;
      for (let nl = bytes.indexOf(10); nl >= 0; nl = bytes.indexOf(10, start)) {
        const record =
          nl - start + 1 <= MAX_LINE ? unpack(bytes.toString("utf8", start, nl), blobs) : null;
        if (!record || record.seq !== expected) {
          batch.torn = record
            ? { expected, actual: record.seq, message: "Sequence gap" }
            : { expected, message: "Invalid record" };
          return batch;
        }
        batch.records.push(record);
        batch.nextOffset += nl - start + 1;
        expected++;
        start = nl + 1;
      }
      remaining = bytes.length - start;
      if (remaining >= MAX_LINE) {
        batch.torn = { expected, message: "Oversize unterminated line" };
        break;
      }
      if (remaining && position < end) bytes.copy(buffer, 0, start);
    }
    return batch;
  } finally {
    closeSync(fd);
  }
}
