import type { Detector } from "../runtime.ts";
import { services } from "./services.ts";
import { stops } from "./stops.ts";

// Keep registrations alphabetical by detector id.
export const detectors: Detector[] = [services, stops];
