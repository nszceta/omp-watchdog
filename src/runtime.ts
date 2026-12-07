// biome-ignore-all lint/suspicious/noConfusingVoidType: The runtime contract accepts callbacks that return no value.
import type { Host } from "./host/host.ts";
import type { AgentRecordInput, LedgerRecord, RunRecordInput } from "./ledger/records.ts";
import type { AgentState, LedgerState } from "./ledger/reducer.ts";

export type Role = "lead" | "worker";
export interface ToolCallFact {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
}
export interface ToolResultFact extends ToolCallFact {
  isError: boolean;
  details: unknown;
}
export interface EventInput {
  name: string;
  subject: string;
  class: "wake" | "note" | "ledger";
  payload: object;
}

/** A state/stop transition within a (possibly multi-record) reduction batch. */
export interface AgentChange {
  agentId: string;
  record: LedgerRecord;
  before: AgentState | undefined;
  after: AgentState;
}

export interface Detector {
  id: string;
  roles: readonly Role[];
  start(rt: Runtime): void | (() => void);
}

export interface Runtime {
  readonly role: Role;
  readonly agentId: string;
  readonly cwd: string;
  readonly ledgerDir: string;
  readonly host: Host;
  now(): number;
  state(): LedgerState;
  appendAgent(record: AgentRecordInput): void;
  git(cwd: string, args: readonly string[]): Promise<{ code: number; stdout: string }>;
  onToolCall(fn: (call: ToolCallFact) => string | void | Promise<string | void>): void;
  onToolResult(fn: (result: ToolResultFact) => string | void | Promise<string | void>): void;
  onReply(fn: (reply: { text: string }) => string | void | Promise<string | void>): void;
  // Lead role only; each throws in the worker role.
  appendRun(record: RunRecordInput): void;
  raise(event: EventInput): void;
  clear(key: string): void;
  onRecords(
    fn: (
      records: readonly LedgerRecord[],
      state: LedgerState,
      changes: readonly AgentChange[],
    ) => void,
  ): void;
  // Available in both roles; ticks share the session interval.
  every(seconds: number, fn: () => void | Promise<void>): void;
}
