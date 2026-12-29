// The push workflow runs of one commit as pure data: which rows count, whether they passed, failed
// or were cancelled, the decision that follows and the text that reports it.
import { duration } from "../../lib/time.ts";
import { compareText, isRecord, positiveInteger, SHA_PATTERN } from "../../lib/values.ts";
import { DELIVERY_WORKFLOW_PATH } from "../hosted-workflow.ts";

/** How a finished watch ended. */
export type CiOutcome = "failure" | "success" | "superseded" | "timeout" | "unauthenticated";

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

/** The delivered branch of the project's GitHub repository. */
interface DeliveredBranch {
  readonly repository: string;
  readonly branch: string;
}

/** The delivered branch that a project's Git settings name. */
export function deliveredBranch(git: {
  readonly github: string;
  readonly main: string;
}): DeliveredBranch {
  return { branch: git.main, repository: git.github };
}

function text(value: unknown): value is string {
  return typeof value === "string";
}

/** Whether `row` is a push run on `delivered`'s branch in its repository. */
function deliveredPush(
  delivered: DeliveredBranch,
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
 * The newest run of each push workflow on `sha` in the `delivered` branch, sorted by
 * name then path. The hosted delivery workflow is left out, since it waits on this result.
 */
export function pushRuns(
  delivered: DeliveredBranch,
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

export function runsState(runs: readonly WatchedRun[]): RunsState {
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
  delivered: DeliveredBranch,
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

export function failedDetail(state: RunsState): string {
  return `push runs failed: ${listed(state.failed)}`;
}

export function incompleteDetail(state: RunsState): string {
  return state.runs.length === 0
    ? "no push runs found"
    : `push runs still incomplete: ${listed(state.incomplete)}`;
}

/** The timeout diagnosis: which push runs are still incomplete and why the last query failed. */
export function timeoutDetail(state: RunsState): string {
  const runs = incompleteDetail(state);
  return state.queryError === undefined ? runs : `${runs}; last query error: ${state.queryError}`;
}

/** The event detail for a finished watch of the pushed `sha`. */
export function ciOutcomeDetail(
  about: { readonly nextDelivery: string; readonly projectId: string },
  timeoutSeconds: number,
  sha: string,
  result: CiOutcome,
  state: RunsState,
): string {
  const { nextDelivery, projectId } = about;
  switch (result) {
    case "success":
      return `CI success for ${sha}; deployment completion is tracked separately.`;
    case "failure":
      return [
        `CI FAILED for pushed ${sha}: ${failedDetail(state)};`,
        ...(state.notSuperseded === undefined ? [] : [`not superseded: ${state.notSuperseded};`]),
        "watch stopped on red; deployment state tracked separately; Delivery Kit does not rerun",
        "CI. Inspect the runs and merge a fix on main, or, once GitHub reruns pass, run",
        `\`delivery-kit delivery recheck ${projectId}\``,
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
        `confirmed. Restore the gh login on the runner host; ${nextDelivery} resumes the`,
        "watch, and a pending deployment runs once CI passes.",
      ].join(" ");
    default:
      return [
        `CI status unknown for pushed ${sha}: the watch timed out after`,
        `${String(timeoutSeconds)} seconds (${timeoutDetail(state)});`,
        `completion not confirmed; ${nextDelivery} resumes the watch, and a pending`,
        "deployment runs once CI passes.",
      ].join(" ");
  }
}

/** What the log says about how the watch ended, besides the outcome itself. */
export function ciOutcomeCause(
  timeoutSeconds: number,
  result: CiOutcome,
  state: RunsState,
): string {
  switch (result) {
    case "failure": {
      const kept =
        state.notSuperseded === undefined ? "" : `; not superseded: ${state.notSuperseded}`;
      return `${listed(state.failed)}${kept}`;
    }
    case "superseded":
      return `the push of ${state.supersededBy ?? "a later commit"} cancelled its push runs`;
    case "timeout":
      return `the watch timed out after ${duration(timeoutSeconds)}: ${timeoutDetail(state)}`;
    case "unauthenticated":
      return "GitHub refused authentication";
    default:
      return "";
  }
}
