import { join } from "node:path";
import { isSessionOff, registerWatchdogCommand } from "./commands/watchdog.ts";
import { detectors } from "./detectors/index.ts";
import type { readHostBudgetSettings } from "./host/capabilities.ts";
import { guarded, readSettings, sessionFactory } from "./host/host.ts";
import { defaultPolicy } from "./policy.ts";
import { leadLedger, startLead } from "./roles/lead.ts";
import { createRuntime, git } from "./roles/runtime.ts";
import { startWorker, type WorkerState } from "./roles/worker.ts";
import type { Runtime } from "./runtime.ts";

/**
 * The role an agent session plays (DESIGN §5): the main session leads, every spawned session is
 * a worker, and the advisor gets neither.
 */
export function pickRole(agent: { kind: "main" | "sub"; id: string }): "lead" | "worker" | null {
  if (agent.id === "advisor") return null;
  return agent.kind === "main" ? "lead" : "worker";
}

export function createWatchdog(
  options: {
    settings?: typeof readSettings;
    budgets?: typeof readHostBudgetSettings;
    now?: () => number;
  } = {},
) {
  // Registration slots have extension lifetime, even when the host switches sessions.
  // Only restore a tool this plugin itself removed, never override a restricted tool list.
  const restoreTool = new WeakSet<Runtime["host"]["registerTool"]>();
  return sessionFactory<{ rt: Runtime; worker: WorkerState }>(async (host, refresh, previous) => {
    const role = pickRole(host.agent);
    if (!role || !host.artifactsDir) return;
    const settings = await (options.settings ?? readSettings)(host.cwd);
    if (settings.enabled === false) return;
    const now = options.now ?? Date.now;
    const ledgerDir = join(host.artifactsDir, "watchdog");
    if (role === "lead" && isSessionOff(ledgerDir)) {
      const active = host.getActiveTools();
      if (active.includes("watchdog")) {
        await host.setActiveTools(active.filter((name) => name !== "watchdog"));
        restoreTool.add(host.registerTool);
      }
      registerWatchdogCommand(
        host,
        ledgerDir,
        undefined,
        detectors.filter((d) => d.roles.includes(role)).map((d) => d.id),
      );
      return;
    }
    if (role === "worker") {
      const active = host.getActiveTools();
      if (active.includes("watchdog"))
        await host.setActiveTools(active.filter((name) => name !== "watchdog"));
    }
    const policy = defaultPolicy(settings);
    const relocated = () => refresh()?.then((role) => role?.rt);
    const lead = role === "lead" ? leadLedger(host, ledgerDir, policy, now, relocated) : undefined;
    if (lead)
      host.onDispose(() => {
        if (!host.active) return;
        lead.scan();
        lead.flush();
      });
    const rt = createRuntime(host, role, {
      ledgerDir,
      policy,
      now,
      git,
      refresh: relocated,
      ...(lead && { lead }),
    });
    if (lead) startLead(rt, lead);
    const worker = await startWorker(rt, options.budgets, previous?.worker);
    for (const detector of detectors)
      if (detector.roles.includes(role)) {
        const stop = guarded(host.report, detector.id, () => detector.start(rt))();
        if (typeof stop === "function") host.onDispose(stop);
      }
    if (role === "lead" && restoreTool.delete(host.registerTool)) {
      const active = host.getActiveTools();
      if (!active.includes("watchdog")) await host.setActiveTools([...active, "watchdog"]);
    }
    lead?.startObservers();
    lead?.scan();
    return { rt, worker };
  });
}

export default createWatchdog();
