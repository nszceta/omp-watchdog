import { mkdirSync, readdirSync, watch } from "node:fs";
import { join } from "node:path";
import { startDelivery } from "../delivery/advisories.ts";
import { guarded, type Host, type TaskToolDetails } from "../host/host.ts";
import { openLog, readFrom } from "../ledger/log.ts";
import type { LedgerRecord, RunRecordInput } from "../ledger/records.ts";
import { emptyState, type LedgerState, reduce } from "../ledger/reducer.ts";
import { loadState, saveState } from "../ledger/state.ts";
import type { RunPolicy } from "../policy.ts";
import type { AgentChange, Runtime } from "../runtime.ts";

export interface LeadLedger extends Pick<Runtime, "state" | "onRecords" | "appendRun"> {
  scan(): void;
  flush(): void;
  startObservers(): void;
  watch(): () => void;
}

export function leadLedger(
  host: Host,
  dir: string,
  policy: RunPolicy,
  now: Runtime["now"],
  refresh: () => Promise<Runtime | undefined> | undefined,
): LeadLedger {
  const agents = join(dir, "agents");
  mkdirSync(agents, { recursive: true });
  let state = loadState(dir) ?? { ...emptyState(), policy };
  const listeners: Array<Parameters<Runtime["onRecords"]>[0]> = [];
  const unreadable = new Set<string>();
  const notifications: Array<{
    records: LedgerRecord[];
    snapshot: LedgerState;
    changes: AgentChange[];
  }> = [];
  let notifying = false;
  let observersReady = false;
  let dirty = false;
  function read(file: string) {
    if ((state.run.torn && Object.hasOwn(state.run.torn, file)) || unreadable.has(file)) return;
    try {
      return readFrom(join(dir, file), state.cursors[file] ?? 0);
    } catch (error) {
      unreadable.add(file);
      host.report(file, error);
    }
  }
  function tail(files: string[]) {
    const streams: { iterator: ArrayIterator<LedgerRecord>; head: LedgerRecord }[] = [];
    let changed = false;
    for (const file of files) {
      const batch = read(file);
      if (!batch || !(batch.torn || batch.records.length)) continue;
      if (!changed) {
        state = { ...state, cursors: { ...state.cursors } };
        changed = true;
      }
      state.cursors[file] = batch.nextOffset;
      if (batch.torn) {
        state.run = { ...state.run, torn: { ...state.run.torn, [file]: batch.torn } };
        host.report(file, batch.torn);
      }
      const iterator = batch.records.values();
      const first = iterator.next();
      if (!first.done) {
        streams.push({ iterator, head: first.value });
      }
    }
    if (!changed) return;
    // Match replay's timestamp merge without reordering a single writer's sequence.
    const records: LedgerRecord[] = [];
    const changes: AgentChange[] = [];
    for (;;) {
      let winner: (typeof streams)[number] | undefined;
      for (const stream of streams) if (!winner || stream.head.ts < winner.head.ts) winner = stream;
      if (!winner) break;
      const previous = state;
      const record = winner.head;
      state = reduce(state, record);
      if (state.agents !== previous.agents) {
        const agentId =
          "agentId" in record ? record.agentId : "agent" in record ? record.agent : undefined;
        if (agentId !== undefined) {
          const before = Object.hasOwn(previous.agents, agentId)
            ? previous.agents[agentId]
            : undefined;
          const after = state.agents[agentId];
          const a = before?.stop,
            b = after?.stop;
          if (
            after &&
            (before?.state !== after.state ||
              a?.reason !== b?.reason ||
              a?.source !== b?.source ||
              a?.detail !== b?.detail ||
              a?.at !== b?.at)
          ) {
            changes.push({ agentId, record, before, after });
          }
        }
      }
      records.push(winner.head);
      const next = winner.iterator.next();
      if (next.done) streams.splice(streams.indexOf(winner), 1);
      else winner.head = next.value;
    }
    dirty = true;
    // A detector may append while consuming this batch. Its listeners receive the
    // resulting batch only after all listeners saw the cause.
    if (records.length && (!observersReady || listeners.length)) {
      notifications.push({ records, snapshot: state, changes });
      notify();
    }
  }
  function notify() {
    if (!observersReady || notifying) return;
    notifying = true;
    try {
      for (const batch of notifications)
        for (const fn of listeners) fn(batch.records, batch.snapshot, batch.changes);
    } finally {
      notifying = false;
      notifications.length = 0;
    }
  }
  const scan = guarded(host.report, "tail ledgers", () => {
    const files = readdirSync(agents, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".jsonl"))
      .map((e) => `agents/${e.name}`);
    files.push("run.jsonl");
    tail(files.sort());
  });
  scan();
  let writer: { append(input: RunRecordInput): unknown } | undefined;
  const appendRun = guarded(host.report, "write run.jsonl", (record: RunRecordInput) => {
    if (!host.active) return refresh()?.then((rt) => rt?.appendRun(record));
    writer ??= openLog(join(dir, "run.jsonl"), now);
    writer.append(record);
    // A bus frame can arrive before the watch callback for its reporter.
    tail(
      "agentId" in record
        ? [`agents/${encodeURIComponent(record.agentId)}.jsonl`, "run.jsonl"]
        : ["run.jsonl"],
    );
  });
  return {
    state: () => state,
    scan,
    flush: guarded(host.report, "save state", () => {
      if (!dirty || !host.active) return;
      saveState(dir, state);
      dirty = false;
    }),
    appendRun,
    startObservers() {
      // start() gets the current state, but detectors must also see facts that
      // accumulated after the persisted cursor while this lead was offline.
      observersReady = true;
      notify();
    },
    onRecords(fn: (typeof listeners)[number]) {
      listeners.push(guarded(host.report, "onRecords", fn));
    },
    watch() {
      const watcher = watch(
        agents,
        { persistent: false },
        guarded(host.report, "agent file watch", (_event, file) => {
          if (!host.active) return;
          if (file?.endsWith(".jsonl")) tail([`agents/${file}`]);
          else if (!file) scan();
        }),
      );
      watcher.once("error", (error) => {
        watcher.close();
        host.report("agent file watch", error);
      });
      return () => watcher.close();
    },
  };
}

export function startLead(rt: Runtime, lead: LeadLedger) {
  const { host } = rt;
  startDelivery(rt);
  if (!rt.state().run.origin) {
    const forkedFrom = host.parentSession;
    rt.appendRun({
      type: "origin",
      sessionId: host.sessionId,
      sessionFile: host.sessionFile ?? "",
      ...(forkedFrom && { forkedFrom }),
    });
  }
  host.events.on(
    "task:subagent:lifecycle",
    ({ id, agent, status, index, parentToolCallId, sessionFile }) => {
      rt.appendRun({
        type: "lifecycle",
        agentId: id,
        agent,
        status,
        index,
        ...(parentToolCallId && { parentToolCallId }),
        ...(sessionFile && { sessionFile }),
      });
    },
  );
  host.events.on("task:subagent:progress", ({ progress }) => {
    const { id, requests, currentTool, currentToolStartMs, contextTokens } = progress;
    const previous = rt.state().agents[id]?.attempt?.progress;
    if (previous && previous.currentTool === currentTool && rt.now() - previous.ts < 30_000) return;
    rt.appendRun({
      type: "progress",
      agentId: id,
      requests,
      ...(currentTool !== undefined && { currentTool }),
      ...(currentToolStartMs !== undefined && { currentToolStartMs }),
      ...(contextTokens !== undefined && { contextTokens }),
    });
  });
  rt.onToolResult(({ toolName, details }) => {
    if (toolName !== "task") return;
    for (const { id, requests, exitCode, aborted, abortReason, error } of (
      details as TaskToolDetails | undefined
    )?.results ?? []) {
      rt.appendRun({
        type: "task_result",
        agentId: id,
        requests,
        exitCode,
        aborted: aborted ?? false,
        ...(abortReason && { abortReason: abortReason.slice(0, 300) }),
        ...(error && { error: error.slice(0, 300) }),
      });
    }
  });
  // The single periodic scan still guarantees convergence if watches are unavailable.
  let close: (() => void) | undefined;
  try {
    close = lead.watch();
  } catch (error) {
    host.report("start agent file watch", error);
  }
  if (close) host.onDispose(close);
}
