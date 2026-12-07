import type { AgentRecordInput } from "../ledger/records.ts";
import type { Runtime } from "../runtime.ts";

const text = { type: "string" };
const claims = {
  type: "array",
  items: {
    type: "object",
    required: ["kind", "subject"],
    additionalProperties: false,
    properties: {
      kind: { enum: ["unchanged", "measured", "verified", "tested"] },
      subject: text,
      value: { anyOf: [text, { type: "number" }] },
      unit: text,
      paths: { type: "array", items: text },
      base: text,
      evidence: {
        type: "object",
        additionalProperties: false,
        properties: { path: text, line: { type: "number" }, command: text },
      },
    },
  },
};
const common = { summary: text, handoverFile: text, sha: text, claims };
const report =
  'Every number and every "unchanged", "verified" or "tested" statement in the report must appear in claims.';
type Input<K extends AgentRecordInput["type"]> = Omit<
  Extract<AgentRecordInput, { type: K }>,
  "type" | "tip" | "dirty" | "branch"
>;
const result = (text: string, isError = false) => ({
  content: [{ type: "text" as const, text }],
  isError,
});

export async function registerWorkerSignals(rt: Runtime) {
  const defaultInactive = rt.role !== "worker";
  rt.host.registerTool({
    name: "watchdog_checkpoint",
    label: "Watchdog checkpoint",
    defaultInactive,
    description: `Record progress without waking the lead; use handover when ready for review. ${report}`,
    parameters: {
      type: "object",
      required: ["summary"],
      additionalProperties: false,
      properties: common,
    },
    async execute(_id, input: Input<"checkpoint">) {
      rt.appendAgent({ ...input, type: "checkpoint" });
      return result("Checkpoint recorded.");
    },
  });
  rt.host.registerTool({
    name: "watchdog_handover",
    label: "Watchdog hand-over",
    defaultInactive,
    description: `Hand a completed, partial or blocked commit to the lead for review. ${report}`,
    parameters: {
      type: "object",
      required: ["status", "sha", "summary", "claims"],
      additionalProperties: false,
      properties: { ...common, status: { enum: ["complete", "partial", "blocked"] } },
    },
    async execute(_id, input: Input<"handover">) {
      const cwd = rt.cwd;
      const resolved = await rt.git(cwd, ["rev-parse", "--verify", `${input.sha}^{commit}`]);
      if (resolved.code !== 0) return result(`Cannot resolve commit ${input.sha}.`, true);
      const [branch, head, status] = await Promise.all([
        rt.git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
        rt.git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"]),
        rt.git(cwd, ["status", "--porcelain"]),
      ]);
      if (branch.code || head.code || status.code)
        return result("Cannot read the worktree branch, tip or status.", true);
      const sha = resolved.stdout.trim(),
        tip = head.stdout.trim(),
        branchName = branch.stdout.trim();
      rt.appendAgent({
        ...input,
        type: "handover",
        sha,
        tip,
        ...(branchName !== "HEAD" && { branch: branchName }),
        dirty: status.stdout !== "",
      });
      return result(
        sha === tip ? `Handed over ${sha}.` : `Handed over ${sha}, not the branch tip (${tip}).`,
      );
    },
  });
  // Late registration lets omp apply the child's tool restrictions. Never add a name
  // that the host left inactive in a worker.
  if (defaultInactive) {
    const active = rt.host.getActiveTools();
    const remaining = active.filter(
      (name) => name !== "watchdog_checkpoint" && name !== "watchdog_handover",
    );
    if (remaining.length !== active.length) await rt.host.setActiveTools(remaining);
  }
}
