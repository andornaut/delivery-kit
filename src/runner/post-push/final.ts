// The final report of a pushed commit that is never deployed. A deployed commit ends with
// `deploy_success`; any other push ends once its CI passes.
import { existsSync } from "node:fs";
import { join } from "node:path";

import { ensureDir, readTrimmed, writeLines } from "../../lib/files.ts";
import type { BusPaths } from "../../state/paths.ts";
import type { BusContext } from "../context.ts";

function skippedFile(paths: BusPaths, sha: string): string {
  return join(paths.deployDir, `${sha}.skipped`);
}

/** Keep why `sha` is never deployed until its CI passes. */
export function recordSkipped(paths: BusPaths, sha: string, reason: string): void {
  ensureDir(paths.deployDir);
  writeLines(skippedFile(paths, sha), reason);
  writeLines(paths.lastDeploySkippedSha, sha);
}

/**
 * After CI passes for `sha`: report a skipped or superseded deployment as its final result. The
 * caller records the CI result afterwards, so an interruption between the two repeats the report
 * under the same message key instead of losing it.
 */
export function reportUndeployed(context: BusContext, sha: string): void {
  const reason = readTrimmed(skippedFile(context.paths, sha));
  if (reason !== undefined) {
    context.events.emit(
      "deploy_skipped",
      sha,
      `Deployment skipped for pushed ${sha}: ${reason}; CI passed.`,
    );
  } else if (existsSync(join(context.paths.deployDir, `${sha}.superseded`))) {
    context.events.emit(
      "deploy_superseded",
      sha,
      `Deployment of ${sha} superseded by a later push; CI passed.`,
    );
  }
}
