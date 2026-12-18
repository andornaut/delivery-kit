import { existsSync } from "node:fs";
import { join } from "node:path";

import { readTrimmed } from "../lib/files.ts";
import { SHA_PATTERN } from "../lib/values.ts";
import { inspectDeploymentReceipt, preparedFile } from "../state/deployment-receipts.ts";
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

function sha(value: string | undefined): string | null {
  return value !== undefined && SHA_PATTERN.test(value) ? value : null;
}

function deploymentState(paths: BusPaths, pushed: string, lastDeployed: string | null) {
  if (lastDeployed === pushed) {
    return "success";
  }
  if (readTrimmed(paths.lastDeploySkippedSha) === pushed) {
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
  if (existsSync(join(paths.deployDir, `${pushed}.superseded`))) {
    return "superseded";
  }
  return readTrimmed(paths.lastDeployDisabledSha) === pushed ? "disabled" : null;
}

/** CI and deployment describe the exact last push. Prior successful deployment is separate. */
export function deliverySummary(paths: BusPaths) {
  const pushSha = sha(readTrimmed(paths.lastPushSha));
  const lastDeployedSha = sha(readTrimmed(paths.lastDeploySha));
  if (pushSha === null) {
    return { ci: null, deployment: null, last_deployed_sha: lastDeployedSha, push_sha: null };
  }
  const recordedCi = readTrimmed(ciStatusFile(paths, pushSha));
  return {
    ci: recordedCi !== undefined && CI_STATES.has(recordedCi) ? recordedCi : null,
    deployment: deploymentState(paths, pushSha, lastDeployedSha),
    last_deployed_sha: lastDeployedSha,
    push_sha: pushSha,
  };
}
