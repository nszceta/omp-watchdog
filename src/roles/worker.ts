import { readHostBudgetSettings } from "../host/capabilities.ts";
import type { Fact } from "../ledger/records.ts";
import type { Runtime } from "../runtime.ts";

export async function startWorker(rt: Runtime, readBudgets = readHostBudgetSettings) {
  const { host } = rt;
  const { kind, name, depth, parentId } = host.agent;
  const init = kind === "sub" ? host.sessionInit() : undefined;
  const agentDef = init?.agent ?? name;
  let limits = {};
  if (kind === "sub") {
    try {
      const { softRequestBudget, agentSoftRequestBudget, maxRuntimeMs } = readBudgets(rt.cwd);
      const budget =
        agentSoftRequestBudget[agentDef] ??
        (agentDef === "scout" || agentDef === "sonic"
          ? Math.min(softRequestBudget, 100)
          : softRequestBudget);
      limits = { budget, maxRuntimeMs };
    } catch (error) {
      host.report("read host task budgets", error);
    }
  }
  let location: string[] = [];
  try {
    const refs = await rt.git(rt.cwd, [
      "rev-parse",
      "--show-toplevel",
      "HEAD",
      "--abbrev-ref",
      "HEAD",
    ]);
    if (refs.code === 0) location = refs.stdout.trimEnd().split("\n");
  } catch (error) {
    host.report("read git location", error);
  }
  const [worktree, head, branch] = location;
  rt.appendAgent({
    type: "session",
    kind,
    name,
    agentDef,
    depth,
    cwd: rt.cwd,
    model: host.model,
    sessionFile: host.sessionFile ?? "",
    ...limits,
    ...(parentId && { parentId }),
    ...(worktree && { worktree }),
    ...(head && { head }),
    ...(branch && branch !== "HEAD" && { branch }),
    ...(init?.isolated !== undefined && { isolated: init.isolated }),
  });
  let requests = 0,
    toolCalls = 0;
  let stop: Pick<Fact<"settled">, "stopReason" | "stopDetailsType" | "errorMessage"> | undefined;
  host.on("message_end", ({ message }) => {
    if (message.role !== "assistant") return;
    let calls = 0;
    for (const block of message.content) if (block.type === "toolCall") calls++;
    toolCalls += calls;
    const stopDetailsType = message.stopDetails?.type;
    const common = { stopReason: message.stopReason, ...(stopDetailsType && { stopDetailsType }) };
    stop = {
      ...common,
      ...(message.errorMessage && { errorMessage: message.errorMessage.slice(0, 300) }),
    };
    rt.appendAgent({ type: "request", n: ++requests, ...common, toolCalls: calls });
  });
  host.on("agent_end", (event) => {
    if (event.willContinue) return;
    rt.appendAgent({
      type: "settled",
      ...(stop ?? { stopReason: "stop" }),
      requests,
      toolCalls,
      awaitingAsyncWork: event.awaitingAsyncWork ?? false,
    });
  });
  rt.onToolCall(({ toolName, toolCallId }) => {
    if (toolName === "bash" || toolName === "eval")
      rt.appendAgent({ type: "exec", tool: toolName, toolCallId, phase: "start", cwd: rt.cwd });
  });
  rt.onToolResult(({ toolName, toolCallId, input, isError }) => {
    if (toolName === "bash" || toolName === "eval")
      rt.appendAgent({
        type: "exec",
        tool: toolName,
        toolCallId,
        phase: "end",
        cwd: rt.cwd,
        isError,
      });
    if (isError || (toolName !== "edit" && toolName !== "write")) return;
    const paths = toolName === "edit" ? input.paths : [input.path];
    if (Array.isArray(paths))
      for (const path of paths)
        if (typeof path === "string")
          rt.appendAgent({ type: "write", tool: toolName, toolCallId, path });
  });
}
