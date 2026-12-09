import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireSupported, supportedRange } from "../scripts/host-version.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A stand-in CLI that reports exactly `report` for `--version`. */
function cli(report: string): string {
  const dir = mkdtempSync(join(tmpdir(), "omp-version-"));
  dirs.push(dir);
  const command = join(dir, "omp");
  writeFileSync(command, `#!/bin/sh\necho ${JSON.stringify(report)}\n`);
  chmodSync(command, 0o755);
  return command;
}

/** A stand-in CLI that fails, with `message` on stderr and nothing on stdout. */
function brokenCli(message: string, status: number): string {
  const dir = mkdtempSync(join(tmpdir(), "omp-version-"));
  dirs.push(dir);
  const command = join(dir, "omp");
  writeFileSync(command, `#!/bin/sh\necho ${JSON.stringify(message)} >&2\nexit ${status}\n`);
  chmodSync(command, 0o755);
  return command;
}

test("reports a broken CLI instead of a blank version", () => {
  expect(() => requireSupported(brokenCli("cannot load settings", 3))).toThrow(
    "omp --version exited 3: cannot load settings",
  );
});

test("accepts the minimum supported release and later 19.x ones", () => {
  for (const version of ["19.4.8", "19.4.9", "19.5.0"]) {
    const command = cli(`omp/${version}`);
    expect(requireSupported(command)).toEqual({ command, version });
  }
});

test("rejects releases outside the peer range and malformed reports", () => {
  for (const report of ["omp/19.4.7", "omp/18.9.9", "omp/20.0.0", "19.4.9"]) {
    expect(() => requireSupported(cli(report))).toThrow(
      `Unsupported omp ${report.replace(/^omp\//, "")}: the supported range is ${supportedRange}`,
    );
  }
});
