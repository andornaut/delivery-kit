import { lstatSync } from "node:fs";
import { join } from "node:path";

import { readText, readTrimmed } from "../lib/files.ts";
import { SHA_PATTERN } from "../lib/values.ts";
import { inspectDeploymentReceipt, preparedFile } from "../state/deployment-receipts.ts";
import { rotatedLogs } from "../state/eventlog-read.ts";
import { parseLine } from "../state/events.ts";
import { type BusPaths, ciStatusFile } from "../state/paths.ts";

const CI_STATES: ReadonlySet<string> = new Set([
  "failure",
  "pending",
  "running",
  "success",
  "timeout",
  "unauthenticated",
]);

const DEPLOY_EVENTS = {
  deploy_disabled: "disabled",
  deploy_failure: "failure",
  deploy_skipped: "skipped",
  deploy_success: "success",
} as const;

function sha(value: string | undefined): string | null {
  return value !== undefined && SHA_PATTERN.test(value) ? value : null;
}

function deploymentEvent(file: string, pushed: string): string | null {
  try {
    if (!lstatSync(file).isFile()) {
      return null;
    }
  } catch {
    return null;
  }
  const text = readText(file);
  if (text === undefined) {
    return null;
  }
  // Ignore a concurrent writer's incomplete last line.
  const lines = text.slice(0, text.lastIndexOf("\n") + 1).split("\n");
  for (const line of lines.reverse()) {
    const event = parseLine(line);
    if (event?.sha === pushed && Object.hasOwn(DEPLOY_EVENTS, event.type)) {
      return DEPLOY_EVENTS[event.type as keyof typeof DEPLOY_EVENTS];
    }
  }
  return null;
}

function recentDeploymentEvent(paths: BusPaths, pushed: string): string | null {
  const live = deploymentEvent(paths.eventsLog, pushed);
  if (live !== null) {
    return live;
  }
  try {
    for (const file of rotatedLogs(paths.dir).reverse()) {
      const result = deploymentEvent(join(paths.dir, file), pushed);
      if (result !== null) {
        return result;
      }
    }
  } catch {
    // A missing or unreadable log directory provides no event evidence.
  }
  return null;
}

function deploymentState(paths: BusPaths, pushed: string, lastDeployed: string | null) {
  if (lastDeployed === pushed) {
    return "success";
  }
  if (readTrimmed(paths.lastDeploySkippedSha) === pushed) {
    return "skipped";
  }
  // Promotion renames the prepared receipt to pending.
  const prepared = inspectDeploymentReceipt(preparedFile(paths), "prepared");
  const pending = inspectDeploymentReceipt(paths.deployPending, "pending");
  if (pending.state === "valid" && pending.receipt.sha === pushed) {
    return "remote" in pending.receipt && pending.receipt.remote?.state === "failure"
      ? "failure"
      : "pending";
  }
  if (prepared.state === "valid" && prepared.receipt.sha === pushed) {
    return "pending";
  }
  return recentDeploymentEvent(paths, pushed);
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
