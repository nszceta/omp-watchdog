import type { Detector } from "../runtime.ts";
import { handover } from "./handover.ts";
import { stops } from "./stops.ts";

// Keep registrations alphabetical by detector id.
export const detectors: Detector[] = [handover, stops];
