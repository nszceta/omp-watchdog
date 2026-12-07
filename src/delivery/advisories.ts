import { join } from "node:path";
import { guarded } from "../host/host.ts";
import type { Advisory } from "../ledger/reducer.ts";
import type { Runtime } from "../runtime.ts";
import { customType, type EventDetails, registerRenderer, send } from "./channel.ts";
import { wakeBucket } from "./rate.ts";

export function startDelivery(rt: Runtime) {
  const log = join(rt.ledgerDir, "run.jsonl");
  const start = rt.now();
  const { policy } = rt.state();
  const tickMs = policy.tickSeconds * 1000;
  const tick = (at: number) => Math.floor((at - start) / tickMs);
  const takeWake = wakeBucket(start, policy);
  // Indexes of keys, not copies of advisory state. Rebuilt from the snapshot on activation.
  const ready = new Set<string>();
  const awaiting = new Set<string>();
  const turnAfterNote = new Map<string, number>();
  let leaf: string | undefined;
  let scan: { head: string; next: string } | undefined;
  function classify(a: Advisory) {
    // Inline and ledger facts are already reported elsewhere. Never enqueue, retry or retract them.
    const message = a.class === "wake" || a.class === "note";
    if (
      message &&
      (a.state === "raised" ||
        (a.state === "cleared" &&
          a.ackedAt === undefined &&
          a.deliveredAt !== undefined &&
          a.retractionSentAt === undefined))
    ) {
      ready.add(a.key);
    } else ready.delete(a.key);
    if (
      message &&
      (a.state === "sent" ||
        (a.state === "cleared" &&
          a.sentAt !== undefined &&
          (a.deliveredAt === undefined || a.retractionSentAt !== undefined)))
    )
      awaiting.add(a.key);
    else awaiting.delete(a.key);
    if (a.state !== "sent") turnAfterNote.delete(a.key);
  }
  function dispatch(keys: Iterable<string>) {
    const notes: Advisory[] = [],
      wakes: Advisory[] = [];
    let freshWakeAllowed: boolean | undefined;
    for (const key of keys) {
      const a = rt.state().advisories[key];
      if (!a || a.class === "inline" || a.class === "ledger") continue;
      if (a.state === "sent") {
        if (a.sends >= 3 || a.sentAt === undefined) continue;
        const note = (a.sentChannel ?? a.class) === "note";
        const since = note ? turnAfterNote.get(key) : a.sentAt;
        if (since === undefined || tick(rt.now()) - tick(since) < 2) continue;
        // Never turn a withheld wake into a second triggerTurn.
        (note || rt.host.isIdle() ? notes : wakes).push(a);
      } else if (a.state === "raised") {
        if (a.class === "wake") {
          freshWakeAllowed ??= takeWake(rt.now(), rt.state().policy);
          (freshWakeAllowed ? wakes : notes).push(a);
        } else notes.push(a);
      } else if (
        a.state === "cleared" &&
        a.deliveredAt !== undefined &&
        a.retractionSentAt === undefined
      )
        notes.push(a);
    }
    if (!awaiting.size && (wakes.length || notes.length)) {
      // With no outstanding sends, nothing already in the session can be our next receipt.
      leaf = rt.host.sessionLeafId();
      scan = undefined;
    }
    if (wakes.length) send(rt, log, wakes, "wake");
    if (notes.length) send(rt, log, notes, "note");
  }
  let scheduled = false;
  const drain = guarded(rt.host.report, "deliver advisories", () => {
    scheduled = false;
    if (rt.host.active) dispatch(ready);
  });
  function schedule() {
    if (!scheduled && ready.size) {
      scheduled = true;
      queueMicrotask(drain);
    }
  }
  function observe(details: unknown) {
    const receipt = details as EventDetails | undefined;
    if (!Array.isArray(receipt?.events)) return;
    for (const { key, seq, ts, retraction } of receipt.events) {
      const a = rt.state().advisories[key];
      // Key, line and timestamp name one event record wherever the host moves the ledger,
      // and across a restart; the retraction bit tells its two deliveries apart.
      if (a?.seq !== seq || a.ts !== ts || !awaiting.has(key)) continue;
      if (retraction ? a.retractionSentAt === undefined : a.deliveredAt !== undefined) continue;
      rt.appendRun({ type: "event_state", key, state: retraction ? "retracted" : "delivered" });
    }
  }
  function observeEntries() {
    const tip = rt.host.sessionLeafId();
    if (!awaiting.size) {
      leaf = tip;
      scan = undefined;
      return true;
    }
    let head = scan?.head ?? tip;
    if (!head || head === leaf) return true;
    let since = Infinity;
    for (const key of awaiting) {
      const a = rt.state().advisories[key];
      // A custom entry keeps the message timestamp, which may precede the sent record.
      if (a) since = Math.min(since, a.ts);
    }
    // Use monotonic elapsed time for CPU work, not the ledger clock or a pages-per-tick limit.
    const deadline = performance.now() + 5;
    do {
      const batch = rt.host.customMessageEntries(customType, since, scan?.next ?? head, leaf);
      for (const details of batch.details) observe(details);
      if (!awaiting.size) {
        leaf = tip;
        scan = undefined;
        return true;
      }
      if (batch.next) scan = { head, next: batch.next };
      else {
        leaf = head;
        scan = undefined;
        if (!tip || head === tip) return true;
        head = tip;
      }
    } while (performance.now() < deadline);
    return false;
  }
  registerRenderer(rt);
  rt.host.on("message_end", ({ message }) => {
    if (message.role === "custom" && message.customType === customType) observe(message.details);
  });
  rt.host.on("agent_start", () => {
    observeEntries();
    for (const key of awaiting) {
      const a = rt.state().advisories[key];
      if (a?.state === "sent" && (a.sentChannel ?? a.class) === "note" && !turnAfterNote.has(key))
        turnAfterNote.set(key, rt.now());
    }
  });
  rt.onRecords((records) => {
    for (const r of records) {
      if (r.type !== "event" && r.type !== "event_state") continue;
      const a = rt.state().advisories[r.key];
      if (a) classify(a);
      if (r.type === "event_state" && r.state === "sent") turnAfterNote.delete(r.key);
    }
    schedule();
  });
  for (const a of Object.values(rt.state().advisories)) classify(a);
  schedule();
  rt.every(policy.tickSeconds, () => {
    // A receipt may still be on an older page (or newly appended above our scan head).
    if (observeEntries()) dispatch(awaiting);
  });
}
