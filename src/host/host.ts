import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "@oh-my-pi/pi-coding-agent";
import type {
  SubagentLifecyclePayload,
  SubagentProgressPayload,
} from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import type { TaskToolDetails } from "@oh-my-pi/pi-coding-agent/task/task-details";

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
  sessionInit(): { agent?: string; isolated?: boolean } | undefined;
  isIdle(): boolean;
  interval(fn: () => void, ms: number): () => void;
  report(label: string, error: unknown): void;
}

// A failing subscription/writer is disabled for this session. Independent ones keep running.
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

export function sessionFactory(start: (host: Host) => Promise<void>): ExtensionFactory {
  return (pi) => {
    const report: Host["report"] = (label, error) => console.error(`[watchdog] ${label}`, error);
    pi.on(
      "session_start",
      guarded(report, "session_start", async (_event, ctx) => {
        const { agent, sessionManager: sm } = ctx;
        // omp's on() overloads pair each event with its handler. Preserve that pairing at
        // the public boundary; the forwarding implementation never changes the event.
        type Forward = (
          name: string,
          fn: (event: never, context: ExtensionContext) => unknown,
        ) => void;
        const on: Forward = (name, fn) =>
          (pi.on as Forward)(
            name,
            guarded(report, name, (event, context) => {
              if (context.agent.id === agent.id) return fn(event, context);
            }),
          );
        await start({
          agent,
          cwd: ctx.cwd,
          report,
          on: on as Host["on"],
          get model() {
            return ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
          },
          get sessionFile() {
            return sm.getSessionFile();
          },
          get artifactsDir() {
            return sm.getArtifactsDir();
          },
          get sessionId() {
            return sm.getSessionId();
          },
          get parentSession() {
            return sm.getHeader()?.parentSession;
          },
          sessionInit: () => sm.getEntries().findLast((e) => e.type === "session_init"),
          isIdle: () => ctx.isIdle(),
          events: {
            on: (channel: string, fn: (data: never) => void) =>
              pi.events.on(channel, guarded(report, channel, fn) as (data: unknown) => void),
            emit: pi.events.emit,
          },
          sendMessage: pi.sendMessage,
          sendUserMessage: pi.sendUserMessage,
          registerTool: pi.registerTool,
          registerCommand: pi.registerCommand,
          registerMessageRenderer: pi.registerMessageRenderer,
          setActiveTools: pi.setActiveTools,
          getActiveTools: pi.getActiveTools,
          interval(fn, ms) {
            const timer = ctx.setInterval(guarded(report, "tick", fn), ms);
            return () => ctx.clearTimer(timer);
          },
        });
      }),
    );
  };
}

export async function readSettings(cwd: string) {
  // The standalone CLI resolves its SDK subpaths asynchronously.
  const { getPluginSettings } = await import("@oh-my-pi/pi-coding-agent/extensibility/plugins");
  return getPluginSettings("omp-watchdog", cwd);
}
