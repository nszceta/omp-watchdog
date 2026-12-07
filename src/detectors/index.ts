import type { Detector } from "../runtime.ts";
import { digest } from "./digest.ts";
import { stops } from "./stops.ts";

// Keep registrations alphabetical by detector id.
export const detectors: Detector[] = [digest, stops];
