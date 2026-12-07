import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { isMainThread } from "node:worker_threads";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type {
  SubagentLifecyclePayload,
  SubagentProgressPayload,
} from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import {
  probeCapabilities,
  probeUnsupportedHostAccess,
  readHostBudgetSettings,
} from "../../src/host/capabilities.ts";

const steer = "Host contract: continue your assigned task.";
const note = "host-contract.compaction-note";

type ProbeData = {
  start: {
    agent: ExtensionContext["agent"];
    file: string | undefined;
    artifacts: string | null;
    isMainThread: boolean;
    tools: string[];
  };
  interval: { isMainThread: boolean };
  lifecycle: string;
  progress: string;
  budget: {
    softRequestBudget: number;
    agentSoftRequestBudget: Record<string, number | null>;
    maxRuntimeMs: number;
  };
  budget_error: string;
  irc_error: string;
  steer_error: string;
  compact_error: string;
  irc: { to: string; outcome: string; error?: string };
  context: string[];
  edit: string[];
  assistant: {
    stopReason: string;
    stopDetails: { type: string; category?: string | null | undefined } | null;
    model: string;
    usage: { cost: { total: number } };
  };
  steer_sent: null;
  compact_requested: null;
  "session.compacting": null;
  session_compact: string;
  nextTurn_sent: null;
};
export type Observation = {
  [K in keyof ProbeData]: { id: string; event: K; data: ProbeData[K] };
}[keyof ProbeData];

export default function probe(pi: ExtensionAPI) {
  const output = process.env.WATCHDOG_PROBE_JSON;
  if (!output) throw new Error("WATCHDOG_PROBE_JSON is required");
  const scenario = process.env.WATCHDOG_PROBE_SCENARIO;
  const model = process.env.WATCHDOG_PROBE_MODEL;
  if (!model) throw new Error("WATCHDOG_PROBE_MODEL is required");
  let agent: ExtensionContext["agent"];
  // Each append is one write, including on worker threads. Only the root serializes the journal.
  const record = <K extends keyof ProbeData>(event: K, data: ProbeData[K]) => {
    appendFileSync(`${output}.jsonl`, `${JSON.stringify({ id: agent.id, event, data })}\n`);
  };
  const failure = (error: unknown) => String(error instanceof Error ? error.message : error);
  if (scenario === "pressure") {
    const endpoint = process.env.WATCHDOG_PROBE_ENDPOINT;
    if (!endpoint) throw new Error("WATCHDOG_PROBE_ENDPOINT is required");
    pi.registerProvider("probe-wire", {
      baseUrl: endpoint,
      api: "anthropic-messages",
      apiKey: "local-test-only",
      models: [
        {
          id: "probe",
          name: "Refusal input",
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100000,
          maxTokens: 1024,
        },
      ],
    });
  }
  pi.on("before_subagent_spawn", () => ({
    model: scenario === "pressure" ? "probe-wire/probe" : model,
  }));
  pi.on("session_start", (_event, ctx) => {
    agent = ctx.agent;
    record("start", {
      agent,
      file: ctx.sessionManager.getSessionFile(),
      artifacts: ctx.sessionManager.getArtifactsDir(),
      isMainThread,
      tools: pi.getActiveTools(),
    });
    if (agent.kind === "main") {
      process.once("exit", () => {
        const records = readFileSync(`${output}.jsonl`, "utf8").trimEnd().split("\n");
        writeFileSync(output, `[${records.join(",\n")}]\n`);
      });
      try {
        record("budget", readHostBudgetSettings(ctx.cwd));
      } catch (err) {
        record("budget_error", failure(err));
      }
    }
    const timer = ctx.setInterval(() => {
      record("interval", { isMainThread });
      ctx.clearTimer(timer);
    }, 5);
    let ircSent = false;
    pi.events.on("task:subagent:lifecycle", (raw) => {
      const frame = raw as SubagentLifecyclePayload;
      record("lifecycle", frame.id);
    });
    pi.events.on("task:subagent:progress", async (raw) => {
      const { progress } = raw as SubagentProgressPayload;
      record("progress", progress.id);
      // Only a known, local, already-running child of this isolated print process.
      if (
        scenario !== "tree" ||
        agent.kind !== "main" ||
        progress.id !== "Branch" ||
        progress.requests < 1 ||
        ircSent
      )
        return;
      ircSent = true;
      try {
        let IrcBus = await probeUnsupportedHostAccess(pi, "on");
        if (!IrcBus) {
          record(
            "irc_error",
            probeCapabilities(pi, ctx).message_agent.reason ?? "IRC bus unavailable",
          );
          const peer = process.env.WATCHDOG_PROBE_PEER_BUS;
          if (!peer) throw new Error("WATCHDOG_PROBE_PEER_BUS is required");
          ({ IrcBus } = await import(peer));
          if (!IrcBus) throw new Error("Packaged peer has no IrcBus");
        }
        const receipt = await IrcBus.global().send({
          from: agent.id,
          to: progress.id,
          body: "Host contract receipt; no reply needed.",
          localOnly: true,
        });
        record("irc", receipt);
      } catch (err) {
        record("irc_error", failure(err));
      }
    });
  });
  let steerSent = false;
  pi.on("before_provider_request", (_event, ctx) => {
    if (scenario === "tree" && ctx.agent.depth === 1 && !steerSent) {
      steerSent = true;
      record("steer_sent", null);
      void pi
        .sendUserMessage(steer, { deliverAs: "steer", attribution: "agent" })
        .catch((err) => record("steer_error", failure(err)));
    }
  });
  let compact = false;
  pi.on("tool_result", (event, ctx) => {
    if (
      scenario === "tree" &&
      agent.kind === "main" &&
      event.toolName === "task" &&
      !event.isError &&
      !compact
    ) {
      compact = true;
      record("compact_requested", null);
      ctx.setTimeout(() => {
        void ctx.compact({ mode: "soft" }).catch((err) => record("compact_error", failure(err)));
      }, 20);
    }
  });
  pi.on("session.compacting", () => {
    record("session.compacting", null);
    return { context: ["Keep the most recent user intent."] };
  });
  pi.on("session_compact", (event) => {
    record("session_compact", event.compactionEntry.id);
    pi.sendMessage(
      { customType: note, content: "Probe note; no action required.", display: false },
      { deliverAs: "nextTurn" },
    );
    record("nextTurn_sent", null);
  });
  pi.on("context", ({ messages }) => {
    const markers: string[] = [];
    for (const msg of messages) {
      if (msg.role === "compactionSummary") markers.push("summary");
      if (msg.role === "custom" && msg.customType === note) markers.push("note");
      if (msg.role === "developer" || msg.role === "user") {
        const text =
          typeof msg.content === "string"
            ? msg.content
            : msg.content
                .filter((b) => b.type === "text")
                .map((b) => b.text)
                .join("");
        if (text === steer && msg.attribution === "agent") markers.push("self_steer");
        if (msg.role === "developer" && text.startsWith("Resume the user's latest intent."))
          markers.push("auto_continue");
      }
    }
    if (markers.length) record("context", markers);
  });
  pi.on("message_end", ({ message }) => {
    if (message.role === "assistant")
      record("assistant", {
        stopReason: message.stopReason,
        stopDetails: message.stopDetails ?? null,
        model: message.model,
        usage: message.usage,
      });
  });
  pi.on("tool_call", (event) => {
    if (event.toolName === "edit") record("edit", Object.keys(event.input));
  });
}
