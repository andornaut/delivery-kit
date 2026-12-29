import { existsSync } from "node:fs";

import { readTrimmed } from "../lib/files.ts";
import { type BusPaths, gateFailedFile } from "./paths.ts";

export type Skip = "gate-failed" | "pushed";

/** Whether the gate failed for `sha`; no scheduled delivery gates it while that record exists. */
export function gateFailed(paths: BusPaths, sha: string): boolean {
  return existsSync(gateFailedFile(paths, sha));
}

export function skipReason(paths: BusPaths, head: string): Skip | undefined {
  if (readTrimmed(paths.lastPushSha) === head) {
    return "pushed";
  }
  return gateFailed(paths, head) ? "gate-failed" : undefined;
}
