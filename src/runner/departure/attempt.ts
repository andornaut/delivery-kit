// One delivery attempt and its reports: a blocked stage, which names its own remedy, and an
// unexpected error.
import { Interrupted } from "../../lib/exec.ts";
import { stamp } from "../../lib/time.ts";
import { errorMessage } from "../../lib/values.ts";
import type { BlockedStage } from "../../state/events.ts";
import type { BusContext } from "../context.ts";
import { alerted, type FailurePoint, recordAlert } from "../session.ts";

export interface Attempt {
  readonly activity: string;
  sha?: string;
  readonly key: string;
  readonly when: string;
  /** Epoch seconds after which a departure that still meets a high load is skipped. */
  readonly loadDeadline: number;
  readonly requestKey?: string;
  readonly signal?: AbortSignal;
}

/** What clears each block: the call site names it, so the report states its own remedy. */
export const REMEDY = {
  fix: "a fix merged on main is required",
  merge: "merging the remote main into local main is required",
  operator: "an operator fix is required",
  retry: "the next delivery retries it",
} as const;

/**
 * Report a block; returns the exit code 1. The first failure at `point` goes to the audience of its
 * event type, and each repeat to the app alone, until the point succeeds; a request error, which can
 * recur every 60 seconds, is then only logged. A gate failure is about its commit, so one for
 * another commit is not a repeat.
 */
export function blocked(
  context: BusContext,
  attempt: Pick<Attempt, "key" | "sha" | "when">,
  stage: BlockedStage,
  message: string,
  remedy: string,
  point: FailurePoint = stage,
): number {
  const repeat = point === "requests" ? "log" : "app";
  const commit = stage === "gate" || stage === "full-gate" ? attempt.sha : undefined;
  context.log(`${attempt.when} bus: blocked at ${stage}: ${message}`);
  const recorded = context.events.emit(
    `blocked-${stage}`,
    attempt.key,
    `${attempt.when} blocked at ${stage}: ${message}; ${remedy}.`,
    undefined,
    alerted(context, point, commit) ? repeat : undefined,
  );
  // A message that was not queued woke nobody.
  if (recorded) {
    recordAlert(context, point, commit);
  }
  return 1;
}

/** An unexpected error ends this departure only: it is logged and reported as blocked-departure. */
export function unexpected(
  context: BusContext,
  attempt: Pick<Attempt, "key" | "when">,
  error: unknown,
  point: FailurePoint = "departure",
): number {
  const trace = error instanceof Error ? (error.stack ?? error.message) : String(error);
  context.log(`${attempt.when} bus: unexpected departure error: ${trace}`);
  return blocked(
    context,
    attempt,
    "departure",
    `unexpected error (${errorMessage(error)})`,
    `${REMEDY.retry}; an operator fix is required if it recurs`,
    point,
  );
}

/**
 * Report an error that escaped a departure before or around its attempt, keyed by `key`. A
 * shutdown is logged without a report.
 */
export function reportDepartureError(
  context: BusContext,
  key: string,
  error: unknown,
  point?: FailurePoint,
): void {
  if (error instanceof Interrupted) {
    context.log(`bus: delivery stopped by shutdown (${error.message})`);
    return;
  }
  unexpected(context, { key, when: stamp(context.timezone, context.clock.now()) }, error, point);
}
