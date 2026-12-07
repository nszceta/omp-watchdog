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

function storeBlob(blobs: string, content: string, extension: "txt" | "json") {
  const hash = createHash("sha256").update(content).digest("hex");
  const path = join(blobs, `${hash}.${extension}`);
  if (!existsSync(path)) {
    mkdirSync(blobs, { recursive: true });
    const temp = join(blobs, `.${randomUUID()}.tmp`);
    writeFileSync(temp, content);
    renameSync(temp, path);
  }
  return hash;
}

function pack(record: LedgerRecord, blobs: string): string {
  const line = JSON.stringify(record);
  let bytes = Buffer.byteLength(line) + 1;
  // Ordinary inline records have no blob markers and need no wire metadata.
  // An explicit empty map distinguishes literal markers from legacy text refs.
  if (bytes <= MAX_LINE && !line.includes('"blob"')) return `${line}\n`;
  const textHeader = ',"textBlobs":[]}';
  bytes += textHeader.length - 1;
  if (bytes <= MAX_LINE) return `${line.slice(0, -1)}${textHeader}\n`;
  const wire: Record<string, unknown> = JSON.parse(line);
  type Candidate = {
    parent: Record<string, unknown>;
    path: string[];
    content: string;
    saved: number;
  };
  const textBlobs: string[][] = [];
  const strings: Candidate[] = [];
  let textSavings = 0;
  const path: string[] = [];
  function visit(parent: Record<string, unknown>) {
    for (const [key, value] of Object.entries(parent)) {
      if (parent === wire && (key === "type" || (key === "agent" && isAgentType(record.type))))
        continue;
      if (typeof value === "string") {
        const shrink = Buffer.byteLength(JSON.stringify(value)) - 75; // {"blob":"<64 hex>"}
        if (shrink <= 0) continue;
        const parts = [...path, key];
        // Budget the path itself (including JSON escaping), plus its comma.
        const saved = shrink - Buffer.byteLength(JSON.stringify(parts)) - 1;
        if (saved > 0) {
          strings.push({ parent, path: parts, content: value, saved });
          textSavings += saved;
        }
      } else if (value && typeof value === "object") {
        path.push(key);
        visit(value as Record<string, unknown>);
        path.pop();
      }
    }
  }
  visit(wire);
  const spillContainers = bytes - textSavings > MAX_LINE;
  wire.textBlobs = textBlobs;
  if (spillContainers) {
    // The largest container is necessarily a top-level field. Spill original
    // JSON, not a partially text-packed value that needs recursive blob reads.
    const containers: { key: string; content: string; saved: number }[] = [];
    for (const [key, value] of Object.entries(wire)) {
      if (!value || typeof value !== "object") continue;
      const content = JSON.stringify(value);
      const saved = Buffer.byteLength(content) - 66; // Value becomes a quoted SHA-256.
      if (saved > 0) containers.push({ key, content, saved });
    }
    // Keep the field-to-hash map on the envelope, not inside caller data: an
    // arbitrary event payload may contain objects that look just like markers.
    const refs: Record<string, string> = {};
    wire.jsonBlobs = refs;
    bytes += ',"jsonBlobs":{}'.length;
    for (const { key, content, saved } of containers.sort((a, b) => b.saved - a.saved)) {
      refs[key] = storeBlob(blobs, content, "json");
      delete wire[key];
      bytes -= saved;
      if (bytes <= MAX_LINE) return `${JSON.stringify(wire)}\n`;
    }
  }
  for (const { parent, path, content, saved } of strings.sort((a, b) => b.saved - a.saved)) {
    // If all containers were externalized only top-level strings remain inline.
    if (spillContainers && parent !== wire) continue;
    parent[path[path.length - 1] as string] = { blob: storeBlob(blobs, content, "txt") };
    textBlobs.push(path);
    bytes -= saved;
    if (bytes <= MAX_LINE) break;
  }
  return `${JSON.stringify(wire)}\n`;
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

function isTextRef(value: unknown): value is { blob: string } {
  return (
    !!value &&
    typeof value === "object" &&
    "blob" in value &&
    typeof value.blob === "string" &&
    /^[0-9a-f]{64}$/.test(value.blob) &&
    Object.keys(value).length === 1
  );
}

function unpack(line: string, blobs: string): LedgerRecord | null {
  if (!line.includes('"blob"') && !line.includes('"jsonBlobs"') && !line.includes('"textBlobs"'))
    return parseRecord(line);
  let value: unknown;
  try {
    value = JSON.parse(line);
    if (value && typeof value === "object" && "textBlobs" in value) {
      const refs = value.textBlobs;
      if (!Array.isArray(refs)) return null;
      for (const path of refs) {
        if (!Array.isArray(path) || !path.length) return null;
        let parent: unknown = value;
        for (const [i, key] of path.entries()) {
          if (
            typeof key !== "string" ||
            !parent ||
            typeof parent !== "object" ||
            !Object.hasOwn(parent, key)
          )
            return null;
          const fields = parent as Record<string, unknown>;
          const item = fields[key];
          if (i + 1 === path.length) {
            if (!isTextRef(item)) return null;
            fields[key] = readFileSync(join(blobs, `${item.blob}.txt`), "utf8");
          } else parent = item;
        }
      }
      Reflect.deleteProperty(value, "textBlobs");
    } else if (line.includes('"blob"')) {
      // Older writers used unqualified inline markers at any depth.
      value = JSON.parse(line, (_key, item: unknown) => {
        if (isTextRef(item)) return readFileSync(join(blobs, `${item.blob}.txt`), "utf8");
        return item;
      });
    }
    if (value && typeof value === "object" && "jsonBlobs" in value) {
      const refs = value.jsonBlobs;
      if (!refs || typeof refs !== "object" || Array.isArray(refs)) return null;
      for (const [key, hash] of Object.entries(refs)) {
        if (Object.hasOwn(value, key) || typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash))
          return null;
        const body = readFileSync(join(blobs, `${hash}.json`));
        if (createHash("sha256").update(body).digest("hex") !== hash) return null;
        Object.defineProperty(value, key, {
          value: JSON.parse(body.toString("utf8")),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      Reflect.deleteProperty(value, "jsonBlobs");
    }
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT")
      return null;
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
