import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

export type FakeAgent = ExtensionContext["agent"];
export type FakeHandler = (event: { type: string }, ctx: ExtensionContext) => unknown;
export type FakeBusListener = (data: unknown) => void;
export type FakeTool = Parameters<ExtensionAPI["registerTool"]>[0];
export type FakeCommand = Parameters<ExtensionAPI["registerCommand"]>[1];
/** The context a command handler takes; it is also an `ExtensionContext`, which tools and events take. */
export type FakeContext = Parameters<FakeCommand["handler"]>[1];

export interface FakeTimer {
  readonly kind: "interval" | "timeout";
  readonly ms: number;
  /** Fake-clock time of the next run. */
  dueAt: number;
  run(): unknown;
}

export interface FakeHostOptions {
  agent?: Partial<FakeAgent>;
  cwd?: string;
  sessionInit?: { agent?: string; isolated?: boolean };
  model?: { provider: string; id: string };
  asyncJobs?: FakeContext["getAsyncJobSnapshot"];
  /** Start of the fake clock, in epoch milliseconds. */
  now?: number;
}

/**
 * A fake of the omp extension host: only the surfaces named here exist on `pi` and `ctx`.
 * Both are plain objects, so a test removes or replaces a surface by assigning to it.
 */
export interface FakeHost {
  readonly pi: ExtensionAPI;
  readonly ctx: FakeContext;

  /** `ctx.agent`. */
  agent: FakeAgent;
  /** `ctx.isIdle()`. */
  idle: boolean;
  /** `ctx.sessionManager.getCwd()`. */
  cwd: string;
  sessionId?: string;
  /** `ctx.sessionManager.getSessionFile()`. */
  sessionFile: string | undefined;
  /** `ctx.sessionManager.getArtifactsDir()`. */
  artifactsDir: string | null;
  parentSession?: string;
  readonly errors: Array<{ message: string; details: unknown }>;
  readonly renderers: Map<string, Parameters<ExtensionAPI["registerMessageRenderer"]>[1]>;
  readonly entries: ReturnType<FakeContext["sessionManager"]["getEntries"]>;

  /** Handlers registered with `pi.on`, by event name. */
  readonly handlers: Map<string, FakeHandler[]>;
  /** Listeners registered with `pi.events.on`, by channel. */
  readonly busListeners: Map<string, FakeBusListener[]>;
  /** Calls to `pi.sendMessage`. */
  readonly messages: Array<{ message: unknown; options: unknown }>;
  /** Calls to `pi.sendUserMessage`. */
  readonly userMessages: Array<{ content: unknown; options: unknown }>;
  /** Definitions passed to `pi.registerTool`. */
  readonly tools: FakeTool[];
  /** Options passed to `pi.registerCommand`, by command name. */
  readonly commands: Map<string, FakeCommand>;
  /** Calls to `pi.setActiveTools`. */
  readonly activeTools: string[][];
  /** Timers that have not been cleared; a fired timeout is removed. */
  readonly timers: FakeTimer[];
  /** Calls to `ctx.setInterval` so far, cleared or not. */
  intervalsCreated: number;

  /** The fake clock, in epoch milliseconds. */
  now(): number;
  /**
   * Run the `pi.on` handlers of `event` in registration order with `{ type: event, ...payload }`
   * and `ctx`, awaiting each; returns their results.
   */
  emit(event: string, payload?: object, agent?: FakeAgent): Promise<unknown[]>;
  /** Move the fake clock forward, running each due timer in time order and awaiting it. */
  advance(ms: number): Promise<void>;
  readonly notifications: string[];
}

const DEFAULT_NOW = Date.UTC(2026, 0, 1);

export function createFakeHost(options: FakeHostOptions = {}): FakeHost {
  let clock = options.now ?? DEFAULT_NOW;

  const schedule = (kind: FakeTimer["kind"], callback: unknown, ms = 0, args: unknown[] = []) => {
    const timer: FakeTimer = {
      kind,
      ms,
      dueAt: clock + ms,
      run: () => (callback as (...rest: unknown[]) => unknown)(...args),
    };
    host.timers.push(timer);
    return timer;
  };
  const drop = (timer: unknown) => {
    const index = host.timers.indexOf(timer as FakeTimer);
    if (index !== -1) host.timers.splice(index, 1);
  };

  let enabledTools: string[] = [];
  const pi = {
    logger: {
      error(message: string, details: unknown) {
        host.errors.push({ message, details });
      },
    },
    registerMessageRenderer(
      name: string,
      renderer: Parameters<ExtensionAPI["registerMessageRenderer"]>[1],
    ) {
      host.renderers.set(name, renderer);
    },
    on(event: string, handler: FakeHandler) {
      const list = host.handlers.get(event) ?? [];
      list.push(handler);
      host.handlers.set(event, list);
    },
    events: {
      on(channel: string, listener: FakeBusListener) {
        const list = host.busListeners.get(channel) ?? [];
        list.push(listener);
        host.busListeners.set(channel, list);
        return () => {
          const index = list.indexOf(listener);
          if (index !== -1) list.splice(index, 1);
        };
      },
      emit(channel: string, data: unknown) {
        for (const listener of [...(host.busListeners.get(channel) ?? [])]) listener(data);
      },
    },
    sendMessage(message: unknown, messageOptions?: unknown) {
      host.messages.push({ message, options: messageOptions });
    },
    async sendUserMessage(content: unknown, messageOptions?: unknown) {
      host.userMessages.push({ content, options: messageOptions });
    },
    registerTool(tool: FakeTool) {
      host.tools.push(tool);
      if (!tool.defaultInactive && !tool.hidden && !enabledTools.includes(tool.name))
        enabledTools.push(tool.name);
    },
    registerCommand(name: string, command: FakeCommand) {
      host.commands.set(name, command);
    },
    getActiveTools: () => [...enabledTools],
    async setActiveTools(toolNames: string[]) {
      enabledTools = [...toolNames];
      host.activeTools.push([...toolNames]);
    },
  };

  const ctx = {
    cwd: options.cwd ?? process.cwd(),
    hasUI: false,
    ui: { notify: (message: string) => host.notifications.push(message) },
    model: options.model,
    get agent() {
      return host.agent;
    },
    isIdle: () => host.idle,
    getAsyncJobSnapshot: options.asyncJobs ?? (() => null),
    sessionManager: {
      getCwd: () => host.cwd,
      getHeader: () => ({ parentSession: host.parentSession }),
      getSessionId: () => host.sessionId ?? host.sessionFile ?? "fake-session",
      getLeafEntry: () => host.entries.at(-1),
      getEntry: (id: string) => host.entries.find((entry) => entry.id === id),
      getEntries: () =>
        options.sessionInit
          ? [{ type: "session_init", ...options.sessionInit }, ...host.entries]
          : host.entries,
      getSessionFile: () => host.sessionFile,
      getArtifactsDir: () => host.artifactsDir,
    },
    setInterval(callback: unknown, ms?: number, ...args: unknown[]) {
      host.intervalsCreated += 1;
      return schedule("interval", callback, ms, args);
    },
    setTimeout(callback: unknown, ms?: number, ...args: unknown[]) {
      return schedule("timeout", callback, ms, args);
    },
    clearTimer: drop,
  };

  const host: FakeHost = {
    pi: pi as unknown as ExtensionAPI,
    ctx: ctx as unknown as FakeContext,
    agent: { kind: "main", id: "Main", name: "main", depth: 0, ...options.agent },
    idle: true,
    cwd: ctx.cwd,
    sessionFile: undefined,
    artifactsDir: null,
    errors: [],
    renderers: new Map(),
    entries: [],
    handlers: new Map(),
    busListeners: new Map(),
    messages: [],
    userMessages: [],
    tools: [],
    commands: new Map(),
    activeTools: [],
    timers: [],
    notifications: [],
    intervalsCreated: 0,
    now: () => clock,
    async emit(event, payload = {}, agent) {
      const ctx = agent ? { ...host.ctx, agent } : host.ctx;
      const results: unknown[] = [];
      for (const handler of [...(host.handlers.get(event) ?? [])]) {
        results.push(await handler({ ...payload, type: event }, ctx));
      }
      return results;
    },
    async advance(ms) {
      const end = clock + ms;
      for (;;) {
        let next: FakeTimer | undefined;
        for (const timer of host.timers) {
          if (timer.dueAt <= end && (next === undefined || timer.dueAt < next.dueAt)) next = timer;
        }
        if (next === undefined) break;
        clock = Math.max(clock, next.dueAt);
        if (next.kind === "timeout") drop(next);
        // A repeating timer always moves forward, so a zero period cannot loop forever.
        else next.dueAt += Math.max(next.ms, 1);
        await next.run();
      }
      clock = end;
    },
  };
  return host;
}
