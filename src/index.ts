import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent";

/**
 * The role an agent session plays (DESIGN §5): the main session leads, every spawned session is
 * a worker, and the advisor gets neither.
 */
export function pickRole(agent: { kind: "main" | "sub"; id: string }): "lead" | "worker" | null {
  if (agent.kind === "main") return "lead";
  return agent.id === "advisor" ? null : "worker";
}

const watchdog: ExtensionFactory = (pi) => {
  pi.on("session_start", (_event, ctx) => {
    pickRole(ctx.agent);
  });
};

export default watchdog;
