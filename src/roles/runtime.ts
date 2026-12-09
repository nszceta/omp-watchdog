import { statSync } from "node:fs";
import { join } from "node:path";
import { guarded, type Host } from "../host/host.ts";
import { openLog } from "../ledger/log.ts";
import type { AgentRecordInput } from "../ledger/records.ts";
import { emptyState } from "../ledger/reducer.ts";
import { loadState } from "../ledger/state.ts";
import type { RunPolicy } from "../policy.ts";
import type { Role, Runtime, ToolCallFact } from "../runtime.ts";
import type { LeadLedger } from "./lead.ts";

interface Dependencies {
  ledgerDir: string;
  now: Runtime["now"];
  git: Runtime["git"];
  policy: RunPolicy;
  lead?: LeadLedger;
  refresh(): Promise<Runtime | undefined> | undefined;
}
export const git: Runtime["git"] = async (cwd, args) => {
  const child = Bun.spawn(["git", ...args], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  return { code, stdout };
};

type Hook<K extends "onToolCall" | "onToolResult" | "onReply"> = Parameters<Runtime[K]>[0];
async function context<T>(hooks: Array<(value: T) => ReturnType<Hook<"onReply">>>, value: T) {
  const lines: string[] = [];
  for (const fn of hooks) {
    const text = await fn(value);
    if (text) lines.push(text);
  }
  return lines.length ? { additionalContext: lines.join("\n") } : undefined;
}

function cachedSnapshot(dir: string, policy: RunPolicy) {
  const file = join(dir, "state.json");
  let stamp: bigint | undefined, size: bigint | undefined;
  let state: ReturnType<Runtime["state"]> | undefined;
  return () => {
    const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
    if (!state || stat?.mtimeNs !== stamp || stat?.size !== size) {
      state = (stat && loadState(dir)) ?? { ...emptyState(), policy };
      stamp = stat?.mtimeNs;
      size = stat?.size;
    }
    return state;
  };
}

export function createRuntime(host: Host, role: Role, deps: Dependencies): Runtime {
  const { ledgerDir, now, git, policy } = deps;
  const agentId = host.agent.id;
  const agentPath = join(ledgerDir, "agents", `${encodeURIComponent(agentId)}.jsonl`);
  let log: { append(input: AgentRecordInput): unknown } | undefined;
  const appendAgent = guarded(host.report, "write agent log", (record: AgentRecordInput) => {
    if (!host.active) return deps.refresh()?.then((rt) => rt?.appendAgent(record));
    log ??= openLog(agentPath, now);
    log.append(record);
  });
  function lead() {
    if (!deps.lead) throw new Error("Lead runtime required");
    return deps.lead;
  }
  const calls: Hook<"onToolCall">[] = [],
    results: Hook<"onToolResult">[] = [],
    replies: Hook<"onReply">[] = [];
  // Built-in tool input interfaces lack an index signature; on the wire they
  // are the same property bags as custom tool inputs.
  host.on("tool_call", (call) => context(calls, call as ToolCallFact));
  host.on("tool_result", (result) => context(results, result));
  const jobs: Array<{ period: number; due: number; run: () => unknown }> = [];
  if (role === "lead") {
    let continued: number | undefined;
    host.on("agent_start", () => {
      continued = undefined;
    });
    host.on("session_stop", async (event) => {
      if (
        continued === event.turn_id ||
        event.stop_hook_active ||
        lead().state().policy.replyGate === "off"
      )
        return;
      const msg = event.last_assistant_message;
      if (msg?.role !== "assistant") return;
      const text = msg.content
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("\n");
      // Reserve this reply before awaiting callbacks (stop passes can overlap).
      continued = event.turn_id;
      const result = await context(replies, { text });
      if (result) return { continue: true, ...result };
    });
  }
  function startTimer() {
    let running = false;
    host.interval(
      async () => {
        if (running) return;
        running = true;
        try {
          deps.lead?.scan();
          const at = now();
          for (const job of jobs)
            if (at >= job.due) {
              job.due = at + job.period;
              await job.run();
            }
        } finally {
          deps.lead?.flush();
          running = false;
        }
      },
      (deps.lead?.state().policy ?? policy).tickSeconds * 1000,
    );
  }
  if (deps.lead) startTimer();
  return {
    host,
    role,
    ledgerDir,
    agentId,
    get cwd() {
      return host.cwd;
    },
    now,
    git,
    appendAgent,
    state: deps.lead?.state ?? cachedSnapshot(ledgerDir, policy),
    onToolCall: (fn) => {
      calls.push(guarded(host.report, "onToolCall", fn));
    },
    onToolResult: (fn) => {
      results.push(guarded(host.report, "onToolResult", fn));
    },
    onReply: (fn) => {
      lead();
      replies.push(guarded(host.report, "onReply", fn));
    },
    appendRun(record) {
      lead().appendRun(record);
    },
    raise(event) {
      const key = `${event.name}:${event.subject}`;
      const prior = lead().state().advisories[key];
      if (!prior || prior.state === "cleared" || prior.state === "retracted")
        lead().appendRun({
          type: "event",
          key,
          name: event.name,
          class: event.class,
          payload: event.payload,
        });
    },
    clear(key) {
      const prior = lead().state().advisories[key];
      if (prior && prior.state !== "cleared" && prior.state !== "retracted")
        lead().appendRun({ type: "event_state", key, state: "cleared" });
    },
    onRecords: (fn) => lead().onRecords(fn),
    every(seconds, fn) {
      if (!deps.lead && !jobs.length) startTimer();
      const period = seconds * 1000;
      jobs.push({ period, due: now() + period, run: guarded(host.report, "every", fn) });
    },
  };
}
