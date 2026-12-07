import { join } from "node:path";
import { detectors } from "./detectors/index.ts";
import type { readHostBudgetSettings } from "./host/capabilities.ts";
import { guarded, readSettings, sessionFactory } from "./host/host.ts";
import { defaultPolicy } from "./policy.ts";
import { leadLedger, startLead } from "./roles/lead.ts";
import { createRuntime, git } from "./roles/runtime.ts";
import { startWorker } from "./roles/worker.ts";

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
  return sessionFactory(async (host) => {
    const role = pickRole(host.agent);
    if (!role || !host.artifactsDir) return;
    const settings = await (options.settings ?? readSettings)(host.cwd);
    if (settings.enabled === false) return;
    const now = options.now ?? Date.now;
    const ledgerDir = join(host.artifactsDir, "watchdog");
    const policy = defaultPolicy(settings);
    const lead = role === "lead" ? leadLedger(host, ledgerDir, policy, now) : undefined;
    if (lead)
      host.onDispose(() => {
        lead.scan();
        lead.flush();
      });
    const rt = createRuntime(host, role, { ledgerDir, policy, now, git, ...(lead && { lead }) });
    if (lead) startLead(rt, lead);
    await startWorker(rt, options.budgets);
    for (const detector of detectors)
      if (detector.roles.includes(role)) {
        const stop = guarded(host.report, detector.id, () => detector.start(rt))();
        if (typeof stop === "function") host.onDispose(stop);
      }
    lead?.startObservers();
    lead?.scan();
  });
}

export default createWatchdog();
