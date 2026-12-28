// Hosted deployment of the exact pushed SHA, observed after it passes CI.
import { lstatSync, renameSync } from "node:fs";
import { join } from "node:path";

import { fsyncDirectory, removeDurable } from "../../lib/durable.ts";
import { git, rethrowInterrupted } from "../../lib/exec.ts";
import { ensureDir, readTrimmed, writeLines } from "../../lib/files.ts";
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
import { type DeploymentAttempt, type PendingLifecycle, withPendingLifecycle } from "../session.ts";
import { recordPush, remoteMain, remoteRead, removeWorktree } from "../trunk.ts";
import { resumeStoppedCi } from "./ci.ts";
import { recordSkipped } from "./final.ts";
import { admissionRef, DELIVERY_WORKFLOW_PATH, observeRemoteDeployment } from "./remote-deploy.ts";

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
 * Retire a pending deployment that a later push superseded; `why` completes the log line. With CI
 * passed, this is the commit's final result; otherwise the end of its CI watch reports one.
 */
function retire(context: BusContext, pending: CiDeploy, why: string): void {
  if (readTrimmed(ciStatusFile(context.paths, pending.sha)) === "success") {
    context.events.emit(
      "deploy_superseded",
      pending.sha,
      `Deployment of ${pending.sha} superseded${why}.`,
    );
  }
  movePending(context, pending, "superseded");
  context.log(`deployment pending ${pending.sha} superseded${why}`);
}

const CANCELLED = ": a later push cancelled its push runs";

/** Observe the hosted deployment of `pending` while it is the remote main. */
async function finishPending(context: BusContext, pending: CiDeploy): Promise<void> {
  const { config, paths } = context;
  const { sha } = pending;
  if (config.deploy === undefined) {
    context.log(`deployment pending for ${sha}; deploy must be set before retrying`, "warning");
    return;
  }
  let current: string | undefined;
  try {
    current = await remoteMain(context);
  } catch (error) {
    rethrowInterrupted(error);
    context.log(
      `deployment pending ${sha}; remote main lookup failed (${String(error)}); retained`,
      "warning",
    );
    return;
  }
  if (current !== sha) {
    context.log(
      `deployment pending ${sha} differs from the remote main (${current ?? "absent"}); retained`,
    );
    return;
  }
  let result: Awaited<ReturnType<typeof observeRemoteDeployment>>;
  try {
    result = await observeRemoteDeployment(context, sha, pending.remote);
  } catch (error) {
    rethrowInterrupted(error);
    context.log(
      `bus: hosted deployment observation deferred for ${sha}: ${String(error)}`,
      "warning",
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
      `: GitHub delivery run ${result.runId} attempt ${result.attempt} ended without ` +
        "deploying after a later push cancelled its push runs",
    );
    return;
  }
  const { attempt, failedPhase, failure, jobId, runId, state } = result;
  // The record holds the receipt alone; its reader refuses any other key.
  const remote: RemoteDeploymentReceipt = { attempt, jobId, runId, state };
  const observed = { ...pending, remote };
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
        sha,
      );
    }
    writeLines(paths.deployPending, JSON.stringify(observed));
    context.log(
      `${detail}: ${failure ?? "failed"}; retained for exact retry or supersession`,
      "error",
    );
    return;
  }
  if (readTrimmed(ciStatusFile(paths, sha)) !== "success") {
    return;
  }
  writeLines(paths.deployPending, JSON.stringify(observed));
  completePending(context, observed, `${detail} succeeded; CI passed.`);
}

function completePending(context: BusContext, pending: CiDeploy, detail: string): void {
  const { paths } = context;
  const { sha } = pending;
  // First, so that an interruption leaves the deployment pending and repeats the report.
  context.events.emit("deploy_success", sha, detail);
  writeLines(paths.lastDeploySha, sha);
  writeLines(paths.lastDeploy, String(context.clock.now()));
  movePending(context, pending, "completed");
  context.log(`deployed ${sha}`);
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
          `deployment pending ${pending.sha} has failing CI; it waits for a fix merged on main`,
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
    retire(context, previous, ` by pushed ${sha}`);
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
  context.log(`deployment of ${prepared.sha} staged; it runs when CI passes`);
}

async function recoverPrepared(context: BusContext): Promise<string | undefined> {
  const { config, paths } = context;
  const prepared = readPrepared(paths);
  if (prepared === undefined) {
    return undefined;
  }
  try {
    const current = await remoteMain(context);
    if (current !== prepared.sha) {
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
      context.log(
        `bus: deployment recovery for ${prepared.sha} is missing its exact admission ref`,
        "warning",
      );
      return undefined;
    }
    if (readTrimmed(paths.lastPushSha) !== prepared.sha) {
      recordPush(context, prepared.sha);
    }
    context.events.emit(
      "push",
      prepared.sha,
      `Recovered exact pushed SHA ${prepared.sha}; CI pending.`,
    );
    promotePrepared(context, prepared);
    await removeWorktree(context, gateWorktreeDir(paths, prepared.sha));
    return prepared.sha;
  } catch (error) {
    rethrowInterrupted(error);
    context.log(`deployment recovery for ${prepared.sha} deferred: ${String(error)}`, "warning");
    return undefined;
  }
}

/** Record that the pushed `sha` is never deployed, with the reason its final report gives. */
export function skipDeploy(context: BusContext, sha: string, reason: string): void {
  recordSkipped(context.paths, sha, reason);
  context.log(`deploy skipped for ${sha}: ${reason}`);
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
  skipDeploy(
    context,
    sha,
    needed ? "delivery-kit.json has no deploy" : "every changed path matches deploy.skipPattern",
  );
  await removeWorktree(context, gated.work);
}
