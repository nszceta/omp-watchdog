import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";
import type { Advisory } from "../ledger/reducer.ts";
import type { Runtime } from "../runtime.ts";

export const customType = "omp-watchdog.event";
export interface EventDetails {
  /** Where the ledger was when the message was sent. The host can move it later. */
  log: string;
  events: { key: string; seq: number; ts: number; retraction: boolean; payload: object }[];
}

function xml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
function attribute(value: string) {
  return xml(value).replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}
function workerText(value: string) {
  // Count Unicode characters, not UTF-16 code units. Look at no more than 600 surrogate pairs.
  return xml([...value.slice(0, 1200)].slice(0, 600).join(""));
}
function excerpt(path: string) {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return "Hand-over file not readable: not a regular file";
    const bytes = Buffer.allocUnsafe(600 * 4);
    const n = readSync(fd, bytes, 0, bytes.length, 0);
    return `Worker's words (handover): ${workerText(bytes.toString("utf8", 0, n))}`;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT") return;
    if (!code) throw error;
    return `Hand-over file not readable: ${xml(code)}`;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
function block(rt: Runtime, a: Advisory, log: string) {
  // The writer numbers physical lines from 1; readFrom rejects sequence gaps.
  const attributes = `event="${attribute(a.name)}" key="${attribute(a.key)}" evidence="${attribute(log)}:${a.seq}"`;
  if (a.state === "cleared") return `<watchdog ${attributes}>retracted</watchdog>`;
  const { handoverFile, summary, path, line, ...facts } = a.payload as Record<string, unknown>;
  const body = [xml(JSON.stringify(facts))];
  if (typeof path === "string") body.push(xml(typeof line === "number" ? `${path}:${line}` : path));
  if (typeof summary === "string") body.push(`Worker's words (summary): ${workerText(summary)}`);
  if (typeof handoverFile === "string") {
    const worker = typeof facts.agentId === "string" ? rt.state().agents[facts.agentId] : undefined;
    const text = excerpt(resolve(worker?.worktree ?? worker?.session?.cwd ?? rt.cwd, handoverFile));
    if (text !== undefined) body.push(text);
  }
  return `<watchdog ${attributes}>\n${body.join("\n")}\n</watchdog>`;
}

export function send(rt: Runtime, log: string, events: Advisory[], channel: "wake" | "note") {
  const blocks = events.slice(0, 6).map((a) => block(rt, a, log));
  if (events.length > 6) blocks.push(`${events.length - 6} more: ${xml(log)}`);
  const details: EventDetails = {
    log,
    events: events.map(({ key, seq, ts, state, payload }) => ({
      key,
      seq,
      ts,
      retraction: state === "cleared",
      payload,
    })),
  };
  rt.host.sendMessage(
    { customType, display: true, attribution: "agent", content: blocks.join("\n"), details },
    channel === "note"
      ? { deliverAs: "nextTurn" }
      : rt.host.isIdle()
        ? { triggerTurn: true }
        : { deliverAs: "aside" },
  );
  for (const { key } of events) rt.appendRun({ type: "event_state", state: "sent", key, channel });
}

export function registerRenderer(rt: Runtime) {
  rt.host.registerMessageRenderer<EventDetails>(customType, ({ details }) =>
    details?.events
      .map(
        ({ key, retraction }) => `${retraction ? "retracted: " : ""}${key.replace(/[\r\n]/g, " ")}`,
      )
      .join("\n"),
  );
}
