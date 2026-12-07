import type { Detector } from "../runtime.ts";

export const tips: Detector = {
  id: "tips",
  roles: ["lead"],
  start(rt) {
    rt.every(rt.state().policy.tickSeconds, async () => {
      if (!rt.host.active) return;
      const { agents } = rt.state();
      const roots = new Map<string, Map<string, string>>();
      for (const agent of Object.values(agents)) {
        if (!agent.worktree) continue;
        let owners = roots.get(agent.worktree);
        if (!owners) {
          owners = new Map();
          roots.set(agent.worktree, owners);
        }
        if (agent.branch) owners.set(agent.branch.replace(/^refs\/heads\//, ""), agent.id);
      }
      const lead = agents[rt.agentId];
      const cwd = rt.cwd;
      if (!roots.has(cwd) && !(lead?.worktree && lead.session?.cwd === cwd)) {
        // cwd can be below the root after /move. -C also turns a vanished
        // directory into a non-zero git result rather than a spawn failure.
        const root = await rt.git(process.cwd(), ["-C", cwd, "rev-parse", "--show-toplevel"]);
        if (!rt.host.active) return;
        const worktree = root.stdout.trimEnd();
        if (root.code === 0 && !roots.has(worktree)) roots.set(worktree, new Map());
      }
      for (const [worktree, owners] of roots) {
        const refs = await rt.git(process.cwd(), [
          "-C",
          worktree,
          "for-each-ref",
          "--format=%(refname) %(objectname)",
          "refs/heads",
        ]);
        if (!rt.host.active) return;
        if (refs.code !== 0) continue;
        const previous = rt.state().tips[worktree];
        const seen = new Set<string>();
        function record(ref: string, to: string) {
          const from = previous?.[ref]?.to;
          if (from === to) return;
          // A first sighting is a durable baseline, not a move (nor a stale handover).
          rt.appendRun({ type: "tip", worktree, ref, from: from ?? to, to });
          if (from === undefined) return;
          const subject = `${worktree}:${ref}`;
          const agentId = owners.get(ref.slice("refs/heads/".length));
          rt.clear(`tip_moved:${subject}`);
          rt.raise({
            name: "tip_moved",
            subject,
            class: "note",
            payload: { worktree, ref, from, to, ...(agentId && { agentId }) },
          });
        }
        for (const line of refs.stdout.trimEnd().split("\n")) {
          if (!line) continue;
          const separator = line.indexOf(" ");
          const ref = line.slice(0, separator);
          seen.add(ref);
          record(ref, line.slice(separator + 1));
        }
        if (previous) for (const ref in previous) if (!seen.has(ref)) record(ref, "");
      }
    });
  },
};
