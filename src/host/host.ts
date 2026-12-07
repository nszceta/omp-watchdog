import { statSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "@oh-my-pi/pi-coding-agent";
import type { AsyncJobSnapshot } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import type {
  SubagentLifecyclePayload,
  SubagentProgressPayload,
} from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import type { TaskToolDetails } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { type CapabilityName, type CapabilityStatus, probeCapabilities } from "./capabilities.ts";

export type { TaskToolDetails };

type BusFrames = {
  "task:subagent:lifecycle": SubagentLifecyclePayload;
  "task:subagent:progress": SubagentProgressPayload;
};
export interface Host
  extends Pick<
    ExtensionAPI,
    | "on"
    | "sendMessage"
    | "sendUserMessage"
    | "registerTool"
    | "registerCommand"
    | "registerMessageRenderer"
    | "setActiveTools"
    | "getActiveTools"
  > {
  events: {
    on<K extends keyof BusFrames>(channel: K, fn: (data: BusFrames[K]) => void): () => void;
    on(channel: string, fn: (data: unknown) => void): () => void;
    emit(channel: string, data: unknown): void;
  };
  readonly agent: ExtensionContext["agent"];
  readonly cwd: string;
  readonly model: string;
  readonly sessionFile: string | undefined;
  readonly artifactsDir: string | null;
  readonly sessionId: string;
  readonly parentSession: string | undefined;
  readonly active: boolean;
  onDispose(fn: () => void): void;
  sessionLeafId(): string | undefined;
  customMessageEntries(
    type: string,
    since: number,
    from: string,
    after?: string,
  ): { next?: string; details: unknown[] };
  sessionInit(): { agent?: string; isolated?: boolean } | undefined;
  isIdle(): boolean;
  asyncJobs(): AsyncJobSnapshot | null;
  interval(fn: () => void, ms: number): () => void;
  report(label: string, error: unknown): void;
  sessionBoundaryId(): string | undefined;
  restart(): Promise<void>;
  capabilities(): Record<CapabilityName, CapabilityStatus>;
}

// A failing subscription/writer is disabled for this session. Independent ones keep running.
export function guarded<A extends unknown[], R>(
  report: Host["report"],
  label: string,
  fn: (...args: A) => R,
): (...args: A) => (R extends Promise<infer Value> ? Promise<Value | undefined> : R) | undefined;
export function guarded<A extends unknown[], R>(
  report: Host["report"],
  label: string,
  fn: (...args: A) => R,
) {
  let failed = false;
  const fail = (error: unknown) => {
    if (!failed) {
      failed = true;
      report(label, error);
    }
  };
  return (...args: A) => {
    if (failed) return;
    try {
      const result = fn(...args);
      return result instanceof Promise ? result.catch(fail) : result;
    } catch (error) {
      fail(error);
    }
  };
}

// An omp tool adapter and a command's UI entry can outlive a session. Install
// their callbacks once; replace the target, not the registration, on a switch.
function registrations(
  pi: ExtensionAPI,
  report: Host["report"],
  refresh: () => Promise<void> | undefined,
) {
  const slots = new Map<string, { target: unknown }>();
  function bind<T>(key: string, target: T, install: (current: () => T | undefined) => void) {
    const existing = slots.get(key);
    if (existing) {
      existing.target = target;
      return;
    }
    const slot = { target: target as unknown };
    // For a given registration name the detector owns one schema/callback type.
    install(() => slot.target as T | undefined);
    slots.set(key, slot);
  }
  const registerTool: Host["registerTool"] = (tool) => {
    const key = `tool:${tool.name}`;
    const callbacks = {
      execute: tool.execute.bind(tool),
      renderCall: tool.renderCall && guarded(report, key, tool.renderCall),
      renderResult: tool.renderResult && guarded(report, key, tool.renderResult),
      onSession: tool.onSession && guarded(report, key, tool.onSession),
      shellEnv: tool.shellEnv && guarded(report, key, tool.shellEnv),
      approvalCacheTargets:
        tool.approvalCacheTargets && guarded(report, key, tool.approvalCacheTargets),
    };
    bind(key, callbacks, (get) => {
      const definition: typeof tool = {
        ...tool,
        execute: async (...args) => {
          const pending = refresh();
          if (pending) await pending;
          return (
            get()?.execute(...args) ?? {
              isError: true,
              content: [{ type: "text", text: "Watchdog tool is unavailable in this session." }],
            }
          );
        },
        ...(tool.renderCall && { renderCall: (...args) => get()?.renderCall?.(...args) }),
        ...(tool.renderResult && { renderResult: (...args) => get()?.renderResult?.(...args) }),
        ...(tool.onSession && { onSession: (...args) => get()?.onSession?.(...args) }),
        ...(tool.shellEnv && { shellEnv: (...args) => get()?.shellEnv?.(...args) }),
        ...(tool.approvalCacheTargets && {
          approvalCacheTargets: (...args) => get()?.approvalCacheTargets?.(...args),
        }),
      };
      pi.registerTool(definition);
    });
  };
  const registerCommand: Host["registerCommand"] = (name, command) => {
    const key = `command:${name}`;
    bind(
      key,
      {
        handler: command.handler.bind(command),
        complete:
          command.getArgumentCompletions && guarded(report, key, command.getArgumentCompletions),
      },
      (get) =>
        pi.registerCommand(name, {
          ...command,
          handler: async (...args) => {
            const pending = refresh();
            if (pending) await pending;
            await get()?.handler(...args);
          },
          ...(command.getArgumentCompletions && {
            getArgumentCompletions: (prefix) => get()?.complete?.(prefix) ?? null,
          }),
        }),
    );
  };
  const registerMessageRenderer: Host["registerMessageRenderer"] = (name, renderer) => {
    const key = `renderer:${name}`;
    bind(key, guarded(report, key, renderer), (get) =>
      pi.registerMessageRenderer(name, (...args: Parameters<typeof renderer>) => get()?.(...args)),
    );
  };
  return {
    registerTool,
    registerCommand,
    registerMessageRenderer,
    clear() {
      for (const slot of slots.values()) slot.target = undefined;
    },
  };
}

type Handler = (event: never, ctx: ExtensionContext) => unknown;
type Forward = (name: string, fn: Handler) => void;

export function sessionFactory<T>(
  start: (
    host: Host,
    refresh: () => Promise<T | undefined> | undefined,
    previous?: T,
  ) => Promise<T | undefined>,
): ExtensionFactory {
  return (pi) => {
    const report: Host["report"] = (label, error) =>
      pi.logger?.error(`[watchdog] ${label}`, { error: String(error) });
    const names = registrations(pi, report, () => transition ?? scope?.refresh());
    const installed = new Set<string>();
    // Keep the bus subscribed during a handoff: settings and git are asynchronous,
    // and unlike extension hooks a bus emitter does not wait for activation.
    type Listener = (data: never) => void;
    const channels = new Map<string, { listeners: Set<Listener>; off(): void }>();
    let activating = false;
    function subscribe(channel: string, fn: Listener) {
      let slot = channels.get(channel);
      if (!slot) {
        const listeners = new Set<Listener>();
        const dispatch = (data: unknown) => {
          for (const listener of listeners) listener(data as never);
        };
        const off = pi.events.on(
          channel,
          guarded(report, channel, (data: unknown) => {
            const pending = transition ?? scope?.refresh();
            if (pending) return pending.then(() => dispatch(data));
            dispatch(data);
          }),
        );
        slot = { listeners, off };
        channels.set(channel, slot);
      }
      const listener = guarded(report, channel, fn);
      slot.listeners.add(listener);
      return () => {
        slot.listeners.delete(listener);
        if (!activating && !slot.listeners.size) {
          slot.off();
          channels.delete(channel);
        }
      };
    }
    let scope:
      | {
          agentId: string;
          sessionId: string;
          dir: string | null;
          handlers: Map<string, Handler[]>;
          tick?: () => unknown;
          refresh(): Promise<void> | undefined;
          dispose(finalize: boolean): void;
        }
      | undefined;
    // A transition awaits settings and git. Serialize transitions so a second
    // switch cannot install a role while the first is still starting.
    let current: T | undefined;
    let transition: Promise<void> | undefined;
    function enqueue(label: string, action: () => Promise<void>) {
      const next = (transition ?? Promise.resolve())
        .then(action)
        .catch((error) => report(label, error))
        .finally(() => {
          if (transition === next) transition = undefined;
        });
      transition = next;
      return next;
    }
    async function reconcile(ctx: ExtensionContext, finalize = false, restart = false) {
      const dir = ctx.sessionManager.getArtifactsDir();
      if (restart || !scope || dir !== scope.dir) {
        activating = true;
        try {
          const previous =
            scope?.sessionId === ctx.sessionManager.getSessionId() ? current : undefined;
          dispose(finalize && (restart || previous === undefined));
          await activate(dir, ctx, previous);
        } finally {
          activating = false;
          for (const [channel, slot] of channels) {
            // Keep the empty forwarder while paused: frames arriving during the
            // next activation must reach its new listeners after startup.
            if (slot.listeners.size || (restart && !current)) continue;
            slot.off();
            channels.delete(channel);
          }
        }
      }
    }
    function install(name: string) {
      if (installed.has(name)) return;
      installed.add(name);
      (pi.on as Forward)(
        name,
        guarded(report, name, async (event, ctx) => {
          if (scope && ctx.agent.id !== scope.agentId) return;
          if (
            name === "session_start" ||
            name === "session_switch" ||
            name === "session_branch" ||
            name === "session_tree" ||
            name === "session_shutdown"
          ) {
            return enqueue(name, async () => {
              if (name === "session_shutdown") {
                try {
                  await dispatch(name, event, ctx);
                } finally {
                  dispose(ctx.sessionManager.getArtifactsDir() === scope?.dir);
                  for (const slot of channels.values()) slot.off();
                  channels.clear();
                }
                return;
              }
              await reconcile(ctx, true);
              await dispatch(name, event, ctx);
            });
          }
          if (scope && ctx.sessionManager.getArtifactsDir() !== scope.dir)
            await enqueue(name, () => reconcile(ctx));
          else if (transition) await transition;
          return dispatch(name, event, ctx);
        }),
      );
    }
    async function dispatch(name: string, event: never, ctx: ExtensionContext) {
      let result: unknown;
      const handlers = scope?.handlers.get(name);
      if (handlers)
        for (const fn of handlers) {
          const next = await fn(event, ctx);
          if (next !== undefined) result = next;
        }
      return result;
    }
    function dispose(finalize: boolean) {
      if (!scope) return;
      scope.dispose(finalize);
      scope = undefined;
      current = undefined;
      names.clear();
    }
    async function activate(dir: string | null, ctx: ExtensionContext, previous?: T) {
      for (const name of ["session_switch", "session_branch", "session_tree", "session_shutdown"])
        install(name);
      const { agent, sessionManager: sm } = ctx;
      const handlers = new Map<string, Handler[]>();
      const cleanup = new Set<() => void>();
      let active = true;
      let disposing = false;
      function refresh() {
        if (active && !disposing && sm.getArtifactsDir() !== dir)
          return enqueue("session relocation", () => reconcile(ctx));
      }
      function track(fn: () => void) {
        const stop = () => {
          if (cleanup.delete(stop)) fn();
        };
        cleanup.add(stop);
        return stop;
      }
      scope = {
        agentId: agent.id,
        sessionId: sm.getSessionId(),
        dir,
        handlers,
        refresh,
        dispose(finalize) {
          disposing = true;
          // A real switch can still flush the old ledger; a rename or delete cannot.
          active = finalize && !!dir && !!statSync(dir, { throwIfNoEntry: false });
          // Last installed, first stopped; the final ledger flush was installed first.
          for (const stop of [...cleanup].reverse()) guarded(report, "session cleanup", stop)();
          active = false;
        },
      };
      const on: Forward = (name, fn) => {
        install(name);
        const list = handlers.get(name);
        const handler = guarded(report, name, fn);
        if (list) list.push(handler);
        else handlers.set(name, [handler]);
      };
      let scannedLeaf: string | undefined;
      let scannedBoundary: string | undefined;
      const host: Host = {
        agent,
        get cwd() {
          return sm.getCwd();
        },
        report,
        on: on as Host["on"],
        artifactsDir: dir,
        get active() {
          return active && (disposing || dir === sm.getArtifactsDir());
        },
        onDispose(fn) {
          cleanup.add(fn);
        },
        get model() {
          return ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
        },
        get sessionFile() {
          return sm.getSessionFile();
        },
        get sessionId() {
          return sm.getSessionId();
        },
        get parentSession() {
          return sm.getHeader()?.parentSession;
        },
        sessionLeafId: () => sm.getLeafEntry()?.id,
        customMessageEntries(type, since, from, after) {
          const details: unknown[] = [];
          // A deferred message keeps its creation time, not its position in the journal.
          // Page even the initial walk, where a restarted lead has no receipt cursor.
          let id: string | null = from;
          for (let n = 0; id && id !== after && n < 256; n++) {
            const entry = sm.getEntry(id);
            if (!entry) return { details };
            id = entry.parentId;
            if (
              entry.type === "custom_message" &&
              entry.customType === type &&
              Date.parse(entry.timestamp) >= since &&
              !entry.excludeFromContext
            )
              details.push(entry.details);
          }
          return { ...(id && id !== after && { next: id }), details };
        },
        sessionInit: () => sm.getEntries().findLast((e) => e.type === "session_init"),
        isIdle: () => ctx.isIdle(),
        asyncJobs: () => ctx.getAsyncJobSnapshot(),
        events: {
          on: (channel: string, fn: (data: never) => void) => track(subscribe(channel, fn)),
          emit: pi.events.emit,
        },
        sendMessage: pi.sendMessage,
        sendUserMessage: pi.sendUserMessage,
        registerTool: names.registerTool,
        registerCommand: names.registerCommand,
        registerMessageRenderer: names.registerMessageRenderer,
        setActiveTools: pi.setActiveTools,
        getActiveTools: pi.getActiveTools,
        interval(fn, ms) {
          const tick = guarded(report, "tick", fn);
          if (scope) scope.tick = tick;
          const timer = ctx.setInterval(
            guarded(report, "tick", () => {
              const moved = refresh();
              if (moved) return moved.then(() => scope?.tick?.());
              if (active) return tick();
            }),
            ms,
          );
          return track(() => ctx.clearTimer(timer));
        },
        sessionBoundaryId() {
          const leaf = sm.getLeafEntry();
          let entry = leaf;
          // The previous leaf is a shortcut only if it is on this branch.
          while (entry && entry.id !== scannedLeaf) {
            if (entry.type === "compaction" || entry.type === "reset_boundary") break;
            entry = entry.parentId ? sm.getEntry(entry.parentId) : undefined;
          }
          if (!entry || entry.id !== scannedLeaf) scannedBoundary = entry?.id;
          scannedLeaf = leaf?.id;
          return scannedBoundary;
        },
        restart: () => enqueue("watchdog restart", () => reconcile(ctx, true, true)),
        capabilities: () => probeCapabilities(pi, ctx),
      };
      current = await start(host, () => refresh()?.then(() => current), previous);
    }
    install("session_start");
  };
}

export async function readSettings(cwd: string) {
  // The standalone CLI resolves its SDK subpaths asynchronously.
  const { getPluginSettings } = await import("@oh-my-pi/pi-coding-agent/extensibility/plugins");
  return getPluginSettings("omp-watchdog", cwd);
}
