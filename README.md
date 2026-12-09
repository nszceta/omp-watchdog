# omp-watchdog

A durable, event-driven watchdog for [Oh My Pi](https://omp.sh) lead agents. Version 0.1.3 keeps a
ledger of every subagent, service and open decision in a run beside the session, and wakes the lead
with typed events instead of leaving it to rediscover a stopped worker after a compaction. It runs no
model and matches no free text: every event comes from a host callback, a ledger record, a `git` call,
a TCP probe or a filesystem check.

## Install

The plugin ships from the shared catalogue:

```sh
omp plugin marketplace add https://github.com/nszceta/omp-plugins.git
omp plugin install omp-watchdog@nszceta-plugins
```

`/watchdog doctor` prints the capabilities the host exposes and what degrades without them.

## The stall workflow

This is the part to try first, because it answers the failure that is hardest to notice: a subagent
that stops and says nothing.

1. A subagent shows no activity — no assistant message, no tool call, no tool result — for
   `stallMinutes` (default 5). The watchdog steers that subagent's own session, once, with a message
   asking it to call `watchdog_justify({ reason, minutes })`. The reason must be at least 10
   characters and `minutes` a whole number from 1 to 60. A tool call that is still running does not
   count as activity: a long command inside a live turn is exactly the quiet worker this catches, and
   the host queues the steer until the call returns.
2. The answer is written to the subagent's ledger file. The lead reads it as a `stall_justified`
   note naming the agent, its reason and the minutes it claims, and the claim covers that agent
   until it runs out. A later justification that still covers the agent supersedes the ask, and
   activity that resumes during the wait ends the episode.
3. If nothing covers the agent, a `stalled` wake follows two minutes after the ask. The lead judges
   the silence itself; the watchdog only reports that nothing has spoken.

An episode is raised once per silent period: further ticks do not repeat the wake. The ask needs
the host's self-steer surface. Where `sendUserMessage` is unavailable, and for subagents whose tool
restrictions exclude `watchdog_justify`, step 1 cannot happen and the lead's `stalled` wake is the
only report. `/watchdog doctor` shows whether the self-steer surface exists; the tool restriction is
visible only from inside the subagent that has it.

## What else ships in 0.1

**Stop notices.** Every subagent stop is classified from host facts and raised as `agent_stopped`
with the reason, the requests spent against the budget, the branch tip, and the hand-over file when
there is one; the worker's own words from that file are quoted in the notice. Reasons are
`handover`, `completed`, `no_work`, `budget`, `runtime_limit`, `refused`, `error`, `aborted` and
`crashed`. The notice is returned inline on the `task` call that spawned the agent when that call
is still running, arrives as a note when the host holds the task result, and wakes the lead
otherwise. A stop that the lead's ledger already contains is not reported twice after a restart.

**Hand-over and checkpoints.** `watchdog_handover({ status, sha, summary, claims, handoverFile? })`
takes `status` as `complete`, `partial` or `blocked`; the watchdog resolves `sha` in the agent's
worktree, records the branch, the branch tip and whether the worktree was dirty, and wakes the lead.
A `sha` that does not resolve is refused to the worker; a `sha` that is not the tip is accepted and
reported as such. `watchdog_checkpoint({ summary, ... })` records progress in the digest and in
status, and never wakes the lead.

**Branch tips.** Every tick the lead diffs `git for-each-ref refs/heads` for each worktree it knows
about. A tip that moves is recorded in the ledger and updates the status tip, and it marks a pending
hand-over on that branch stale; it sends no notice. A branch that disappears shows an empty new tip,
and the first sighting is a baseline.

**Services.** A `bash` call that names its process is recorded as a service, with its readiness port
and host when it declares them. A launch-completion message then records the state, exit code and
exit reason of each service it names. Each service is probed every four ticks over TCP with a
one-second timeout, and its working directory is checked for existence; a service that stops
answering raises `service_unreachable`, which wakes the lead, and clears when the port answers
again. An exit or failure reported by the host is recorded in the run ledger as `service_exited`.

**The digest.** A short `<watchdog-digest>` block of the agents, unacknowledged hand-overs,
decisions, open questions, services and open advisory counts is injected before each agent start —
including the start after a resume — and after every compaction. It is rewritten only when its
content changes.

**Claims.** `watchdog_handover` and `watchdog_checkpoint` require the worker to list every number
and every "unchanged", "verified" or "tested" statement as a claim with its kind, subject and
optionally its value, paths, base and evidence. The claims ride on that hand-over or checkpoint fact:
the hand-over notice carries them to the lead, a checkpoint records them without a wake, and nothing
promotes them into a register that tracks a claim as open in 0.1. Neither `/watchdog status` nor the
digest lists them one by one.

**The `watchdog` tool and `/watchdog`.** The lead's `watchdog` tool takes an `action`:
`status` (sections `agents`, `decisions`, `questions`), `decision`, `question`, `answer`, `ack` for
an advisory key, and `policy`. The `/watchdog` command shows the same status, prints the capability
list with `doctor`, turns the watchdog off or on for the session, and sets one run-policy value:
`/watchdog policy wakeBurst 3`.

## Settings

| Key | Default | Effect |
|---|---|---|
| `enabled` | `true` | Run the watchdog in new sessions. |
| `stallMinutes` | `5` | Minutes without activity before an idle subagent is asked to justify its stop. |
| `tickSeconds` | `15` | Period of the lead's timer, and of every detector that polls. |
| `wakeBurst` | `2` | Wakes the lead may receive in a burst. |
| `wakePerTenMinutes` | `4` | Wakes the lead may receive per ten minutes; further ones arrive as notes at the next turn. |

The `watchdog` tool's `policy` action also stores the remaining run-policy keys, `replyGate` among
them, which the run policy table in [DESIGN.md](DESIGN.md) describes. Nothing reads them yet; see
below.

## Host requirement

Oh My Pi 19.4.8 or later in the 19.x line, on Bun. The host behaviours the plugin depends on were
recorded against **omp 19.4.9** in [docs/host-contract.md](docs/host-contract.md); two of them do
not hold, and both degrade the plugin rather than break it:

- **Nested sessions are invisible to the lead's host events.** A depth-2 agent's lifecycle and
  progress frames reach its own parent, not the main session. Its watchdog records still land in
  the shared ledger, because the artifacts directory resolves to the run root at any depth, so
  stops, hand-overs and tips are still reported; only host-level progress for the nested agent is
  missing.
- **Cross-agent messaging is unavailable.** The host's IRC bus lives behind a deep import that does
  not load, and a bundled copy does not share the live bus. The plugin therefore never messages one
  agent from another: it writes facts to the ledger and speaks to the lead's session.

`/watchdog doctor` prints `available`, `degraded` or `missing` with a reason for each of
`subagent_bus`, `nested_bus`, `self_steer`, `stop_details`, `host_budget_settings`, `worker_timers`,
`compaction_note` and `message_agent`.

## Not in 0.1

These mechanisms are specified in [DESIGN.md](DESIGN.md) and not implemented. Their policy keys are
accepted and stored; no detector reads them.

- **Budget forecasting.** No warning at a fraction of the request budget, no hand-over prompt before
  the budget ends, and no automatic resume after a budget stop. A budget stop is classified and
  reported like any other stop.
- **Claims register verification.** Claims are recorded, but nothing re-runs the check behind one
  or lists unverified claims before acceptance, and the reply gate has nothing to gate.
- **Freshness check.** Nothing compares a file the lead reads or embeds against newer sources, and
  no stale-artefact advisory is raised.
- **Declared invariants.** There is no way to declare a constant or have a looser value in a command
  or file flagged.
- **Worktree ownership.** Branch tips are tracked, but which agent writes which paths is not, so
  overlapping writes are not reported.
- **Memory pressure.** No memory-pressure event, on Linux or elsewhere.
- **Refusal fallback.** A refusal is classified as `refused` and reported; no alternate model is
  suggested or applied.
- **Kata bridge.** No issue metadata is read.
- **Incident replays.** No replay harness ships with the plugin.

## What it never does

- It makes no design decision and gives no opinion on quality. It reports facts and what changed.
- It edits no deliverable, branch or issue, and writes only its own ledger.
- It restarts nothing and resumes nothing.
- It runs no model and matches no free text.

## Relation to other parts of omp

- **The built-in advisor** (`advisor.enabled`, `WATCHDOG.md`, `WATCHDOG.yml`) is a reviewer model
  that reads the transcript and writes notes. This plugin is unrelated to it despite the name: it
  runs no model, reads neither file, and keeps state that survives compaction. An advisor can read
  the digest this plugin injects.
- **The Kata plugin** tracks issues and hands failed work back. This plugin does not repeat that.

## Development

```sh
bun install
bun test
bun run typecheck
bun run check
```

`bun run smoke` runs one isolated print-mode session against a pinned model, and `bun run smoke:host`
re-runs the host contract; both spend model tokens. The default is `opencode-go/deepseek-v4.1-flash`;
set `WATCHDOG_SMOKE_MODEL` to run them on another model. For a one-off run without installing:

```sh
omp --extension ./src/index.ts
```

## Documents

- [DESIGN.md](DESIGN.md): ledger format, event table, delivery rules, each mechanism, host facts
  and limits.
- [docs/host-contract.md](docs/host-contract.md): the host behaviours 0.1 depends on, what holds,
  and what does not, recorded against omp 19.4.9.
- [CHANGELOG.md](CHANGELOG.md): what each release contains.

## License

Copyright (C) 2026 Adam Gradzki

This program is free software: you can redistribute it and/or modify it under the terms of the GNU
General Public License as published by the Free Software Foundation, either version 3 of the License,
or (at your option) any later version. It is released under GPL-3.0-or-later.

This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even
the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
[GNU General Public License](LICENSE) for more details.
