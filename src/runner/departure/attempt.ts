// One delivery attempt and its reports: a blocked stage, which names its own remedy, and an
// unexpected error.
import { Interrupted } from "../../lib/exec.ts";
import { stamp } from "../../lib/time.ts";
import { errorMessage } from "../../lib/values.ts";
import type { BlockedStage } from "../../state/events.ts";
import type { BusContext } from "../context.ts";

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

export function blocked(
  context: BusContext,
  attempt: Pick<Attempt, "key" | "when">,
  stage: BlockedStage,
  message: string,
  remedy: string,
): number {
  context.log(`${attempt.when} bus: blocked at ${stage}: ${message}`);
  context.events.emit(
    `blocked-${stage}`,
    attempt.key,
    `${attempt.when} blocked at ${stage}: ${message}; ${remedy}.`,
  );
  return 1;
}

/** An unexpected error ends this departure only: it is logged and reported as blocked-departure. */
export function unexpected(
  context: BusContext,
  attempt: Pick<Attempt, "key" | "when">,
  error: unknown,
): number {
  const trace = error instanceof Error ? (error.stack ?? error.message) : String(error);
  context.log(`${attempt.when} bus: unexpected departure error: ${trace}`);
  return blocked(
    context,
    attempt,
    "departure",
    `unexpected error (${errorMessage(error)})`,
    `${REMEDY.retry}; an operator fix is required if it recurs`,
  );
}

/**
 * Report an error that escaped a departure before or around its attempt, keyed by `key`. A
 * shutdown is logged without a report.
 */
export function reportDepartureError(context: BusContext, key: string, error: unknown): void {
  if (error instanceof Interrupted) {
    context.log(`bus: delivery stopped by shutdown (${error.message})`);
    return;
  }
  unexpected(context, { key, when: stamp(context.timezone, context.clock.now()) }, error);
}
