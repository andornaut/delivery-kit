// The push of an exact SHA to the remote main and what follows it: the push report, the staged or
// skipped deployment and the CI watch. A push intent, written first, lets the next delivery record
// a push that an interrupted one did not.
import { assertNotInterrupted, rethrowInterrupted } from "../../lib/exec.ts";
import { readTrimmed } from "../../lib/files.ts";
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
import { skipDeploy, stageDeploy } from "../post-push/deploy.ts";
import { admissionRef } from "../post-push/remote-deploy.ts";
import { updateDeliveryWork } from "../session.ts";
import { DOCS_PREFIX, recordPush } from "../trunk.ts";
import { type Attempt, blocked, REMEDY } from "./attempt.ts";

export function nonFastForward(
  context: BusContext,
  attempt: Attempt,
  head: string,
  remote: string | undefined,
): number {
  return blocked(
    context,
    attempt,
    "push_blocked",
    `non-fast-forward: the remote main${remote === undefined ? "" : ` ${remote}`} is not in ` +
      `local main ${head}; nothing pushed`,
    REMEDY.merge,
    "non-fast-forward",
  );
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
        ...(admit ? ["--atomic", "--no-follow-tags"] : []),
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
    return blocked(
      context,
      attempt,
      "push_blocked",
      `push of main ${head} timed out after ${PUSH_TIMEOUT_MINUTES} minutes and was stopped; ` +
        "the next delivery records it if it landed",
      `otherwise ${REMEDY.retry}; an operator fix is required if the push keeps timing out`,
    );
  }
  if (push.status !== 0) {
    const output = `${push.stdout}\n${push.stderr}`;
    if (/non-fast-forward|fetch first/.test(output)) {
      return nonFastForward(context, attempt, head, undefined);
    }
    return blocked(
      context,
      attempt,
      "push_blocked",
      `push of main ${head} failed: ${push.stderr.trim() || "no diagnostic"}`,
      `${REMEDY.retry}; an operator fix is required if the push keeps failing`,
    );
  }
  recordPush(context, head);
  return undefined;
}

const DOCS_REASON = `every changed path is under ${DOCS_PREFIX}`;

/** Report a push; a recovered push is one an interrupted delivery did not record. */
function reportPush(
  context: BusContext,
  attempt: Attempt,
  head: string,
  recovered: boolean,
  outcome: string,
): void {
  const stamped = stamp(context.timezone, context.clock.now());
  context.events.emit(
    "push",
    head,
    recovered
      ? `${stamped} recovered exact pushed SHA ${head}: main; its delivery stopped before ` +
          `recording the push; ${outcome}`
      : `${stamped} delivered exact pushed SHA ${head}: main; ${outcome}`,
  );
  context.log(`${attempt.when} bus: ${recovered ? "recovered the push of" : "pushed"} ${head}`);
}

/** Watch the CI of a push, unless an interrupted delivery already started the watch. */
function watchPush(context: BusContext, head: string, recovered: boolean): void {
  if (!recovered || readTrimmed(ciStatusFile(context.paths, head)) === undefined) {
    context.startCi(head);
  }
}

/** Report a docs-only push, record its skipped deployment and watch its CI. */
function finishDocsPush(
  context: BusContext,
  attempt: Attempt,
  head: string,
  recovered: boolean,
): void {
  context.events.emit("gate_skipped", head, `Gate skipped for ${head}: ${DOCS_REASON}.`);
  reportPush(
    context,
    attempt,
    head,
    recovered,
    "docs-only range, gate skipped; CI pending; no deployment.",
  );
  skipDeploy(context, head, DOCS_REASON);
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
    attempt,
    head,
    recovered,
    `full gate passed; CI pending; ${hosted ? "deployment pending" : "no deployment"}.`,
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
    context.log(`bus: deployment staging failed: ${cause}`, "error");
    context.events.emit(
      "deploy_failure",
      head,
      [
        `Deployment of pushed ${head} could not be staged (${cause}).`,
        "The next delivery can recover the CI deployment once its staging path is writable.",
      ].join(" "),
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
  if (intent === "invalid" || intent.sha !== remote) {
    context.log(
      `${attempt.when} bus: push intent ${intent === "invalid" ? "unreadable" : `for ${intent.sha}`} ` +
        `discarded; the remote main is ${remote ?? "absent"}`,
      intent === "invalid" ? "warning" : undefined,
    );
    clearPushIntent(paths);
    return;
  }
  if (readTrimmed(paths.lastPushSha) !== intent.sha) {
    recordPush(context, intent.sha);
  }
  if (intent.gated) {
    const work = gateWorktreeDir(paths, intent.sha);
    await finishGatedPush(context, attempt, { sha: intent.sha, work }, intent.deploy, true);
  } else {
    finishDocsPush(context, attempt, intent.sha, true);
  }
  clearPushIntent(paths);
}

/** A range that changes only DOCS_PREFIX paths: push the exact SHA without a gate; never deploy. */
export async function pushDocs(
  context: BusContext,
  attempt: Attempt,
  head: string,
): Promise<number> {
  context.log(`${attempt.when} bus delivers main ${head}; ${DOCS_REASON}: no gate, no deployment`);
  context.events.emit(
    "attempt_captured",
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
