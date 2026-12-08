# omp-watchdog

A persistent, event-driven watchdog for [Oh My Pi](https://omp.sh) lead agents. It keeps a durable
ledger of every subagent, service and open commitment in a run, and wakes the lead on typed events
instead of text matches.

> **Status: design.** Nothing here is implemented yet. [DESIGN.md](DESIGN.md) is the specification the
> code will be built against.

## Why

Supervising a long multi-agent run from inside a context window fails in recurring ways. Each of these
happened in one session:

1. **Workers stopped and the lead was not told.** One hit its request budget with the job unfinished,
   then ended again mid-task. A user message interrupted the lead's `wait`, and after compaction the
   worker's state was recorded as "unknown".
2. **Watchers built from shell loops misfired.** One fired after two minutes on text in the lead's own
   comment. One fired on a checkpoint marker rather than on completion. All of them die at the
   3600-second tool cap and need re-arming by hand.
3. **A stale artefact was shown as current.** A superseded render went to the user with the wrong
   time on it. The warnings were correct but arrived after the reply, and one repeated after the fix.
4. **Worker claims went unverified.** "Placement unchanged" was false. Measured figures, scripts that
   were only syntax-checked, and a scratch run with a looser limit than the committed gate were never
   checked, and nothing listed them.
5. **Infrastructure had died.** Three services had exited, and an old server pointed at a checkout
   that no longer existed.
6. **Agents collided in one worktree.** A worker's sub-agents rebuilt outputs in the same scratch tree.
7. **A model refused the job.** It was found by trial and fixed by hand.

## What it does

| Mechanism | Behaviour |
|---|---|
| Durable ledger | Per agent: state, stop reason, requests against budget, last write, branch tip, bound issue. Per run: decisions, open questions, live services. On disk, beside the session. |
| Digest | Ten lines, re-injected after every compaction and on resume. |
| Typed events | `agent_stopped(reason)`, `handover(sha)`, `stalled(minutes)`, `tip_moved`, `service_exited`, `memory_pressure` and others. Each fires once and needs no re-arming. |
| Explicit hand-over | Workers call `watchdog_handover`. `watchdog_checkpoint` is recorded and never wakes the lead. |
| Budget forecasting | At 80% of the request budget the worker is told to write its hand-over and commit. On a budget stop the lead is notified with the hand-over excerpt, or the worker is resumed, by run policy. |
| Claims register | Every "unchanged", "verified", "tested" or measured claim is recorded with its source and stays open until the lead runs a check. Open claims are listed before acceptance and before a report. |
| Freshness check | When the lead reads or embeds a file, it is compared with newer siblings, its sources and the branch tip, and the warning arrives in the same step. |
| Invariants | The lead declares constants and where they appear. A command or file that uses a looser value is flagged. |
| Worktree ownership | Which agent writes which paths; overlaps and concurrent use of one worktree are reported. |
| Advisory hygiene | One delivery per condition, with the evidence file and line; retracted when the condition clears; rate-limited; never blocking. |

## What it does not do

- It makes no design decisions and gives no opinion on quality. It reports facts and what changed.
- It edits no deliverable, branch or issue. It writes only its own ledger.
- It restarts nothing, except a standard resume after a budget stop when the run policy allows it.
- It runs no model and matches no free text.

## Relation to other parts of omp

- **The built-in advisor** (`advisor.enabled`, `WATCHDOG.md`, `WATCHDOG.yml`) is a reviewer model that
  reads the transcript and writes notes. This plugin is unrelated to it despite the name: it runs no
  model, reads neither file, and keeps state that survives compaction. They work together; an advisor
  can read the ledger's digest.
- **The Kata plugin** tracks issues and hands failed work back. This plugin does not repeat that. An
  optional bridge reads issue metadata as typed facts.

## Requirements

- Oh My Pi 19.4.8 or later in the 19.x line. The host facts the design relies on were read from that
  release.
- Bun.
- Linux for memory-pressure events. Everything else is platform-neutral.

## Install

Not yet installable. Once released it will be distributed through the
[nszceta/omp-plugins](https://github.com/nszceta/omp-plugins) catalogue:

```sh
omp plugin marketplace add https://github.com/nszceta/omp-plugins.git
omp plugin install omp-watchdog@nszceta-plugins
```

## Development

```sh
bun install
bun test
bun run typecheck
bun run check
```

For a one-off run without installing:

```sh
omp --extension ./src/index.ts
```

## Documents

- [DESIGN.md](DESIGN.md): ledger format, event table, delivery rules, each mechanism, host facts
  (verified and unverified), limits.

## License

Copyright (C) 2026 Adam Gradzki

This program is free software: you can redistribute it and/or modify it under the terms of the GNU
General Public License as published by the Free Software Foundation, either version 3 of the License,
or (at your option) any later version.

This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even
the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
[GNU General Public License](LICENSE) for more details.
