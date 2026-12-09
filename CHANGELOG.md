# Changelog

## Unreleased

### Fixed

- A note is no longer re-sent while the host holds it for the next turn. A `nextTurn` message is
  queued and injected with the next user prompt, so an autonomous lead kept resending it on later
  turns; every queued copy arrived together, and one `stall_justified` was sent two or three times.
  Wakes still retry, because a withheld wake can otherwise be lost.

### Changed

- A branch tip that moves is no longer delivered as a `tip_moved` note; the move still updates the
  status tip and marks a pending hand-over stale. A commit on any tracked worktree used to add one
  message to the lead's context per tick.
- A delivered notice renders as one readable line per event
  (`In1Router stopped: completed (113/200 requests)`, `TapRelief needs 10 more min: …`) instead of
  the raw advisory key.

## 0.1.2

### Fixed

- A finished subagent whose parked session the host rebuilt without running a turn, as it does when
  the user focuses the agent, no longer counts as running again. Its lead no longer gets a `stalled`
  wake for it once the stall window passes, and the rebuild no longer clears its stop notice or an
  unacknowledged hand-over. A worker now records a `started` fact when a turn begins; that fact, a
  request or a host frame revives a stopped agent, and a session activation alone does not. A ledger
  saved by 0.1.1 is rebuilt from its logs on first load, so a session that already got such a wake
  sees it retracted.

## 0.1.1

No change to the plugin's behaviour.

### Changed

- The real-host scripts default to the DeepSeek flash model, so a smoke costs cents; set
  `WATCHDOG_SMOKE_MODEL` to run them on another model.
- The stall smoke asks at fifteen seconds rather than sixty. The host backgrounds a call after a
  minute, so the child's silence never reached the old threshold and the smoke passed or failed by
  timing; its child is now also told not to spend its turn on a no-op `wait`.
- The host contract was regenerated under the new model. Every row reproduces; one trailing
  observation changed, the keys the host's `edit` call carries.

## 0.1.0

First release. Distributed through the `nszceta/omp-plugins` catalogue, licensed GPL-3.0-or-later.

### Added

- A durable ledger beside the session: one append-only file per agent, one per run, and a snapshot,
  reduced on every read so a lead restart or a compaction loses nothing.
- The stall workflow: a subagent silent for `stallMinutes` (default 5) is asked in its own session
  to call `watchdog_justify` with a reason and a number of minutes; the claim reaches the lead as a
  `stall_justified` note and a `stalled` wake follows two minutes later when nothing covers the
  agent.
- Stop notices for every subagent, classified as `handover`, `completed`, `no_work`, `budget`,
  `runtime_limit`, `refused`, `error`, `aborted` or `crashed`, with the requests spent, the branch
  tip and the worker's hand-over excerpt. Notices are inline, a note or a wake depending on what the
  host will already deliver, and are never repeated after a restart.
- `watchdog_handover` and `watchdog_checkpoint` worker tools. A hand-over records a resolvable
  commit, the branch, the tip and the dirty state, and wakes the lead; a checkpoint is recorded
  without waking anyone.
- A claim list on both worker tools, so every number and every "unchanged", "verified" or "tested"
  statement is recorded with the agent that declared it.
- Branch-tip tracking per known worktree with a `tip_moved` event naming the owning agent.
- Service tracking for named `bash` processes and launch-completion daemons, with TCP and working
  directory probes, `service_unreachable` wakes and recorded exits.
- A compact digest injected before each agent start and after every compaction.
- The lead's `watchdog` tool (`status`, `decision`, `question`, `answer`, `ack`, `policy`) and the
  `/watchdog` command (`doctor`, `on`, `off`, `policy <key> <value>`).
- Advisory delivery: wakes rate-limited by `wakeBurst` and `wakePerTenMinutes`, further events
  arriving as notes, one delivery per episode, and a retraction when the condition clears.

### Changed

- The plugin manifest declares only the five settings a session reads: `enabled`, `stallMinutes`,
  `tickSeconds`, `wakeBurst` and `wakePerTenMinutes`. The rest of the run policy stays in the
  ledger and the tool schema; `replyGate` is among them until a mechanism registers with the gate.
- Released under GPL-3.0-or-later.

### Known limitations

- Nested sessions (depth 2 and deeper) do not appear in the main session's host lifecycle or
  progress events. Their ledger records still arrive, but the host-side view of them does not.
- Cross-agent messaging does not work on the supported host, so no message is ever sent from one
  agent to another.
- The budget, claims, freshness, invariants, worktree ownership, memory pressure, refusal fallback,
  Kata bridge and replay mechanisms exist only in the design. The reply gate's policy key is accepted
  but nothing registers a check, so it never extends a turn.
- A tool-restricted subagent does not get the worker tools: it cannot record a hand-over, a
  checkpoint or a justification, so its stop is classified from host facts alone.
- Memory-pressure events are not implemented on any platform.
