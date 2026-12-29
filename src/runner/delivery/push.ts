// The push of an exact SHA to the remote main and what follows it: the push report, the staged or
// skipped deployment and the CI watch. A push intent, written first, lets the next delivery record
// a push that an interrupted one did not.
import { assertNotInterrupted, rethrowInterrupted } from "../../lib/exec.ts";
import { readRecord } from "../../lib/files.ts";
import { stamp } from "../../lib/time.ts";
import { errorMessage } from "../../lib/values.ts";
import { ciStatusFile, gateWorktreeDir } from "../../state/paths.ts";
import {
  clearPushIntent,
  type PushIntent,
  readPushIntent,
  writePushIntent,
} from "../../state/push-intent.ts";
import type { BusContext } from "../context.ts";
import { stageDeploy } from "../post-push/deploy.ts";
import { recordSkipped, reportUndeployed } from "../post-push/final.ts";
import { admissionRef } from "../post-push/remote-deploy.ts";
import { updateDeliveryWork } from "../session.ts";
import { DOCS_PREFIX, recordPush } from "../trunk.ts";
import { type Attempt, blocked, REMEDY, retried, unlisted } from "./attempt.ts";

export function nonFastForward(
  context: BusContext,
  attempt: Attempt,
  head: string,
  remote: string | undefined,
): number {
  const main = `the remote main${remote === undefined ? "" : ` ${remote}`}`;
  return blocked(context, attempt, "push_blocked", {
    cause: `${main} is not in it`,
    message: `non-fast-forward: ${main} is not in local main ${head}; nothing pushed`,
    point: "non-fast-forward",
    remedy: REMEDY.merge,
  });
}

/** The longest a push may run; its process group is stopped after it. */
const PUSH_TIMEOUT_MINUTES = 10;

/**
 * Push `head` to the remote main without force; undefined once pushed and recorded. The push intent
 * written first stays until the caller has recorded the push outcome, so a push that a timeout or
 * a shutdown stopped is recorded by the next delivery if it landed.
 */
export async function pushHead(
  context: BusContext,
  attempt: Attempt,
  intent: Pick<PushIntent, "deploy" | "gated" | "sha">,
  admit = false,
): Promise<number | undefined> {
  const { config, project } = context;
  const head = intent.sha;
  const signal = attempt.signal ?? context.signal;
  writePushIntent(context.paths, { ...intent, key: attempt.key });
  const push = assertNotInterrupted(
    "git push",
    await context.exec({
      args: [
        "-C",
        project.repo,
        "push",
        "--porcelain",
        ...(admit ? ["--atomic"] : []),
        "--no-follow-tags",
        config.git.remote,
        `${head}:refs/heads/${config.git.main}`,
        ...(admit ? [`${head}:${admissionRef(head)}`] : []),
      ],
      command: "git",
      processGroup: true,
      ...(signal === undefined ? {} : { signal }),
      timeoutMs: PUSH_TIMEOUT_MINUTES * 60_000,
    }),
  );
  if (push.timedOut === true) {
    return blocked(context, attempt, "push_blocked", {
      cause: `stopped after ${PUSH_TIMEOUT_MINUTES} min without an end`,
      message:
        `push of main ${head} timed out after ${PUSH_TIMEOUT_MINUTES} minutes and was stopped; ` +
        `${context.nextDelivery} records it if it landed`,
      next: `${context.nextDelivery} records it if it landed and otherwise tries again`,
      remedy: `otherwise ${retried(context)}; an operator fix is required if the push keeps timing out`,
    });
  }
  if (push.status !== 0) {
    const output = `${push.stdout}\n${push.stderr}`;
    if (/non-fast-forward|fetch first/.test(output)) {
      return nonFastForward(context, attempt, head, undefined);
    }
    const cause = push.stderr.trim() || "no diagnostic";
    return blocked(context, attempt, "push_blocked", {
      cause,
      message: `push of main ${head} failed: ${cause}`,
      remedy: `${retried(context)}; an operator fix is required if the push keeps failing`,
    });
  }
  recordPush(context, head);
  return undefined;
}

/** What follows the push of a commit that is not deployed. */
const CI_ONLY = "CI pending, no deployment";

const DOCS_REASON = `every changed path is under ${DOCS_PREFIX}`;

/**
 * Report a push; a recovered push is one an interrupted delivery did not record. `next` is what the
 * log says is still to come.
 */
function reportPush(
  context: BusContext,
  head: string,
  recovered: boolean,
  outcome: string,
  next: string,
): void {
  const stamped = stamp(context.timezone, context.clock.now());
  context.events.emit(
    "push",
    head,
    recovered
      ? `${stamped} recovered exact pushed SHA ${head}: main; its delivery stopped before ` +
          `recording the push; ${outcome}`
      : `${stamped} delivered exact pushed SHA ${head}: main; ${outcome}`,
    { log: { ...(recovered ? { case: "recovered" } : {}), next } },
  );
}

/** Watch the CI of a push, unless an interrupted delivery already started the watch. */
function watchPush(context: BusContext, head: string, recovered: boolean): void {
  const status = recovered ? readRecord(ciStatusFile(context.paths, head)) : undefined;
  if (status === undefined) {
    context.startCi(head);
  } else if (status === "success") {
    // A restarted watch can finish before recovery records the skipped deployment.
    reportUndeployed(context, head);
  }
}

/** Report a docs-only push, record its skipped deployment and watch its CI. */
function finishDocsPush(context: BusContext, head: string, recovered: boolean): void {
  context.events.emit("gate_skipped", head, `Gate skipped for ${head}: ${DOCS_REASON}.`, {
    log: { cause: DOCS_REASON },
  });
  reportPush(
    context,
    head,
    recovered,
    "docs-only range, gate skipped; CI pending; no deployment.",
    CI_ONLY,
  );
  recordSkipped(context.paths, head, DOCS_REASON);
  watchPush(context, head, recovered);
}

/**
 * Report a gated push, stage its deployment and watch its CI. A recovered hosted deployment is
 * left to the prepared-deployment recovery, which verifies its admission ref.
 */
export async function finishGatedPush(
  context: BusContext,
  attempt: Attempt,
  gated: { readonly sha: string; readonly work: string },
  needed: boolean,
  recovered: boolean,
): Promise<void> {
  const head = gated.sha;
  const hosted = needed && context.config.deploy !== undefined;
  reportPush(
    context,
    head,
    recovered,
    `full gate passed; CI pending; ${hosted ? "deployment pending" : "no deployment"}.`,
    hosted ? "CI and deployment pending" : CI_ONLY,
  );
  try {
    if (!recovered || !hosted) {
      await stageDeploy(context, gated, needed);
    }
  } catch (error) {
    rethrowInterrupted(error);
    // Never leave a pushed SHA undeployed without a report.
    updateDeliveryWork(context, attempt.activity, "failed", head);
    const cause = errorMessage(error);
    context.events.emit(
      "deploy_failure",
      head,
      [
        `Deployment of pushed ${head} could not be staged (${cause}).`,
        `Once its staging path is writable, ${context.nextDelivery} can recover the CI deployment.`,
      ].join(" "),
      { log: { cause: `not staged: ${cause}`, next: `${context.nextDelivery} can recover it` } },
    );
  }
  watchPush(context, head, recovered);
}

/**
 * A push intent left by an interrupted delivery: when the remote main holds its SHA, record the
 * push as if it had just completed; otherwise discard it.
 */
export async function reconcilePushIntent(
  context: BusContext,
  attempt: Attempt,
  remote: string | undefined,
): Promise<void> {
  const { paths } = context;
  const intent = readPushIntent(paths);
  if (intent === undefined) {
    return;
  }
  if (intent === "invalid") {
    throw new Error(`${paths.pushIntent}: invalid or unreadable push intent`);
  }
  if (intent.sha !== remote) {
    const main = `the remote main is ${remote ?? "absent"}`;
    context.log(`interrupted push of ${intent.sha} did not land; ${main}`, "debug");
    clearPushIntent(paths);
    return;
  }
  if (readRecord(paths.lastPushSha) !== intent.sha) {
    recordPush(context, intent.sha);
  }
  if (intent.gated) {
    const work = gateWorktreeDir(paths, intent.sha);
    await finishGatedPush(context, attempt, { sha: intent.sha, work }, intent.deploy, true);
  } else {
    finishDocsPush(context, intent.sha, true);
  }
  clearPushIntent(paths);
}

/** A range that changes only DOCS_PREFIX paths: push the exact SHA without a gate; never deploy. */
export async function pushDocs(
  context: BusContext,
  attempt: Attempt,
  head: string,
): Promise<number> {
  if (unlisted(context, head)) {
    return 1;
  }
  context.events.emit(
    "attempt_captured",
    attempt.key,
    `${attempt.when} captured main ${head} for a docs-only pinned push.`,
    { log: { cause: "docs-only push" }, sha: head },
  );
  const failed = await pushHead(context, attempt, { deploy: false, gated: false, sha: head });
  if (failed !== undefined) {
    return failed;
  }
  finishDocsPush(context, head, false);
  clearPushIntent(context.paths);
  return 0;
}
