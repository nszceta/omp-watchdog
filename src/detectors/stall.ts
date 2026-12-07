import { statSync } from "node:fs";
import type { Detector } from "../runtime.ts";

export const stall: Detector = {
  id: "stall",
  roles: ["lead"],
  start(rt) {
    rt.clear(`stalled:${rt.agentId}`);
    rt.every(rt.state().policy.tickSeconds, () => {
      const { agents, advisories, policy } = rt.state();
      const now = rt.now();
      const threshold = policy.stallMinutes * 60_000;
      for (const agent of Object.values(agents)) {
        if (agent.id === rt.agentId) continue;
        const key = `stalled:${agent.id}`;
        let at = agent.lastActivityAt;
        if (agent.state === "running" && now - at >= threshold) {
          const file = agent.session?.sessionFile || agent.attempt.lifecycle?.sessionFile;
          if (file) at = Math.max(at, statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? at);
        }
        if (agent.state !== "running" || now - at < threshold) {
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
            minutes: Math.floor((now - at) / 60_000),
            ...(currentTool && { currentTool }),
          },
        });
      }
    });
  },
};
