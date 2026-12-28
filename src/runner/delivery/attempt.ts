// One delivery attempt and its reports: what blocked it, with its remedy, and an unexpected error.
import { Interrupted } from "../../lib/exec.ts";
import { stamp } from "../../lib/time.ts";
import { errorMessage } from "../../lib/values.ts";
import { type BlockedEvent, eventLevel } from "../../state/events.ts";
import type { BusContext } from "../context.ts";
import { alerted, type FailurePoint, recordAlert } from "../session.ts";

export interface Attempt {
  readonly activity: string;
  sha?: string;
  /** Unique to the attempt: the key of the events that report it. */
  readonly key: string;
  readonly when: string;
  /** The SHA of the one-off request this attempt serves. */
  readonly requested?: string;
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
 * event type, and each repeat to the project alone, until the point succeeds; a request error, which can
 * recur every 60 seconds, is then only logged. A gate that cannot run is about its commit, so one for
 * another commit is not a repeat. A failed gate never is: only `delivery ship` gates its commit again.
 */
export function blocked(
  context: BusContext,
  attempt: Pick<Attempt, "key" | "sha" | "when">,
  type: BlockedEvent,
  message: string,
  remedy: string,
  point: FailurePoint = type,
): number {
  const repeat = point === "requests" ? "log" : "project";
  const commit = type === "gate_blocked" ? attempt.sha : undefined;
  const repeatable = type !== "gate_failed";
  context.log(`${attempt.when} bus: ${type}: ${message}`, eventLevel(type));
  const recorded = context.events.emit(
    type,
    attempt.key,
    `${attempt.when} ${message}; ${remedy}.`,
    undefined,
    repeatable && alerted(context, point, commit) ? repeat : undefined,
  );
  // A message that was not queued woke nobody.
  if (recorded && repeatable) {
    recordAlert(context, point, commit);
  }
  return 1;
}

/** An unexpected error ends this delivery only: it is logged and reported as delivery_error. */
export function unexpected(
  context: BusContext,
  attempt: Pick<Attempt, "key" | "when">,
  error: unknown,
  point: FailurePoint = "delivery_error",
): number {
  const trace = error instanceof Error ? (error.stack ?? error.message) : String(error);
  context.log(`${attempt.when} bus: unexpected delivery error: ${trace}`, "error");
  return blocked(
    context,
    attempt,
    "delivery_error",
    `unexpected error (${errorMessage(error)})`,
    `${REMEDY.retry}; an operator fix is required if it recurs`,
    point,
  );
}

/**
 * Report an error that escaped a delivery before or around its attempt, keyed by `key`. A
 * shutdown is logged without a report.
 */
export function reportDeliveryError(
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
