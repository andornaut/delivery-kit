import { existsSync } from "node:fs";

import { readRecord, readTrimmed } from "../lib/files.ts";
import { isoSeconds, SHA_PATTERN } from "../lib/values.ts";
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

/** The recorded CI state of one push, or null without a valid record. Throws when unreadable. */
export function ciState(paths: BusPaths, pushed: string): string | null {
  const recorded = readRecord(ciStatusFile(paths, pushed));
  return recorded !== undefined && CI_STATES.has(recorded) ? recorded : null;
}

/** A recorded SHA, or null when it is absent or invalid. Throws when unreadable. */
export function recordedSha(file: string): string | null {
  const value = readRecord(file);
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

/** When the runner recorded the last push, or null without a valid record. */
function pushedAt(paths: BusPaths): string | null {
  const epoch = readRecord(paths.lastPush);
  return epoch !== undefined && /^\d{1,11}$/u.test(epoch) ? isoSeconds(Number(epoch) * 1000) : null;
}

/** The result of `read`, or null when it throws. */
function orNull<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

/**
 * CI and deployment describe the exact last push. Prior successful deployment is separate. An
 * unreadable record gives null; the idle blockers name an unreadable push or CI record.
 */
export function deliverySummary(paths: BusPaths) {
  const pushSha = orNull(() => recordedSha(paths.lastPushSha));
  const lastDeployedSha = orNull(() => recordedSha(paths.lastDeploySha));
  if (pushSha === null) {
    return {
      ci: null,
      deployment: null,
      deploymentPendingSince: null,
      lastDeployedSha,
      pushSha: null,
    };
  }
  const deployment = deploymentState(paths, pushSha, lastDeployedSha);
  return {
    ci: orNull(() => ciState(paths, pushSha)),
    deployment,
    deploymentPendingSince: deployment === "pending" ? orNull(() => pushedAt(paths)) : null,
    lastDeployedSha,
    pushSha,
  };
}
