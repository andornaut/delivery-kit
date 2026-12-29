// One attempt under delivery.lock. See Deliveries in docs/reference/runner.md.
import { assertNotInterrupted, Interrupted, rethrowInterrupted } from "../../lib/exec.ts";
import { holdLockAsync } from "../../lib/lock.ts";
import { stamp } from "../../lib/time.ts";
import { errorMessage } from "../../lib/values.ts";
import { deployPendingExists } from "../../state/deployment-receipts.ts";
import { readPushIntent } from "../../state/push-intent.ts";
import { type Skip, skipReason } from "../../state/skip.ts";
import type { BusContext } from "../context.ts";
import { retryPendingDelivery } from "../post-push/deploy.ts";
import { beginDeliveryWork, endAlerts, endDeliveryWork, updateDeliveryWork } from "../session.ts";
import { changedPaths, docsOnly, mainHead, remoteMain } from "../trunk.ts";
import { type Attempt, blocked, OPERATOR_FIX, retried, unexpected } from "./attempt.ts";
import { gateAndPush } from "./gated-push.ts";
import { nonFastForward, pushDocs, reconcilePushIntent } from "./push.ts";
import { rejectRequest, requestStore } from "./requests.ts";

interface DeliverOptions {
  /** The SHA of a claimed one-off request; omitted for a scheduled delivery. */
  readonly requested?: string | undefined;
  /** The delivery activity the caller already began. */
  readonly admission?: string | undefined;
  /** The runner's shutdown signal. */
  readonly signal?: AbortSignal | undefined;
}

/**
 * Return 0 for a push or a skipped HEAD, 1 for a blocked or failed attempt. An interrupted
 * request throws during shutdown so its receipt stays started.
 */
export async function deliver(context: BusContext, options: DeliverOptions = {}): Promise<number> {
  const { requested, signal } = options;
  if (requested === undefined && context.config.cron === undefined) {
    return 1;
  }
  const lock = await holdLockAsync(context.paths.deliveryLock);
  let activity = options.admission;
  try {
    activity ??= beginDeliveryWork(context, "checking", null);
    if (activity === undefined) {
      context.log(
        "delivery held: delivery is paused or its control is unusable",
        context.repeats.level("held", "", "info"),
      );
      return 1;
    }
    context.repeats.end("held");
    const now = context.clock.now();
    const { timezone } = context;
    const attempt: Attempt = {
      activity,
      // The request prefix distinguishes one-off and scheduled attempts in the same second.
      key: requested === undefined ? String(now) : `request-${requested}-${now}`,
      when: stamp(timezone, now),
      ...(requested === undefined ? {} : { requested }),
      ...(signal === undefined ? {} : { signal }),
    };
    try {
      const result = await deliverLocked(context, attempt);
      if (result !== 0) {
        // The exact SHA, if resolved, remains attached to this activity.
        updateDeliveryWork(context, activity, "failed", attempt.sha ?? null);
      }
      return result;
    } catch (error) {
      if (error instanceof Interrupted) {
        // An outside signal ends the request without recording a gate failure. Only runner
        // shutdown leaves it for the next runner to mark interrupted.
        const shutdown = (signal ?? context.signal)?.aborted === true;
        if (shutdown) {
          context.log(`delivery stopped by the shutdown: ${error.message}`);
        } else {
          context.log(
            `delivery stopped by a signal from outside the runner: ${error.message}; ` +
              `${context.nextDelivery} tries again`,
            "warning",
          );
        }
        if (requested !== undefined && shutdown) {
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

/** Log why `head` does not deliver; not a failure. */
function skipped(context: BusContext, head: string, skip: Skip): number {
  const { main } = context.config.git;
  context.log(
    skip === "gate-failed"
      ? `${head} not delivered: its gate failed; a fix merged on ${main} or a one-off request is required`
      : `nothing new on ${main}`,
    "debug",
  );
  return 0;
}

async function deliverLocked(context: BusContext, attempt: Attempt): Promise<number> {
  const { config, paths } = context;
  const { requested } = attempt;
  if (requested === undefined) {
    await retryPendingDelivery(context);
  }
  let head: string;
  try {
    head = await mainHead(context.exec, context.project.repo, config.git.main);
  } catch (error) {
    rethrowInterrupted(error);
    return blocked(context, attempt, "main_blocked", {
      cause: errorMessage(error),
      message: `local ${config.git.main} is unreadable (${String(error)})`,
      remedy: OPERATOR_FIX,
    });
  }
  endAlerts(context, "main_blocked");
  if (requested !== undefined) {
    // Check once, then keep the captured SHA even if the branch advances during recovery.
    if (head !== requested) {
      // Reported before it is recorded, so a crash in between does not lose the report.
      context.events.emit(
        "request_rejected",
        attempt.key,
        `${attempt.when} ${config.git.main} moved from ${requested} to ${head} since the request.`,
        { log: { cause: `${config.git.main} moved to ${head}` }, sha: requested },
      );
      await rejectRequest(requestStore(context), requested);
      return 1;
    }
    await retryPendingDelivery(context);
  }
  let remote: string | undefined;
  // This serialized delivery is the only writer of its attempt's resolved SHA.
  // eslint-disable-next-line require-atomic-updates
  attempt.sha = head;
  updateDeliveryWork(context, attempt.activity, "checking", head);
  // Skip the remote read for a known result unless an interrupted push still needs reconciliation.
  const known = readPushIntent(paths) === undefined ? skipReason(paths, head) : undefined;
  if (known !== undefined) {
    return skipped(context, head, known);
  }
  try {
    remote = await remoteMain(context, attempt.signal ?? context.signal);
  } catch (error) {
    rethrowInterrupted(error);
    return blocked(context, attempt, "fetch_blocked", {
      cause: errorMessage(error),
      message: `the remote ${config.git.main} is unreadable (${String(error)})`,
      remedy: `${retried(context)}; an operator fix is required if the remote stays unreadable`,
    });
  }
  await reconcilePushIntent(context, attempt, remote);
  const skip = remote === head ? "pushed" : skipReason(paths, head);
  if (skip !== undefined) {
    return skipped(context, head, skip);
  }
  if (remote !== undefined) {
    const ancestor = assertNotInterrupted(
      "git merge-base",
      await context.exec({
        args: ["-C", context.project.repo, "merge-base", "--is-ancestor", remote, head],
        command: "git",
      }),
    );
    // Exit 1 rules out a fast-forward. If the remote commit is unknown locally, let Git push decide.
    if (ancestor.status === 1) {
      return nonFastForward(context, attempt, head, remote);
    }
    if (ancestor.status === 0) {
      endAlerts(context, "non-fast-forward");
    }
  }
  const changed = await changedPaths(context.exec, context.project.repo, remote, head);
  // Even a docs-only push needs a gate when it would supersede a pending deployment.
  if (docsOnly(changed) && !deployPendingExists(context.paths)) {
    return pushDocs(context, attempt, head);
  }
  return gateAndPush(context, attempt, head, changed);
}
