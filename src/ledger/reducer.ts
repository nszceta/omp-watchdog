import { defaultPolicy, type RunPolicy } from "../policy.ts";
import type { Torn } from "./log.ts";
import type { AgentRecord, Fact, LedgerRecord } from "./records.ts";
import { classifyStop, type StopReason } from "./stop-reason.ts";

type ById<T> = Record<string, T>;
type AgentFrame = Extract<LedgerRecord, { agentId: string }>;
type Attempt = {
  startedAt: number;
  lifecycle?: Fact<"lifecycle">;
  progress?: Fact<"progress">;
  taskResult?: Fact<"task_result">;
  request?: Fact<"request">;
  settled?: Fact<"settled">;
  handover?: Fact<"handover">;
  checkpoint?: Fact<"checkpoint">;
  warned?: Fact<"budget_warned">;
};
export interface AgentState {
  id: string;
  name: string;
  agent: string;
  parentId?: string;
  depth: number;
  model?: string;
  state: "running" | "waiting" | "settled" | "stopped";
  stop?: { reason: StopReason; source: "typed" | "counts"; at: number; detail?: string };
  requests: number;
  budget?: number;
  toolCalls: number;
  lastActivityAt: number;
  lastWriteAt?: number;
  worktree?: string;
  branch?: string;
  tip?: string;
  justification?: { at: number; reason: string; minutes: number };
  checkpoint?: { at: number; sha?: string; handoverFile?: string };
  handover?: { at: number; sha: string; status: string; stale: boolean };
  issue?: string;
  resumes: number;
  reported: boolean;

  // Additional evidence read by detectors:
  session?: Fact<"session">; // Latest session metadata only.
  attempt: Attempt; // Latest fact of each kind since the last start.
  writes?: ById<Fact<"write">>; // Latest write per distinct path in the run.
  activeExecs?: ById<Fact<"exec">>; // Unmatched starts; dropped on end or restart.
  observations?: ById<Fact<"observed">>; // Latest observation per distinct invariant name.
  lastResume?: Fact<"resume">; // Latest resume disposition only.
  handoverSeen?: Fact<"handover_seen">; // Latest handover reported by the Kata bridge.
}
export interface Advisory extends Fact<"event"> {
  state: "raised" | Fact<"event_state">["state"];
  episode: number;
  sends: number;
  sentAt?: number;
  sentChannel?: "wake" | "note";
  retractionSentAt?: number;
  deliveredAt?: number;
  ackedAt?: number;
}
// Bump when the reducer derives different state from the same logs: loadState then
// discards an older snapshot and the lead rebuilds it by replay.
export const STATE_VERSION = 2;
export interface LedgerState {
  v: typeof STATE_VERSION;
  run: {
    origin?: Fact<"origin">;
    memory?: Fact<"memory">;
    digest?: Fact<"digest">;
    digestIds?: ById<true>;
    torn?: ById<Torn>;
  };
  agents: ById<AgentState>;
  services: ById<Fact<"service">>;
  tips: ById<ById<Fact<"tip">>>;
  artefacts: ById<Fact<"artefact">>;
  claims: ById<
    Fact<"claim"> & { status: Fact<"claim_status">["status"]; update?: Fact<"claim_status"> }
  >;
  invariants: ById<Exclude<Fact<"invariant">, { removed: true }>>;
  decisions: ById<Fact<"decision">>;
  questions: ById<Fact<"question">>;
  advisories: ById<Advisory>;
  policy: RunPolicy;
  cursors: ById<number>;
}
export function emptyState(): LedgerState {
  return {
    v: STATE_VERSION,
    run: {},
    agents: {},
    services: {},
    tips: {},
    artefacts: {},
    claims: {},
    invariants: {},
    decisions: {},
    questions: {},
    advisories: {},
    policy: defaultPolicy({}),
    cursors: {},
  };
}
// Keys (branch names, ids, etc.) are user data, including after JSON round trips.
function own<T>(map: ById<T>, key: string): T | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

function updateAgent(state: LedgerState, record: AgentRecord | AgentFrame): LedgerState {
  const id = "agentId" in record ? record.agentId : record.agent;
  const prior = own(state.agents, id);
  const agent: AgentState = prior
    ? { ...prior, attempt: { ...prior.attempt } }
    : {
        id,
        name: id,
        agent: id,
        depth: 0,
        state: "running",
        requests: 0,
        toolCalls: 0,
        lastActivityAt: record.ts,
        resumes: 0,
        reported: false,
        attempt: { startedAt: record.ts },
      };
  const terminal = agent.state === "settled" || agent.state === "stopped";
  // A second start (including activity of a revived reporter without a job row)
  // begins a new classification window. A session fact is not a start: the host
  // rebuilds a parked session without a turn when the user focuses it (DESIGN §4.1).
  // Do not discard a same-start session fact just because the host frame and the
  // reporter line arrived on different logs.
  if (
    (record.type === "lifecycle" &&
      record.status === "started" &&
      (agent.attempt.lifecycle || (terminal && record.ts > (agent.stop?.at ?? 0)))) ||
    (terminal &&
      (record.type === "started" || record.type === "request" || record.type === "progress") &&
      record.ts > (agent.stop?.at ?? 0))
  ) {
    agent.attempt = { startedAt: record.ts };
    agent.state = "running";
    agent.requests = 0;
    agent.toolCalls = 0;
    delete agent.stop;
    delete agent.activeExecs;
  }
  const attempt = agent.attempt;
  if (!("agentId" in record)) agent.reported = true;
  if (!("agentId" in record) || record.type === "progress" || record.type === "lifecycle")
    agent.lastActivityAt = Math.max(agent.lastActivityAt, record.ts);
  switch (record.type) {
    case "session": {
      agent.session = record;
      agent.name = record.name;
      agent.agent = record.agentDef;
      agent.depth = record.depth;
      agent.model = record.model;
      if (record.parentId !== undefined) agent.parentId = record.parentId;
      if (record.budget !== undefined) agent.budget = record.budget;
      if (record.worktree !== undefined) agent.worktree = record.worktree;
      if (record.branch !== undefined) agent.branch = record.branch;
      if (record.head !== undefined) agent.tip = record.head;
      break;
    }
    case "request":
      attempt.request = record;
      agent.requests = record.n;
      agent.toolCalls += record.toolCalls;
      break;
    case "settled":
      attempt.settled = record;
      agent.requests = record.requests;
      agent.toolCalls = record.toolCalls;
      if (agent.state !== "stopped") agent.state = "settled";
      break;
    case "lifecycle":
      attempt.lifecycle = record;
      if (record.status === "started") attempt.startedAt = Math.min(attempt.startedAt, record.ts);
      agent.agent = record.agent;
      if (record.status !== "started") agent.state = "stopped";
      break;
    case "progress":
      attempt.progress = record;
      agent.requests = record.requests;
      if (!agent.stop) agent.state = record.currentTool === "wait" ? "waiting" : "running";
      break;
    case "task_result":
      attempt.taskResult = record;
      agent.requests = record.requests;
      break;
    case "exec": {
      if (record.phase === "start") {
        agent.activeExecs = { ...agent.activeExecs, [record.toolCallId]: record };
      } else {
        agent.activeExecs = { ...agent.activeExecs };
        delete agent.activeExecs[record.toolCallId];
      }
      break;
    }
    case "write":
      agent.lastWriteAt = record.ts;
      agent.writes = { ...agent.writes, [record.path]: record };
      break;
    case "observed":
      agent.observations = { ...agent.observations, [record.invariant]: record };
      break;
    case "budget_warned":
      attempt.warned = record;
      agent.budget = record.budget;
      break;
    case "justification":
      agent.justification = { at: record.ts, reason: record.reason, minutes: record.minutes };
      break;
    case "checkpoint": {
      attempt.checkpoint = record;
      agent.checkpoint = { at: record.ts };
      if (record.sha !== undefined) agent.checkpoint.sha = record.sha;
      if (record.handoverFile !== undefined) agent.checkpoint.handoverFile = record.handoverFile;
      break;
    }
    case "handover":
      attempt.handover = record;
      if (record.branch === undefined) delete agent.branch;
      else agent.branch = record.branch;
      agent.handover = { at: record.ts, sha: record.sha, status: record.status, stale: false };
      break;
    case "resume":
      agent.lastResume = record;
      if (record.mode === "sent") agent.resumes = record.n;
      break;
    case "handover_seen":
      agent.handoverSeen = record;
      break;
  }
  if (agent.state === "settled" || agent.state === "stopped") {
    const stop = attempt.settled ?? attempt.request;
    const stopDetailsType =
      stop?.stopDetailsType ??
      (attempt.request?.stopReason === stop?.stopReason
        ? attempt.request?.stopDetailsType
        : undefined);
    const at =
      agent.state === "stopped"
        ? (attempt.lifecycle?.ts ?? record.ts)
        : (attempt.settled?.ts ?? record.ts);
    const result = classifyStop(
      {
        requests: agent.requests,
        toolCalls: agent.toolCalls,
        ...(agent.budget !== undefined && { budget: agent.budget }),
        ...(agent.session?.maxRuntimeMs !== undefined && {
          maxRuntimeMs: agent.session.maxRuntimeMs,
        }),
      },
      {
        ...(attempt.lifecycle && { lifecycle: attempt.lifecycle.status }),
        settled: !!attempt.settled,
        handover: !!attempt.handover,
        aborted: attempt.taskResult?.aborted === true,
        runtimeMs: at - attempt.startedAt,
        ...(stop && { stopReason: stop.stopReason }),
        ...(stopDetailsType !== undefined && { stopDetailsType }),
      },
    );
    const detail =
      attempt.settled?.errorMessage ?? attempt.taskResult?.error ?? attempt.taskResult?.abortReason;
    if (result) agent.stop = { ...result, at, ...(detail !== undefined && { detail }) };
  }
  return { ...state, agents: { ...state.agents, [id]: agent } };
}

export function reduce(state: LedgerState, record: LedgerRecord): LedgerState {
  switch (record.type) {
    case "session":
    case "started":
    case "request":
    case "settled":
    case "exec":
    case "write":
    case "observed":
    case "budget_warned":
    case "justification":
    case "checkpoint":
    case "handover":
    case "lifecycle":
    case "progress":
    case "task_result":
    case "resume":
    case "handover_seen":
      return updateAgent(state, record);
    case "origin":
    case "memory":
      return { ...state, run: { ...state.run, [record.type]: record } };
    case "digest":
      return {
        ...state,
        run: {
          ...state.run,
          digest: record,
          digestIds: { ...state.run.digestIds, [record.compactionId]: true },
        },
      };
    case "policy": {
      const { type: _type, v: _v, ts: _ts, seq: _seq, ...changes } = record;
      return { ...state, policy: { ...state.policy, ...changes } };
    }
    case "service":
      return {
        ...state,
        services: {
          ...state.services,
          [record.name]: {
            ...(record.phase !== "declared" && own(state.services, record.name)),
            ...record,
          },
        },
      };
    case "tip": {
      const tips = {
        ...state.tips,
        [record.worktree]: { ...own(state.tips, record.worktree), [record.ref]: record },
      };
      let agents = state.agents;
      const branch = record.ref.replace(/^refs\/heads\//, "");
      for (const a of Object.values(agents)) {
        if (a.worktree !== record.worktree) continue;
        const matches = a.branch?.replace(/^refs\/heads\//, "") === branch;
        const handoverBranch = a.attempt.handover ? a.attempt.handover.branch : a.branch;
        const acked = own(state.advisories, `handover:${a.id}`)?.ackedAt;
        const stale =
          a.handover &&
          !a.handover.stale &&
          record.ts >= a.handover.at &&
          handoverBranch?.replace(/^refs\/heads\//, "") === branch &&
          record.from !== record.to &&
          record.to !== a.handover.sha &&
          (acked === undefined || acked < a.handover.at);
        if (matches || stale) {
          if (agents === state.agents) agents = { ...agents };
          agents[a.id] = {
            ...a,
            ...(matches && { tip: record.to }),
            ...(stale && a.handover && { handover: { ...a.handover, stale: true } }),
          };
        }
      }
      return { ...state, tips, agents };
    }
    case "artefact":
      return { ...state, artefacts: { ...state.artefacts, [record.path]: record } };
    case "invariant": {
      if (!("removed" in record))
        return { ...state, invariants: { ...state.invariants, [record.name]: record } };
      const invariants = { ...state.invariants };
      delete invariants[record.name];
      return { ...state, invariants };
    }
    case "decision":
      return { ...state, decisions: { ...state.decisions, [record.id]: record } };
    case "question":
      return { ...state, questions: { ...state.questions, [record.id]: record } };
    case "claim":
      return { ...state, claims: { ...state.claims, [record.id]: { ...record, status: "open" } } };
    case "claim_status": {
      const claim = own(state.claims, record.id);
      return claim
        ? {
            ...state,
            claims: {
              ...state.claims,
              [record.id]: { ...claim, status: record.status, update: record },
            },
          }
        : state;
    }
    case "event": {
      const prev = own(state.advisories, record.key);
      if (prev && prev.state !== "cleared" && prev.state !== "retracted") return state;
      return {
        ...state,
        advisories: {
          ...state.advisories,
          [record.key]: { ...record, state: "raised", episode: (prev?.episode ?? 0) + 1, sends: 0 },
        },
      };
    }
    case "event_state": {
      const prev = own(state.advisories, record.key);
      if (!prev) return state;
      const advisory: Advisory = { ...prev, state: record.state };
      switch (record.state) {
        case "sent":
          if (prev.state === "cleared" && prev.deliveredAt !== undefined) {
            if (prev.retractionSentAt !== undefined) return state;
            advisory.state = "cleared";
            advisory.retractionSentAt = record.ts;
            break;
          }
          if (prev.state !== "raised" && prev.state !== "sent") return state;
          advisory.sends++;
          advisory.sentAt = record.ts;
          if (record.channel) advisory.sentChannel = record.channel;
          break;
        case "delivered":
          if (prev.state === "cleared") {
            if (prev.sentAt === undefined || prev.deliveredAt !== undefined) return state;
            advisory.state = "cleared";
          } else if (prev.state !== "sent" && prev.state !== "raised") return state;
          advisory.deliveredAt = record.ts;
          break;
        case "retracted":
          if (prev.state !== "cleared" || prev.deliveredAt === undefined) return state;
          break;
        case "acked":
          if (prev.state === "cleared" || prev.state === "retracted") advisory.state = prev.state;
          advisory.ackedAt = record.ts;
          break;
        case "cleared":
          if (prev.state === "retracted") return state;
          break;
      }
      return { ...state, advisories: { ...state.advisories, [record.key]: advisory } };
    }
  }
}
