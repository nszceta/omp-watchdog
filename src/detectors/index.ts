import type { Detector } from "../runtime.ts";
import { notes } from "./notes.ts";
import { stops } from "./stops.ts";

// Keep registrations alphabetical by detector id.
export const detectors: Detector[] = [notes, stops];
