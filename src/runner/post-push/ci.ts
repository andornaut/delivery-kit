// Exact-commit CI watch over every push workflow run, run as an in-runner task. A replacement
// runner resumes every watch whose ci/<sha>.status is still running, keeping the original
// deadline. A watch that timed out or lost GitHub authentication is restarted by the next delivery.
import { appendFileSync, readdirSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";

import { firstLine } from "../../lib/coordination.ts";
import { writeDurable } from "../../lib/durable.ts";
import { ensureDir, readTrimmed, writeLines } from "../../lib/files.ts";
import { dumpsJson } from "../../lib/json.ts";
import { holdLock, LockBusy } from "../../lib/lock.ts";
import { isoSeconds, isRecord, positiveInteger, SHA_PATTERN } from "../../lib/values.ts";
import { unfinishedCiWatches } from "../../state/ci.ts";
import { type BusPaths, ciStatusFile } from "../../state/paths.ts";
import type { BusContext } from "../context.ts";
import { DELIVERY_WORKFLOW_PATH } from "./remote-deploy.ts";

type CiResult = "busy" | "failure" | "success" | "timeout" | "unauthenticated";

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
export interface WatchedRun extends PushRun {
  readonly jobs?: readonly RunJob[];
}

/** Where the watch reads workflow runs and jobs; tests replace it. */
export interface CiSource {
  /** Every workflow run GitHub lists for `sha`, unfiltered. */
  readonly runs: (context: BusContext, sha: string) => Promise<Record<string, unknown>[]>;
  /** Every job of one run attempt. */
  readonly jobs: (context: BusContext, run: PushRun) => Promise<Record<string, unknown>[]>;
}

function onPath(command: string): boolean {
  return (process.env.PATH ?? "").split(delimiter).some((directory) => {
    try {
      return directory !== "" && statSync(join(directory, command)).isFile();
    } catch {
      return false;
    }
  });
}

/** One GitHub REST response from the existing gh login, or the public API without gh. */
async function githubGet(context: BusContext, path: string): Promise<unknown> {
  if (onPath("gh")) {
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
  const response = await fetch(`https://api.github.com/${path}`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "delivery-kit" },
    signal: AbortSignal.timeout(20_000),
  });
  if (response.status === 401) {
    throw new GitHubAuthError("the GitHub API refused the request as unauthenticated (401)");
  }
  if (!response.ok) {
    throw new Error(`GitHub API returned ${response.status}`);
  }
  return (await response.json()) as unknown;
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

const githubSource: CiSource = {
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

/**
 * The newest run of each push workflow on `sha` in `repository`'s delivered branch, sorted by
 * name then path. The hosted delivery workflow is left out, since it waits on this result.
 */
export function pushRuns(
  delivered: { readonly repository: string; readonly branch: string },
  sha: string,
  rows: readonly Record<string, unknown>[],
): PushRun[] {
  const slug = delivered.repository.toLowerCase();
  const newest = new Map<number, PushRun>();
  for (const row of rows) {
    const { conclusion, event, head_branch, head_sha, id, name, path, repository, status } = row;
    if (
      event !== "push" ||
      head_sha !== sha ||
      head_branch !== delivered.branch ||
      !isRecord(repository) ||
      !text(repository.full_name) ||
      repository.full_name.toLowerCase() !== slug ||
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
  /** The error of the last query when that query failed. */
  readonly queryError?: string;
}

export function runsState(runs: readonly WatchedRun[]): RunsState {
  const incomplete: string[] = [];
  const failed: string[] = [];
  for (const run of runs) {
    if (run.status !== "completed") {
      incomplete.push(`${run.name} (${run.status})`);
      continue;
    }
    if (!PASSING.has(run.conclusion)) {
      failed.push(`${run.name} (${run.conclusion ?? "no conclusion"})`);
    }
    for (const job of run.jobs ?? []) {
      if (!PASSING.has(job.conclusion)) {
        failed.push(`${run.name} / ${job.name} (${job.conclusion ?? job.status})`);
      }
    }
  }
  return { failed, incomplete, runs };
}

/**
 * Failure once a completed push run or one of its jobs ended other than success or skipped;
 * success once every push run has completed and passed, or once `settled` with no push run;
 * otherwise undefined (keep polling).
 */
export function ciDecision(settled: boolean, state: RunsState): "failure" | "success" | undefined {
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
export function ciOutcomeDetail(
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
        `CI FAILED for pushed ${sha}: push runs failed: ${listed(state.failed)}; watch`,
        "stopped on red; deployment state tracked separately; inspect the runs and merge a fix",
        "on main. No automatic CI rerun.",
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

async function poll(
  context: BusContext,
  sha: string,
  options: WatchOptions,
  deadline: number,
): Promise<PollResult> {
  const { ci } = context.config;
  const logFile = join(context.paths.ciDir, `${sha}.log`);
  const say = (line: string): void =>
    appendFileSync(logFile, `${isoSeconds(context.clock.now() * 1000)} ${line}\n`);
  const settleAt = deadline - ci.timeoutSeconds + NO_RUNS_SETTLE_SECONDS;
  const jobsByAttempt = new Map<string, readonly RunJob[]>();
  let last: string | undefined;
  let state = runsState([]);
  // Poll at least once: a timeout must report what the runs were, not a deadline that lapsed
  // before the first query.
  let polled = false;
  while ((!polled || context.clock.now() < deadline) && options.signal?.aborted !== true) {
    polled = true;
    try {
      // Sequential polling is the mechanism.
      // eslint-disable-next-line no-await-in-loop
      const runs = await watchedRuns(context, options.source ?? githubSource, sha, jobsByAttempt);
      const encoded = dumpsJson(runs);
      if (encoded !== last) {
        say(encoded);
        writeDurable(join(context.paths.ciDir, `${sha}.json`), `${encoded}\n`, { mode: 0o644 });
        last = encoded;
      }
      state = runsState(runs);
      const decision = ciDecision(context.clock.now() >= settleAt, state);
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
 * Watch the push runs of an exact pushed SHA until success, a failed run or the timeout. Returns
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
    writeLines(ciStatusFile(context.paths, sha), result);
    const detail = ciOutcomeDetail(context.config.ci.timeoutSeconds, sha, result, state);
    if (result === "success") {
      context.events.emit("ci_success", sha, detail);
    } else if (result === "failure") {
      context.events.emit("ci_failure", sha, detail);
    } else if (result === "unauthenticated") {
      context.events.emit("ci_auth_failed", sha, detail);
    } else {
      context.events.emit("ci_timeout", sha, detail);
    }
    return result;
  } finally {
    lock.release();
  }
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
