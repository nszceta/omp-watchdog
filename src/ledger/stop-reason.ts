import type { Fact } from "./records.ts";

export type StopReason =
  | "handover"
  | "completed"
  | "no_work"
  | "budget"
  | "runtime_limit"
  | "refused"
  | "error"
  | "aborted"
  | "crashed";
interface StopAgent {
  requests: number;
  toolCalls: number;
  budget?: number;
  maxRuntimeMs?: number;
}
export interface StopFacts {
  lifecycle?: Fact<"lifecycle">["status"];
  settled: boolean;
  handover: boolean;
  aborted: boolean;
  runtimeMs: number;
  stopReason?: Fact<"request">["stopReason"];
  stopDetailsType?: string;
}
export function classifyStop(
  agent: StopAgent,
  facts: StopFacts,
): { reason: StopReason; source: "typed" | "counts" } | null {
  if (!facts.settled && (!facts.lifecycle || facts.lifecycle === "started")) return null;
  if (facts.lifecycle === "failed" && !facts.settled) return { reason: "crashed", source: "typed" };
  if (facts.stopReason === "error") {
    if (facts.stopDetailsType === "refusal" || facts.stopDetailsType === "sensitive")
      return { reason: "refused", source: "typed" };
    return { reason: "error", source: "typed" };
  }
  const budget = agent.budget ?? 0;
  if (facts.aborted || facts.lifecycle === "aborted" || facts.stopReason === "aborted") {
    if (budget > 0 && agent.requests >= 1.5 * budget) return { reason: "budget", source: "counts" };
    const limit = agent.maxRuntimeMs ?? 0;
    if (limit > 0 && facts.runtimeMs >= limit) return { reason: "runtime_limit", source: "counts" };
    return { reason: "aborted", source: "typed" };
  }
  if (facts.handover) return { reason: "handover", source: "typed" };
  if (budget > 0 && agent.requests >= budget) return { reason: "budget", source: "counts" };
  if (agent.toolCalls === 0) return { reason: "no_work", source: "counts" };
  return { reason: "completed", source: "typed" };
}
