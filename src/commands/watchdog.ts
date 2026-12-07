import { rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CapabilityStatus } from "../host/capabilities.ts";
import type { Host } from "../host/host.ts";
import type { Runtime } from "../runtime.ts";
import { runAction } from "../tools/lead-tool.ts";

const checks = new Map<string, (rt: Runtime) => CapabilityStatus>();
export function registerDoctorCheck(
  id: string,
  check: (rt: Runtime) => { status: "available" | "degraded" | "missing"; reason?: string },
): void {
  checks.set(id, check);
}
const marker = (dir: string) => join(dir, "off");
export function isSessionOff(dir: string) {
  return !!statSync(marker(dir), { throwIfNoEntry: false });
}
function line(id: string, result: CapabilityStatus) {
  return `${id}: ${result.status}${result.reason ? ` — ${result.reason}` : ""}`;
}
export function registerWatchdogCommand(
  host: Host,
  dir: string,
  rt?: Runtime,
  disabled: readonly string[] = [],
) {
  host.registerCommand("watchdog", {
    description:
      "Show watchdog status, diagnose capabilities, toggle this session, or set run policy.",
    async handler(raw, ctx) {
      const args = raw.trim();
      let output: string;
      if (args === "off" || args === "on") {
        if ((args === "on") !== !!rt) {
          if (args === "off") writeFileSync(marker(dir), "");
          else rmSync(marker(dir));
          await host.restart();
        }
        output = `Watchdog is ${args}.`;
      } else if (args === "doctor") {
        const lines = Object.entries(host.capabilities()).map(([id, result]) => line(id, result));
        if (rt) {
          for (const [id, check] of checks) {
            const result = check(rt);
            if (result.status !== "available") lines.push(line(id, result));
          }
        } else {
          for (const id of new Set([...disabled, ...checks.keys()]))
            lines.push(line(id, { status: "missing", reason: "Watchdog is off for this session" }));
        }
        output = lines.join("\n");
      } else if (!rt) output = "Watchdog is off. Use /watchdog on to enable it.";
      else if (!args) output = await runAction("status", {}, rt);
      else {
        const match = /^policy\s+(\S+)\s+([\s\S]+)$/.exec(args);
        if (!match?.[1] || !match[2])
          throw new Error("Usage: /watchdog [doctor | on | off | policy <key> <value>]");
        const [, key, value] = match;
        // Enum values can be unquoted; numbers and lists use JSON syntax.
        const parsed: unknown = /^[A-Za-z]/.test(value) ? value : JSON.parse(value);
        output = await runAction("policy", { [key]: parsed }, rt);
      }
      ctx.ui.notify(output, "info");
    },
  });
}
