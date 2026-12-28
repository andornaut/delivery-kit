// Exact-commit CI watch over every push workflow run, run as an in-runner task. A replacement
// runner resumes every watch whose ci/<sha>.status is still running, keeping the original
// deadline. A watch that timed out or lost GitHub authentication is restarted by the next delivery.
import { appendFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { writeDurable } from "../../lib/durable.ts";
import { rethrowInterrupted } from "../../lib/exec.ts";
import { ensureDir, readRecord, readTrimmed, writeLines } from "../../lib/files.ts";
import { sortedJson } from "../../lib/json.ts";
import { holdLock, LockBusy, type LockHandle } from "../../lib/lock.ts";
import { nextTry } from "../../lib/repeats.ts";
import { errnoCode, isoSeconds, SHA_PATTERN } from "../../lib/values.ts";
import { unfinishedCiWatches } from "../../state/ci.ts";
import { type BusPaths, ciStatusFile } from "../../state/paths.ts";
import type { BusContext } from "../context.ts";
import {
  ciDecision,
  type CiOutcome,
  ciOutcomeCause,
  ciOutcomeDetail,
  deliveredBranch,
  newerRunCommit,
  pushRuns,
  type RunJob,
  runJobs,
  type RunsState,
  runsState,
  timeoutDetail,
  type WatchedRun,
} from "./ci-runs.ts";
import { type CiSource, GitHubAuthError, githubSource, queryCause } from "./ci-source.ts";
import { reportUndeployed } from "./final.ts";

type CiResult = "busy" | CiOutcome;

/** The event each finished watch emits. */
export const CI_EVENTS = {
  failure: "ci_failure",
  success: "ci_success",
  superseded: "ci_superseded",
  timeout: "ci_timeout",
  unauthenticated: "ci_unauthenticated",
} as const;

/** Watch results the next delivery restarts: the runs may still finish or become readable. */
const RESUMABLE: ReadonlySet<string> = new Set(["timeout", "unauthenticated"]);

/** A commit with no push run passes once this long has passed since its watch started. */
export const NO_RUNS_SETTLE_SECONDS = 120;

/**
 * Whether every cancelled run of `sha` is superseded: its workflow has a newer push run on the
 * delivered branch for a later commit that descends from `sha`. Any error fails closed.
 */
async function supersession(
  context: BusContext,
  source: CiSource,
  sha: string,
  cancelled: readonly WatchedRun[],
): Promise<Pick<RunsState, "notSuperseded" | "supersededBy">> {
  const delivered = deliveredBranch(context.config.git);
  let supersededBy: string | undefined;
  for (const run of cancelled) {
    try {
      // Each cancelled workflow is checked in turn; the first one not superseded decides.
      // eslint-disable-next-line no-await-in-loop
      const rows = await source.branchRuns(context, run.workflowId);
      const later = newerRunCommit(delivered, sha, run, rows);
      if (later === undefined) {
        return { notSuperseded: `${run.name} has no newer push run on ${delivered.branch}` };
      }
      // eslint-disable-next-line no-await-in-loop
      if (!(await source.descends(context, sha, later))) {
        return {
          notSuperseded: `the newer ${run.name} push run is for ${later}, which does not descend from ${sha}`,
        };
      }
      supersededBy ??= later;
    } catch (error) {
      rethrowInterrupted(error);
      return {
        notSuperseded: `the supersession check for ${run.name} failed: ${queryCause(error)}`,
      };
    }
  }
  return supersededBy === undefined ? {} : { supersededBy };
}

export function stopping(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

interface PollResult {
  readonly result: CiResult;
  readonly state: RunsState;
}

export interface WatchOptions {
  readonly source?: CiSource;
  readonly signal?: AbortSignal;
}

function deadlineFor(context: BusContext, sha: string): number {
  const status = ciStatusFile(context.paths, sha);
  const timeout = context.config.ci.timeoutSeconds;
  if (readRecord(status) === "running") {
    // A resumed watch keeps the deadline of the watch that wrote "running".
    return Math.floor(statSync(status).mtimeMs / 1000) + timeout;
  }
  writeLines(status, "running");
  return context.clock.now() + timeout;
}

/** The push runs of `sha` with the jobs of each completed run, cached by run attempt. */
export async function watchedRuns(
  context: BusContext,
  source: CiSource,
  sha: string,
  jobsByAttempt: Map<string, readonly RunJob[]>,
): Promise<WatchedRun[]> {
  const rows = await source.runs(context, sha);
  const runs = pushRuns(deliveredBranch(context.config.git), sha, rows);
  const watched: WatchedRun[] = [];
  for (const run of runs) {
    if (run.status !== "completed") {
      watched.push(run);
      continue;
    }
    const key = `${run.id}/${run.attempt}`;
    // A completed attempt's jobs are final; read them once.
    // eslint-disable-next-line no-await-in-loop
    const jobs = jobsByAttempt.get(key) ?? runJobs(await source.jobs(context, run));
    jobsByAttempt.set(key, jobs);
    watched.push({ ...run, jobs });
  }
  return watched;
}

/** Append one stamped line to ci/<sha>.log. */
export function ciLog(context: BusContext, sha: string): (line: string) => void {
  const logFile = join(context.paths.ciDir, `${sha}.log`);
  return (line) => appendFileSync(logFile, `${isoSeconds(context.clock.now() * 1000)} ${line}\n`);
}

/** Record the push runs of `sha`, as the watch last read them, in ci/<sha>.json. */
export function recordRuns(context: BusContext, sha: string, encoded: string): void {
  writeDurable(join(context.paths.ciDir, `${sha}.json`), `${encoded}\n`, { mode: 0o644 });
}

async function poll(
  context: BusContext,
  sha: string,
  options: WatchOptions,
  deadline: number,
): Promise<PollResult> {
  const { ci } = context.config;
  const say = ciLog(context, sha);
  const settleAt = deadline - ci.timeoutSeconds + NO_RUNS_SETTLE_SECONDS;
  const jobsByAttempt = new Map<string, readonly RunJob[]>();
  let last: string | undefined;
  let state = runsState([]);
  // Poll at least once: a timeout must report what the runs were, not a deadline that lapsed
  // before the first query.
  let polled = false;
  // Each watch counts its own failures.
  const run = `CI ${sha}`;
  context.repeats.end(run);
  const source = options.source ?? githubSource;
  while ((!polled || context.clock.now() < deadline) && !stopping(options.signal)) {
    polled = true;
    try {
      // Sequential polling is the mechanism.
      // eslint-disable-next-line no-await-in-loop
      const runs = await watchedRuns(context, source, sha, jobsByAttempt);
      context.repeats.end(run, `reading the CI of ${sha}`);
      const encoded = sortedJson(runs);
      if (encoded !== last) {
        say(encoded);
        recordRuns(context, sha, encoded);
        last = encoded;
      }
      state = runsState(runs);
      const decision = ciDecision(context.clock.now() >= settleAt, state);
      if (decision === "failure" && state.cancelled.length > 0) {
        // eslint-disable-next-line no-await-in-loop
        state = { ...state, ...(await supersession(context, source, sha, state.cancelled)) };
        // The supersession check awaits; the runner may have begun stopping meanwhile.
        if (stopping(options.signal)) {
          break;
        }
        if (state.supersededBy !== undefined) {
          return { result: "superseded", state };
        }
      }
      if (decision !== undefined) {
        return { result: decision, state };
      }
    } catch (error) {
      const queryError = queryCause(error);
      say(queryError);
      if (error instanceof GitHubAuthError) {
        return { result: "unauthenticated", state };
      }
      state = { ...state, queryError };
      context.log(
        `CI of ${sha} not read: ${queryError}; ${nextTry(ci.pollSeconds)}`,
        context.repeats.level(run, queryError),
      );
    }
    const remaining = deadline - context.clock.now();
    if (remaining <= 0) {
      break;
    }
    // eslint-disable-next-line no-await-in-loop
    await context.clock.sleep(Math.min(ci.pollSeconds, remaining), options.signal);
  }
  if (stopping(options.signal)) {
    return { result: "busy", state };
  }
  say(`CI watch timed out; ${timeoutDetail(state)}`);
  return { result: "timeout", state };
}

/** Take ci/<sha>.lock; undefined while a watch or recheck of `sha` holds it. */
export function holdCiLock(context: BusContext, sha: string): LockHandle | undefined {
  try {
    return holdLock(join(context.paths.ciDir, `${sha}.lock`), { nonBlocking: true });
  } catch (error) {
    if (error instanceof LockBusy) {
      return undefined;
    }
    throw error;
  }
}

/** Report how CI ended for `sha`, then record it. */
export function finishCi(
  context: BusContext,
  sha: string,
  outcome: CiOutcome,
  report: { readonly cause: string; readonly detail: string },
): void {
  context.events.emit(CI_EVENTS[outcome], sha, report.detail, { log: { cause: report.cause } });
  if (outcome === "success") {
    reportUndeployed(context, sha);
  }
  // Last, so that a run interrupted here is repeated with its reports.
  writeLines(ciStatusFile(context.paths, sha), outcome);
}

/**
 * Watch the push runs of an exact pushed SHA until success, a failed run, supersession by a later
 * push or the timeout. Returns "busy" when another watcher holds ci/<sha>.lock or the runner is
 * stopping.
 */
export async function watchCi(
  context: BusContext,
  sha: string,
  options: WatchOptions = {},
): Promise<CiResult> {
  ensureDir(context.paths.ciDir);
  const lock = holdCiLock(context, sha);
  if (lock === undefined) {
    return "busy";
  }
  try {
    const { result, state } = await poll(context, sha, options, deadlineFor(context, sha));
    if (result === "busy") {
      return result;
    }
    const { timeoutSeconds } = context.config.ci;
    finishCi(context, sha, result, {
      cause: ciOutcomeCause(timeoutSeconds, result, state),
      detail: ciOutcomeDetail(
        { nextDelivery: context.nextDelivery, projectId: context.project.id },
        timeoutSeconds,
        sha,
        result,
        state,
      ),
    });
    return result;
  } finally {
    lock.release();
  }
}

/** Restart the watch of each SHA whose last watch timed out or lost authentication. */
export function resumeStoppedCi(context: BusContext, shas: readonly (string | undefined)[]): void {
  for (const sha of new Set(shas)) {
    if (sha !== undefined && RESUMABLE.has(readTrimmed(ciStatusFile(context.paths, sha)) ?? "")) {
      context.log(`CI watch resumed for ${sha}`, context.repeats.level("CI resumed", sha, "info"));
      context.startCi(sha);
    }
  }
}

/** SHAs whose watch must resume: every running status, plus a last push with no status yet. */
export function unfinishedCi(paths: BusPaths): string[] {
  const shas = new Set<string>();
  try {
    const names = readdirSync(paths.ciDir);
    for (const sha of unfinishedCiWatches((name) => readTrimmed(join(paths.ciDir, name)), names)) {
      shas.add(sha);
    }
  } catch (error) {
    // No ci/ directory yet; any other failure is not "nothing to resume".
    if (errnoCode(error) !== "ENOENT") {
      throw error;
    }
  }
  const pushed = readRecord(paths.lastPushSha);
  if (
    pushed !== undefined &&
    SHA_PATTERN.test(pushed) &&
    readRecord(ciStatusFile(paths, pushed)) === undefined
  ) {
    shas.add(pushed);
  }
  return [...shas];
}
