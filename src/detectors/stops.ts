import type { TaskToolDetails } from "../host/host.ts";
import type { AgentState } from "../ledger/reducer.ts";
import type { Detector } from "../runtime.ts";

type Stop = NonNullable<AgentState["stop"]>;
type StopPayload = Omit<Stop, "at"> & {
  agentId: string;
  requests: number;
  budget?: number;
  tip?: string;
  handoverFile?: string;
};

function stopPayload(agent: AgentState, stop: Stop): StopPayload {
  const handoverFile = agent.attempt.handover?.handoverFile ?? agent.checkpoint?.handoverFile;
  return {
    agentId: agent.id,
    reason: stop.reason,
    source: stop.source,
    requests: agent.requests,
    ...(agent.budget !== undefined && { budget: agent.budget }),
    ...(agent.tip !== undefined && { tip: agent.tip }),
    ...(handoverFile !== undefined && { handoverFile }),
    ...(stop.detail !== undefined && { detail: stop.detail }),
  };
}

export const stops: Detector = {
  id: "stops",
  roles: ["lead"],
  start(rt) {
    const calls = new Set<string>();
    const held = new Map<string, { callId: string; payload: StopPayload }>();
    function publish(payload: StopPayload, inline = false) {
      const subject = payload.agentId;
      const jobs = inline ? null : rt.host.asyncJobs();
      const willDeliver =
        jobs &&
        (jobs.running.some((job) => job.type === "task" && job.agentId === subject) ||
          jobs.recent.some(
            (job) =>
              job.type === "task" &&
              job.agentId === subject &&
              jobs.delivery.pendingJobIds.includes(job.id),
          ));
      rt.raise({
        name: "agent_stopped",
        subject,
        class: inline ? "ledger" : willDeliver ? "note" : "wake",
        payload,
      });
    }
    function release() {
      calls.clear();
      for (const { payload } of held.values()) publish(payload);
      held.clear();
    }
    rt.onToolCall(({ toolName, toolCallId }) => {
      if (toolName === "task") calls.add(toolCallId);
    });
    rt.onToolResult(({ toolName, toolCallId, details }) => {
      if (toolName !== "task" || !calls.delete(toolCallId) || !held.size) return;
      // Input item names are optional and the allocator disambiguates them. A mixed
      // tool result lists only the blocking items in results, not the async jobs.
      const returned = new Set((details as TaskToolDetails | undefined)?.results?.map((r) => r.id));
      const lines: string[] = [];
      for (const [id, entry] of held) {
        if (entry.callId !== toolCallId) continue;
        held.delete(id);
        const current = rt.state().agents[id];
        const payload = current?.stop ? stopPayload(current, current.stop) : entry.payload;
        const inline = returned.has(id);
        publish(payload, inline);
        if (inline) {
          const { detail, ...facts } = payload;
          // Keep worker-authored text quoted on one line, separate from the classification.
          const quoted = JSON.stringify(
            detail === undefined ? facts : { ...facts, "worker detail": detail },
          )
            .replaceAll("&", "&amp;")
            .replaceAll("<", "&lt;")
            .replaceAll(">", "&gt;");
          const seq = rt.state().advisories[`agent_stopped:${id}`]?.seq;
          lines.push(
            `agent_stopped ${quoted} (${rt.ledgerDir}/run.jsonl${seq === undefined ? "" : `:${seq}`})`,
          );
        }
      }
      if (lines.length) return lines.join("\n");
    });
    rt.host.on("agent_end", release);

    rt.onRecords((records, _state, changes) => {
      if (!changes.length) return;
      // On replay, receipts can trail a whole batch of facts. Consume one receipt
      // per action: a crash may have persisted only the first of two episodes.
      let receipts: Map<string, number[]> | undefined;
      for (let i = records.length - 1; i >= 0; i--) {
        const record = records[i];
        if (!record) continue;
        if (
          (record.type === "event" && record.name === "agent_stopped") ||
          (record.type === "event_state" &&
            record.state === "cleared" &&
            record.key.startsWith("agent_stopped:"))
        ) {
          receipts ??= new Map();
          const indexes = receipts.get(record.key);
          if (indexes) indexes.push(i);
          else receipts.set(record.key, [i]);
        }
      }
      let offset = 0;
      function alreadyRecorded(key: string, stop?: Stop) {
        const indexes = receipts?.get(key);
        if (!indexes) return false;
        let i = indexes.at(-1);
        while (i !== undefined && i < offset) {
          indexes.pop();
          i = indexes.at(-1);
        }
        if (i === undefined) return false;
        const row = records[i];
        if (
          (!stop && row?.type === "event_state") ||
          (stop &&
            row?.type === "event" &&
            "reason" in row.payload &&
            row.payload.reason === stop.reason &&
            ("detail" in row.payload ? row.payload.detail : undefined) === stop.detail)
        )
          indexes.pop();
        return true;
      }
      for (const { agentId, record, before, after } of changes) {
        if (agentId === rt.agentId) continue;
        const key = `agent_stopped:${agentId}`;
        if (receipts?.has(key)) offset = records.indexOf(record, offset);
        const previous = before?.stop,
          stop = after.stop;
        if (!stop) {
          if (previous && !alreadyRecorded(key)) {
            const entry = held.get(agentId);
            if (entry) {
              publish(entry.payload);
              held.delete(agentId);
            } else if (needsReport(agentId)) {
              // The previous stop can already be in the startup snapshot while
              // its pending tool call, lost with the former lead, never reported it.
              publish(stopPayload(before, previous));
            }
            rt.clear(key);
          }
          continue;
        }
        // A terminal lifecycle can confirm a settled reporter at a later timestamp.
        // Only a change in the actual classification/detail warrants a correction.
        if (
          previous?.reason === stop.reason &&
          previous.source === stop.source &&
          previous.detail === stop.detail
        )
          continue;
        if (previous && !alreadyRecorded(key)) rt.clear(key);
        if (alreadyRecorded(key, stop)) continue;
        const payload = stopPayload(after, stop);
        const callId =
          after.attempt.lifecycle?.parentToolCallId ??
          before?.attempt.lifecycle?.parentToolCallId ??
          held.get(agentId)?.callId;
        if (callId && calls.has(callId)) held.set(agentId, { callId, payload });
        else publish(payload);
      }
    });
    // A lead may have crashed after snapshotting a held stop but before its tool
    // result. Reconcile once, after queued catch-up batches have run in order.
    function needsReport(id: string) {
      const advisory = rt.state().advisories[`agent_stopped:${id}`];
      return !advisory || advisory.state === "cleared" || advisory.state === "retracted";
    }
    const unreported = new Set<string>();
    for (const a of Object.values(rt.state().agents))
      if (a.id !== rt.agentId && a.stop && needsReport(a.id)) unreported.add(a.id);
    if (unreported.size)
      rt.every(rt.state().policy.tickSeconds, () => {
        for (const id of unreported) {
          const current = rt.state().agents[id];
          if (current?.stop && !held.has(id) && needsReport(id))
            publish(stopPayload(current, current.stop));
        }
        unreported.clear();
      });
    return release;
  },
};
