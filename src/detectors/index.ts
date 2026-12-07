import type { Detector } from "../runtime.ts";
import { stops } from "./stops.ts";

// Keep registrations alphabetical by detector id.
export const detectors: Detector[] = [stops];
