// The in-memory session of one bound project runner: its token in delivery-control.json, admission of
// delivery work under it, the observed state it reports, the failures that already woke their
// recipients and the queue of pending-deployment operations.
import { randomUUID } from "node:crypto";

import { errorMessage } from "../lib/values.ts";
import {
  beginDeliveryActivity,
  claimDeliveryRunner,
  endDeliveryActivity,
  readDeliveryControl,
  resumeDeliveryActivity,
  setObservedDelivery,
  updateDeliveryActivity,
} from "../state/control.ts";
import type { CiDeploy } from "../state/deployment-receipts.ts";
import type { BlockedEvent, EventCase } from "../state/events.ts";
import type { BusContext } from "./context.ts";

/** What fails and recovers on its own: what the event names, or a narrower case of it. */
export type FailurePoint = BlockedEvent | Exclude<EventCase, "recovered" | "refused">;

/** What works again when the failures at a point end. */
const WORKS: Readonly<Record<FailurePoint, string>> = {
  delivery_error: "delivery",
  fetch_blocked: "reading the remote branch",
  gate_blocked: "the gate",
  gate_failed: "the gate",
  main_blocked: "reading the local branch",
  "non-fast-forward": "a fast-forward",
  prepare: "preparing a deployment",
  push_blocked: "the push",
  requests: "handling delivery requests",
};

interface DeliverySession {
  readonly pending: PendingLifecycle;
  readonly token: string;
  claimed: boolean;
  /** The points whose failure woke its recipients and has not ended, each with its commit or "". */
  readonly alerts: Map<FailurePoint, string>;
}

/** Sessions by bus directory: one runner binds each bus. */
const sessions = new Map<string, DeliverySession>();

/** Bind only after acquiring the runner singleton lock. */
export function bindDeliveryRunner(context: BusContext, token: string = randomUUID()): void {
  sessions.set(context.paths.dir, {
    alerts: new Map(),
    claimed: false,
    pending: { tail: Promise.resolve() },
    token,
  });
  deliveryRunnerReady(context);
}

export function unbindDeliveryRunner(context: BusContext): void {
  sessions.delete(context.paths.dir);
}

function controlStore(context: BusContext) {
  return { dir: context.paths.dir, now: () => new Date(context.clock.now() * 1000).toISOString() };
}

/** Nothing is delivered until a person repairs delivery control. */
function controlFailed(context: BusContext, error: unknown): void {
  const cause = errorMessage(error);
  context.log(
    `delivery control unusable, so nothing is delivered: ${cause}`,
    context.repeats.level("control", cause, "error"),
  );
}

/** Record what `status` shows; a failure does not stop the delivery. */
function observe(context: BusContext, record: () => void): void {
  try {
    record();
    context.repeats.end("observation", "recording the delivery state");
  } catch (error) {
    const cause = errorMessage(error);
    context.log(
      `delivery state not recorded for status: ${cause}; the next change tries again`,
      context.repeats.level("observation", cause),
    );
  }
}

/**
 * The first claim initializes missing control from the configured default; later, a missing record
 * waits for an explicit one. A record written again after its deletion lacks this runner's token, so it is
 * claimed again: while runner.lock is held, no other runner can own it. Invalid or unreadable control
 * blocks admission while the existing runner continues observing.
 */
export function deliveryRunnerReady(context: BusContext): boolean {
  const session = sessions.get(context.paths.dir);
  if (session === undefined) {
    return false;
  }
  const store = controlStore(context);
  try {
    if (!session.claimed || readDeliveryControl(store).observed?.runnerToken !== session.token) {
      claimDeliveryRunner(store, session.token, context.config.enabled);
      session.claimed = true;
    }
    context.repeats.end("control", "delivery control");
    return true;
  } catch (error) {
    controlFailed(context, error);
    return false;
  }
}

export function beginDeliveryWork(
  context: BusContext,
  state: "checking" | "deploying",
  sha: string | null,
  resume = false,
): string | undefined {
  if (!deliveryRunnerReady(context)) {
    return undefined;
  }
  const session = sessions.get(context.paths.dir)!;
  const id = randomUUID();
  try {
    const begin = resume ? resumeDeliveryActivity : beginDeliveryActivity;
    const begun = begin(controlStore(context), session.token, { id, sha, state });
    context.repeats.end("control", "delivery control");
    return begun ? id : undefined;
  } catch (error) {
    controlFailed(context, error);
    return undefined;
  }
}

export function updateDeliveryWork(
  context: BusContext,
  id: string,
  state: "checking" | "deploying" | "failed",
  sha: string | null,
): void {
  const session = sessions.get(context.paths.dir);
  if (session !== undefined) {
    observe(context, () =>
      updateDeliveryActivity(controlStore(context), session.token, { id, sha, state }),
    );
  }
}

export function endDeliveryWork(context: BusContext, id: string): void {
  const session = sessions.get(context.paths.dir);
  if (session !== undefined) {
    observe(context, () => endDeliveryActivity(controlStore(context), session.token, id));
  }
}

export function settleDeliveryRunner(context: BusContext, state: "stopped" | "failed"): void {
  const session = sessions.get(context.paths.dir);
  if (session?.claimed === true) {
    observe(context, () => {
      const sha =
        state === "failed"
          ? (readDeliveryControl(controlStore(context)).observed?.sha ?? null)
          : null;
      setObservedDelivery(controlStore(context), session.token, { sha, state });
    });
  }
}

/** Whether this failure, at `point` and for `commit` if one matters, already woke its recipients. */
export function alerted(context: BusContext, point: FailurePoint, commit = ""): boolean {
  return sessions.get(context.paths.dir)?.alerts.get(point) === commit;
}

export function recordAlert(context: BusContext, point: FailurePoint, commit = ""): void {
  sessions.get(context.paths.dir)?.alerts.set(point, commit);
}

/**
 * Note that each point succeeded, so that its next failure stands out in the log and wakes its
 * recipients again.
 */
export function endAlerts(context: BusContext, ...points: readonly FailurePoint[]): void {
  for (const point of points) {
    sessions.get(context.paths.dir)?.alerts.delete(point);
    context.repeats.end(point, WORKS[point]);
  }
}

/** A deployment attempt of one pending deployment; `result` settles when the attempt ends. */
export interface DeploymentAttempt {
  readonly pending: CiDeploy;
  readonly result: Promise<void>;
}

/** The pending-deployment operations of one session, serialized; deploy.ts gives them meaning. */
export interface PendingLifecycle {
  tail: Promise<void>;
  lastAttempt?: DeploymentAttempt;
}

/**
 * The bound runner singleton excludes other processes. Queue only pending deployment operations.
 */
export function withPendingLifecycle<T>(
  context: BusContext,
  run: (lifecycle: PendingLifecycle, prior: DeploymentAttempt | undefined) => Promise<T>,
): Promise<T> {
  const session = sessions.get(context.paths.dir);
  if (session === undefined) {
    return Promise.reject(new Error("no delivery runner is bound"));
  }
  const lifecycle = session.pending;
  const prior = lifecycle.lastAttempt;
  const result = lifecycle.tail.then(() => run(lifecycle, prior));
  lifecycle.tail = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}
