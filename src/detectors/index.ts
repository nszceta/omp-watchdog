import type { Detector } from "../runtime.ts";
import { stall } from "./stall.ts";
import { stops } from "./stops.ts";
import { tips } from "./tips.ts";

// Keep registrations alphabetical by detector id.
export const detectors: Detector[] = [stall, stops, tips];
