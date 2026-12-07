import { statSync } from "node:fs";
import { join } from "node:path";
import { readFrom } from "../ledger/log.ts";
import type { Detector, Runtime } from "../runtime.ts";

const minute = 60_000;
export const STALL_ANSWER_MINUTES = 2;

export function stallPrompt(minutes: number): string {
  const wholeMinutes = Number.isInteger(minutes);
  const amount = wholeMinutes ? minutes : Math.round(minutes * 60);
  const unit = wholeMinutes ? "minute" : "second";
  return `You showed no activity for ${amount} ${unit}${amount === 1 ? "" : "s"}. Call watchdog_justify with the reason and the minutes you expect to stay stopped. Ignore this message if you are working again.`;
}

function dueAt(at: number, stallMinutes: number, coverEnd: number) {
  return Math.max(at + stallMinutes * minute, coverEnd);
}

function watchWorker(rt: Runtime) {
  const { host } = rt;
  if (host.capabilities().self_steer.status !== "available") return;
  let activity = host.isIdle() ? undefined : rt.now();
  let asked = false;
  const active = () => {
    if (activity !== undefined) activity = rt.now();
    asked = false;
  };
  host.on("agent_start", () => {
    activity = rt.now();
    asked = false;
  });
  host.on("agent_end", ({ willContinue }) => {
    if (!willContinue) activity = undefined;
  });
  host.on("message_end", active);
  rt.onToolCall(active);
  rt.onToolResult(active);

  // The lead's snapshot may lag this worker's tool, or the lead may be offline.
  // Resume at the snapshot cursor and consume only new facts from our own log.
  const state = rt.state();
  const file = `agents/${encodeURIComponent(rt.agentId)}.jsonl`;
  const path = join(rt.ledgerDir, file);
  let cursor = state.cursors[file] ?? 0;
  const prior = Object.hasOwn(state.agents, rt.agentId)
    ? state.agents[rt.agentId]?.justification
    : undefined;
  let coverEnd = prior ? prior.at + prior.minutes * minute : 0;
  let torn = false;
  rt.every(state.policy.tickSeconds, () => {
    if (activity === undefined || torn) return;
    const now = rt.now();
    const { stallMinutes } = rt.state().policy;
    if (
      now < activity + stallMinutes * minute ||
      !host.getActiveTools().includes("watchdog_justify")
    )
      return;
    const batch = readFrom(path, cursor);
    if (batch.torn) {
      torn = true;
      host.report(path, batch.torn);
      return;
    }
    cursor = batch.nextOffset;
    for (const r of batch.records)
      if (r.type === "justification") {
        coverEnd = r.ts + r.minutes * minute;
        asked = false;
      }
    if (asked || now < dueAt(activity, stallMinutes, coverEnd)) return;
    asked = true;
    return host.sendUserMessage(stallPrompt((now - activity) / minute), {
      deliverAs: "steer",
      attribution: "agent",
    });
  });
}

export const stall: Detector = {
  id: "stall",
  roles: ["lead", "worker"],
  start(rt) {
    if (rt.role === "worker") return watchWorker(rt);
    rt.onRecords((records) => {
      for (const r of records)
        if (r.type === "justification") {
          rt.raise({
            name: "stall_justified",
            subject: `${r.agent}@${r.ts}`,
            class: "note",
            payload: { agentId: r.agent, reason: r.reason, minutes: r.minutes },
          });
          if (rt.now() < r.ts + r.minutes * minute) rt.clear(`stalled:${r.agent}`);
        }
    });
    rt.clear(`stalled:${rt.agentId}`);
    rt.every(rt.state().policy.tickSeconds, () => {
      const { agents, advisories, policy } = rt.state();
      const now = rt.now();
      const grace = STALL_ANSWER_MINUTES * minute;
      for (const agent of Object.values(agents)) {
        if (agent.id === rt.agentId) continue;
        const key = `stalled:${agent.id}`;
        let at = agent.lastActivityAt;
        const { justification } = agent;
        const end = justification ? justification.at + justification.minutes * minute : 0;
        const live = agent.state === "running" || agent.state === "waiting";
        if (live && now >= dueAt(at, policy.stallMinutes, end) + grace) {
          const file = agent.session?.sessionFile || agent.attempt.lifecycle?.sessionFile;
          if (file) at = Math.max(at, statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? at);
        }
        if (!live || now < dueAt(at, policy.stallMinutes, end) + grace) {
          rt.clear(key);
          continue;
        }
        // Activity while the lead was offline can end one episode even when
        // the agent is already silent again by the time the next tick runs.
        const prior = advisories[key];
        if (prior && at >= prior.ts) rt.clear(key);
        else if (prior && prior.state !== "cleared" && prior.state !== "retracted") continue;
        const currentTool =
          agent.attempt.progress?.currentTool ??
          (agent.activeExecs && Object.values(agent.activeExecs).at(-1)?.tool);
        rt.raise({
          name: "stalled",
          subject: agent.id,
          class: "wake",
          payload: {
            agentId: agent.id,
            minutes: Math.floor((now - at) / minute),
            ...(justification && { justification }),
            ...(currentTool && { currentTool }),
          },
        });
      }
    });
  },
};
