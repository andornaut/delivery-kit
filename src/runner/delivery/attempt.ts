// One delivery attempt and its reports: what blocked it, with its remedy, and an unexpected error.
import { Interrupted } from "../../lib/exec.ts";
import { nextTry } from "../../lib/repeats.ts";
import { stamp } from "../../lib/time.ts";
import { errorMessage } from "../../lib/values.ts";
import { type BlockedEvent, type EventCase, eventLevel } from "../../state/events.ts";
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

/** The wait after an error in the request receipts, without a schedule. */
export const REQUEST_RETRY_SECONDS = 60;

/** What clears each block: the call site names it, so the report states its own remedy. */
export const REMEDY = {
  fix: "a fix merged on main is required",
  merge: "merging the remote main into local main is required",
  operator: "an operator fix is required",
  retry: "the next delivery retries it",
} as const;

/** What a blocked delivery reports: the message to the recipients and the cause for the log. */
interface Block {
  readonly message: string;
  /** What clears the block, in the message. */
  readonly remedy: string;
  readonly cause: string;
  /** What fails, by default what the event type names. */
  readonly point?: FailurePoint;
  /** The commit is refused for good, so nothing tries it again. */
  readonly refused?: boolean;
  /** What tries it again, when the log entry of the event does not tell. */
  readonly next?: string;
}

/** The log entry of a block at `point`, unless it is that of its event type. */
function blockCase(point: FailurePoint, refused: boolean): EventCase | undefined {
  if (refused) {
    return "refused";
  }
  return point === "non-fast-forward" || point === "prepare" || point === "requests"
    ? point
    : undefined;
}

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
  block: Block,
): number {
  const { cause, message, next, point = type, refused = false, remedy } = block;
  const repeat = point === "requests" ? "log" : "project";
  const commit = type === "gate_blocked" ? attempt.sha : undefined;
  const repeatable = type !== "gate_failed";
  const entry = blockCase(point, refused);
  const level = eventLevel(entry ?? type);
  const recorded = context.events.emit(
    type,
    attempt.key,
    `${attempt.when} ${message}; ${remedy}.`,
    {
      audience: repeatable && alerted(context, point, commit) ? repeat : undefined,
      log: {
        ...(entry === undefined ? {} : { case: entry }),
        cause,
        commit: attempt.sha,
        level:
          repeatable && !refused
            ? context.repeats.level(
                point,
                commit === undefined ? cause : `${commit} ${cause}`,
                level,
              )
            : level,
        ...(next === undefined ? {} : { next }),
      },
    },
  );
  // A message that was not queued woke nobody.
  if (recorded && repeatable) {
    recordAlert(context, point, commit);
  }
  return 1;
}

/** An unexpected error ends this delivery only: it is reported as delivery_error, and its stack logged. */
export function unexpected(
  context: BusContext,
  attempt: Pick<Attempt, "key" | "sha" | "when">,
  error: unknown,
  point: FailurePoint = "delivery_error",
): number {
  // Without a schedule, the delivery loop reads the requests again after a minute.
  const soon = point === "requests" && context.config.cron === undefined;
  const result = blocked(context, attempt, "delivery_error", {
    cause: errorMessage(error),
    message: `unexpected error (${errorMessage(error)})`,
    point,
    remedy: `${REMEDY.retry}; an operator fix is required if it recurs`,
    ...(soon ? { next: nextTry(REQUEST_RETRY_SECONDS) } : {}),
  });
  if (error instanceof Error && error.stack !== undefined) {
    context.log(error.stack, "debug");
  }
  return result;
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
    context.log(`delivery stopped by the shutdown: ${error.message}`);
    return;
  }
  unexpected(context, { key, when: stamp(context.timezone, context.clock.now()) }, error, point);
}
