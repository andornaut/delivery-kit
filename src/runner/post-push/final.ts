import { existsSync } from "node:fs";

import { ensureDir, readTrimmed, writeLines } from "../../lib/files.ts";
import { outcomeFile } from "../../state/deployment-receipts.ts";
import type { BusPaths } from "../../state/paths.ts";
import type { BusContext } from "../context.ts";

/** Persist the reason so a later CI pass can include it in the final report. */
export function recordSkipped(paths: BusPaths, sha: string, reason: string): void {
  ensureDir(paths.deployDir);
  writeLines(outcomeFile(paths, sha, "skipped"), reason);
  writeLines(paths.lastDeploySkippedSha, sha);
}

/**
 * The CI watch reports before recording success. Push recovery can discover a skipped
 * deployment after CI already passed. Both paths use the same message key.
 */
export function reportUndeployed(context: BusContext, sha: string): void {
  const reason = readTrimmed(outcomeFile(context.paths, sha, "skipped"));
  if (reason !== undefined) {
    context.events.emit(
      "deploy_skipped",
      sha,
      `Deployment skipped for pushed ${sha}: ${reason}; CI passed.`,
      { log: { cause: reason } },
    );
  } else if (existsSync(outcomeFile(context.paths, sha, "superseded"))) {
    context.events.emit(
      "deploy_superseded",
      sha,
      `Deployment of ${sha} superseded by a later push; CI passed.`,
      { log: { cause: "a later push replaced it" } },
    );
  }
}
