import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectors } from "../../src/detectors/index.ts";
import { createWatchdog } from "../../src/index.ts";
import { readFrom } from "../../src/ledger/log.ts";
import { createFakeHost, type FakeHost } from "../fake-host.ts";

let root: string, repo: string, host: FakeHost;
const ref = "refs/heads/topic";
function git(cwd: string, ...args: string[]) {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, encoding: "utf8" },
  ).trim();
}
function commit(cwd: string, name: string) {
  git(cwd, "commit", "--allow-empty", "-qm", name);
  return git(cwd, "rev-parse", "HEAD");
}
async function start() {
  host = createFakeHost({ cwd: repo });
  host.artifactsDir = root;
  await createWatchdog({ settings: async () => ({}), now: host.now })(host.pi);
  await host.emit("session_start");
}
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "watchdog-tips-"));
  repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-qb", "topic");
  commit(repo, "baseline");
  await start();
});
afterEach(async () => {
  await host.emit("session_shutdown");
  expect(host.errors).toEqual([]);
  rmSync(root, { recursive: true, force: true });
});
const tips = () =>
  readFrom(join(root, "watchdog", "run.jsonl"), 0).records.filter((r) => r.type === "tip");

test("successive moves of one ref are separate delivered notes, not retractions", async () => {
  const initial = git(repo, "rev-parse", "HEAD");
  await host.advance(15000);
  expect(tips()).toMatchObject([{ worktree: repo, ref, from: initial, to: initial }]);
  expect(host.messages).toEqual([]);
  const first = commit(repo, "first");
  await host.advance(15000);
  for (const { message } of host.messages)
    await host.emit("message_end", { message: { role: "custom", ...(message as object) } });
  const second = commit(repo, "second");
  await host.advance(15000);
  await host.advance(15000);
  expect(tips()).toMatchObject([
    { from: initial, to: initial },
    { ref, worktree: repo, from: initial, to: first },
    { ref, worktree: repo, from: first, to: second },
  ]);
  expect(host.messages).toMatchObject([
    {
      options: { deliverAs: "nextTurn" },
      message: {
        details: {
          events: [
            {
              retraction: false,
              payload: { worktree: repo, ref, agentId: "Main", from: initial, to: first },
            },
          ],
        },
      },
    },
    {
      options: { deliverAs: "nextTurn" },
      message: {
        details: {
          events: [
            {
              retraction: false,
              payload: { worktree: repo, ref, agentId: "Main", from: first, to: second },
            },
          ],
        },
      },
    },
  ]);
  expect(host.intervalsCreated).toBe(1);
  await host.emit("session_shutdown");
  expect(host.errors).toEqual([]);
  await start();
  await host.advance(15000);
  expect(tips()).toHaveLength(3);
  expect(host.messages).toEqual([]);
});

test("the current lead root is scanned even after the recorded worktree disappears", async () => {
  await host.advance(15000);
  host.cwd = join(root, "moved");
  mkdirSync(host.cwd);
  rmSync(repo, { recursive: true });
  // The daemon itself may have been started in yet another, now removed root.
  const originalCwd = process.cwd();
  const vanished = join(root, "vanished");
  mkdirSync(vanished);
  let first: string, second: string;
  try {
    process.chdir(vanished);
    rmSync(vanished, { recursive: true });
    await host.advance(15000); // neither tracked directory is a repository now
    git(host.cwd, "init", "-qb", "topic");
    first = commit(host.cwd, "initial");
    await host.advance(15000);
    second = commit(host.cwd, "later");
    await host.advance(15000);
  } finally {
    process.chdir(originalCwd);
  }
  expect(tips().filter((t) => t.worktree === host.cwd)).toMatchObject([
    { ref, from: first, to: first },
    { ref, from: first, to: second },
  ]);
});

test("a git result arriving after session switch belongs to neither ledger", async () => {
  await host.emit("session_shutdown");
  expect(host.errors).toEqual([]);
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  detectors.push({
    id: "hold-git-result",
    roles: ["lead"],
    start(rt) {
      const git = rt.git;
      rt.git = async (cwd, args) => {
        const result = await git(cwd, args);
        if (args.includes("for-each-ref")) {
          reading.resolve();
          await release.promise;
        }
        return result;
      };
    },
  });
  try {
    await start();
  } finally {
    detectors.pop();
  }
  const scanning = host.advance(15000);
  await Promise.race([
    reading.promise,
    scanning.then(() => {
      throw new Error("tick did not read refs");
    }),
  ]);
  const next = join(root, "switched");
  try {
    mkdirSync(next);
    host.artifactsDir = next;
    await host.emit("session_switch");
  } finally {
    release.resolve();
    await scanning;
  }
  expect(tips()).toEqual([]);
  const records = readFrom(join(next, "watchdog", "run.jsonl"), 0).records;
  expect(records.filter((r) => r.type === "tip")).toEqual([]);
});

test("relocating below a repository resolves its root once for subsequent ticks", async () => {
  await host.emit("session_shutdown");
  expect(host.errors).toEqual([]);
  let lookups = 0;
  detectors.push({
    id: "count-git-root-lookups",
    roles: ["lead"],
    start(rt) {
      const git = rt.git;
      rt.git = (cwd, args) => {
        if (args.includes("rev-parse")) lookups++;
        return git(cwd, args);
      };
    },
  });
  try {
    await start();
  } finally {
    detectors.pop();
  }
  const moved = join(root, "elsewhere");
  host.cwd = join(moved, "subdirectory");
  mkdirSync(host.cwd, { recursive: true });
  git(moved, "init", "-qb", "topic");
  const first = commit(moved, "baseline");
  await host.advance(15000);
  const second = commit(moved, "change");
  await host.advance(30000);
  expect(tips().filter((t) => t.worktree === moved)).toMatchObject([
    { ref, from: first, to: first },
    { ref, from: first, to: second },
  ]);
  expect(lookups).toBe(1);
});
