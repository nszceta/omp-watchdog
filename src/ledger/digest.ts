import type { LedgerRecord } from "./records.ts";
import type { Advisory, AgentState, LedgerState } from "./reducer.ts";

const LIMIT = 5;
function clock(at: number) {
  return new Date(at).toISOString().slice(11, 19);
}
function agentLine(a: AgentState) {
  const facts = [`${a.requests}${a.budget === undefined ? "" : `/${a.budget}`} req`];
  if (a.tip) facts.push(`tip ${a.tip.slice(0, 7)}`);
  if (a.checkpoint)
    facts.push(`checkpoint ${a.checkpoint.sha?.slice(0, 7) ?? clock(a.checkpoint.at)}`);
  const file = a.attempt.handover?.handoverFile ?? a.checkpoint?.handoverFile;
  if (file) facts.push(`hand-over ${file}`);
  return `${a.id} ${a.state}${a.stop ? ` ${a.stop.reason} ${clock(a.stop.at).slice(0, 5)}` : ""} (${facts.join(", ")})`;
}

// Index only section membership, not another copy of ledger facts. A changed row
// updates its membership in O(1); rendering reads at most LIMIT rows per section.
export function indexDigest(initial: LedgerState) {
  function group<T>(
    rows: (s: LedgerState) => Record<string, T>,
    show: (row: T, s: LedgerState) => boolean = () => true,
  ) {
    const ids = new Set<string>();
    function update(s: LedgerState, id: string) {
      const table = rows(s);
      const row = Object.hasOwn(table, id) ? table[id] : undefined;
      if (row && show(row, s)) ids.add(id);
      else ids.delete(id);
    }
    for (const id in rows(initial)) update(initial, id);
    return {
      ids,
      update,
      sample(s: LedgerState, items: string[], format: (row: T) => string) {
        const table = rows(s);
        for (const id of ids) {
          if (items.length === LIMIT) break;
          const row = table[id];
          if (row) {
            const text = format(row).replace(/\s+/g, " ").trim();
            items.push(text.length <= 180 ? text : `${text.slice(0, 179)}…`);
          }
        }
      },
    };
  }
  const agents = group((s) => s.agents);
  const handovers = group(
    (s) => s.agents,
    (a, s) =>
      !!a.handover && (s.advisories[`handover:${a.id}`]?.ackedAt ?? -Infinity) < a.handover.at,
  );
  const claims = group(
    (s) => s.claims,
    (c) => c.status === "open" || c.status === "contradicted",
  );
  const decisions = group((s) => s.decisions),
    questions = group(
      (s) => s.questions,
      (q) => q.state === "open",
    ),
    services = group((s) => s.services),
    invariants = group((s) => s.invariants);
  const open = (e: Advisory) =>
    e.state !== "cleared" && e.state !== "retracted" && e.state !== "acked";
  const advisoryGroup = (show: (e: Advisory) => boolean) =>
    group(
      (s) => s.advisories,
      (e) => open(e) && show(e),
    );
  const violations = advisoryGroup((e) => e.name === "invariant_violated"),
    stale = advisoryGroup((e) => e.name === "stale_artefact"),
    overlap = advisoryGroup((e) => e.name === "path_overlap" || e.name === "worktree_shared");
  const delivered = advisoryGroup((e) => e.state === "delivered"),
    pending = advisoryGroup((e) => e.class !== "ledger" && e.state !== "delivered");
  const advice = [violations, stale, overlap, delivered, pending];
  return {
    update(s: LedgerState, records: readonly LedgerRecord[]) {
      let changed = false;
      for (const r of records) {
        if ("agentId" in r || ("agent" in r && r.type !== "claim")) {
          const id = "agentId" in r ? r.agentId : r.agent;
          agents.update(s, id);
          handovers.update(s, id);
        } else
          switch (r.type) {
            case "claim":
            case "claim_status":
              claims.update(s, r.id);
              break;
            case "decision":
              decisions.update(s, r.id);
              break;
            case "question":
              questions.update(s, r.id);
              break;
            case "service":
              services.update(s, r.name);
              break;
            case "invariant":
              invariants.update(s, r.name);
              break;
            case "event":
            case "event_state":
              for (const g of advice) g.update(s, r.key);
              if (r.key.startsWith("handover:"))
                handovers.update(s, r.key.slice("handover:".length));
              break;
            case "tip":
              break; // May change visible agent tips/staleness, not membership.
            default:
              continue;
          }
        changed = true;
      }
      return changed;
    },
    render(s: LedgerState, now: number) {
      const lines: string[] = [],
        items: string[] = [];
      function end(label: string, count: number) {
        if (!count) return;
        if (count > items.length) items.push(`+${count - items.length} more`);
        lines.push(`${label}: ${items.join(" · ")}`);
        items.length = 0;
      }
      agents.sample(s, items, agentLine);
      end("agents", agents.ids.size);
      handovers.sample(s, items, (a) => {
        const h = a.handover;
        return h ? `${a.id} ${h.status} ${h.sha.slice(0, 7)}${h.stale ? " (stale)" : ""}` : a.id;
      });
      end("handover", handovers.ids.size);
      claims.sample(s, items, (c) => `${c.status} ${c.id} ${c.subject}`);
      end("claims", claims.ids.size);
      decisions.sample(s, items, (d) => `${d.id} ${d.text}`);
      end("decisions", decisions.ids.size);
      questions.sample(s, items, (q) => `${q.id} ${q.text}`);
      end("questions", questions.ids.size);
      services.sample(
        s,
        items,
        (v) =>
          `${v.name}${v.port === undefined ? "" : ` :${v.port}`} ${v.state ?? v.phase}${v.reachable === undefined ? "" : v.reachable ? " reachable" : " unreachable"}${v.exitCode === undefined ? "" : ` code ${v.exitCode}`}`,
      );
      end("services", services.ids.size);
      invariants.sample(
        s,
        items,
        (i) => `${i.name} ${i.op} ${i.value}${i.unit ? ` ${i.unit}` : ""}`,
      );
      violations.sample(s, items, (e) => {
        const p = e.payload as Record<string, unknown>;
        return `${p.name ?? e.key} violation (${p.agentId}, ${p.observed})`;
      });
      end("invariants", invariants.ids.size + violations.ids.size);
      stale.sample(s, items, (e) => {
        const p = e.payload as {
          path?: string;
          cause?: string;
          newer?: { path?: string; tip?: string };
        };
        const newer = p.newer?.path ?? p.newer?.tip;
        return `${p.path ?? e.key} ${p.cause ?? "stale"}${newer ? ` by ${newer}` : ""}`;
      });
      end("stale", stale.ids.size);
      overlap.sample(s, items, (e) => {
        const p = e.payload as Record<string, unknown>;
        return `${p.path ?? p.worktree ?? e.key} shared by ${Array.isArray(p.agents) ? p.agents.join(", ") : "multiple agents"}`;
      });
      end("overlap", overlap.ids.size);
      if (delivered.ids.size || pending.ids.size)
        lines.push(`advisories: ${delivered.ids.size} delivered · ${pending.ids.size} pending`);
      if (lines.length) {
        // Relative to the session artifacts directory, including after /move.
        lines.unshift(`<watchdog-digest at="${clock(now)}" state="watchdog/state.json">`);
        lines.push("</watchdog-digest>");
      }
      return lines;
    },
  };
}
export function renderDigest(state: LedgerState, now: number): string[] {
  return indexDigest(state).render(state, now);
}
