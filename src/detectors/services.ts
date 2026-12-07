import { existsSync } from "node:fs";
import { Socket } from "node:net";
import { guarded } from "../host/host.ts";
import type { Fact } from "../ledger/records.ts";
import type { Detector } from "../runtime.ts";

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

export const services: Detector = {
  id: "services",
  roles: ["lead"],
  start(rt) {
    rt.onToolCall(({ toolName, input }) => {
      if (toolName !== "bash" || typeof input.name !== "string") return;
      const name = input.name.trim();
      if (!name) return;
      const ready = object(input.ready) ? input.ready : undefined;
      const port = ready?.port;
      const host = typeof ready?.host === "string" ? ready.host.trim() : undefined;
      rt.appendRun({
        type: "service",
        phase: "declared",
        name,
        cwd: rt.cwd,
        ...(typeof port === "number" && Number.isFinite(port) && port !== 0 && { port }),
        ...(host && { host }),
      });
    });
    rt.host.on("message_end", ({ message }) => {
      if (message.role !== "custom" || message.customType !== "launch-completion") return;
      const details: unknown = message.details;
      if (!object(details) || !Array.isArray(details.daemons)) return;
      for (const unit of details.daemons as unknown[]) {
        if (!object(unit)) continue;
        const { key: name, state, exitCode, exitReason } = unit;
        if (
          typeof name !== "string" ||
          typeof state !== "string" ||
          !Object.hasOwn(rt.state().services, name)
        )
          continue;
        const payload = {
          name,
          state,
          ...(typeof exitCode === "number" && { exitCode }),
          ...(typeof exitReason === "string" && { exitReason }),
        };
        rt.appendRun({ type: "service", phase: "state", ...payload });
        if (state === "exited" || state === "failed")
          rt.raise({ name: "service_exited", subject: name, class: "ledger", payload });
        else if (state === "running") rt.clear(`service_exited:${name}`);
      }
    });

    let active = true;
    const sockets = new Set<Socket>();
    async function connect(port: number, host: string) {
      const socket = new Socket();
      sockets.add(socket);
      const { promise, resolve } = Promise.withResolvers<boolean>();
      try {
        socket.once("connect", () => resolve(true));
        socket.once("error", () => resolve(false));
        socket.once("close", () => resolve(false));
        socket.setTimeout(1000, () => resolve(false));
        socket.connect(port, host);
        return await promise;
      } finally {
        sockets.delete(socket);
        socket.destroy();
      }
    }
    async function probe(service: Fact<"service">) {
      const { name, port, cwd, state } = service;
      if (state === "exited" || state === "failed") return;
      let portUp = true;
      if (port !== undefined) {
        portUp = Number.isInteger(port) && port > 0 && port <= 65535;
        if (portUp)
          portUp = service.host
            ? await connect(port, service.host)
            : (await Promise.all([connect(port, "127.0.0.1"), connect(port, "::1")])).includes(
                true,
              );
      }
      // A completion or a fresh declaration can supersede this connection in flight.
      if (!active || !rt.host.active || rt.state().services[name] !== service) return;
      const cwdMissing = cwd !== undefined && !existsSync(cwd);
      const reachable = portUp && !cwdMissing;
      rt.appendRun({ type: "service", phase: "probe", name, reachable });
      if (reachable) {
        rt.clear(`service_unreachable:${name}`);
        rt.clear(`service_exited:${name}`);
      } else
        rt.raise({
          name: "service_unreachable",
          subject: name,
          class: "wake",
          payload: { name, port, cwdMissing },
        });
    }
    const probeAll = guarded(rt.host.report, "probe services", async () => {
      await Promise.all(Object.values(rt.state().services).map(probe));
    });
    void probeAll();
    rt.every(4 * rt.state().policy.tickSeconds, probeAll);
    return () => {
      active = false;
      for (const socket of sockets) socket.destroy();
    };
  },
};
