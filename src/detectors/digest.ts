import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { indexDigest } from "../ledger/digest.ts";
import type { Detector } from "../runtime.ts";

export const digest: Detector = {
  id: "digest",
  roles: ["lead"],
  start(rt) {
    const path = join(rt.ledgerDir, "digest.md");
    let previous: string | undefined;
    try {
      previous = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const index = indexDigest(rt.state());
    let lines = previous ? previous.trimEnd().split("\n") : [];
    function refresh() {
      const next = index.render(rt.state(), rt.now());
      const text = next.length ? `${next.join("\n")}\n` : "";
      // The timestamp means last content change, not last poll or lead restart.
      const timestamp = /^<watchdog-digest at="\d\d:\d\d:\d\d"/;
      if (previous !== undefined && previous.replace(timestamp, "") === text.replace(timestamp, ""))
        return;
      writeFileSync(`${path}.tmp`, text);
      renameSync(`${path}.tmp`, path);
      previous = text;
      lines = next;
    }
    refresh();
    rt.onRecords((records) => {
      if (index.update(rt.state(), records)) refresh();
    });
    function message(id: string) {
      const run = rt.state().run;
      if (run.digest?.compactionId === id || (run.digestIds && Object.hasOwn(run.digestIds, id)))
        return;
      if (lines.length)
        return {
          customType: "omp-watchdog.digest",
          content: lines.join("\n"),
          display: false,
          attribution: "agent" as const,
        };
    }
    rt.host.on("session.compacting", () => {
      // No boundary entry exists yet. A failed/cancelled attempt records nothing.
      if (lines.length) return { context: lines };
    });
    rt.host.on("session_compact", ({ compactionEntry: { id } }) => {
      const payload = message(id);
      if (!payload) return;
      rt.host.sendMessage(payload, { deliverAs: "nextTurn" });
      rt.appendRun({ type: "digest", compactionId: id, via: "compact" });
    });
    rt.host.on("before_agent_start", () => {
      const id = rt.host.sessionBoundaryId();
      if (!id) return;
      const payload = message(id);
      if (!payload) return;
      rt.appendRun({ type: "digest", compactionId: id, via: "start" });
      return { message: payload };
    });
  },
};
