// One trunk-based departure under departure.lock: its admission, the checks before anything runs,
// the load wait and the choice of a gated or docs-only push. See "Deliveries" in
// docs/reference/runner.md.
import { cronOf } from "../../lib/cron.ts";
import { assertNotInterrupted, Interrupted, rethrowInterrupted } from "../../lib/exec.ts";
import { holdLockAsync } from "../../lib/lock.ts";
import { latestScheduledSlot, stamp } from "../../lib/time.ts";
import { deployPendingExists } from "../../state/deployment-receipts.ts";
import { readPushIntent } from "../../state/push-intent.ts";
import type { BusContext } from "../context.ts";
import { retryPendingDelivery } from "../post-push/deploy.ts";
import { beginDeliveryWork, endAlerts, endDeliveryWork, updateDeliveryWork } from "../session.ts";
import { changedPaths, docsOnly, mainHead, remoteMain, type Skip, skipReason } from "../trunk.ts";
import { type Attempt, blocked, REMEDY, unexpected } from "./attempt.ts";
import { gateAndPush } from "./gated-push.ts";
import { nonFastForward, pushDocs, reconcilePushIntent } from "./push.ts";
import { requestStore, validateRequest } from "./requests.ts";

/** Seconds after its slot (a request: after it starts) that a departure re-checks a high load. */
export const LOAD_WAIT_SECONDS = 15 * 60;
/** Seconds between load re-checks while a departure waits. */
export const LOAD_RECHECK_SECONDS = 60;

interface DepartOptions {
  /** A claimed one-off request; omitted for a scheduled departure. */
  readonly requestKey?: string | undefined;
  /** The delivery activity the caller already began. */
  readonly admission?: string | undefined;
  /** The runner's shutdown signal; it ends a load wait as an interruption. */
  readonly signal?: AbortSignal | undefined;
}

/**
 * 0 when the departure pushed or had nothing new, otherwise 1. A request stopped while the runner
 * shuts down throws Interrupted instead, so its receipt stays started.
 */
export async function depart(context: BusContext, options: DepartOptions = {}): Promise<number> {
  const { requestKey, signal } = options;
  if (requestKey === undefined && context.config.cron === undefined) {
    return 1;
  }
  const lock = await holdLockAsync(context.paths.departureLock);
  let activity = options.admission;
  try {
    activity ??= beginDeliveryWork(context, "checking", null);
    if (activity === undefined) {
      context.log("bus: delivery held: delivery is paused or control is unavailable");
      return 1;
    }
    const now = context.clock.now();
    const { timezone } = context;
    const slot =
      requestKey === undefined && context.config.cron !== undefined
        ? latestScheduledSlot(timezone, cronOf(context.config.cron), now)
        : now;
    const attempt: Attempt = {
      activity,
      key: requestKey === undefined ? String(now) : `request-${requestKey}`,
      // A scheduled departure's window opens at its slot; a request's opens when it starts.
      loadDeadline: slot + LOAD_WAIT_SECONDS,
      when: stamp(timezone, now),
      ...(requestKey === undefined ? {} : { requestKey }),
      ...(signal === undefined ? {} : { signal }),
    };
    try {
      const result = await departLocked(context, attempt);
      if (result !== 0) {
        // The exact SHA, if resolved, remains attached to this activity.
        updateDeliveryWork(context, activity, "failed", attempt.sha ?? null);
      }
      return result;
    } catch (error) {
      if (error instanceof Interrupted) {
        // A child stopped by SIGTERM or SIGINT: nothing failed, so nothing is recorded or
        // reported. A later departure starts this HEAD again. Only during the runner's shutdown
        // does a request's receipt stay started, for the next runner start to mark interrupted;
        // a child stopped from outside while the runner keeps running finishes the request.
        const shutdown = (signal ?? context.signal)?.aborted === true;
        const cause = shutdown ? "by shutdown" : "by a signal from outside the runner";
        context.log(`${attempt.when} bus: delivery stopped ${cause} (${error.message})`);
        if (requestKey !== undefined && shutdown) {
          throw error;
        }
        return 1;
      }
      updateDeliveryWork(context, activity, "failed", attempt.sha ?? null);
      return unexpected(context, attempt, error);
    }
  } finally {
    if (activity !== undefined) {
      endDeliveryWork(context, activity);
    }
    lock.release();
  }
}

/** Log why `head` does not depart; not a failure. */
function skipped(context: BusContext, attempt: Attempt, head: string, skip: Skip): number {
  const detail =
    skip === "gate-failed"
      ? `the gate already failed for main ${head}; waiting for a fix merged on main.`
      : "nothing new on main; no delivery.";
  context.log(`${attempt.when} bus: ${detail}`);
  return 0;
}

async function departLocked(context: BusContext, attempt: Attempt): Promise<number> {
  const { config, paths } = context;
  const { requestKey } = attempt;
  const scheduled = requestKey === undefined;
  if (scheduled) {
    await retryPendingDelivery(context);
  }
  let head: string;
  try {
    head = await mainHead(context.exec, context.app.repo, config.git.main);
  } catch (error) {
    rethrowInterrupted(error);
    return blocked(
      context,
      attempt,
      "main",
      `local ${config.git.main} is unreadable (${String(error)})`,
      REMEDY.operator,
    );
  }
  endAlerts(context, "main");
  if (requestKey !== undefined) {
    // This same SHA is gated and pushed even if main advances during the retry below.
    if (!(await validateRequest(requestStore(context), requestKey, head))) {
      context.log(
        `${attempt.when} bus: request ${requestKey} rejected: main moved since the request`,
      );
      return 1;
    }
    await retryPendingDelivery(context);
  }
  let remote: string | undefined;
  // This serialized departure is the only writer of its attempt's resolved SHA.
  // eslint-disable-next-line require-atomic-updates
  attempt.sha = head;
  updateDeliveryWork(context, attempt.activity, "checking", head);
  // Nothing new needs no remote read, so an unreachable remote is reported only when it holds back
  // a commit. An interrupted push is settled against the remote first.
  const known = readPushIntent(paths) === undefined ? skipReason(paths, head) : undefined;
  if (known !== undefined) {
    return skipped(context, attempt, head, known);
  }
  try {
    remote = await remoteMain(context, attempt.signal ?? context.signal);
  } catch (error) {
    rethrowInterrupted(error);
    return blocked(
      context,
      attempt,
      "fetch",
      `the remote main is unreadable (${String(error)})`,
      `${REMEDY.retry}; an operator fix is required if the remote stays unreadable`,
    );
  }
  await reconcilePushIntent(context, attempt, remote);
  const skip = remote === head ? "pushed" : skipReason(paths, head);
  if (skip !== undefined) {
    return skipped(context, attempt, head, skip);
  }
  context.events.emit(
    "attempt",
    attempt.key,
    `${attempt.when} ${
      scheduled
        ? "scheduled attempt"
        : `user-authorized one-off request ${attempt.requestKey ?? ""}`
    }: main ${head}; push not started; deployment not started.`,
  );
  if (!(await waitForLoad(context, attempt))) {
    return blocked(
      context,
      attempt,
      "load",
      `load at or above ${config.loadLimit}; main retained`,
      "this clears by itself: the next delivery starts once the load is below the limit",
    );
  }
  if (remote !== undefined) {
    const ancestor = assertNotInterrupted(
      "git merge-base",
      await context.exec({
        args: ["-C", context.app.repo, "merge-base", "--is-ancestor", remote, head],
        command: "git",
      }),
    );
    // Status 1 means the remote main is known here and is not in local main; other failures
    // (an unknown remote commit) leave the decision to the push itself.
    if (ancestor.status === 1) {
      return nonFastForward(context, attempt, head, remote);
    }
    if (ancestor.status === 0) {
      endAlerts(context, "non-fast-forward");
    }
  }
  const changed = await changedPaths(context.exec, context.app.repo, remote, head);
  // A pending deployment of an earlier push is superseded by a gated push of this range.
  if (docsOnly(changed) && !deployPendingExists(context.paths)) {
    return pushDocs(context, attempt, head);
  }
  return gateAndPush(context, attempt, head, changed);
}

/**
 * True once the one-minute load is below the limit, re-checked every LOAD_RECHECK_SECONDS until
 * the attempt's load deadline; false when it is still at or above the limit at the deadline.
 * The caller holds the departure and runner locks throughout, so nothing else departs meanwhile.
 */
async function waitForLoad(context: BusContext, attempt: Attempt): Promise<boolean> {
  const limit = context.config.loadLimit;
  let announced = false;
  for (;;) {
    if (context.loadAverage() < limit) {
      return true;
    }
    const remaining = attempt.loadDeadline - context.clock.now();
    if (remaining <= 0) {
      return false;
    }
    if (!announced) {
      announced = true;
      context.log(
        `${attempt.when} bus: load at or above ${limit}; re-checking every ` +
          `${LOAD_RECHECK_SECONDS} seconds until ` +
          `${stamp(context.timezone, attempt.loadDeadline)}`,
      );
    }
    // Sequential re-checks are the mechanism.
    // eslint-disable-next-line no-await-in-loop
    await context.clock.sleep(Math.min(LOAD_RECHECK_SECONDS, remaining), attempt.signal);
    if (attempt.signal?.aborted === true) {
      throw new Interrupted("the load wait");
    }
  }
}
