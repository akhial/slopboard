import type { CodexSpeed } from "./api.ts";

/** OpenAI accepts fast and priority interchangeably, and returns priority for both. */
export function codexSpeed(tier: string | null): CodexSpeed {
  switch (tier?.trim().toLowerCase()) {
    case "default":
    case "standard":
      return "standard";
    case "fast":
    case "priority":
      return "fast";
    case "ultrafast":
    case "ultra-fast":
    case "ultra_fast":
      return "ultrafast";
    case "flex":
      return "flex";
    case "auto":
      return "auto";
    case undefined:
    case "":
    case "unknown":
      return "unknown";
    default:
      return "other";
  }
}
