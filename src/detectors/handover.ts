import type { Detector } from "../runtime.ts";

export const handover: Detector = {
  id: "handover",
  roles: ["lead"],
  start(rt) {
    rt.onRecords((records, state, changes) => {
      // A replay batch may contain facts AND the events the former lead already wrote.
      // The writer's sequence, unlike a timestamp or a sha, identifies an individual fact.
      const represented = new Map<string, number>();
      for (const [index, row] of records.entries()) {
        if (row.type !== "checkpoint" && row.type !== "handover") continue;
        const key = `${row.type}:${row.agent}`;
        const payload = state.advisories[key]?.payload;
        if (
          payload &&
          "factSeq" in payload &&
          typeof payload.factSeq === "number" &&
          row.seq <= payload.factSeq
        )
          represented.set(key, index);
      }
      let transition = 0;
      for (const [index, row] of records.entries()) {
        const change = changes[transition];
        if (change?.record === row) {
          transition++;
          const key = `handover:${change.agentId}`;
          if (
            change.before?.state !== "running" &&
            change.after.state === "running" &&
            index > (represented.get(key) ?? -1)
          )
            rt.clear(key);
        }
        if (
          row.type === "event_state" &&
          row.state === "acked" &&
          row.key.startsWith("handover:") &&
          rt.state().advisories[row.key]?.state === "acked"
        )
          rt.clear(row.key);
        if (row.type !== "checkpoint" && row.type !== "handover") continue;
        const key = `${row.type}:${row.agent}`;
        if (index <= (represented.get(key) ?? -1)) continue;
        const { type, agent, seq, ts: _ts, v: _v, ...signal } = row;
        rt.clear(key);
        rt.raise({
          name: type,
          subject: agent,
          class: type === "checkpoint" ? "ledger" : "wake",
          payload: { agentId: agent, factSeq: seq, ...signal },
        });
      }
    });
  },
};
