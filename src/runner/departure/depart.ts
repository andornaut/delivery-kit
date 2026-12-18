// One trunk-based departure under departure.lock. See "Deliveries" in docs/reference/runner.md.
import { join } from "node:path";

import { runGate, treeFingerprint } from "../../gate/gate.ts";
import { cronOf } from "../../lib/cron.ts";
import { assertNotInterrupted, git, Interrupted } from "../../lib/exec.ts";
import { ensureDir, readTrimmed, writeLines } from "../../lib/files.ts";
import { holdLockAsync } from "../../lib/lock.ts";
import { latestScheduledSlot, stamp } from "../../lib/time.ts";
import { errorMessage } from "../../lib/values.ts";
import { deployPendingExists } from "../../state/deployment-receipts.ts";
import type { BlockedStage } from "../../state/events.ts";
import { ciStatusFile, gateFailedFile } from "../../state/paths.ts";
import { clearPushIntent, readPushIntent, writePushIntent } from "../../state/push-intent.ts";
import type { BusContext } from "../context.ts";
import {
  deployNeeded,
  prepareDeploy,
  retryPendingDelivery,
  skipDeploy,
  stageDeploy,
} from "../post-push/deploy.ts";
import { admissionRef } from "../post-push/remote-deploy.ts";
import {
  beginDeliveryWork,
  endDeliveryWork,
  updateDeliveryWork,
  withDeliveryRunner,
} from "../session.ts";
import {
  changedPaths,
  DOCS_PREFIX,
  docsOnly,
  mainHead,
  remoteMain,
  removeWorktree,
  skipReason,
} from "../trunk.ts";
import { openGateAttempt } from "./gate-attempt.ts";
import { requestStore, validateRequest } from "./requests.ts";

/** Seconds after its slot (a request: after it starts) that a departure re-checks a high load. */
export const LOAD_WAIT_SECONDS = 15 * 60;
/** Seconds between load re-checks while a departure waits. */
export const LOAD_RECHECK_SECONDS = 60;

interface Attempt {
  readonly activity: string;
  sha?: string;
  readonly key: string;
  readonly when: string;
  readonly slot: number;
  /** Epoch seconds after which a departure that still meets a high load is skipped. */
  readonly loadDeadline: number;
  readonly requestKey?: string;
  readonly signal?: AbortSignal;
}

interface DepartOptions {
  /** A claimed one-off request; omitted for a scheduled departure. */
  readonly requestKey?: string | undefined;
  /** The delivery activity the caller already began. */
  readonly admission?: string | undefined;
  /** The runner's shutdown signal; it ends a load wait as an interruption. */
  readonly signal?: AbortSignal | undefined;
}

function rethrowInterrupted(error: unknown): void {
  if (error instanceof Interrupted) {
    throw error;
  }
}

/** What clears each block: the call site names it, so the report states its own remedy. */
const REMEDY = {
  fix: "a fix merged on main is required",
  merge: "merging the remote main into local main is required",
  operator: "an operator fix is required",
  retry: "the next delivery retries it",
} as const;

function blocked(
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
function unexpected(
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

/**
 * 0 when the departure pushed or had nothing new, otherwise 1. A request stopped while the runner
 * shuts down throws Interrupted instead, so its receipt stays started.
 */
export async function depart(context: BusContext, options: DepartOptions = {}): Promise<number> {
  return withDeliveryRunner(context, () => departAdmitted(context, options));
}

async function departAdmitted(context: BusContext, options: DepartOptions): Promise<number> {
  const { requestKey, signal } = options;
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
    const slot = latestScheduledSlot(timezone, cronOf(context.config.cron), now);
    const attempt: Attempt = {
      activity,
      key: requestKey === undefined ? String(now) : `request-${requestKey}`,
      // A scheduled departure's window opens at its slot; a request's opens when it starts.
      loadDeadline: (requestKey === undefined ? slot : now) + LOAD_WAIT_SECONDS,
      slot,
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
  try {
    remote = await remoteMain(
      context.exec,
      context.app.repo,
      config.git.remote,
      config.git.main,
      attempt.signal ?? context.signal,
    );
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
  const skip = remote === head ? "remote" : skipReason(paths, head);
  if (skip !== undefined) {
    const detail =
      skip === "gate-failed"
        ? `the gate already failed for main ${head}; waiting for a fix merged on main.`
        : "nothing new on main; no delivery.";
    context.log(`${attempt.when} bus: ${detail}`);
    return 0;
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

function nonFastForward(
  context: BusContext,
  attempt: Attempt,
  head: string,
  remote: string | undefined,
): number {
  return blocked(
    context,
    attempt,
    "push",
    `non-fast-forward: the remote main${remote === undefined ? "" : ` ${remote}`} is not in ` +
      `local main ${head}; nothing pushed`,
    REMEDY.merge,
  );
}

function recordPush(context: BusContext, sha: string): void {
  writeLines(context.paths.lastPush, String(context.clock.now()));
  writeLines(context.paths.lastPushSha, sha);
}

/**
 * Push `head` to the remote main without force; undefined once pushed and recorded. The push intent
 * written first stays until the caller has recorded the push outcome.
 */
async function pushHead(
  context: BusContext,
  attempt: Attempt,
  intent: { readonly sha: string; readonly gated: boolean; readonly deploy: boolean },
  admit = false,
): Promise<number | undefined> {
  const { app, config } = context;
  const head = intent.sha;
  writePushIntent(context.paths, { ...intent, key: attempt.key });
  const push = assertNotInterrupted(
    "git push",
    await context.exec({
      args: [
        "-C",
        app.repo,
        "push",
        "--porcelain",
        ...(admit ? ["--atomic", "--no-follow-tags"] : []),
        config.git.remote,
        `${head}:refs/heads/${config.git.main}`,
        ...(admit ? [`${head}:${admissionRef(head)}`] : []),
      ],
      command: "git",
    }),
  );
  if (push.status !== 0) {
    const output = `${push.stdout}\n${push.stderr}`;
    if (/non-fast-forward|fetch first/.test(output)) {
      return nonFastForward(context, attempt, head, undefined);
    }
    return blocked(
      context,
      attempt,
      "push",
      `push of main ${head} failed: ${push.stderr.trim() || "no diagnostic"}`,
      `${REMEDY.retry}; an operator fix is required if the push keeps failing`,
    );
  }
  recordPush(context, head);
  return undefined;
}

const DOCS_REASON = `every changed path is under ${DOCS_PREFIX}`;

/** The push event detail; a recovered push is one an interrupted departure did not record. */
function pushDetail(
  context: BusContext,
  head: string,
  recovered: boolean,
  outcome: string,
): string {
  const stamped = stamp(context.timezone, context.clock.now());
  return recovered
    ? `${stamped} recovered exact pushed SHA ${head}: main; its departure stopped before ` +
        `recording the push; ${outcome}`
    : `${stamped} delivered exact pushed SHA ${head}: main; ${outcome}`;
}

/** Report a docs-only push, record its skipped deployment and watch its CI. */
function finishDocsPush(
  context: BusContext,
  attempt: Attempt,
  head: string,
  recovered: boolean,
): void {
  context.events.emit("gate_skipped", head, `Gate skipped for ${head}: ${DOCS_REASON}.`);
  context.events.emit(
    "push",
    head,
    pushDetail(
      context,
      head,
      recovered,
      "docs-only range, gate skipped; CI pending; no deployment.",
    ),
  );
  context.log(`${attempt.when} bus: ${recovered ? "recovered the push of" : "pushed"} ${head}`);
  skipDeploy(context, head, DOCS_REASON);
  if (!recovered || readTrimmed(ciStatusFile(context.paths, head)) === undefined) {
    context.startCi(head);
  }
}

/**
 * Report a gated push, stage its deployment and watch its CI. A recovered hosted deployment is
 * left to the prepared-deployment recovery, which verifies its admission ref.
 */
async function finishGatedPush(
  context: BusContext,
  attempt: Attempt,
  gated: { readonly sha: string; readonly work: string },
  needed: boolean,
  recovered: boolean,
): Promise<void> {
  const head = gated.sha;
  context.events.emit(
    "push",
    head,
    pushDetail(context, head, recovered, "full gate passed; CI pending; deployment pending."),
  );
  context.log(`${attempt.when} bus: ${recovered ? "recovered the push of" : "pushed"} ${head}`);
  const hosted = needed && context.config.deploy.mode === "cloudflare";
  try {
    if (!recovered || !hosted) {
      await stageDeploy(context, gated, needed);
    }
  } catch (error) {
    rethrowInterrupted(error);
    // Never leave a pushed SHA undeployed without a report.
    updateDeliveryWork(context, attempt.activity, "failed", head);
    const cause = errorMessage(error);
    context.log(`bus: deployment staging failed: ${cause}`);
    context.events.emit(
      "deploy_failure",
      head,
      [
        `Deployment of pushed ${head} could not be staged (${cause}).`,
        "The next delivery can recover the CI deployment once its staging path is writable.",
      ].join(" "),
    );
  }
  if (!recovered || readTrimmed(ciStatusFile(context.paths, head)) === undefined) {
    context.startCi(head);
  }
}

/**
 * A push intent left by an interrupted departure: when the remote main holds its SHA, record the
 * push as if it had just completed; otherwise discard it.
 */
async function reconcilePushIntent(
  context: BusContext,
  attempt: Attempt,
  remote: string | undefined,
): Promise<void> {
  const { paths } = context;
  const intent = readPushIntent(paths);
  if (intent === undefined) {
    return;
  }
  if (intent === "invalid" || intent.sha !== remote) {
    context.log(
      `${attempt.when} bus: push intent ${intent === "invalid" ? "unreadable" : `for ${intent.sha}`} ` +
        `discarded; the remote main is ${remote ?? "absent"}`,
    );
    clearPushIntent(paths);
    return;
  }
  if (readTrimmed(paths.lastPushSha) !== intent.sha) {
    recordPush(context, intent.sha);
  }
  if (intent.gated) {
    const work = join(paths.dir, `gate-${intent.sha}`);
    await finishGatedPush(context, attempt, { sha: intent.sha, work }, intent.deploy, true);
  } else {
    finishDocsPush(context, attempt, intent.sha, true);
  }
  clearPushIntent(paths);
}

/** A range that changes only DOCS_PREFIX paths: push the exact SHA without a gate; never deploy. */
async function pushDocs(context: BusContext, attempt: Attempt, head: string): Promise<number> {
  context.log(`${attempt.when} bus delivers main ${head}; ${DOCS_REASON}: no gate, no deployment`);
  context.events.emit(
    "attempt-captured",
    attempt.key,
    `${attempt.when} captured main ${head} for a docs-only pinned push.`,
    head,
  );
  const failed = await pushHead(context, attempt, { deploy: false, gated: false, sha: head });
  if (failed !== undefined) {
    return failed;
  }
  finishDocsPush(context, attempt, head, false);
  clearPushIntent(context.paths);
  return 0;
}

async function gateAndPush(
  context: BusContext,
  attempt: Attempt,
  head: string,
  changed: readonly string[] | undefined,
): Promise<number> {
  const { app, config, paths } = context;
  const needed = deployNeeded(config.deploy.skipPattern, changed);
  const work = join(paths.dir, `gate-${head}`);
  // A worktree left by an interrupted departure is replaced.
  await removeWorktree(context, work);
  try {
    await git(context.exec, app.repo, ["worktree", "add", "-q", "--detach", work, head]);
    return await gateWorktree(context, attempt, { needed, sha: head, work });
  } catch (error) {
    // A shutdown or unexpected error leaves no worktree behind; every return path removes it.
    await removeWorktree(context, work);
    throw error;
  }
}

/** Gate the exact-commit worktree `gated.work`, then push it. */
async function gateWorktree(
  context: BusContext,
  attempt: Attempt,
  gated: { readonly needed: boolean; readonly sha: string; readonly work: string },
): Promise<number> {
  const { config, paths } = context;
  const { needed, sha: head, work } = gated;
  const gateAttempt = openGateAttempt(context, { ...attempt, sha: head });
  const { logs } = gateAttempt;
  context.log(`${attempt.when} bus delivers main ${head}; gate logs: ${logs}`);
  const before = await treeFingerprint(context.exec, work);
  const unchanged = async (): Promise<string | undefined> =>
    (await treeFingerprint(context.exec, work)) === before
      ? undefined
      : "gate discarded: Git status or reported-file fingerprints changed during checks";
  const outcome = await runGate(context, unchanged, {
    logs,
    onCaptured: (sha) =>
      context.events.emit(
        "attempt-captured",
        attempt.key,
        `${attempt.when} captured verified gate snapshot for main ${sha}.`,
        sha,
      ),
    sha: head,
    work,
  }).catch((error: unknown) => {
    gateAttempt.finish(error instanceof Interrupted ? "interrupted" : "unknown");
    throw error;
  });
  if (!outcome.ok) {
    context.log(
      outcome.failure === "step" ? `${outcome.reason}; see ${outcome.log}` : outcome.reason,
    );
    if (outcome.failure === "infrastructure") {
      gateAttempt.finish("infrastructure-failed");
      await removeWorktree(context, work);
      return blocked(
        context,
        attempt,
        "gate",
        `${outcome.reason}; main ${head} was not gated and stays unpushed; no gate-failed record ` +
          "is written",
        "the next delivery gates it again",
      );
    }
    ensureDir(paths.gateFailedDir);
    if (outcome.failure === "refused") {
      writeLines(gateFailedFile(paths, head), attempt.when, "source", outcome.reason);
      gateAttempt.finish("refused");
      await removeWorktree(context, work);
      return blocked(
        context,
        attempt,
        "gate",
        `the gate refused main ${head} (${outcome.reason}); main stays unpushed and this SHA ` +
          "is not gated again",
        REMEDY.fix,
      );
    }
    writeLines(gateFailedFile(paths, head), attempt.when, outcome.stage, outcome.reason);
    gateAttempt.finish("step-failed");
    await removeWorktree(context, work);
    return blocked(
      context,
      attempt,
      outcome.stage,
      `the gate failed for main ${head}: ${outcome.reason}; main stays unpushed and this SHA ` +
        "is not gated again",
      REMEDY.fix,
    );
  }
  for (const line of outcome.output.split("\n").filter((row) => row !== "")) {
    context.log(`${attempt.when}  ${line}`);
  }
  // The gate outcome a completion consumer needs; gate_skipped is the docs-only counterpart.
  context.events.emit("gate_passed", head, `Gate passed for ${head}.`);
  gateAttempt.finish("passed");
  try {
    await prepareDeploy(context, { sha: head, work }, needed, attempt.key);
  } catch (error) {
    rethrowInterrupted(error);
    // The check logs are durable and no push was attempted for this checkout.
    await removeWorktree(context, work);
    return blocked(
      context,
      attempt,
      "gate",
      `CI deployment for ${head} could not be prepared (${errorMessage(error)}); nothing pushed`,
      REMEDY.operator,
    );
  }
  const failed = await pushHead(
    context,
    attempt,
    { deploy: needed, gated: true, sha: head },
    needed && config.deploy.mode === "cloudflare",
  );
  if (failed !== undefined) {
    await removeWorktree(context, work);
    return failed;
  }
  await finishGatedPush(context, attempt, { sha: head, work }, needed, false);
  clearPushIntent(context.paths);
  return 0;
}
