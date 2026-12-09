/**
 * The host releases the manifest supports, also declared as the omp peer range.
 * Messages name the range; the contract records the version it observed.
 */
export const supportedRange = ">=19.4.8 <20";

const minimum = { major: 19, minor: 4, patch: 8 };

/**
 * The operator's installed omp. `bun run` puts the peer's development CLI first
 * on PATH, and that binary is not the host under test.
 */
export function ompOnPath(): string | undefined {
  const path = process.env.PATH;
  if (!path) return undefined;
  return (
    Bun.which("omp", {
      PATH: path
        .split(":")
        .filter((entry) => !entry.endsWith("/node_modules/.bin"))
        .join(":"),
    }) ?? undefined
  );
}

/** Reads the CLI's own version report and rejects anything outside the peer range. */
export function requireSupported(command: string): { command: string; version: string } {
  const probe = Bun.spawnSync([command, "--version"]);
  const output = probe.stdout.toString().trim();
  if (probe.exitCode !== 0) {
    const detail = probe.stderr.toString().trim() || output || "no output";
    throw new Error(`omp --version exited ${probe.exitCode}: ${detail}`);
  }
  const groups = /^omp\/(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)$/.exec(output)?.groups;
  const major = Number(groups?.major);
  const minor = Number(groups?.minor);
  const patch = Number(groups?.patch);
  const accepted =
    major === minimum.major &&
    (minor > minimum.minor || (minor === minimum.minor && patch >= minimum.patch));
  if (!accepted)
    throw new Error(
      `Unsupported omp ${groups ? `${major}.${minor}.${patch}` : output}: the supported range is ${supportedRange}`,
    );
  return { command, version: `${major}.${minor}.${patch}` };
}
