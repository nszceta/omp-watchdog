import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type * as Irc from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { RunPolicy } from "../policy.ts";

export type CapabilityStatus = { status: "available" | "degraded" | "missing"; reason?: string };
export type CapabilityName =
  | "subagent_bus"
  | "nested_bus"
  | "self_steer"
  | "stop_details"
  | "host_budget_settings"
  | "worker_timers"
  | "compaction_note"
  | "message_agent";

// The compiled host's optional SDK subpaths are asynchronous modules; bind them
// once so the per-session capability check remains synchronous.
const budgetModules = await Promise.all([
  import("@oh-my-pi/pi-coding-agent/config/settings"),
  import("@oh-my-pi/pi-coding-agent/task/settings"),
]).then(
  ([scope, handles]) => ({ scope, handles }),
  (error: unknown) => ({ error }),
);

export function readHostBudgetSettings(cwd: string) {
  if ("error" in budgetModules) throw budgetModules.error;
  const { scope, handles } = budgetModules;
  const settings = scope.findScopedSettings(cwd);
  if (!settings) throw new Error("No active omp settings for this session");
  return {
    softRequestBudget: handles.cfgTaskSoftRequestBudget.get(settings),
    agentSoftRequestBudget: handles.cfgTaskAgentSoftRequestBudget.get(settings),
    maxRuntimeMs: handles.cfgTaskMaxRuntimeMs.get(settings),
  };
}

function surface(present: boolean, reason: string): CapabilityStatus {
  return present ? { status: "available" } : { status: "missing", reason };
}

const ircAccess = new WeakMap<ExtensionAPI, CapabilityStatus>();

/** Call once with the session's resolved plugin setting (and again if it changes).
 * The standalone host's module resolver is asynchronous. Never import the private
 * module on the normal, opt-out path, and never send anything just to run doctor. */
export async function probeUnsupportedHostAccess(
  pi: ExtensionAPI,
  setting: RunPolicy["unsupportedHostAccess"],
  load = () => import("@oh-my-pi/pi-coding-agent/irc/bus"),
): Promise<typeof Irc.IrcBus | undefined> {
  if (setting !== "on") {
    ircAccess.set(pi, { status: "missing", reason: "unsupportedHostAccess is off" });
    return undefined;
  }
  try {
    const { IrcBus } = await load();
    if (typeof IrcBus?.global !== "function") throw new Error("No IrcBus.global");
    ircAccess.set(pi, {
      status: "degraded",
      reason: "Private bus loaded; shared instance unverified without a live recipient",
    });
    return IrcBus;
  } catch (error) {
    ircAccess.set(pi, { status: "missing", reason: `Cannot load host IRC bus: ${error}` });
    return undefined;
  }
}

export function probeCapabilities(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  readBudgets = readHostBudgetSettings,
): Record<CapabilityName, CapabilityStatus> {
  const bus = typeof pi.events?.on === "function";
  const hooks = typeof pi.on === "function";
  let budgets: CapabilityStatus;
  if (typeof ctx.cwd !== "string")
    budgets = { status: "missing", reason: "No session cwd for scoped budget settings" };
  else {
    try {
      readBudgets(ctx.cwd);
      budgets = { status: "available" };
    } catch (error) {
      budgets = { status: "missing", reason: `Cannot read omp budget settings: ${error}` };
    }
  }
  return {
    subagent_bus: surface(bus, "No pi.events.on"),
    nested_bus: {
      status: "missing",
      reason: bus
        ? "On the supported hosts nested subagent frames reach their parent session only (docs/host-contract.md)"
        : "No pi.events.on",
    },
    self_steer: surface(typeof pi.sendUserMessage === "function", "No pi.sendUserMessage"),
    stop_details: surface(hooks, "No message_end hook"),
    host_budget_settings: budgets,
    worker_timers: surface(
      typeof ctx.setInterval === "function" && typeof ctx.clearTimer === "function",
      "No managed interval surface",
    ),
    compaction_note: surface(
      hooks && typeof pi.sendMessage === "function",
      "No session_compact hook or pi.sendMessage",
    ),
    message_agent: ircAccess.get(pi) ?? {
      status: "missing",
      reason: "Not yet probed; call probeUnsupportedHostAccess with the session's setting",
    },
  };
}
