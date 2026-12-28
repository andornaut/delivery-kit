// Retention of finished per-commit records: CI results, deployment outcomes, gate failures and the
// logs of failed gates.
import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

import { readRecord } from "../lib/files.ts";
import { errnoCode, errorMessage, SHA_PATTERN } from "../lib/values.ts";
import { unfinishedCiWatches } from "../state/ci.ts";
import { readRunnerRecheck } from "../state/ci-recheck.ts";
import { inspectDeploymentReceipt, preparedFile } from "../state/deployment-receipts.ts";
import type { BusPaths } from "../state/paths.ts";
import { readPushIntent } from "../state/push-intent.ts";
import type { BusContext } from "./context.ts";

const DAY_SECONDS = 86_400;
export const RETENTION_DAYS = 30;

function namesIn(directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return [];
    }
    throw error;
  }
}

function deploymentSha(file: string): string | undefined {
  const receipt = inspectDeploymentReceipt(file);
  if (receipt.state === "absent") {
    return undefined;
  }
  if (receipt.state !== "valid") {
    throw new Error(`${file}: ${receipt.reason}`);
  }
  return receipt.receipt.sha;
}

function latestSha(file: string): string | undefined {
  const sha = readRecord(file);
  if (sha !== undefined && !SHA_PATTERN.test(sha)) {
    throw new Error(`${file}: invalid SHA`);
  }
  return sha;
}

/** Identify every protected commit before removing any records. */
function retained(paths: BusPaths): string[] {
  const intent = readPushIntent(paths);
  if (intent === "invalid") {
    throw new Error(`${paths.pushIntent}: invalid or unreadable push intent`);
  }
  return [
    latestSha(paths.lastPushSha),
    latestSha(paths.lastDeploySha),
    latestSha(paths.lastDeploySkippedSha),
    latestSha(paths.lastCompleteSha),
    deploymentSha(preparedFile(paths)),
    deploymentSha(paths.deployPending),
    intent?.sha,
    readRunnerRecheck(paths)?.sha,
    ...unfinishedCiWatches((name) => readRecord(join(paths.ciDir, name)), namesIn(paths.ciDir)),
  ].filter((sha): sha is string => sha !== undefined && SHA_PATTERN.test(sha));
}

/**
 * Remove each commit's records in one directory once the newest of them is older than `before`,
 * in epoch milliseconds. `pattern` captures the commit; every other name stays.
 */
function pruneDirectory(
  keep: readonly string[],
  before: number,
  pattern: RegExp,
  directory: string,
): number {
  const commits = new Map<string, { files: string[]; newest: number }>();
  for (const name of namesIn(directory)) {
    const commit = pattern.exec(name)?.[1];
    if (commit === undefined || keep.some((sha) => sha.startsWith(commit))) {
      continue;
    }
    const file = join(directory, name);
    const entry = commits.get(commit) ?? { files: [], newest: 0 };
    entry.files.push(file);
    entry.newest = Math.max(entry.newest, statSync(file).mtimeMs);
    commits.set(commit, entry);
  }
  let removed = 0;
  for (const { files, newest } of commits.values()) {
    if (newest < before) {
      for (const file of files) {
        rmSync(file, { recursive: true });
      }
      removed += 1;
    }
  }
  return removed;
}

/** Remove finished per-commit records older than RETENTION_DAYS. */
export function pruneRecords(context: BusContext): void {
  const { paths } = context;
  try {
    const keep = retained(paths);
    const before = (context.clock.now() - RETENTION_DAYS * DAY_SECONDS) * 1000;
    const prune = (directory: string, pattern: RegExp): number =>
      pruneDirectory(keep, before, pattern, directory);
    const counts = [
      prune(paths.ciDir, /^([0-9a-f]{40})\.(?:json|lock|log|status)$/u),
      prune(paths.deployDir, /^([0-9a-f]{40})\.(?:abandoned|completed|skipped|superseded)$/u),
      prune(paths.gateFailedDir, /^([0-9a-f]{40})$/u),
      prune(paths.gateLogsDir, /^gate-([0-9a-f]{12})$/u),
    ];
    context.repeats.end("retention", "removing old records");
    if (counts.some((count) => count > 0)) {
      const [ci, deploy, failed, logs] = counts.map(String);
      context.log(
        `removed records older than ${String(RETENTION_DAYS)} days: ` +
          `CI ${ci}, deployment ${deploy}, gate failure ${failed}, gate log ${logs}`,
      );
    }
  } catch (error) {
    const cause = errorMessage(error);
    context.log(
      `old records not removed: ${cause}; the next day tries again`,
      context.repeats.level("retention", cause),
    );
  }
}

/** Prune at the first call and then once a day, for the observer's minute cadence. */
export function dailyRetention(context: BusContext): () => void {
  let next = Number.NEGATIVE_INFINITY;
  return () => {
    const now = context.clock.now();
    if (now >= next) {
      next = now + DAY_SECONDS;
      pruneRecords(context);
    }
  };
}
