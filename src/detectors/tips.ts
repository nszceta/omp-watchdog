import type { Detector } from "../runtime.ts";

export const tips: Detector = {
  id: "tips",
  roles: ["lead"],
  start(rt) {
    let lastCwd: string | undefined;
    let leadRoot: string | undefined;
    async function gitAt(cwd: string, args: string[]) {
      try {
        return await rt.git(cwd, args);
      } catch (error) {
        // Unlike a non-repository (git exits non-zero), a removed worktree
        // can fail at spawn, before git even runs. Skip only that worktree.
        const { code } = error as NodeJS.ErrnoException;
        if (code !== "ENOENT" && code !== "ENOTDIR") rt.host.report(`git in ${cwd}`, error);
        return undefined;
      }
    }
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
      if (lastCwd !== cwd) {
        if (roots.has(cwd)) leadRoot = cwd;
        else if (lead?.worktree && lead.session?.cwd === cwd) leadRoot = lead.worktree;
        else {
          const root = await gitAt(cwd, ["rev-parse", "--show-toplevel"]);
          if (!rt.host.active) return;
          // If it isn't a repository yet, a future git init at cwd is still visible.
          leadRoot = root?.code === 0 ? root.stdout.trimEnd() : cwd;
        }
        lastCwd = cwd;
      }
      if (leadRoot && !roots.has(leadRoot)) roots.set(leadRoot, new Map());
      for (const [worktree, owners] of roots) {
        const refs = await gitAt(worktree, [
          "for-each-ref",
          "--format=%(refname) %(objectname)",
          "refs/heads",
        ]);
        if (!rt.host.active) return;
        if (refs?.code !== 0) continue;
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
