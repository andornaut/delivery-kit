// A `delivery recheck` request: re-read a failed last push's runs once, on the observer cadence.
import { rethrowInterrupted } from "../../lib/exec.ts";
import { readRecord } from "../../lib/files.ts";
import { sortedJson } from "../../lib/json.ts";
import {
  readRunnerRecheck,
  type RecheckRecord,
  withRecheckLock,
  writeRecheck,
} from "../../state/ci-recheck.ts";
import { ciStatusFile } from "../../state/paths.ts";
import type { BusContext } from "../context.ts";
import {
  ciLog,
  finishCi,
  holdCiLock,
  recordRuns,
  stopping,
  watchedRuns,
  type WatchOptions,
} from "./ci.ts";
import {
  ciDecision,
  failedDetail,
  incompleteDetail,
  runsState,
  type WatchedRun,
} from "./ci-runs.ts";
import { githubSource, queryCause } from "./ci-source.ts";

type RecheckOutcome = Pick<RecheckRecord, "reason" | "state">;

function unchanged(reason: string): RecheckOutcome {
  return { reason, state: "unchanged" };
}

/** Re-read the push runs of the last push `sha` once, recording success when every run passes. */
async function recheckOutcome(
  context: BusContext,
  sha: string,
  options: WatchOptions,
): Promise<RecheckOutcome | undefined> {
  const { paths } = context;
  if (readRecord(paths.lastPushSha) !== sha) {
    return unchanged(`${sha} is no longer the last push`);
  }
  const lock = holdCiLock(context, sha);
  if (lock === undefined) {
    return unchanged(`a CI watch of ${sha} is running`);
  }
  try {
    const recorded = readRecord(ciStatusFile(paths, sha));
    if (recorded !== "failure") {
      return unchanged(`CI for ${sha} is ${recorded ?? "unrecorded"}, not failure`);
    }
    let runs: WatchedRun[];
    try {
      runs = await watchedRuns(context, options.source ?? githubSource, sha, new Map());
    } catch (error) {
      rethrowInterrupted(error);
      // A query that a runner shutdown cut short leaves the request for the next runner.
      if (stopping(options.signal)) {
        return undefined;
      }
      return unchanged(`the GitHub query failed: ${queryCause(error)}`);
    }
    const state = runsState(runs);
    if (ciDecision(false, state) !== "success") {
      return unchanged(state.failed.length > 0 ? failedDetail(state) : incompleteDetail(state));
    }
    // The CI lock covers this commit, but a delivery can push another while the query runs.
    if (readRecord(paths.lastPushSha) !== sha) {
      return unchanged(`${sha} is no longer the last push`);
    }
    const encoded = sortedJson(runs);
    ciLog(context, sha)(`recheck: ${encoded}`);
    recordRuns(context, sha, encoded);
    finishCi(context, sha, "success", {
      cause: "a recheck found that every push run now passes",
      detail:
        `CI success for ${sha} on recheck: every push run now passes; ` +
        "deployment completion is tracked separately.",
    });
    return { state: "success" };
  } finally {
    lock.release();
  }
}

/**
 * Perform a pending `delivery recheck` request and record its outcome in the request. CI state
 * changes only when every push run of the last push, whose recorded result is failure, now passes.
 */
export async function recheckCi(context: BusContext, options: WatchOptions = {}): Promise<void> {
  const request = readRunnerRecheck(context.paths);
  if (request?.state !== "pending") {
    return;
  }
  const { sha } = request;
  const outcome = await recheckOutcome(context, sha, options);
  if (outcome === undefined) {
    return;
  }
  await withRecheckLock(context.paths, () => {
    // A newer request for another commit replaced this one; it runs at the next pass.
    const current = readRunnerRecheck(context.paths);
    if (current?.state === "pending" && current.sha === sha) {
      writeRecheck(context.paths, { schema: 1, sha, ...outcome });
    }
  });
  if (outcome.reason !== undefined) {
    context.log(`CI recheck of ${sha} changed nothing: ${outcome.reason}`);
  }
}
