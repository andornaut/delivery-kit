// Hosted deployment of the exact pushed SHA, observed after it passes CI.
import { lstatSync, renameSync } from "node:fs";
import { join } from "node:path";

import { fsyncDirectory, removeDurable } from "../../lib/durable.ts";
import { git, rethrowInterrupted } from "../../lib/exec.ts";
import { ensureDir, readTrimmed, writeLines } from "../../lib/files.ts";
import { nextTry } from "../../lib/repeats.ts";
import { errorMessage } from "../../lib/values.ts";
import {
  type CiDeploy,
  type GatedWorktree,
  outcomeFile,
  preparedFile,
  readPending,
  readPrepared,
  type RemoteDeploymentReceipt,
} from "../../state/deployment-receipts.ts";
import { type BusPaths, ciStatusFile, gateWorktreeDir } from "../../state/paths.ts";
import type { BusContext } from "../context.ts";
import { admissionRef, DELIVERY_WORKFLOW_PATH } from "../hosted-workflow.ts";
import { type DeploymentAttempt, type PendingLifecycle, withPendingLifecycle } from "../session.ts";
import { recordPush, remoteMain, remoteRead, removeWorktree } from "../trunk.ts";
import { resumeStoppedCi } from "./ci.ts";
import { recordSkipped } from "./final.ts";
import { GitHubLimit, observeRemoteDeployment } from "./remote-deploy.ts";

function movePending(
  context: BusContext,
  pending: CiDeploy,
  outcome: "completed" | "superseded",
): void {
  const { paths } = context;
  ensureDir(paths.deployDir);
  renameSync(paths.deployPending, outcomeFile(paths, pending.sha, outcome));
  fsyncDirectory(paths.dir);
  fsyncDirectory(paths.deployDir);
}

/**
 * The pushed range changes a file outside the configured skip pattern. An unknown range (a first
 * push, or a previous remote SHA this checkout does not have) always needs a deployment.
 */
export function deployNeeded(
  pattern: string | undefined,
  changed: readonly string[] | undefined,
): boolean {
  if (pattern === undefined || pattern === "" || changed === undefined) {
    return true;
  }
  const skip = new RegExp(pattern);
  return changed.some((name) => !skip.test(name));
}

/**
 * Retire a pending deployment that a later push superseded. With CI passed, this is the commit's final
 * result; otherwise the end of its CI watch reports one. `why` completes the message.
 */
function retire(context: BusContext, pending: CiDeploy, cause: string, why = `: ${cause}`): void {
  if (readTrimmed(ciStatusFile(context.paths, pending.sha)) === "success") {
    context.events.emit(
      "deploy_superseded",
      pending.sha,
      `Deployment of ${pending.sha} superseded${why}.`,
      { log: { cause } },
    );
  } else {
    context.log(`deployment superseded for ${pending.sha}: ${cause}`);
  }
  movePending(context, pending, "superseded");
}

const CANCELLED = "a later push cancelled its push runs";

/** What observes a pending deployment again. */
export const NEXT_MINUTE = "the next minute tries again";

/** Observe the hosted deployment of `pending` while it is the remote main. */
async function finishPending(context: BusContext, pending: CiDeploy): Promise<void> {
  const { config, paths } = context;
  const { sha } = pending;
  if (config.deploy === undefined) {
    const waits = `deployment pending for ${sha}, but delivery-kit.json has no deploy`;
    context.log(waits, context.repeats.level("deployment waits", waits, "error"));
    return;
  }
  let current: string | undefined;
  try {
    current = await remoteMain(context);
  } catch (error) {
    rethrowInterrupted(error);
    const cause = errorMessage(error);
    context.log(
      `deployment of ${sha} not observed: remote branch unreadable: ${cause}; ${NEXT_MINUTE}`,
      context.repeats.level("fetch_blocked", cause),
    );
    return;
  }
  if (current !== sha) {
    const waits = `deployment of ${sha} not observed: the remote main is ${current ?? "absent"}`;
    context.log(waits, context.repeats.level("deployment waits", waits, "info"));
    return;
  }
  context.repeats.end("deployment waits");
  let result: Awaited<ReturnType<typeof observeRemoteDeployment>>;
  try {
    result = await observeRemoteDeployment(context, sha, pending.remote);
  } catch (error) {
    rethrowInterrupted(error);
    const cause = errorMessage(error);
    const next = error instanceof GitHubLimit ? nextTry(error.seconds) : NEXT_MINUTE;
    context.log(
      `deployment of ${sha} not observed: ${cause}; ${next}`,
      context.repeats.level("deployment", cause),
    );
    return;
  }
  if (result === undefined) {
    return;
  }
  if (result.state === "superseded") {
    retire(
      context,
      pending,
      `GitHub delivery run ${result.runId} attempt ${result.attempt} ended without ` +
        "deploying after a later push cancelled its push runs",
    );
    return;
  }
  const { attempt, failedPhase, failure, jobId, runId, state } = result;
  // The record holds the receipt alone; its reader refuses any other key.
  const remote: RemoteDeploymentReceipt = { attempt, jobId, runId, state };
  const observed = { ...pending, remote };
  const run = `GitHub run ${runId} attempt ${attempt} job ${jobId}`;
  const detail = `GitHub delivery for ${sha}, run ${remote.runId} attempt ${remote.attempt} job ${remote.jobId}`;
  if (remote.state === "failure") {
    const ci = readTrimmed(ciStatusFile(paths, sha));
    // The protected job fails when another push run fails, often before the CI watch polls that
    // run. The end of the watch tells such a refusal from a failed deployment.
    if (failedPhase === "deployment" && ci === "running") {
      return;
    }
    // Hosted delivery refuses a commit whose CI failed, which that watch already reported.
    if (ci !== "failure") {
      const key = `${sha}:${remote.runId}:${remote.attempt}:${remote.jobId}`;
      context.events.emit(
        "deploy_failure",
        key,
        `${detail}: ${failure ?? "failed"}. Inspect that Actions attempt, retry in GitHub or fix forward.`,
        {
          log: {
            cause: `${run}: ${failure ?? "failed"}`,
            next: "retry it in GitHub or fix forward",
          },
          sha,
        },
      );
    } else {
      context.log(`deployment of ${sha} refused by GitHub, since its CI failed: ${run}`);
    }
    writeLines(paths.deployPending, JSON.stringify(observed));
    return;
  }
  if (readTrimmed(ciStatusFile(paths, sha)) !== "success") {
    return;
  }
  writeLines(paths.deployPending, JSON.stringify(observed));
  completePending(context, observed, `${detail} succeeded; CI passed.`, run);
}

function completePending(
  context: BusContext,
  pending: CiDeploy,
  detail: string,
  cause: string,
): void {
  const { paths } = context;
  const { sha } = pending;
  // First, so that an interruption leaves the deployment pending and repeats the report.
  context.events.emit("deploy_success", sha, detail, { log: { cause } });
  writeLines(paths.lastDeploySha, sha);
  writeLines(paths.lastDeploy, String(context.clock.now()));
  movePending(context, pending, "completed");
}

/** Observe the deployment of `pending` once, sharing an attempt that finished meanwhile. */
function attemptOnce(
  context: BusContext,
  lifecycle: PendingLifecycle,
  prior: DeploymentAttempt | undefined,
  pending: CiDeploy,
): Promise<void> {
  const last = lifecycle.lastAttempt;
  // A trigger queued behind `prior` takes the outcome of an attempt at the same pending
  // deployment that finished while it waited.
  if (
    last !== undefined &&
    last !== prior &&
    last.pending.sha === pending.sha &&
    last.pending.attempt === pending.attempt
  ) {
    return last.result;
  }
  // Hosted work runs upstream. Serialize local reconciliation without claiming a local deploy.
  const result = finishPending(context, pending);
  return result.finally(() => {
    // A trigger queued during this attempt sees its outcome. A later delivery can retry.
    lifecycle.lastAttempt = { pending, result };
  });
}

/** After CI passes for `sha`: observe its hosted deployment when it is the pending one. */
export async function deployAfterCi(context: BusContext, sha: string): Promise<void> {
  await withPendingLifecycle(context, async (lifecycle, prior) => {
    if (readPrepared(context.paths)?.sha === sha) {
      await recoverPrepared(context);
    }
    const pending = readPending(context.paths);
    if (pending?.sha === sha) {
      await attemptOnce(context, lifecycle, prior, pending);
    }
  });
}

/**
 * After the CI watch of `sha` found it superseded by a later push: retire its pending deployment,
 * which the later commit's delivery replaces.
 */
export async function supersedeAfterCi(context: BusContext, sha: string): Promise<void> {
  await withPendingLifecycle(context, () => {
    const pending = readPending(context.paths);
    if (pending?.sha === sha) {
      retire(context, pending, CANCELLED);
    }
    return Promise.resolve();
  });
}

/** Observe only the current hosted intent, with the same exclusion as CI and delivery. */
export async function observeHostedDeployment(context: BusContext, sha: string): Promise<void> {
  await withPendingLifecycle(context, async (lifecycle, prior) => {
    const pending = readPending(context.paths);
    if (pending?.sha === sha) {
      await attemptOnce(context, lifecycle, prior, pending);
    }
  });
}

/**
 * At a delivery: retry a pending deployment whose CI has passed, or retire one whose CI was
 * superseded. A red CI waits for a fix merged on main.
 */
export async function retryDeploy(context: BusContext): Promise<void> {
  await withPendingLifecycle(context, async (lifecycle, prior) => {
    const pending = readPending(context.paths);
    if (pending === undefined) {
      return;
    }
    const ci = readTrimmed(ciStatusFile(context.paths, pending.sha));
    if (ci === "superseded") {
      retire(context, pending, CANCELLED);
      return;
    }
    if (ci !== "success") {
      if (ci === "failure") {
        context.log(
          `deployment of ${pending.sha} waits: its CI failed; a fix merged on main is required`,
          "debug",
        );
      }
      return;
    }
    await attemptOnce(context, lifecycle, prior, pending);
  });
}

/** Resume any deployment that was prepared before a push and interrupted before promotion. */
export async function retryPendingDelivery(context: BusContext): Promise<void> {
  const recovered = await withPendingLifecycle(context, () => recoverPrepared(context));
  // A watch that timed out or lost authentication resumes, so a pending deployment can follow.
  resumeStoppedCi(context, [
    readPending(context.paths)?.sha,
    readTrimmed(context.paths.lastPushSha),
  ]);
  if (
    recovered !== undefined &&
    readTrimmed(ciStatusFile(context.paths, recovered)) === undefined
  ) {
    context.startCi(recovered);
  }
  // A failed retry is reported and kept; it does not hold back a newer main.
  await retryDeploy(context);
}

function supersede(context: BusContext, sha: string): void {
  const previous = readPending(context.paths);
  if (previous !== undefined && previous.sha !== sha) {
    retire(context, previous, `${sha} was pushed`, ` by pushed ${sha}`);
  }
}

/** Record the CI build intent before push. A failure leaves main unpushed. */
export async function prepareDeploy(
  context: BusContext,
  gated: GatedWorktree,
  needed: boolean,
  attempt: string,
): Promise<void> {
  if (!needed || context.config.deploy === undefined) {
    return;
  }
  const workflow = join(gated.work, DELIVERY_WORKFLOW_PATH);
  if (lstatSync(workflow, { throwIfNoEntry: false })?.isFile() !== true) {
    throw new Error(`the gated commit needs ${DELIVERY_WORKFLOW_PATH}`);
  }
  await withPendingLifecycle(context, async () => {
    const { paths } = context;
    const previous = readPrepared(paths);
    if (previous !== undefined) {
      const current = await remoteMain(context);
      if (current === previous.sha) {
        throw new Error(`pushed deployment ${previous.sha} awaits recovery`);
      }
    }
    ensureDir(paths.deployDir);
    const prepared: CiDeploy = { attempt, schema: 2, sha: gated.sha };
    if (previous !== undefined) {
      recordAbandoned(paths, previous);
    }
    writeLines(preparedFile(paths), JSON.stringify(prepared));
    await removeWorktree(context, gated.work);
  });
}

function recordAbandoned(paths: BusPaths, prepared: CiDeploy): void {
  writeLines(outcomeFile(paths, prepared.sha, "abandoned"), JSON.stringify(prepared));
}

function promotePrepared(context: BusContext, prepared: CiDeploy): void {
  const { paths } = context;
  supersede(context, prepared.sha);
  renameSync(preparedFile(paths), paths.deployPending);
  fsyncDirectory(paths.dir);
  fsyncDirectory(paths.deployDir);
  context.log(`deployment of ${prepared.sha} staged; it runs when CI passes`, "debug");
}

async function recoverPrepared(context: BusContext): Promise<string | undefined> {
  const { config, paths } = context;
  const prepared = readPrepared(paths);
  if (prepared === undefined) {
    return undefined;
  }
  const deferred = (cause: string): undefined => {
    context.log(
      `deployment recovery of ${prepared.sha} deferred: ${cause}; ${context.nextDelivery} tries again`,
      context.repeats.level("recovery", cause),
    );
  };
  try {
    const current = await remoteMain(context);
    if (current !== prepared.sha) {
      context.repeats.end("recovery", "deployment recovery");
      return undefined;
    }
    const ref = admissionRef(prepared.sha);
    const actual = await git(
      context.exec,
      context.project.repo,
      ["ls-remote", "--refs", config.git.remote, ref],
      remoteRead(context.signal),
    );
    if (actual !== `${prepared.sha}\t${ref}`) {
      return deferred("the remote has no admission tag for exactly this commit");
    }
    if (readTrimmed(paths.lastPushSha) !== prepared.sha) {
      recordPush(context, prepared.sha);
    }
    context.events.emit(
      "push",
      prepared.sha,
      `Recovered exact pushed SHA ${prepared.sha}; CI pending.`,
      { log: { case: "recovered", next: "CI and deployment pending" } },
    );
    promotePrepared(context, prepared);
    await removeWorktree(context, gateWorktreeDir(paths, prepared.sha));
    context.repeats.end("recovery", "deployment recovery");
    return prepared.sha;
  } catch (error) {
    rethrowInterrupted(error);
    return deferred(errorMessage(error));
  }
}

/**
 * After a successful push: record the pending deployment, which runs once CI passes, or skip it.
 * The worktree is gone afterwards, also when staging throws. Never deploys before CI.
 */
export async function stageDeploy(
  context: BusContext,
  gated: GatedWorktree,
  needed: boolean,
): Promise<void> {
  try {
    await withPendingLifecycle(context, () => stagePending(context, gated, needed));
  } catch (error) {
    // Nothing reads the worktree after the push.
    await removeWorktree(context, gated.work);
    throw error;
  }
}

async function stagePending(
  context: BusContext,
  gated: GatedWorktree,
  needed: boolean,
): Promise<void> {
  const { paths } = context;
  const { sha } = gated;
  if (needed && context.config.deploy !== undefined) {
    const prepared = readPrepared(paths);
    if (prepared?.sha !== sha) {
      throw new Error(`no hosted deployment prepared for pushed ${sha}`);
    }
    promotePrepared(context, prepared);
    return;
  }
  supersede(context, sha);
  const previous = readPrepared(paths);
  if (previous !== undefined) {
    recordAbandoned(paths, previous);
    removeDurable(preparedFile(paths));
  }
  recordSkipped(
    paths,
    sha,
    needed ? "delivery-kit.json has no deploy" : "every changed path matches deploy.skipPattern",
  );
  await removeWorktree(context, gated.work);
}
