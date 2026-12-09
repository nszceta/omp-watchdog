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

function text(value: unknown, max = 120) {
  if (typeof value !== "string" || value === "") return undefined;
  const line = value.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
function count(value: unknown) {
  return typeof value === "number" ? String(value) : undefined;
}
function shortSha(value: unknown) {
  return typeof value === "string" && value !== "" ? value.slice(0, 7) : undefined;
}
function describe(name: string, subject: string, payload: Record<string, unknown>) {
  const agent = text(payload.agentId) ?? subject;
  const minutes = count(payload.minutes);
  switch (name) {
    case "agent_stopped": {
      const requests = count(payload.requests),
        budget = count(payload.budget);
      const spent =
        requests === undefined ? "" : budget === undefined ? requests : `${requests}/${budget}`;
      return `${agent} stopped: ${text(payload.reason) ?? "unknown"}${spent ? ` (${spent} requests)` : ""}`;
    }
    case "stalled":
      return `${agent} silent for ${minutes ?? "?"} min${text(payload.currentTool) ? ` in ${text(payload.currentTool)}` : ""}`;
    case "stall_justified":
      return `${agent} needs ${minutes ?? "?"} more min: ${text(payload.reason) ?? "no reason given"}`;
    case "handover": {
      const sha = shortSha(payload.sha),
        summary = text(payload.summary);
      return `${agent} handed over ${text(payload.status) ?? "unknown"}${sha ? ` ${sha}` : ""}${summary ? `: ${summary}` : ""}`;
    }
    case "checkpoint": {
      const sha = shortSha(payload.sha);
      return `${agent} checkpoint${sha ? ` ${sha}` : ""}`;
    }
    case "service_unreachable":
      return `service ${text(payload.name) ?? subject} unreachable${count(payload.port) ? ` on port ${count(payload.port)}` : ""}${payload.cwdMissing === true ? " (directory missing)" : ""}`;
    case "service_exited": {
      const code = count(payload.exitCode),
        reason = text(payload.exitReason);
      return `service ${text(payload.name) ?? subject} ${text(payload.state) ?? "exited"}${code ? ` (code ${code})` : ""}${reason ? `: ${reason}` : ""}`;
    }
    case "memory_pressure":
      return `memory ${text(payload.level) ?? "pressure"}: ${count(payload.availablePercent) ?? "?"}% available`;
    case "budget_forecast":
      return `${agent} at ${count(payload.requests) ?? "?"}/${count(payload.budget) ?? "?"} requests`;
    case "resume":
      return `${agent} resume ${count(payload.n) ?? ""} (${text(payload.mode) ?? "mode"})`.trim();
    case "claim_contradicted":
      return `claim ${text(payload.claimId) ?? "?"} contradicted by ${agent}`;
    case "stale_artefact":
      return `${text(payload.path) ?? subject} stale${text(payload.cause) ? ` (${text(payload.cause)})` : ""}`;
    case "invariant_violated":
      return `${text(payload.name) ?? subject} violated by ${agent}`;
    case "path_overlap":
    case "worktree_shared": {
      const shared = Array.isArray(payload.agents)
        ? payload.agents.filter((item) => typeof item === "string").join(", ")
        : agent;
      return `${text(payload.path ?? payload.root) ?? subject} shared by ${shared}`;
    }
    default:
      return `${name}: ${subject}`;
  }
}
function formatEvent({ key, retraction, payload }: EventDetails["events"][number]) {
  const separator = key.indexOf(":");
  const name = separator < 0 ? key : key.slice(0, separator);
  const subject = separator < 0 ? "" : key.slice(separator + 1);
  const line = describe(name, subject, (payload ?? {}) as Record<string, unknown>);
  return retraction ? `cleared: ${line}` : line;
}

export function registerRenderer(rt: Runtime) {
  rt.host.registerMessageRenderer<EventDetails>(customType, ({ details }) =>
    details?.events.map(formatEvent).join("\n"),
  );
}
