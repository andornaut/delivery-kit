// Exact-commit CI watch over every push workflow run, run as an in-runner task. A replacement
// runner resumes every watch whose ci/<sha>.status is still running, keeping the original
// deadline. A watch that timed out or lost GitHub authentication is restarted by the next delivery.
// A `delivery recheck` request re-reads a failed last push's runs once, on the observer cadence.
import { appendFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { firstLine } from "../../lib/coordination.ts";
import { writeDurable } from "../../lib/durable.ts";
import { assertNotInterrupted, rethrowInterrupted } from "../../lib/exec.ts";
import { ensureDir, readTrimmed, writeLines } from "../../lib/files.ts";
import { sortedJson } from "../../lib/json.ts";
import { holdLock, LockBusy } from "../../lib/lock.ts";
import { isoSeconds, isRecord, positiveInteger, SHA_PATTERN } from "../../lib/values.ts";
import { unfinishedCiWatches } from "../../state/ci.ts";
import {
  readRecheck,
  type RecheckRecord,
  withRecheckLock,
  writeRecheck,
} from "../../state/ci-recheck.ts";
import { type BusPaths, ciStatusFile } from "../../state/paths.ts";
import type { BusContext } from "../context.ts";
import { reportUndeployed } from "./final.ts";
import { DELIVERY_WORKFLOW_PATH } from "./remote-deploy.ts";

type CiResult = "busy" | "failure" | "success" | "superseded" | "timeout" | "unauthenticated";

/** The event each finished watch emits. */
export const CI_EVENTS = {
  failure: "ci_failure",
  success: "ci_success",
  superseded: "ci_superseded",
  timeout: "ci_timeout",
  unauthenticated: "ci_auth_failed",
} as const;

/** Watch results the next delivery restarts: the runs may still finish or become readable. */
const RESUMABLE: ReadonlySet<string> = new Set(["timeout", "unauthenticated"]);

/** GitHub refused a workflow query for lack of authentication. */
export class GitHubAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitHubAuthError";
  }
}

/** `gh` exits 4 when a command needs authentication. */
const GH_AUTH_REQUIRED = 4;

/** A commit with no push run passes once this long has passed since its watch started. */
export const NO_RUNS_SETTLE_SECONDS = 120;
const PAGE_SIZE = 100;
/** A listing longer than this many pages fails the query instead of deciding on part of it. */
const MAX_PAGES = 10;
/** The only run and job conclusions that pass. */
const PASSING: ReadonlySet<unknown> = new Set(["skipped", "success"]);

/** The newest run of one push workflow on the watched commit. */
export interface PushRun {
  readonly id: number;
  readonly attempt: number;
  readonly workflowId: number;
  readonly name: string;
  readonly path: string;
  readonly status: string;
  readonly conclusion: string | null;
}

/** One job of a run attempt. */
export interface RunJob {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
}

/** A push run with the jobs of its attempt, which are read once the run has completed. */
interface WatchedRun extends PushRun {
  readonly jobs?: readonly RunJob[];
}

/** Where the watch reads workflow runs, jobs and commit ancestry; tests replace it. */
export interface CiSource {
  /** Every workflow run GitHub lists for `sha`, unfiltered. */
  readonly runs: (context: BusContext, sha: string) => Promise<Record<string, unknown>[]>;
  /** Every job of one run attempt. */
  readonly jobs: (context: BusContext, run: PushRun) => Promise<Record<string, unknown>[]>;
  /** The newest push runs of one workflow on the delivered branch: GitHub's first page. */
  readonly branchRuns: (
    context: BusContext,
    workflowId: number,
  ) => Promise<Record<string, unknown>[]>;
  /** Whether `ancestor` is an ancestor of the different commit `descendant`. */
  readonly descends: (
    context: BusContext,
    ancestor: string,
    descendant: string,
  ) => Promise<boolean>;
}

/** One GitHub REST response from the existing gh login. */
async function githubGet(context: BusContext, path: string): Promise<unknown> {
  const result = await context.exec({
    args: ["api", "--method", "GET", path],
    command: "gh",
    timeoutMs: 25_000,
  });
  if (result.status === GH_AUTH_REQUIRED || /HTTP 401/.test(result.stderr)) {
    throw new GitHubAuthError("the GitHub CLI is not authenticated; check gh auth status");
  }
  if (result.status !== 0) {
    const http = /HTTP (\d{3})/u.exec(result.stderr)?.[1];
    const status = `exit ${String(result.status)}${http === undefined ? "" : `, HTTP ${http}`}`;
    // Without an HTTP status, the first stderr line is the only cause.
    const cause = http === undefined ? firstLine(result.stderr) : "";
    throw new Error(
      `GitHub CLI metadata query failed (${status})${cause === "" ? "" : `: ${cause}`}`,
    );
  }
  return JSON.parse(result.stdout) as unknown;
}

/**
 * Every row of a paginated GitHub listing. A listing whose pages disagree with its total, or
 * that is longer than MAX_PAGES pages, throws.
 */
export async function listAll(
  get: (path: string) => Promise<unknown>,
  path: string,
  field: "jobs" | "workflow_runs",
): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const separator = path.includes("?") ? "&" : "?";
    // Pages are read in order; each depends on the previous total.
    // eslint-disable-next-line no-await-in-loop
    const data = await get(`${path}${separator}per_page=${PAGE_SIZE}&page=${page}`);
    const items = isRecord(data) ? data[field] : undefined;
    const total = isRecord(data) ? data.total_count : undefined;
    if (
      !Array.isArray(items) ||
      !items.every(isRecord) ||
      typeof total !== "number" ||
      !Number.isSafeInteger(total) ||
      total < 0
    ) {
      throw new Error(`malformed GitHub ${field} listing`);
    }
    rows.push(...items);
    if (total > MAX_PAGES * PAGE_SIZE) {
      throw new Error(`GitHub lists ${total} ${field}, more than ${MAX_PAGES * PAGE_SIZE}`);
    }
    if (rows.length >= total || items.length < PAGE_SIZE) {
      if (rows.length !== total) {
        throw new Error(`incomplete GitHub ${field} listing`);
      }
      return rows;
    }
  }
  throw new Error(`GitHub ${field} listing exceeds ${MAX_PAGES} pages`);
}

/**
 * Whether `ancestor` is an ancestor of `descendant`: from Git in the app checkout, or from the
 * GitHub comparison when the checkout does not have both commits.
 */
export async function commitDescends(
  context: BusContext,
  get: (path: string) => Promise<unknown>,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  if (!SHA_PATTERN.test(ancestor) || !SHA_PATTERN.test(descendant)) {
    throw new Error("invalid commit for the ancestry check");
  }
  const local = assertNotInterrupted(
    "git merge-base",
    await context.exec({
      args: ["-C", context.app.repo, "merge-base", "--is-ancestor", ancestor, descendant],
      command: "git",
    }),
  );
  // Status 1 means both commits are known here and `ancestor` is not an ancestor; any other
  // failure, such as an unknown commit, leaves the answer to GitHub.
  if (local.status === 0 || local.status === 1) {
    return local.status === 0;
  }
  const comparison = await get(
    `repos/${context.config.git.github}/compare/${ancestor}...${descendant}?per_page=1`,
  );
  if (!isRecord(comparison) || !text(comparison.status)) {
    throw new Error("malformed GitHub comparison");
  }
  const base = comparison.merge_base_commit;
  return (
    comparison.status === "ahead" &&
    comparison.behind_by === 0 &&
    isRecord(base) &&
    base.sha === ancestor
  );
}

const githubSource: CiSource = {
  branchRuns: async (context, workflowId) => {
    const { github, main } = context.config.git;
    const query = new URLSearchParams({ branch: main, event: "push", per_page: "100" });
    const data = await githubGet(
      context,
      `repos/${github}/actions/workflows/${workflowId}/runs?${query.toString()}`,
    );
    const rows = isRecord(data) ? data.workflow_runs : undefined;
    if (!Array.isArray(rows) || rows.length > PAGE_SIZE || !rows.every(isRecord)) {
      throw new Error("malformed GitHub workflow_runs listing");
    }
    return rows;
  },
  descends: (context, ancestor, descendant) =>
    commitDescends(context, (path) => githubGet(context, path), ancestor, descendant),
  jobs: (context, run) =>
    listAll(
      (path) => githubGet(context, path),
      `repos/${context.config.git.github}/actions/runs/${run.id}/attempts/${run.attempt}/jobs`,
      "jobs",
    ),
  runs: (context, sha) =>
    listAll(
      (path) => githubGet(context, path),
      `repos/${context.config.git.github}/actions/runs?event=push&head_sha=${sha}`,
      "workflow_runs",
    ),
};

function text(value: unknown): value is string {
  return typeof value === "string";
}

/** Whether `row` is a push run on `delivered`'s branch in its repository. */
function deliveredPush(
  delivered: { readonly repository: string; readonly branch: string },
  { event, head_branch, repository }: Record<string, unknown>,
): boolean {
  return (
    event === "push" &&
    head_branch === delivered.branch &&
    isRecord(repository) &&
    text(repository.full_name) &&
    repository.full_name.toLowerCase() === delivered.repository.toLowerCase()
  );
}

/**
 * The newest run of each push workflow on `sha` in `repository`'s delivered branch, sorted by
 * name then path. The hosted delivery workflow is left out, since it waits on this result.
 */
export function pushRuns(
  delivered: { readonly repository: string; readonly branch: string },
  sha: string,
  rows: readonly Record<string, unknown>[],
): PushRun[] {
  const newest = new Map<number, PushRun>();
  for (const row of rows) {
    const { conclusion, head_sha, id, name, path, status } = row;
    if (
      !deliveredPush(delivered, row) ||
      head_sha !== sha ||
      (text(path) && path.split("@")[0] === DELIVERY_WORKFLOW_PATH)
    ) {
      continue;
    }
    const { run_attempt: attempt, workflow_id: workflowId } = row;
    if (
      !positiveInteger(id) ||
      !positiveInteger(attempt) ||
      !positiveInteger(workflowId) ||
      !text(name) ||
      !text(path) ||
      !text(status) ||
      (conclusion !== null && !text(conclusion))
    ) {
      throw new Error("malformed GitHub workflow run");
    }
    const previous = newest.get(workflowId);
    if (previous === undefined || id > previous.id) {
      newest.set(workflowId, { attempt, conclusion, id, name, path, status, workflowId });
    }
  }
  return [...newest.values()].sort(
    (a, b) => compareText(a.name, b.name) || compareText(a.path, b.path),
  );
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The jobs of one run attempt; a malformed job throws. */
export function runJobs(rows: readonly Record<string, unknown>[]): RunJob[] {
  return rows.map(({ conclusion, name, status }) => {
    if (!text(name) || !text(status) || (conclusion !== null && !text(conclusion))) {
      throw new Error("malformed GitHub workflow job");
    }
    return { conclusion, name, status };
  });
}

/** The push runs by state: not completed, and completed but not passed. */
export interface RunsState {
  readonly runs: readonly WatchedRun[];
  readonly incomplete: readonly string[];
  readonly failed: readonly string[];
  /** The runs that did not pass when cancellation alone stopped each of them; otherwise empty. */
  readonly cancelled: readonly WatchedRun[];
  /** The later commit whose push runs superseded every cancelled run. */
  readonly supersededBy?: string;
  /** Why the cancelled runs are not superseded. */
  readonly notSuperseded?: string;
  /** The error of the last query when that query failed. */
  readonly queryError?: string;
}

/**
 * Whether cancellation alone stopped a completed run that did not pass: every job that did not
 * pass was cancelled, and the run concluded cancelled, or failed through those cancelled jobs.
 */
function cancelledOnly(run: WatchedRun): boolean {
  const failing = (run.jobs ?? []).filter((job) => !PASSING.has(job.conclusion));
  return (
    failing.every((job) => job.conclusion === "cancelled") &&
    (run.conclusion === "cancelled" ||
      (failing.length > 0 && (run.conclusion === "failure" || PASSING.has(run.conclusion))))
  );
}

function runsState(runs: readonly WatchedRun[]): RunsState {
  const incomplete: string[] = [];
  const failed: string[] = [];
  const cancelled: WatchedRun[] = [];
  let otherFailures = false;
  for (const run of runs) {
    if (run.status !== "completed") {
      incomplete.push(`${run.name} (${run.status})`);
      continue;
    }
    const before = failed.length;
    if (!PASSING.has(run.conclusion)) {
      failed.push(`${run.name} (${run.conclusion ?? "no conclusion"})`);
    }
    for (const job of run.jobs ?? []) {
      if (!PASSING.has(job.conclusion)) {
        failed.push(`${run.name} / ${job.name} (${job.conclusion ?? job.status})`);
      }
    }
    if (failed.length > before) {
      if (cancelledOnly(run)) {
        cancelled.push(run);
      } else {
        otherFailures = true;
      }
    }
  }
  return { cancelled: otherFailures ? [] : cancelled, failed, incomplete, runs };
}

/**
 * The head commit of the newest push run of `run`'s workflow on the delivered branch that is
 * newer than `run` and for a commit other than `sha`.
 */
export function newerRunCommit(
  delivered: { readonly repository: string; readonly branch: string },
  sha: string,
  run: PushRun,
  rows: readonly Record<string, unknown>[],
): string | undefined {
  const workflowPath = run.path.split("@")[0];
  let newest: { readonly id: number; readonly sha: string } | undefined;
  for (const row of rows) {
    const { head_sha, id, path, workflow_id } = row;
    if (
      deliveredPush(delivered, row) &&
      workflow_id === run.workflowId &&
      text(path) &&
      path.split("@")[0] === workflowPath &&
      positiveInteger(id) &&
      id > run.id &&
      text(head_sha) &&
      SHA_PATTERN.test(head_sha) &&
      head_sha !== sha &&
      (newest === undefined || id > newest.id)
    ) {
      newest = { id, sha: head_sha };
    }
  }
  return newest?.sha;
}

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
  const { github, main } = context.config.git;
  const delivered = { branch: main, repository: github };
  let supersededBy: string | undefined;
  for (const run of cancelled) {
    try {
      // Each cancelled workflow is checked in turn; the first one not superseded decides.
      // eslint-disable-next-line no-await-in-loop
      const rows = await source.branchRuns(context, run.workflowId);
      const later = newerRunCommit(delivered, sha, run, rows);
      if (later === undefined) {
        return { notSuperseded: `${run.name} has no newer push run on ${main}` };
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
      const cause = error instanceof Error ? `${error.name} ${error.message}` : String(error);
      return { notSuperseded: `the supersession check for ${run.name} failed: ${cause}` };
    }
  }
  return supersededBy === undefined ? {} : { supersededBy };
}

/**
 * Failure once a completed push run or one of its jobs ended other than success or skipped;
 * success once every push run has completed and passed, or once `settled` with no push run;
 * otherwise undefined (keep polling).
 */
function ciDecision(settled: boolean, state: RunsState): "failure" | "success" | undefined {
  if (state.failed.length > 0) {
    return "failure";
  }
  if (state.incomplete.length > 0 || (state.runs.length === 0 && !settled)) {
    return undefined;
  }
  return "success";
}

function listed(names: readonly string[]): string {
  return names.length === 0 ? "none" : names.join(", ");
}

/** The timeout diagnosis: which push runs are still incomplete and why the last query failed. */
function timeoutDetail(state: RunsState): string {
  const runs =
    state.runs.length === 0
      ? "no push runs found"
      : `push runs still incomplete: ${listed(state.incomplete)}`;
  return state.queryError === undefined ? runs : `${runs}; last query error: ${state.queryError}`;
}

/** The event detail for a finished watch of the pushed `sha`. */
function ciOutcomeDetail(
  appId: string,
  timeoutSeconds: number,
  sha: string,
  result: Exclude<CiResult, "busy">,
  state: RunsState,
): string {
  switch (result) {
    case "success":
      return `CI success for ${sha}; deployment completion is tracked separately.`;
    case "failure":
      return [
        `CI FAILED for pushed ${sha}: push runs failed: ${listed(state.failed)};`,
        ...(state.notSuperseded === undefined ? [] : [`not superseded: ${state.notSuperseded};`]),
        "watch stopped on red; deployment state tracked separately; Delivery Kit does not rerun",
        "CI. Inspect the runs and merge a fix on main, or, once GitHub reruns pass, run",
        `\`delivery-kit delivery recheck ${appId}\``,
      ].join(" ");
    case "superseded":
      return [
        `CI superseded for pushed ${sha}: push runs cancelled: ${listed(state.failed)}; each`,
        `cancelled workflow has a newer push run for ${state.supersededBy ?? "a later commit"},`,
        `which descends from ${sha}. No deployment of ${sha}; the later delivery decides.`,
      ].join(" ");
    case "unauthenticated":
      return [
        `CI status unknown for pushed ${sha}: GitHub authentication failed; completion not`,
        "confirmed. Restore the gh login on the runner host; the next delivery resumes the",
        "watch, and a pending deployment runs once CI passes.",
      ].join(" ");
    default:
      return [
        `CI status unknown for pushed ${sha}: the watch timed out after`,
        `${String(timeoutSeconds)} seconds (${timeoutDetail(state)});`,
        "completion not confirmed. The next delivery resumes the watch, and a pending",
        "deployment runs once CI passes.",
      ].join(" ");
  }
}

function stopping(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

interface PollResult {
  readonly result: CiResult;
  readonly state: RunsState;
}

interface WatchOptions {
  readonly source?: CiSource;
  readonly signal?: AbortSignal;
}

function deadlineFor(context: BusContext, sha: string): number {
  const status = ciStatusFile(context.paths, sha);
  const timeout = context.config.ci.timeoutSeconds;
  if (readTrimmed(status) === "running") {
    // A resumed watch keeps the deadline of the watch that wrote "running".
    return Math.floor(statSync(status).mtimeMs / 1000) + timeout;
  }
  writeLines(status, "running");
  return context.clock.now() + timeout;
}

/** The push runs of `sha` with the jobs of each completed run, cached by run attempt. */
async function watchedRuns(
  context: BusContext,
  source: CiSource,
  sha: string,
  jobsByAttempt: Map<string, readonly RunJob[]>,
): Promise<WatchedRun[]> {
  const { github, main } = context.config.git;
  const runs = pushRuns({ branch: main, repository: github }, sha, await source.runs(context, sha));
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
function ciLog(context: BusContext, sha: string): (line: string) => void {
  const logFile = join(context.paths.ciDir, `${sha}.log`);
  return (line) => appendFileSync(logFile, `${isoSeconds(context.clock.now() * 1000)} ${line}\n`);
}

/** Record the push runs of `sha`, as the watch last read them, in ci/<sha>.json. */
function recordRuns(context: BusContext, sha: string, encoded: string): void {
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
  const source = options.source ?? githubSource;
  while ((!polled || context.clock.now() < deadline) && options.signal?.aborted !== true) {
    polled = true;
    try {
      // Sequential polling is the mechanism.
      // eslint-disable-next-line no-await-in-loop
      const runs = await watchedRuns(context, source, sha, jobsByAttempt);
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
      const queryError = error instanceof Error ? `${error.name} ${error.message}` : String(error);
      say(queryError);
      if (error instanceof GitHubAuthError) {
        return { result: "unauthenticated", state };
      }
      state = { ...state, queryError };
    }
    // eslint-disable-next-line no-await-in-loop
    await context.clock.sleep(ci.pollSeconds, options.signal);
  }
  if (options.signal?.aborted === true) {
    return { result: "busy", state };
  }
  say(`CI watch timed out; ${timeoutDetail(state)}`);
  return { result: "timeout", state };
}

/**
 * Watch the push runs of an exact pushed SHA until success, a failed run, supersession by a later
 * push or the timeout. Returns
 * "busy" when another watcher holds ci/<sha>.lock or the runner is stopping.
 */
export async function watchCi(
  context: BusContext,
  sha: string,
  options: WatchOptions = {},
): Promise<CiResult> {
  ensureDir(context.paths.ciDir);
  let lock;
  try {
    lock = holdLock(join(context.paths.ciDir, `${sha}.lock`), { nonBlocking: true });
  } catch (error) {
    if (error instanceof LockBusy) {
      return "busy";
    }
    throw error;
  }
  try {
    context.events.emit(
      "ci_pending",
      sha,
      `CI watch pending/running for pushed ${sha}; completion not confirmed; deployment tracked separately.`,
    );
    const { result, state } = await poll(context, sha, options, deadlineFor(context, sha));
    if (result === "busy") {
      return result;
    }
    const detail = ciOutcomeDetail(
      context.app.id,
      context.config.ci.timeoutSeconds,
      sha,
      result,
      state,
    );
    context.events.emit(CI_EVENTS[result], sha, detail);
    if (result === "success") {
      reportUndeployed(context, sha);
    }
    // Last, so that a watch interrupted here runs again and repeats its reports.
    writeLines(ciStatusFile(context.paths, sha), result);
    return result;
  } finally {
    lock.release();
  }
}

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
  if (readTrimmed(paths.lastPushSha) !== sha) {
    return unchanged(`${sha} is no longer the last push`);
  }
  let lock;
  try {
    lock = holdLock(join(paths.ciDir, `${sha}.lock`), { nonBlocking: true });
  } catch (error) {
    if (error instanceof LockBusy) {
      return unchanged(`a CI watch of ${sha} is running`);
    }
    throw error;
  }
  try {
    const recorded = readTrimmed(ciStatusFile(paths, sha));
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
      const cause = error instanceof Error ? `${error.name} ${error.message}` : String(error);
      return unchanged(`the GitHub query failed: ${cause}`);
    }
    const state = runsState(runs);
    if (ciDecision(false, state) !== "success") {
      if (state.failed.length > 0) {
        return unchanged(`push runs failed: ${listed(state.failed)}`);
      }
      return unchanged(
        runs.length === 0
          ? "no push runs found"
          : `push runs still incomplete: ${listed(state.incomplete)}`,
      );
    }
    const encoded = sortedJson(runs);
    ciLog(context, sha)(`recheck: ${encoded}`);
    recordRuns(context, sha, encoded);
    context.events.emit(
      "ci_success",
      sha,
      `CI success for ${sha} on recheck: every push run now passes; deployment completion is tracked separately.`,
    );
    reportUndeployed(context, sha);
    writeLines(ciStatusFile(paths, sha), "success");
    return { state: "success" };
  } finally {
    lock.release();
  }
}

/**
 * Perform a pending `delivery recheck` request and record its outcome in the request. CI state changes
 * only when every push run of the last push, whose recorded result is failure, now passes.
 */
export async function recheckCi(context: BusContext, options: WatchOptions = {}): Promise<void> {
  const request = readRecheck(context.paths);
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
    const current = readRecheck(context.paths);
    if (current?.state === "pending" && current.sha === sha) {
      writeRecheck(context.paths, { schema: 1, sha, ...outcome });
    }
  });
  context.log(
    `bus: CI recheck of ${sha}: ${outcome.state}${outcome.reason === undefined ? "" : ` (${outcome.reason})`}`,
  );
}

/** Restart the watch of each SHA whose last watch timed out or lost authentication. */
export function resumeStoppedCi(context: BusContext, shas: readonly (string | undefined)[]): void {
  for (const sha of new Set(shas)) {
    if (sha !== undefined && RESUMABLE.has(readTrimmed(ciStatusFile(context.paths, sha)) ?? "")) {
      context.log(`bus: resuming the CI watch of ${sha}`);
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
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  const pushed = readTrimmed(paths.lastPushSha);
  if (
    pushed !== undefined &&
    SHA_PATTERN.test(pushed) &&
    readTrimmed(ciStatusFile(paths, pushed)) === undefined
  ) {
    shas.add(pushed);
  }
  return [...shas];
}
