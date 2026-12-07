import { afterEach, beforeEach, expect } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWatchdog } from "../src/index.ts";
import { readFrom } from "../src/ledger/log.ts";
import { replay } from "../src/ledger/state.ts";
import { createFakeHost, type FakeHost, type FakeHostOptions } from "./fake-host.ts";

export function sessions() {
  let root: string;
  const hosts: FakeHost[] = [];
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "watchdog-surface-"));
  });
  afterEach(async () => {
    for (const host of hosts.splice(0)) {
      await host.emit("session_shutdown");
      expect(host.errors).toEqual([]);
    }
    rmSync(root, { recursive: true, force: true });
  });
  return async (
    options: FakeHostOptions = {},
    settings = async (): Promise<Record<string, unknown>> => ({}),
  ) => {
    const host = createFakeHost({ cwd: root, ...options });
    hosts.push(host);
    host.artifactsDir = root;
    host.sessionFile = join(root, `${host.agent.id}.jsonl`);
    await createWatchdog({
      settings,
      now: host.now,
      budgets: () => ({ softRequestBudget: 100, agentSoftRequestBudget: {}, maxRuntimeMs: 100000 }),
    })(host.pi);
    await host.emit("session_start");
    const dir = join(root, "watchdog");
    return {
      host,
      root,
      dir,
      state: () => replay(dir),
      records: () => readFrom(join(dir, "run.jsonl"), 0).records,
      async action(action: string, args: Record<string, unknown> = {}) {
        const tool = host.tools.find((t) => t.name === "watchdog");
        assert(tool);
        const result = await tool.execute("id", { action, args }, undefined, undefined, host.ctx);
        const content = result.content[0];
        assert(content?.type === "text");
        return content.text;
      },
      async command(args: string) {
        const command = host.commands.get("watchdog");
        assert(command);
        await command.handler(args, host.ctx);
        return host.notifications.at(-1) ?? "";
      },
      lifecycle(id: string, status: string) {
        host.pi.events.emit("task:subagent:lifecycle", { id, status, agent: "task", index: 0 });
      },
      async receipt(index: number) {
        const message = host.messages[index]?.message;
        assert(message && typeof message === "object");
        await host.emit("message_end", { message: { role: "custom", ...message } });
      },
    };
  };
}
