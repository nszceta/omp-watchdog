# omp-watchdog design

Status: 0.1 ships the ledger ([§6](#6-ledger)), delivery ([§8](#8-delivery-and-advisory-hygiene)) and
the stop, hand-over, stall and tip mechanisms ([§9.1](#91-why-an-agent-stopped),
[§9.2](#92-hand-over-and-checkpoint), [§9.4](#94-stalls-and-branch-tips)), services
([§9.9](#99-services)) and the decisions and questions register
([§9.12](#912-decisions-and-open-questions)). Auto-resume ([§9.3](#93-request-budget)), the claims
register ([§9.5](#95-claims-register)), artefact freshness ([§9.6](#96-artefact-freshness)), declared
invariants ([§9.7](#97-declared-invariants)), worktree ownership
([§9.8](#98-worktree-ownership)), memory pressure ([§9.10](#910-memory-pressure)), model fallback
([§9.11](#911-refusals-and-model-choice)) and the Kata bridge
([§9.13](#913-kata-bridge-optional)) remain design only.

The host facts live in [docs/host-contract.md](docs/host-contract.md), recorded against the CLI
version named there; [§4](#4-what-the-host-provides) separates what holds from what the host refuses.

Within the shipped sections the lead tool registers `status`, `ack`, `decision`, `question`,
`answer` and `policy`, and the worker tools are `watchdog_checkpoint`, `watchdog_handover` and
`watchdog_justify`. The reply gate's transport ([§8.4](#84-never-blocking)) is in place, but no check
registers with it until the claims register and artefact freshness exist.

## 1. Purpose

A lead agent that supervises subagents, background jobs and services loses track of them in ways the
transcript cannot repair: a worker stops and nobody is told, a shell-loop watcher fires on the wrong
text, a compaction drops the list of live agents, a superseded file is shown as current.

omp-watchdog is an oh-my-pi extension that keeps a **durable ledger on disk**, derives **typed events**
from it, and delivers each event to the lead **once**. It reports facts and changes. It makes no design
decisions, edits no deliverables and blocks nothing.

It is not omp's built-in advisor. The advisor is a reviewer *model* that reads the transcript and
writes free-text `<advisory>` notes; it reads `WATCHDOG.md` and `WATCHDOG.yml`. This plugin runs no
model, reads neither file, and uses its own message types. The two are complementary
([§12](#12-limits-and-non-goals)).

## 2. Incidents and the mechanism that answers each

| # | What happened | Why the lead could not see it | Mechanism |
|---|---|---|---|
| 1 | A worker stopped at its request budget with the job unfinished; later it ended again mid-task. A user message interrupted the lead's `wait`, and after compaction its state was "unknown". | A revived agent has no job row, so nothing is delivered when it settles again. State lived only in context. | `agent_stopped(reason)` from typed facts ([§9.1](#91-why-an-agent-stopped)); ledger ([§6](#6-ledger)) |
| 2 | Shell-loop watchers: one fired after 120 s on text in the lead's own comment, one on a checkpoint marker, all died at the 3600 s tool cap. | Text matching; no distinction between checkpoint and completion; a watcher is a bash job. | No text path exists ([§3](#3-principles)); typed `handover` vs `checkpoint` ([§9.2](#92-hand-over-and-checkpoint)); session-lifetime timers ([§5](#5-architecture)) |
| 3 | A superseded render was shown as current and labelled with the wrong time. The advisor's notes came 3–8 turns late and one repeated after the fix. | Nothing compares an artefact with its siblings or its source at the moment it is used. The advisor reviews asynchronously and cannot retract. | Freshness check at tool time ([§9.6](#96-artefact-freshness)); advisory state in the ledger ([§8](#8-delivery-and-advisory-hygiene)) |
| 4 | "Placement unchanged" was false; measured figures, "tested" scripts and a scratch run with a looser limit were never checked. | Claims are prose. Nothing lists which ones the lead has verified. | Claims register ([§9.5](#95-claims-register)); invariants ([§9.7](#97-declared-invariants)) |
| 5 | Three services had exited; an old server pointed at a checkout that no longer exists. | Exit notices are transcript messages; they do not survive compaction or a resume. | Service records and probes ([§9.9](#99-services)) |
| 6 | A worker's sub-agents rebuilt outputs in one scratch tree; a rebuild race was found in review. | No record of which agent writes where. | Ownership facts ([§9.8](#98-worktree-ownership)) |
| 7 | The default worker model refused the job; found by trial. | A refusal is `stopReason: "error"`, or a normal stop with no work done. | Refusal and no-work classification ([§9.1](#91-why-an-agent-stopped)); spawn-time suggestion ([§9.11](#911-refusals-and-model-choice)) |

## 3. Principles

1. **Typed inputs only.** An event is derived from a typed field: a tool-call argument, a host event
   payload, a file's metadata, a git ref, a counter. The plugin never searches prose written by a
   model, a user or the host. An error message is stored and shown verbatim, never interpreted.
2. **State lives outside the context.** The ledger is files. Compaction, resume and a crashed extension
   lose nothing that was appended.
3. **One writer per file.** No locks, no shared append.
4. **Advisory.** Never `block`, never `cancel`, never rewrite the lead's text. The strongest action is
   one extra turn ([§8.4](#84-never-blocking)).
5. **Facts, not judgement.** "File A is older than sibling B" is reported. Whether B is the right one
   is the lead's call.
6. **Degrade visibly.** Each host capability is probed. A missing one turns its feature off and says so
   in `/watchdog doctor`; it never fails silently and never takes the session down.
7. **Cheap.** One timer per session. No model calls. No file contents in the ledger, and no command
   line unless a worker cites one as claim evidence or the lead sets `acceptanceCommands`.

## 4. What the host provides

Paths are relative to the oh-my-pi source of the installed host that the contract records; `CA` is
`packages/coding-agent/src`. The `file:line` column cites that source, and
[docs/host-contract.md](docs/host-contract.md) records what the running CLI was observed to do.

### 4.1 Verified in source

| Need | Host surface | Evidence |
|---|---|---|
| Run inside every agent | Extension factories are rebound to every subagent session; each gets its own instance. `ctx.agent: { kind: "main" \| "sub"; id; name; depth; parentId? }`. The advisor's tool calls arrive as `{ kind: "sub", id: "advisor" }`. | `CA/extensibility/extensions/types.ts:675-698`, `docs/extensions.md:468` |
| Subagent start and end | `pi.events.on("task:subagent:lifecycle")`, payload `{ id, agent, agentSource, description?, status: "started" \| "completed" \| "failed" \| "aborted", sessionFile?, parentToolCallId?, index, detached? }`. No reason field. | `CA/task/session-observer-registry.ts:4-45` |
| Subagent progress | `"task:subagent:progress"`, `progress: AgentProgress` with `requests`, `currentTool`, `currentToolStartMs`, `contextTokens`, `toolCount`, `status`. | same file; `packages/wire/src/index.ts` |
| Terminal detail | The `task` tool result: `details.results[]: SingleResult` with `exitCode`, `aborted?`, `abortReason?: string`, `error?: string`, `requests`. | `CA/task/task-details.ts:297-390` |
| Parked subagents | An idle subagent is parked after a TTL: its session is disposed. `ensureLive(id)` rebuilds it from its transcript, re-runs `session_start` in every extension and replays `before_agent_start` with `reason: "revive"`; `agent_start` fires only when a turn runs. Focusing a parked agent in the TUI rebuilds it without a turn; a message rebuilds it and runs one. | `CA/task/executor.ts:4484,5030-5037,5168-5176`, `CA/task/persisted-revive.ts:581-592`, `CA/registry/agent-lifecycle.ts:491`, `CA/modes/controllers/session-focus-controller.ts:69-75`, `CA/irc/bus.ts:327` |
| Assistant stop | `AssistantMessage.stopReason: "stop" \| "length" \| "toolUse" \| "error" \| "aborted"`, `stopDetails?: { type: string; category?; explanation? }`, `errorMessage?`. The host treats `stopReason: "error"` with `stopDetails.type` of `"refusal"` or `"sensitive"` as a classifier refusal. A refused turn is not stored as a session message: the host appends a custom entry `provider_refusal` (`stopType`, `category`, `explanation`, `errorMessage`) instead. | `packages/ai/src/types.ts:1199,1515-1517`, `CA/session/turn-recovery.ts:1983-1987`, `CA/session/provider-refusal.ts:1-13`, `CA/session/agent-session.ts:5302-5306` |
| Request budget | Effective budget `B` for an agent: `task.agentSoftRequestBudget[agent]` when set; else `task.softRequestBudget` (default 200), capped at 100 for `scout` and `sonic` only. `B = 0` disables the guard. At `B` the host steers the agent once ("wrap up"); at `1.5 B` it forces a final `yield`; at `1.5 B + 5` it aborts. `task.maxRuntimeMs` defaults to 0 (no limit). | `CA/task/executor.ts:232-245,1907,2243-2275`, `CA/task/settings.ts:564-611` |
| Tools for workers | A tool an extension registers is added to a subagent's tools even when the agent lists its own, unless the child is tool-restricted: the session sets `restrictToolNames`, or the parent is in plan mode. Extension handlers still run in a restricted child. | `CA/sdk.ts:4236,4994-5002`, `CA/task/structured-subagent.ts:500,742` |
| Tool calls | `tool_call { toolCallId, toolName, input }` and `tool_result { toolCallId, toolName, input, content, isError, details }`. Both handlers may return `additionalContext`, which reaches the model with that call. `write` input is `{ path, content }`. The `edit` event input carries `paths: string[]` (and `path` only when there is one target). `bash` input carries `command`, `name?`, `ready?: { log?, port?, host?, timeout? }`. | `CA/extensibility/shared-events.ts:370-520`, `CA/tools/write.ts:138`, `CA/extensibility/tool-event-input.ts:92-99`, `CA/tools/bash.ts:596` |
| Wake the lead | `pi.sendMessage(message, { triggerTurn?, deliverAs?: "steer" \| "followUp" \| "nextTurn" \| "aside" }): void`. Idle with `triggerTurn: true` starts a turn. `aside` while streaming is injected at the next step boundary and ends a running interruptible `wait`. `nextTurn` stays hidden until the next turn. An aside left stranded is folded into context **without a turn** while plan mode is on or a user interrupt is in effect. The caller cannot observe which happened. | `CA/extensibility/extensions/types.ts:2348-2351`, `CA/session/agent-session.ts:1946-1975,12356-12568` |
| End of a turn | `session_stop` may return `{ continue?: boolean; additionalContext?: string }`, which starts one hidden continuation turn (host cap 8). Main session only. `assistant_message` sees the final content before it is committed. `message_end` and `agent_end` are notifications. | `CA/extensibility/shared-events.ts`, `CA/session/agent-session.ts:6899-6960`, `CA/extensibility/extensions/types.ts:1370-1405` |
| Compaction | `session.compacting` may return `{ context?: string[] }`, added to the summariser's input. `session_compact` is a notification carrying `compactionEntry`. | `CA/extensibility/shared-events.ts:106-112,622-629`, `docs/compaction.md:333,499` |
| Service exits | A visible agent-attributed message, `customType: "launch-completion"`, with `details: { daemons: UnitSnapshot[] }`; each unit has `key`, `state`, `exitCode?`, `exitReason?`, `cwd?`, `command?`, `restartCount`. Sent to the session that owns the service, and to the main session for a service its advisor started, while `launch.ownerNotifications` is on. Custom messages pass through `message_end` with `message.role === "custom"`. | `CA/session/launch-completion.ts:13-36`, `CA/daemon/daemon-types.ts:57-103`, `CA/session/agent-session.ts:1979-1987`, `docs/settings.md:764` |
| Jobs | `ctx.getAsyncJobSnapshot(): { running, recent, delivery }`; items have `id`, `type: "bash" \| "task" \| "eval"`, `status`, `agentId`, `startTime`, `endTime`. Poll only. | `CA/session/agent-session-types.ts:92-139` |
| Timers | `ctx.setInterval` / `ctx.setTimeout`: throws contained, unref'd, cleared on `session_shutdown`. No 3600 s cap; that cap is `TOOL_TIMEOUTS.bash.max`. | `docs/extensions.md:526-547`, `CA/tools/tool-timeouts.ts:9` |
| Spawn-time model | `before_subagent_spawn` handler may return `{ model?, note? }`. | `CA/extensibility/extensions/types.ts:1337` |
| Where a session lives | `ctx.sessionManager.getArtifactsDir()` is the **root** session's artefacts directory for every agent in a spawn tree: a subagent's session manager adopts its parent's artefact manager. The root's directory is its session file path without `.jsonl`. A subagent's session file is `<root dir>/<id>.jsonl` at depth 1 and `<root dir>/<parentId>/<parentId>.<id>.jsonl` below; its header carries `parentSession` and `forkTrigger: "task"`. | `CA/session/session-manager.ts:213-216,3980-3987`, `CA/task/executor.ts:5304,5903-5905`, `CA/internal-urls/registry-helpers.ts:68-70`, `CA/session/session-entries.ts:136-161` |
| Plugin settings | `getPluginSettings(name, cwd)` from `@oh-my-pi/pi-coding-agent/extensibility/plugins`. | `CA/extensibility/plugins/loader.ts:495` |
| Depth-two artefact root | `getArtifactsDir()` is the same directory in Main and its grandchild. | [Host contract](docs/host-contract.md): the grandchild's file is `<root>/Branch/Branch.Leaf.jsonl`, but its artefact directory is `<root>`. |
| Self-steer | A worker can send itself `pi.sendUserMessage(text, { deliverAs: "steer", attribution: "agent" })`. | Branch's later provider context contained the exact agent-attributed marker. |
| Refusal detail in a worker | The worker's `message_end` handler sees the provider's `stopDetails`. | A controlled wire refusal produced `stopReason: "error"` and `stopDetails.type: "refusal"` in a restricted scout. |
| Post-compaction note | A `nextTurn` message sent from `session_compact` reaches the resumed request before the auto-continue. | `session.compacting` → `session_compact` → send; the provider context contained summary → note → auto-continue. |
| Read host budgets | Read the `cfgTaskSoftRequestBudget`, `cfgTaskAgentSoftRequestBudget` and `cfgTaskMaxRuntimeMs` handles from `@oh-my-pi/pi-coding-agent/task/settings` with `.get(findScopedSettings(ctx.cwd))` (`config/settings` subpath). | The live values matched the nondefault config overlay: `31`, `{scout: 17}`, `135000`. |
| Worker-thread timers | `ctx.setInterval` fires on the worker thread. | Both the subagent instance and its interval callback observed `isMainThread === false`. |
| Restricted reporters | Tool restriction does not disable extension handlers. | In the plan-mode test, nine read-only scouts reported `session_start` with only `read`, `grep`, `glob` and `web_search` active. |

### 4.2 Assumptions disproved by the host contract

These assumptions were false on the host named in [docs/host-contract.md](docs/host-contract.md). The
design uses the fallback in each row.

| False on the recorded host (observed reason) | Design fallback |
|---|---|
| Main receives nested lifecycle and progress frames. Main saw only `Branch`; `Branch` saw both channels for `Branch.Leaf`. | Read the nested agent's own reporter file ([§6.1](#61-layout)). |
| A deep-imported `IrcBus.global()` reaches live host agents. The plain import could not load `@oh-my-pi/pi-utils`; sending through the packaged peer returned `failed: Unknown agent "Branch"` while Branch was running. | Treat `message_agent` as missing: suggest the resume to the lead instead of sending it. |

### 4.3 Gaps

No public API exists for the following. Each is worth an upstream request; none is worked around with
an unsupported import by default.

- A typed terminal reason on the lifecycle frame (budget, runtime limit, refusal, caller abort).
- An event for job exit or service exit.
- Reading the agent registry (`running | idle | parked | aborted`).
- Sending a message to another agent from extension code. `IrcBus.global().send` is reachable only by
  deep import.
- Holding a reply back until a check has run. Text has streamed by the time `session_stop` fires.
- A per-plugin data directory.

## 5. Architecture

One extension, two roles chosen from `ctx.agent.kind` on `session_start`. The advisor
(`ctx.agent.id === "advisor"`) gets neither.

- **Worker role** (`kind: "sub"`): a reporter. It appends typed facts about its own session to its own
  file, exposes the worker tools, and steers itself when its silence calls for a justification. It
  starts no timer of its own; the first periodic detector to ask for one starts the single interval
  that then serves them all, and it delivers nothing to the lead.
- **Lead role** (`kind: "main"`): reports its own facts like a worker, and also owns the run log, the
  reducer, the detectors, delivery and the digest.

```mermaid
flowchart LR
  subgraph each agent session
    W[worker reporter] -->|append| AF[agents/ID.jsonl]
  end
  BUS[pi.events: lifecycle, progress] --> L
  MSG[host messages: launch-completion, task result] --> L
  T[tick: git refs, mtimes, ports, memory] --> L
  AF -->|tail| L[lead: reducer]
  L -->|append| RF[run.jsonl]
  L --> ST[state.json]
  ST --> D[detectors]
  D --> Q[delivery: once, retract, rate limit]
  Q -->|wake, note, inline| LEAD((lead model))
  ST --> DG[digest.md] -->|after compaction| LEAD
```

The lead learns of a new fact two ways: a directory watch on `agents/` for immediacy, and the tick
(default 15 s) as the guarantee. The tick is one `ctx.setInterval`; every poll hangs off it with its own
period. It lives as long as the session, so nothing needs re-arming.

The lead sees its direct children's reporter files and bus frames; for deeper agents it relies on
their own reporter files. The reducer reconciles the available facts. An agent whose worker thread
dies leaves no `settled` fact, and the lifecycle frame `failed` alone classifies it as `crashed`.

## 6. Ledger

### 6.1 Layout

Under the root session's artefacts directory (`ctx.sessionManager.getArtifactsDir()`, the same path in
every agent of the spawn tree), so it is resumed and deleted with the session:

```text
<root session>/watchdog/
  agents/<agentId>.jsonl   facts about one session, written only by that session's instance
  run.jsonl                host observations, declarations and advisory state; written only by the lead
  state.json               reducer output; atomic replace; rebuilt by replay if missing
  digest.md                the ten-line digest
  blobs/<sha256>.txt       text longer than the 4 KiB line, or a container as .json
```

`<agentId>` is URI-encoded. A `/fork` or rewind creates a new session and therefore a new ledger; its
first record points at the ledger it came from. Nothing is copied.

### 6.2 Record envelope

One JSON object per line, at most 4 KiB. Every line carries the envelope `v`, `seq`, `ts` and `type`,
plus `textBlobs` or `jsonBlobs` when a value was spilled to `blobs/` to fit; a line in
`agents/<agentId>.jsonl` also carries `agent`, and a line in `run.jsonl` does not: there, where a
record names an agent, `agent` is a payload field of `lifecycle` and `claim`.

```json
{"v":1,"seq":41,"ts":1796629862123,"agent":"Router","type":"settled","stopReason":"stop","requests":203,"toolCalls":117}
```

`seq` is per file, starts at 1 and equals the line number. Only the writer repairs a torn tail: on
open it truncates an unterminated last line and numbers from the last complete one. A reader never
consumes bytes past the last newline, so an unterminated tail is simply not read; a sequence gap or an
oversize line stops it at the last good record of that file and is reported as torn. `ts` is epoch
milliseconds. Evidence is always cited as `file:line`.

### 6.3 Agent facts (`agents/<agentId>.jsonl`)

| `type` | Fields | Written on |
|---|---|---|
| `session` | `kind`, `name`, `agentDef`, `depth`, `parentId?`, `cwd`, `model`, `sessionFile`, `worktree?`, `branch?`, `head?`, `budget?`, `maxRuntimeMs?`, `isolated?` | `session_start` |
| `started` | — | `agent_start` |
| `request` | `n`, `stopReason`, `stopDetailsType?`, `toolCalls` | each assistant `message_end` |
| `settled` | `stopReason`, `stopDetailsType?`, `errorMessage?` (≤ 300 chars, verbatim), `requests`, `toolCalls`, `awaitingAsyncWork` | `agent_end` that will not continue |
| `exec` | `toolCallId`, `tool`, `cwd`, `phase: "start" \| "end"`, `isError?` | `bash` and `eval` calls |
| `write` | `toolCallId`, `tool`, `path` | a file tool result that is not an error; one fact per target path (`edit` may name several) |
| `observed` | `invariant`, `value`, `toolCallId?`, `path?`, `line?` | a bound value seen ([§9.7](#97-declared-invariants)) |
| `budget_warned` | `requests`, `budget` | the warning was sent |
| `justification` | `reason`, `minutes` | `watchdog_justify` |
| `checkpoint` | `summary`, `handoverFile?`, `sha?`, `claims?` | `watchdog_checkpoint` |
| `handover` | `status`, `sha`, `branch`, `dirty`, `summary`, `handoverFile?`, `claims` | `watchdog_handover` |

### 6.4 Run records (`run.jsonl`)

| `type` | Fields |
|---|---|
| `origin` | `sessionId`, `sessionFile`, `forkedFrom?` |
| `lifecycle` | `agentId`, `agent`, `status`, `index`, `parentToolCallId?`, `sessionFile?` |
| `progress` | `agentId`, `requests`, `currentTool?`, `currentToolStartMs?`, `contextTokens?` (sampled: on a change of `currentTool`, else every 30 s) |
| `task_result` | `agentId`, `exitCode`, `aborted`, `requests`, `abortReason?`, `error?` (verbatim, ≤ 300 chars) |
| `service` | `name`, `phase: "declared" \| "state" \| "probe"`, `state?`, `exitCode?`, `cwd?`, `port?`, `reachable?` |
| `tip` | `worktree`, `ref`, `from`, `to` |
| `memory` | `level`, `availablePercent`, `psiSome10?` |
| `artefact` | `path`, `mtimeMs`, `family`, `producer?`, `producerTip?` |
| `policy` | the changed keys of [§10.4](#104-run-policy) |
| `invariant` | `name`, `op`, `value`, `unit?`, `bind[]`, or `removed: true` |
| `decision` | `id`, `text`, `source: "lead" \| "ask"` |
| `question` | `id`, `text`, `state: "open" \| "answered"`, `answer?` |
| `claim` | `id`, `agent`, `kind`, `subject`, `value?`, `unit?`, `paths?`, `base?`, `evidence?`, `source` |
| `claim_status` | `id`, `status`, `evidence?`, `reason?` |
| `resume` | `agentId`, `n`, `mode: "sent" \| "suggested" \| "failed"` |
| `handover_seen` | `agentId`, `sha`, `source: "kata"` |
| `digest` | `compactionId`, `via: "compacting" \| "compact" \| "start"` |
| `event` | `key`, `name`, `class`, `payload` |
| `event_state` | `key`, `state: "sent" \| "delivered" \| "cleared" \| "retracted" \| "acked"` |

### 6.5 State

`state.json` is `{ v, run, agents, services, tips, artefacts, claims, invariants, decisions, questions,
advisories, policy, cursors }`. `cursors` holds a byte offset per log file, so a restart replays only
what it has not seen. `v` is the reducer version: a snapshot written by another one is discarded and
the lead rebuilds the state by replaying every log, so a reducer fix also corrects a running ledger.
Per agent:

```ts
interface AgentState {
  id: string; name: string; agent: string; parentId?: string; depth: number; model?: string;
  state: "running" | "waiting" | "settled" | "stopped";
  stop?: { reason: StopReason; source: "typed" | "counts"; at: number; detail?: string };
  requests: number; budget?: number; toolCalls: number;
  lastActivityAt: number; lastWriteAt?: number;
  worktree?: string; branch?: string; tip?: string;
  checkpoint?: { at: number; sha?: string; handoverFile?: string };
  handover?: { at: number; sha: string; status: string; stale: boolean };
  issue?: string; resumes: number; reported: boolean;
}
type StopReason =
  | "handover" | "completed" | "no_work" | "budget" | "runtime_limit"
  | "refused" | "error" | "aborted" | "crashed";
```

`waiting` is a running agent whose `currentTool` is `wait`. `settled` is an agent whose turn ended and
which the host may still revive; `stopped` is one whose lifecycle frame was terminal. The host's own
`idle` and `parked` are not visible ([§4.3](#43-gaps)). A `started` or `request` fact, a progress frame
or a `started` lifecycle frame newer than the stop revives a `settled` or `stopped` agent. A `session`
fact does not: the host rebuilds a parked session without running a turn when the user focuses it
([§4.1](#41-verified-in-source)), and that activation writes one.

### 6.6 Digest

At most ten lines, one per section, empty sections omitted, longest lists truncated with a count:

```text
<watchdog-digest at="07:31:02" state="…/watchdog/state.json">
agents: Router stopped budget 07:12 (203/200 req, tip a1b2c3d, hand-over docs/handover.md) · Viz settled 06:58 · Probe stopped refused
handover: none pending
claims: 3 open (C2 insertion loss, C3 return loss, C5 scripts tested) · 1 contradicted (C1 placement unchanged)
decisions: D1 two-layer stackup · D2 gate fan limit 1.5 mm
questions: Q1 keep via stitching?
services: board-viewer :8123 ready · old-viz exited 06:40 code 1
invariants: fan_limit_mm <= 1.5 · 1 violation (Router, 4.0)
stale: out/board-0701.png superseded by out/board-0725.png
overlap: scratch/ shared by Router, Router.1, Router.2
advisories: 2 delivered · 0 pending
</watchdog-digest>
```

It is injected three ways, deduplicated on the compaction entry id stored in `run.jsonl`:

1. `session.compacting` returns the lines as `context`, so the summary itself carries them.
2. `session_compact` sends one hidden message (`customType: "omp-watchdog.digest"`,
   `deliverAs: "nextTurn"`).
3. `before_agent_start` returns the digest as `message` when the branch holds a compaction or reset
   boundary newer than the last digest. This also covers resume.

## 7. Events

An event has a `name`, a `key` (`<name>:<subject>`), a typed `payload` and a delivery class
([§8.1](#81-classes)).

| Event | Payload | Class | Clears when |
|---|---|---|---|
| `agent_stopped` | `agentId`, `reason`, `source`, `requests`, `budget?`, `tip?`, `handoverFile?`, `detail?` | inline, note or wake ([§9.1](#91-why-an-agent-stopped)) | the agent runs again |
| `handover` | `agentId`, `sha`, `branch`, `status`, `dirty`, `summary`, `claims[]` | wake | the lead acknowledges it, or the tip moves (then `stale`) |
| `stalled` | `agentId`, `minutes`, `justification?: { at, reason, minutes }`, `currentTool?` | wake | a justification covers the agent, or any activity |
| `stall_justified` (subject `<agentId>@<fact time>`) | `agentId`, `reason`, `minutes` | note | never (a fact, not a condition) |
| `service_exited` | `name`, `state`, `exitCode?`, `exitReason?` | ledger only when the host already showed it; wake when found by a probe | the service is ready again |
| `service_unreachable` | `name`, `port`, `cwdMissing` | wake | the port answers and the directory exists |
| `memory_pressure` | `level: "warn" \| "critical"`, `availablePercent`, `psiSome10?` | note at `warn`, wake at `critical` | below the threshold for two ticks |
| `budget_forecast` | `agentId`, `requests`, `budget` | ledger only (the worker is steered); note when the worker cannot be steered | the agent settles |
| `resume` | `agentId`, `n`, `mode`, `text?` | note when `suggested`, ledger only when `sent`, wake when `failed` | the agent runs again |
| `claim_contradicted` | `claimId`, `agentId`, `paths[]` | note | the claim is refuted or waived |
| `claims_open` | `ids[]` | inline at hand-over delivery, at an acceptance command and at the reply gate | no open claim |
| `stale_artefact` | `path`, `mtimeMs`, `cause`, `newer: { path?, mtimeMs?, tip? }` | inline; reply gate | the path is no longer the older one, or it is deleted |
| `invariant_violated` | `name`, `declared`, `observed`, `agentId`, `toolCallId?`, `path?`, `line?` | inline for the lead's own call, else note | a later observation by that agent conforms |
| `path_overlap` | `path`, `agents[]` | note | fewer than two of the writers are live |
| `worktree_shared` | `root`, `agents[]` | note | fewer than two are live there |
| `checkpoint` | `agentId`, `sha?`, `handoverFile?` | ledger only | — |

`checkpoint` never wakes the lead and is never reported as completion.

## 8. Delivery and advisory hygiene

### 8.1 Classes

| Class | Lead idle | Lead streaming |
|---|---|---|
| `wake` | `sendMessage(msg, { triggerTurn: true })` | `sendMessage(msg, { deliverAs: "aside" })`: next step boundary, ends an interruptible `wait` |
| `note` | `sendMessage(msg, { deliverAs: "nextTurn" })`: no turn starts | same |
| `inline` | — | `additionalContext` on the `tool_call` or `tool_result` that triggered the check: same step |
| ledger only | status and digest | status and digest |

Messages use `customType: "omp-watchdog.event"`, `display: true`, `attribution: "agent"`, and carry the
payloads in `details`.

`sendMessage` returns nothing, and the host may fold a message into context without starting a turn:
in plan mode, while a user interrupt is in effect, and under ACP with deferred agent-initiated turns.
So "delivered" means *in the lead's context*, not *a turn started*. An advisory is `sent` when the
plugin calls `sendMessage` and `delivered` when it sees its own message at `message_end` or in a
session entry. A `wake` that is still `sent` two ticks later is sent again, at most twice. A `note` is
not: the host queues `nextTurn` messages and injects them with the next user prompt, so a resend would
only queue the same note again. The plugin does not force a turn the host withheld: after a user
interrupt the run stays user-driven, and the event is in context for the next prompt.

### 8.2 One delivery per episode

An advisory is `raised → sent → delivered → cleared`, optionally `acked`. The state is in `run.jsonl`, so a
compaction cannot make the plugin repeat itself.

- A `key` is delivered at most once per episode. An episode ends when the condition clears.
- Cleared before delivery: dropped, never shown.
- Cleared after delivery: one `retracted` line rides the next delivery as a `note`. A retraction never
  wakes the lead.
- Raised again after a clear: a new episode, delivered only if its evidence differs.

### 8.3 Evidence and limits

Each line carries the ledger line that proves it and, where one exists, the subject's `path:line`:

```text
<watchdog event="stalled" key="stalled:Router" evidence="…/watchdog/run.jsonl:412">
Router: no activity for 12 min. Last tool: bash, started 07:19:04. Last write 07:18:51.
</watchdog>
```

Text a worker wrote (a hand-over summary) is XML-escaped, capped at 600 characters and labelled as the
worker's words. Rate limits: a token bucket for wakes (burst 2, 4 per 10 min); a wake over the limit is
downgraded to `note`. At most six lines per delivery; the rest are counted, with the ledger path.

### 8.4 Never blocking

The plugin returns no `block`, no `cancel` and no `decision: "block"`. Its one way to extend a turn is
the reply gate: `session_stop` returning `continue: true` at most once per reply, only for a stale
artefact embedded in that reply or for open claims that have not been listed since the list last
changed. Setting `replyGate: off` removes it. In 0.1 no check registers with the gate, so it never
returns `continue`; those two checks arrive with [§9.5](#95-claims-register) and
[§9.6](#96-artefact-freshness).

## 9. Mechanisms

### 9.1 Why an agent stopped

Evaluated when the lifecycle frame is terminal or the agent's reporter writes `settled`. First match
wins:

| # | Condition | `reason` | `source` |
|---|---|---|---|
| 1 | lifecycle `failed` and no `settled` fact since the last start | `crashed` | typed |
| 2 | `stopReason: "error"` and `stopDetailsType` is `"refusal"` or `"sensitive"` | `refused` | typed |
| 3 | `stopReason: "error"` | `error` | typed |
| 4 | `aborted`, `budget > 0` and `requests >= 1.5 × budget` | `budget` | counts |
| 5 | `aborted`, `maxRuntimeMs > 0` and run time ≥ `maxRuntimeMs` | `runtime_limit` | counts |
| 6 | `aborted` | `aborted` | typed |
| 7 | a `handover` fact since the last start | `handover` | typed |
| 8 | `budget > 0` and `requests >= budget` | `budget` | counts |
| 9 | `toolCalls === 0` | `no_work` | counts |
| 10 | otherwise | `completed` | typed |

No rule reads a message. Rule 2 uses the same two `stopDetails` types the host's own refusal check
uses; a refused turn is not in the transcript, so the reporter takes them from `message_end` or from
the host's `provider_refusal` entry. A provider that reports a refusal only as error text is classified
`error`, with the text shown verbatim. Rule 9 is a fact, not a verdict: the agent ended without a tool
call, which is what a model that declines in prose looks like. A budget or runtime limit of 0 means
the host guard is off, and rules 4, 5 and 8 cannot match.

`agent_stopped` is raised for every settle, including a revived agent that has no job row. Its class
avoids repeating what the host already delivers:

- the lead's own `task` call for that agent is still executing: the text is returned as
  `additionalContext` on that call's result (inline);
- the host holds a `task` job for that agent whose result it will deliver: `note`, read with that result;
- neither: `wake`. This is the case that used to go unnoticed.

### 9.2 Hand-over and checkpoint

Two hand-over tools and `watchdog_justify` ([§9.4](#94-stalls-and-branch-tips)), all registered for
every agent and inactive in the main session. A tool-restricted subagent (spawned from a lead in plan
mode, or with `restrictToolNames`) does not get them: it records no hand-over or checkpoint, so its
stop notice carries no worker summary, and it is never auto-resumed.

```ts
watchdog_checkpoint({ summary: string, handoverFile?: string, sha?: string, claims?: Claim[] })
watchdog_handover({ status: "complete" | "partial" | "blocked", sha: string, summary: string,
                    handoverFile?: string, claims: Claim[] })
```

`watchdog_handover` records facts the worker cannot misstate: it resolves `sha` in the agent's
worktree, reads the branch and its tip, and sets `dirty` from `git status --porcelain`. A `sha` that
does not resolve is an error returned to the worker. A `sha` that is not the tip is accepted and
reported as such.

`handover` wakes the lead. `checkpoint` is recorded and shown in status and digest only. A hand-over
goes `stale` when the branch tip moves before the lead acknowledges it.

A worker that finishes with the host's `yield` and no hand-over yields `agent_stopped(completed)`.

### 9.3 Request budget

The effective budget `B` per agent follows the host's rule ([§4.1](#41-verified-in-source)). With
`B = 0` nothing in this section applies.

- At `budgetWarnFraction × B` (default 0.8) the agent's own instance steers it once: write the hand-over
  file, commit, call `watchdog_checkpoint`. The host's own notice follows at `B`.
- On `agent_stopped(budget | runtime_limit)` the run policy decides:
  - `notify` (default): the stop notice carries the hand-over excerpt, and a `resume` event with
    `mode: "suggested"` carries the ready-to-send resume text.
  - `resume`: send the standard resume message, only if a `checkpoint` or `handover` fact exists since
    the last start, the agent is not isolated, and `resumes < maxAutoResumes` (default 2). The stop is
    then recorded without waking the lead. Sending needs the `message_agent` capability
    ([§4.3](#43-gaps)). The deep import fails on the host named in
    [docs/host-contract.md](docs/host-contract.md), and a bundled copy does not share the host bus.
    Even with `unsupportedHostAccess: on`, the policy behaves as `notify`. A failed send wakes the
    lead.

The plugin never resumes after `refused`, `error`, `aborted`, `crashed` or `no_work`: it cannot see the
brief.

### 9.4 Stalls and branch tips

Per running agent the lead derives an activity time from the newest of: a line in its reporter file, a
progress or lifecycle frame. The agent's own instance tracks its activity from `agent_start`,
`message_end`, tool calls and tool results; once `stallMinutes` (default 5) has passed without any
activity and it still has `watchdog_justify` among its active tools, it steers itself once: call
`watchdog_justify` with a reason and the minutes it expects to stay stopped. A tool call in flight is
not activity — its start stamps the clock, so a long command reaches the threshold — and the host
queues the steer until the call returns, which is how a live turn that is quiet inside one tool call
gets asked. Its `justification` fact covers the agent until `<fact time> + minutes`, read back from
its own log even when the lead's snapshot lags. A worker without the tool is not asked.

The lead watches every agent of the run, `waiting` included, except itself. It computes
`due = max(activity + stallMinutes, cover end)` and raises `stalled` once per episode when
`due + 2 min` (`STALL_ANSWER_MINUTES`) has passed with the agent still `running` or `waiting`. When
that deadline is reached it re-checks the agent's session file mtime and re-derives the activity time
from it before deciding, so a write the frames missed ends the episode; the mtime is not stored back
into the agent's state. A justification with a future cover end clears `stalled`, and while it covers
the agent no `stalled` event is raised for that agent. Every justification also raises a one-off
`stall_justified` note whose subject is `<agentId>@<fact time>`; it is never cleared. `minutes` is
whole minutes since the activity time. A tool call still running at that point is reported with
`currentTool` set, so a long build reads differently from silence.

Every tick the lead runs one `git for-each-ref refs/heads` per known worktree root and diffs the
result. A change appends a `tip` record, which refreshes the branch tip the status and digest show
and marks a pending hand-over on that branch stale ([§9.2](#92-hand-over-and-checkpoint)); it is not
delivered. A branch that disappears shows an empty new tip, and the first sighting is a baseline.

### 9.5 Claims register

A claim is declared, not extracted:

```ts
interface Claim {
  kind: "unchanged" | "measured" | "verified" | "tested";
  subject: string; value?: number | string; unit?: string;
  paths?: string[]; base?: string;
  evidence?: { path?: string; line?: number; command?: string };
}
```

Workers list claims in `watchdog_handover`; the tool description requires every number and every
"unchanged", "verified" or "tested" statement in the report to appear there. The lead can add one it
reads in prose. Each gets an id (`C1`, `C2`, …) and a `source` (agent, tool call, ledger line).

Status: `open → verified | refuted | waived`, or `contradicted`.

- `contradicted` is set by the plugin for an `unchanged` claim with `paths`, when
  `git diff --quiet <base>..<sha> -- <paths>` reports a difference. It is a byte-level fact. An
  `unchanged` claim about something finer than a file stays `open`.
- `verified` needs the id of a tool call the plugin saw succeed in the **lead's** session after the
  claim was recorded. A `task` call id is accepted and shown as `via delegate`.
- `refuted` and `waived` need a reason.

Open and contradicted claims are listed inline when the hand-over is delivered, when the lead runs a
command whose argv begins with an entry of `acceptanceCommands`, and at the reply gate.

### 9.6 Artefact freshness

Checked when the lead `read`s a file, and when the final reply embeds one (`<img src>`,
`<iframe src>`, a Markdown image or link to a local path; this is syntax, not prose). The reply is
inspected, never rewritten.

An artefact's family is a declared glob set, else the files in its directory with the same extension
and the same name once digit runs are collapsed. Causes:

| `cause` | Fact |
|---|---|
| `superseded` | a member of the family has a newer mtime |
| `source_newer` | a declared source of the family is newer than the artefact |
| `tip_newer` | the ledger says the artefact was written at tip `A` and that branch is now at `B` |

At `read` the warning is `additionalContext` on that tool result, so it arrives before the lead writes
its reply. For an embed in the final text the host offers no earlier hook
([§4.3](#43-gaps)): the reply gate adds one continuation turn immediately. The warning states both
mtimes so that the lead can label the artefact correctly; the plugin does not check labels.

### 9.7 Declared invariants

The lead declares a constant and where it appears:

```ts
{ name: "fan_limit_mm", op: "<=", value: 1.5, unit: "mm",
  bind: [{ flag: "--fan-limit" }, { env: "FAN_LIMIT" },
         { file: "gates/*.toml", key: "router.fan_limit_mm" },
         { file: "scratch/**/*.py", assign: "FAN_LIMIT_MM" }] }
```

`op` is one of `<=`, `>=`, `==`, `in`, `subset`. Each agent's instance reads the declarations from
`state.json` and evaluates its own calls: a shell-lexed `bash` command for a bound flag or environment
assignment, and a written file for a bound key (JSON, TOML, YAML) or a top-level assignment to a bound
name. It records `observed` with the value only; the command line is not stored.
`invariant_violated` fires when the observed value fails `op`. A value that never passes through a
binding is invisible, and the declaration's status line says which bindings have been seen.

### 9.8 Worktree ownership

- `path_overlap`: two agents recorded a `write` to the same path in this run and at least two of them
  are live.
- `worktree_shared`: two live agents have overlapping `exec` intervals in the same worktree root. This
  is the rebuild race, reported as a fact about concurrency.

Writes made by a shell command are not attributed to a path; only the worktree is known. The plugin
does not isolate anything: `task.isolation` is the host's mechanism.

### 9.9 Services

- Declared: a `bash` call with `name` records the service, its `cwd` and `ready.port`.
- Exit: the host's `launch-completion` message, seen at `message_end`; `details.daemons[]` is typed.
  A unit that was never declared in this session (one the advisor started) is ignored.
- Probe: on `session_start` and every fourth tick, for services not known to have exited: a TCP connect
  to `ready.port` if declared, and whether `cwd` still exists. This finds what died while no session
  was listening.

### 9.10 Memory pressure

Linux: `MemAvailable / MemTotal` from `/proc/meminfo`, `some avg10` from `/proc/pressure/memory`, and
the cgroup v2 limit when one is set. `warn` below 15% available or PSI above 10; `critical` below 7% or
PSI above 40; cleared after two ticks back under the threshold. Elsewhere only `os.freemem()` is used
and the feature is marked degraded.

### 9.11 Refusals and model choice

When an agent stops `refused` or `no_work`, the ledger records the agent definition and model. On the
next `before_subagent_spawn` for that definition the handler returns a `note` naming the model that
refused and the alternates in `refusalFallbackModels`. With run policy `refusalFallback: "apply"` it
returns `model` as well. The default is `suggest`: choosing a model is the lead's decision.

### 9.12 Decisions and open questions

The lead records them with the lead tool. An `ask` tool result is recorded automatically as a decision
with `source: "ask"`: the question and the chosen values, both typed.

### 9.13 Kata bridge (optional)

Off unless `kata` is on `PATH` and the workspace is bound. It reads issue metadata fields, never comment
text: an issue whose `work.branch` equals an agent's branch becomes that agent's `issue`; a
`work.review_sha` equal to the branch tip is recorded as `handover_seen` with `source: "kata"`. It writes
nothing to Kata and delivers nothing the Kata plugin already delivers.

## 10. Surfaces

### 10.1 Worker tools

`watchdog_checkpoint` and `watchdog_handover` ([§9.2](#92-hand-over-and-checkpoint)), and
`watchdog_justify` ([§9.4](#94-stalls-and-branch-tips)). All three are inactive in the main session
and absent from a tool-restricted worker's tool list.

### 10.2 Lead tool

One tool, `watchdog`, inactive in subagents:

| `action` | Arguments |
|---|---|
| `status` | `section?` |
| `ack` | `key` |
| `claim_add`, `claim_verify`, `claim_refute`, `claim_waive` | [§9.5](#95-claims-register) |
| `invariant_set`, `invariant_remove` | [§9.7](#97-declared-invariants) |
| `family_set` | `name`, `globs[]`, `sources?` |
| `decision`, `question`, `answer` | `text`, `id?` |
| `policy` | keys of [§10.4](#104-run-policy) |

Actions are registered by the feature that owns them, through
`registerLeadAction(name, schema, handler)`. In 0.1 only `status`, `ack`, `decision`, `question`,
`answer` and `policy` are registered; the claim actions arrive with
[§9.5](#95-claims-register), the family actions with [§9.6](#96-artefact-freshness) and the invariant
actions with [§9.7](#97-declared-invariants).

### 10.3 Command

`/watchdog` prints status. `/watchdog doctor` lists each capability as available, degraded or missing,
with the reason. `/watchdog on|off` toggles the plugin for the session. `/watchdog policy <key> <value>`
sets run policy.

### 10.4 Run policy

Defaults come from plugin settings; a `policy` record overrides them for the run.

| Key | Default | Meaning |
|---|---|---|
| `onBudgetStop` | `notify` | `notify` or `resume` |
| `maxAutoResumes` | `2` | per agent |
| `budgetWarnFraction` | `0.8` | of the effective budget |
| `stallMinutes` | `5` | |
| `refusalFallback` | `suggest` | `suggest` or `apply` |
| `refusalFallbackModels` | empty | ordered model selectors |
| `acceptanceCommands` | `kata close`, `git merge`, `gh pr merge` | argv prefixes |
| `replyGate` | `continue` | `continue` or `off` |
| `wakeBurst`, `wakePerTenMinutes` | `2`, `4` | |
| `tickSeconds` | `15` | |
| `unsupportedHostAccess` | `off` | `on` allows the one deep import of [§9.3](#93-request-budget) |

The plugin settings declare `enabled`, `stallMinutes`, `tickSeconds`, `wakeBurst` and
`wakePerTenMinutes`. The other keys in this table are policy-only in 0.1: no mechanism reads
`onBudgetStop`, `maxAutoResumes`, `budgetWarnFraction`, `refusalFallback`, `refusalFallbackModels` or
`acceptanceCommands`, and a `policy` record that sets one changes no behaviour. `unsupportedHostAccess`
gates only the opt-in bus probe ([§4.3](#43-gaps)), which the plugin does not call, and `replyGate`
reads only at a stop, where nothing has registered a check to answer it.

## 11. Module layout

```text
src/index.ts              factory; picks the role
src/policy.ts             RunPolicy and its defaults from plugin settings
src/runtime.ts            Runtime, Detector, ToolCallFact, ToolResultFact (types only)
src/host/                 host.ts, capabilities.ts: the only code that imports omp, including its one optional deep import
src/ledger/               records.ts (every type in §6), log.ts, reducer.ts, state.ts, digest.ts
src/delivery/             advisories.ts, rate.ts, channel.ts
src/roles/                lead.ts, worker.ts
src/detectors/            one file per mechanism in §9, listed in detectors/index.ts
src/tools/                worker-signals.ts, lead-tool.ts
src/commands/watchdog.ts
test/                     unit tests, fake host, incident replays
```

The reducer folds every record type of [§6](#6-ledger) into `LedgerState`; a mechanism adds no state
shape of its own. A mechanism is one `Detector` in its own file, plus one line in
`src/detectors/index.ts`:

```ts
// src/runtime.ts
export type Role = "lead" | "worker";
export interface ToolCallFact { toolCallId: string; toolName: string; input: Record<string, unknown> }
export interface ToolResultFact extends ToolCallFact { isError: boolean; details: unknown }
export interface EventInput { name: string; subject: string; class: "wake" | "note" | "ledger"; payload: object }

export interface Detector {
  id: string;
  roles: readonly Role[];
  start(rt: Runtime): void | (() => void);
}

export interface Runtime {
  readonly role: Role;
  readonly agentId: string;
  readonly cwd: string;
  readonly ledgerDir: string;
  readonly host: Host;
  now(): number;
  state(): LedgerState;
  appendAgent(record: AgentRecordInput): void;
  git(cwd: string, args: readonly string[]): Promise<{ code: number; stdout: string }>;
  onToolCall(fn: (call: ToolCallFact) => string | void | Promise<string | void>): void;
  onToolResult(fn: (result: ToolResultFact) => string | void | Promise<string | void>): void;
  onReply(fn: (reply: { text: string }) => string | void | Promise<string | void>): void;
  // Lead role only; each throws in the worker role.
  appendRun(record: RunRecordInput): void;
  raise(event: EventInput): void;
  clear(key: string): void;
  onRecords(fn: (records: readonly LedgerRecord[], state: LedgerState) => void): void;
  every(seconds: number, fn: () => void | Promise<void>): void;
}
```

- `state()` is the reducer's output in the lead role and the last `state.json` read in the worker role.
- `raise` appends an `event` record with `key = name + ":" + subject`; it is a no-op while that key's
  episode is open. `clear` appends `event_state: cleared`. Delivery ([§8](#8-delivery-and-advisory-hygiene))
  consumes those records; a detector never sends a message itself.
- A string returned from an `onToolCall` or `onToolResult` callback becomes that call's
  `additionalContext`: this is the `inline` class.
- A string returned from an `onReply` callback goes through the reply gate
  ([§8.4](#84-never-blocking)). `onReply` is lead-only.
- `host` is the typed wrapper of `src/host/host.ts`; a detector that needs a host event the runtime
  does not expose subscribes through it.
- `every` hangs the callback off the single tick.
- A lead-tool action is added from the detector's own file with
  `registerLeadAction(name: string, parameters: object, run: (args: Record<string, unknown>, rt: Runtime) => string | Promise<string>): void`,
  exported from `src/tools/lead-tool.ts`.

Everything under `ledger/`, `delivery/` and `detectors/` reaches the clock, the file system and git only
through arguments or `Runtime`, so it runs under `bun test` without omp.

## 12. Limits and non-goals

- It reports facts and what changed. It makes no design decision and offers no opinion on quality.
- It writes only inside its ledger directory. It never edits a deliverable, a branch or an issue.
- It restarts nothing, except the standard resume after a budget or runtime stop when the run policy
  says so.
- It runs no model and reads no prose. Transcript review is the built-in advisor's job; an advisor can
  be pointed at `digest.md` from `WATCHDOG.md`.
- It cannot hold a reply back ([§4.3](#43-gaps)).
- A tool-restricted subagent has no hand-over tool; its stops are still reported.
- A refusal that a provider reports only as error text is `error`, not `refused`.
- It does not isolate agents, and it does not repeat the Kata plugin's hand-back, inbox or issue
  tracking.

## 13. Privacy

The ledger holds paths, counts, timestamps, ids, short hashes, and the text a worker passed to the
worker tools. It holds no file contents, no prompts and no model output; a command line is stored
only as the evidence behind a claim or as an `acceptanceCommands` policy entry. Host error
strings are stored verbatim, capped at 300 characters. Nothing leaves the machine.

## 14. Testing

- Unit tests for the reducer, each detector and delivery, with an injected clock and a temporary
  directory.
- A fake host (`test/fake-host.ts`) that records `on`, `events.on`, `sendMessage` and tool
  registrations.
- Host-contract probes that run a real `omp -p` with the extension and record the verified surfaces
  in [§4.1](#41-verified-in-source) and the disproved assumptions in
  [§4.2](#42-assumptions-disproved-by-the-host-contract).
- Incident replays: one fixture ledger per row of [§2](#2-incidents-and-the-mechanism-that-answers-each),
  asserting the exact events delivered and, as important, the ones that are not: a checkpoint does not
  wake the lead; a marker string in a comment has no path to an event; a cleared advisory is not
  repeated.

## 15. Open decisions

Taken provisionally; each is cheap to change before code depends on it.

| Decision | Chosen | Alternative |
|---|---|---|
| Ledger location | session artefacts directory | `.omp/watchdog/` in the project: easier to read, but needs ignoring and outlives its session |
| Unsupported host imports | off; features degrade | on by default for `message_agent`: enables auto-resume, at the cost of breaking on a host refactor |
| Reply gate | one continuation turn | off: no extra turn, stale embeds are reported one turn later |
| Claims | declared by tool | extracted by a model: catches undeclared claims, but adds cost and the advisor's failure modes |
