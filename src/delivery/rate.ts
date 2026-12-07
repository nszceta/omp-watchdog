import type { RunPolicy } from "../policy.ts";

export function wakeBucket(now: number, policy: RunPolicy) {
  let tokens = policy.wakeBurst;
  let last = now;
  return (at: number, { wakeBurst, wakePerTenMinutes }: RunPolicy) => {
    tokens = Math.min(wakeBurst, tokens + (Math.max(0, at - last) * wakePerTenMinutes) / 600_000);
    last = Math.max(last, at);
    if (tokens < 1) return false;
    tokens--;
    return true;
  };
}
