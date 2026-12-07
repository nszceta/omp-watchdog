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
    let pending: string | undefined;
    rt.host.on("session_compact", ({ compactionEntry: { id } }) => {
      const payload = message(id);
      if (!payload) return;
      rt.host.sendMessage(payload, { deliverAs: "nextTurn" });
      rt.appendRun({ type: "digest", compactionId: id, via: "compact" });
      if (pending === id) pending = undefined;
    });
    rt.host.on("before_agent_start", () => {
      pending = undefined;
      const id = rt.host.sessionBoundaryId();
      if (!id) return;
      const payload = message(id);
      if (!payload) return;
      pending = id;
      return { message: { ...payload, details: id } };
    });
    // Preparation may retry or be cancelled. Record the matching input only
    // once the host publishes it, not merely because an agent loop started.
    rt.host.on("message_start", ({ message }) => {
      if (
        pending === undefined ||
        message.role !== "custom" ||
        message.customType !== "omp-watchdog.digest" ||
        message.details !== pending
      )
        return;
      const id = pending;
      pending = undefined;
      if (rt.host.sessionBoundaryId() === id)
        rt.appendRun({ type: "digest", compactionId: id, via: "start" });
    });
  },
};
