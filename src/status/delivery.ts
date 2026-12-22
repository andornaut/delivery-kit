import { existsSync } from "node:fs";

import { readTrimmed } from "../lib/files.ts";
import { SHA_PATTERN } from "../lib/values.ts";
import {
  inspectDeploymentReceipt,
  outcomeFile,
  preparedFile,
} from "../state/deployment-receipts.ts";
import { type BusPaths, ciStatusFile } from "../state/paths.ts";

const CI_STATES: ReadonlySet<string> = new Set([
  "failure",
  "pending",
  "running",
  "success",
  "superseded",
  "timeout",
  "unauthenticated",
]);

/** The recorded CI state of one push, or null without a valid record. */
export function ciState(paths: BusPaths, pushed: string): string | null {
  const recorded = readTrimmed(ciStatusFile(paths, pushed));
  return recorded !== undefined && CI_STATES.has(recorded) ? recorded : null;
}

/** A recorded SHA, or null when it is absent or invalid. */
export function recordedSha(file: string): string | null {
  const value = readTrimmed(file);
  return value !== undefined && SHA_PATTERN.test(value) ? value : null;
}

/** The recorded deployment outcome of one push. */
export function deploymentState(paths: BusPaths, pushed: string, lastDeployed: string | null) {
  if (lastDeployed === pushed) {
    return "success";
  }
  if (
    readTrimmed(paths.lastDeploySkippedSha) === pushed ||
    existsSync(outcomeFile(paths, pushed, "skipped"))
  ) {
    return "skipped";
  }
  // Promotion renames the prepared receipt to pending.
  const prepared = inspectDeploymentReceipt(preparedFile(paths));
  const pending = inspectDeploymentReceipt(paths.deployPending);
  if (pending.state === "valid" && pending.receipt.sha === pushed) {
    return pending.receipt.remote?.state === "failure" ? "failure" : "pending";
  }
  if (prepared.state === "valid" && prepared.receipt.sha === pushed) {
    return "pending";
  }
  return existsSync(outcomeFile(paths, pushed, "superseded")) ? "superseded" : null;
}

/** CI and deployment describe the exact last push. Prior successful deployment is separate. */
export function deliverySummary(paths: BusPaths) {
  const pushSha = recordedSha(paths.lastPushSha);
  const lastDeployedSha = recordedSha(paths.lastDeploySha);
  if (pushSha === null) {
    return { ci: null, deployment: null, lastDeployedSha, pushSha: null };
  }
  return {
    ci: ciState(paths, pushSha),
    deployment: deploymentState(paths, pushSha, lastDeployedSha),
    lastDeployedSha,
    pushSha,
  };
}
