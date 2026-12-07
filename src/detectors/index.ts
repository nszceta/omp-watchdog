import type { Detector } from "../runtime.ts";
import { digest } from "./digest.ts";
import { handover } from "./handover.ts";
import { notes } from "./notes.ts";
import { services } from "./services.ts";
import { stall } from "./stall.ts";
import { stops } from "./stops.ts";
import { tips } from "./tips.ts";

// Keep registrations alphabetical by detector id.
export const detectors: Detector[] = [digest, handover, notes, services, stall, stops, tips];
