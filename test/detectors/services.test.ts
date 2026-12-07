import { afterEach, beforeEach, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, watch } from "node:fs";
import { type AddressInfo, createServer, type Server } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { createWatchdog } from "../../src/index.ts";
import { readFrom } from "../../src/ledger/log.ts";
import { createFakeHost, type FakeHost } from "../fake-host.ts";

let root: string;
let host: FakeHost;
let listener: Server;
const secret = "very-private-shell-command";
const ledger = () => join(root, "watchdog");
const records = () => readFrom(join(ledger(), "run.jsonl"), 0).records;
const wakes = () => records().filter((r) => r.type === "event" && r.name === "service_unreachable");
async function start() {
  host = createFakeHost({ cwd: root });
  host.artifactsDir = root;
  await createWatchdog({ settings: async () => ({}), now: host.now })(host.pi);
  await host.emit("session_start");
}
async function stop() {
  await host.emit("session_shutdown");
  expect(host.errors).toEqual([]);
}
async function listen(port = 0, address = "127.0.0.1") {
  const { promise, resolve } = Promise.withResolvers<void>();
  listener.listen(port, address, resolve);
  await promise;
  return (listener.address() as AddressInfo).port;
}
async function close() {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  listener.close((error) => (error ? reject(error) : resolve()));
  await promise;
}
function declare(name: string, port: number, address?: string) {
  return host.emit("tool_call", {
    toolName: "bash",
    toolCallId: name,
    input: { name, ready: { port, host: address }, command: secret },
  });
}
async function waitForProbe(count: number) {
  const watcher = watch(join(ledger(), "run.jsonl"));
  try {
    while (records().filter((r) => r.type === "service" && r.phase === "probe").length < count)
      await once(watcher, "change");
  } finally {
    watcher.close();
  }
}
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "watchdog-services-"));
  listener = createServer((socket) => socket.end());
  await start();
});
afterEach(async () => {
  await stop();
  if (listener.listening) await close();
  rmSync(root, { recursive: true, force: true });
});

test.each([true, false])(
  "launch completion (idle %p) records only declared exits without storing commands or probing exited units",
  async (idle) => {
    host.idle = idle;
    const port = await listen();
    await declare("server", port);
    await host.emit("message_end", {
      message: {
        role: "custom",
        customType: "launch-completion",
        details: {
          daemons: [
            { key: "server", state: "exited", exitCode: 7, exitReason: "signal", command: secret },
            { key: "advisor-server", state: "failed", exitCode: 1 },
          ],
        },
      },
    });
    await host.advance(60000);
    expect(records().filter((r) => r.type === "service")).toMatchObject([
      { phase: "declared", name: "server", port, cwd: root },
      { phase: "state", name: "server", state: "exited", exitCode: 7, exitReason: "signal" },
    ]);
    expect(
      records().filter((r) => r.type === "event" && r.name === "service_exited"),
    ).toMatchObject([
      {
        class: "ledger",
        key: "service_exited:server",
        payload: { name: "server", exitCode: 7, exitReason: "signal" },
      },
    ]);
    for (const path of readdirSync(ledger(), { recursive: true, withFileTypes: true })) {
      if (path.isFile())
        expect(readFileSync(join(path.parentPath, path.name), "utf8")).not.toContain(secret);
    }
  },
);

test("resume probes immediately, retains one unreachable episode and clears it on the fourth tick", async () => {
  const port = await listen();
  await declare("server", port);
  await close();
  await stop();
  await start();
  await waitForProbe(1);
  expect(wakes()).toMatchObject([{ class: "wake", payload: { port, cwdMissing: false } }]);
  await stop();
  await start();
  await waitForProbe(2);
  expect(wakes()).toHaveLength(1);
  await listen(port);
  const cleared = () =>
    records().filter(
      (r) =>
        r.type === "event_state" && r.key === "service_unreachable:server" && r.state === "cleared",
    );
  await host.advance(45000);
  expect(cleared()).toHaveLength(0);
  await host.advance(15000);
  expect(cleared()).toHaveLength(1);
});

test("a missing working directory wakes the lead even if the port still answers", async () => {
  const port = await listen();
  host.cwd = join(root, "checkout");
  mkdirSync(host.cwd);
  await declare("viewer", port);
  rmSync(host.cwd, { recursive: true });
  await host.advance(60000);
  expect(wakes()).toMatchObject([{ class: "wake", payload: { port, cwdMissing: true } }]);
});

test("disposing a resumed lead cancels its pending probe", async () => {
  const port = await listen();
  await declare("server", port);
  await stop();
  await start();
  await stop();
  // The replacement's completed connect gives the old socket time to settle too.
  await start();
  await waitForProbe(1);
  await host.advance(60000);
  expect(records().filter((r) => r.type === "service" && r.phase === "probe")).toMatchObject([
    { reachable: true },
    { reachable: true },
  ]);
});

const ipv6Loopback = Object.values(networkInterfaces()).some((addresses) =>
  addresses?.some(({ address }) => address === "::1"),
);
test.skipIf(!ipv6Loopback)(
  `an IPv6-only listener is reachable${ipv6Loopback ? "" : " (no ::1 loopback interface available)"}`,
  async () => {
    await declare("ipv6", await listen(0, "::1"));
    await host.advance(60000);
    expect(records().filter((r) => r.type === "service" && r.phase === "probe")).toMatchObject([
      { name: "ipv6", reachable: true },
    ]);
    expect(wakes()).toHaveLength(0);
  },
);

test("a resumed service probes only its declared readiness host", async () => {
  const port = await listen();
  await declare("custom", port, "127.0.0.2");
  await stop();
  await start();
  await waitForProbe(1);
  expect(wakes()).toMatchObject([{ key: "service_unreachable:custom" }]);
  await close();
  await listen(port, "127.0.0.2");
  await host.advance(60000);
  expect(records().filter((r) => r.type === "service" && r.phase === "probe")).toMatchObject([
    { reachable: false },
    { reachable: true },
  ]);
});
