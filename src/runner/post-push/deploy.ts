// Hosted deployment of the exact pushed SHA, observed after it passes CI.
import { existsSync, lstatSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import { fsyncDirectory } from "../../lib/durable.ts";
import { git, Interrupted } from "../../lib/exec.ts";
import { ensureDir, errnoCode, readTrimmed, writeLines } from "../../lib/files.ts";
import {
  type CiDeploy,
  deployPendingExists,
  DIGEST,
  type GatedWorktree,
  isCiDeployment,
  type PendingDeploy,
  type PreparedDeploy,
  preparedFile,
  readPending,
  readPrepared,
} from "../../state/deployment-receipts.ts";
import { type BusPaths, ciStatusFile } from "../../state/paths.ts";
import type { BusContext } from "../context.ts";
import { type DeploymentAttempt, type PendingLifecycle, withPendingLifecycle } from "../session.ts";
import { remoteMain, removeWorktree } from "../trunk.ts";
import { resumeStoppedCi } from "./ci.ts";
import { hostedBranchProblem } from "./hosted-config.ts";
import { removePayload } from "./payload.ts";
import { admissionRef, DELIVERY_WORKFLOW_PATH, observeRemoteDeployment } from "./remote-deploy.ts";

function binding(pending: PendingDeploy): string {
  if (isCiDeployment(pending)) {
    return `ci:${pending.attempt}`;
  }
  return "digest" in pending ? pending.digest : pending.work;
}

function retirePayloads(context: BusContext): void {
  const { paths } = context;
  try {
    // The pending lifecycle lock covers every writer. Unreadable pointers block retirement.
    const pending = readPending(paths);
    if (pending === undefined && existsSync(paths.deployPending)) {
      return;
    }
    const prepared = readPrepared(paths);
    const referenced = new Set([
      pending === undefined ? undefined : binding(pending),
      prepared?.schema === 1 ? prepared.digest : undefined,
    ]);
    for (const digest of readdirSync(join(paths.deployDir, "payloads"))) {
      if (DIGEST.test(digest) && !referenced.has(digest)) {
        removePayload(paths.deployDir, digest);
      }
    }
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") {
      context.log(`bus: deployment payload cleanup deferred: ${String(error)}`);
    }
  }
}

function movePending(context: BusContext, pending: PendingDeploy, outcome: string): void {
  const { paths } = context;
  ensureDir(paths.deployDir);
  renameSync(paths.deployPending, join(paths.deployDir, `${pending.sha}.${outcome}`));
  fsyncDirectory(paths.dir);
  fsyncDirectory(paths.deployDir);
}

async function releaseCompleted(context: BusContext, pending: PendingDeploy): Promise<void> {
  if ("work" in pending) {
    await removeWorktree(context, pending.work);
  } else {
    retirePayloads(context);
  }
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

async function finishPending(context: BusContext, pending: CiDeploy): Promise<boolean | undefined> {
  const { config } = context;
  const { sha } = pending;
  if (config.deploy.mode !== "cloudflare") {
    context.log(`deployment pending for ${sha}; deploy.mode must be cloudflare before retrying`);
    return false;
  }
  let current: string | undefined;
  try {
    current = await remoteMain(
      context.exec,
      context.app.repo,
      config.git.remote,
      config.git.main,
      context.signal,
    );
  } catch (error) {
    if (error instanceof Interrupted) {
      throw error;
    }
    context.log(
      `deployment pending ${sha}; remote main lookup failed (${String(error)}); retained`,
    );
    return false;
  }
  if (current !== sha) {
    context.log(
      `deployment pending ${sha} differs from the remote main (${current ?? "absent"}); retained`,
    );
    return false;
  }
  return observeHosted(context, pending);
}

/**
 * A local upload record from an earlier release. This release never deploys it; the record and
 * any payload it references stay in place until the operator clears it.
 */
function refuseLegacy(context: BusContext, sha: string, file: string): void {
  const detail = [
    `Deployment of ${sha} refused: ${file} is a legacy local upload record, which this release`,
    "cannot deploy. Clear it before upgrading the runner, or clear it now and fix forward with a",
    "new merge on main.",
  ].join(" ");
  context.events.emit("deploy_failure", `${sha}:legacy`, detail, sha);
  context.log(detail);
}

async function observeHosted(context: BusContext, pending: CiDeploy): Promise<boolean | undefined> {
  const { paths } = context;
  const { sha } = pending;
  let result: Awaited<ReturnType<typeof observeRemoteDeployment>>;
  try {
    result = await observeRemoteDeployment(context, sha, pending.remote);
  } catch (error) {
    if (error instanceof Interrupted) {
      throw error;
    }
    context.log(`bus: hosted deployment observation deferred for ${sha}: ${String(error)}`);
    return undefined;
  }
  if (result === undefined || result.state === "waiting") {
    return undefined;
  }
  const { failure, ...remote } = result;
  const observed = { ...pending, remote };
  const detail = `GitHub delivery for ${sha}, run ${remote.runId} attempt ${remote.attempt} job ${remote.jobId}`;
  if (remote.state === "failure") {
    const key = `${sha}:${remote.runId}:${remote.attempt}:${remote.jobId}`;
    context.events.emit(
      "deploy_failure",
      key,
      `${detail}: ${failure ?? "failed"}. Inspect that Actions attempt, retry in GitHub or fix forward.`,
      sha,
    );
    writeLines(paths.deployPending, JSON.stringify(observed));
    context.log(`${detail}: ${failure ?? "failed"}; retained for exact retry or supersession`);
    return false;
  }
  if (readTrimmed(ciStatusFile(paths, sha)) !== "success") {
    return undefined;
  }
  writeLines(paths.deployPending, JSON.stringify(observed));
  await completePending(context, observed, `${detail} succeeded; CI passed.`);
  return true;
}

async function completePending(
  context: BusContext,
  pending: PendingDeploy,
  detail: string,
): Promise<void> {
  const { paths } = context;
  const { sha } = pending;
  writeLines(paths.lastDeploySha, sha);
  writeLines(paths.lastDeploy, String(context.clock.now()));
  movePending(context, pending, "completed");
  context.events.emit("deploy_success", sha, detail);
  context.log(`deployed ${sha}`);
  await releaseCompleted(context, pending);
}

/** Deploy `pending`, reporting a failure; true once deployed. */
async function attempt(context: BusContext, pending: PendingDeploy): Promise<boolean> {
  // Hosted work runs upstream. Serialize local reconciliation without claiming a local deploy.
  if (isCiDeployment(pending)) {
    return (await finishPending(context, pending)) === true;
  }
  refuseLegacy(context, pending.sha, context.paths.deployPending);
  return false;
}

/**
 * Whether a trigger queued behind `prior` takes the outcome of `last`: an attempt at the same
 * pending deployment that finished while the trigger waited.
 */
export function sharesAttempt(
  last: DeploymentAttempt | undefined,
  prior: DeploymentAttempt | undefined,
  pending: PendingDeploy,
): last is DeploymentAttempt {
  return (
    last !== undefined &&
    last !== prior &&
    last.pending.sha === pending.sha &&
    binding(last.pending) === binding(pending)
  );
}

function attemptOnce(
  context: BusContext,
  lifecycle: PendingLifecycle,
  prior: DeploymentAttempt | undefined,
  pending: PendingDeploy,
): Promise<boolean> {
  const last = lifecycle.lastAttempt;
  if (sharesAttempt(last, prior, pending)) {
    return last.result;
  }
  const result = attempt(context, pending);
  return result.finally(() => {
    // A trigger queued during this attempt sees its outcome. A later departure can retry.
    lifecycle.lastAttempt = { pending, result };
  });
}

/** After CI passes for `sha`: deploy it when it is the pending deployment. */
export async function deployAfterCi(context: BusContext, sha: string): Promise<boolean> {
  return withPendingLifecycle(context, async (lifecycle, prior) => {
    if (readPrepared(context.paths)?.sha === sha) {
      await recoverPrepared(context);
    }
    const pending = readPending(context.paths);
    if (pending?.sha !== sha) {
      return false;
    }
    return attemptOnce(context, lifecycle, prior, pending);
  });
}

/** Observe only the current hosted intent, with the same exclusion as CI and departure. */
export async function observeHostedDeployment(context: BusContext, sha: string): Promise<void> {
  await withPendingLifecycle(context, async (lifecycle, prior) => {
    const pending = readPending(context.paths);
    if (isCiDeployment(pending) && pending.sha === sha) {
      await attemptOnce(context, lifecycle, prior, pending);
    }
  });
}

/**
 * At a departure: retry a pending deployment whose CI has passed. True when nothing is pending,
 * CI has not passed yet, or the retry deployed. A red CI waits for a fix merged on main. A legacy
 * local upload record is refused whatever its CI status.
 */
export async function retryDeploy(context: BusContext): Promise<boolean> {
  return withPendingLifecycle(context, async (lifecycle, prior) => {
    const pending = readPending(context.paths);
    if (pending === undefined) {
      return true;
    }
    const ci = readTrimmed(ciStatusFile(context.paths, pending.sha));
    if (ci !== "success" && isCiDeployment(pending)) {
      if (ci === "failure") {
        context.log(
          `deployment pending ${pending.sha} has failing CI; it waits for a fix merged on main`,
        );
      }
      return true;
    }
    return attemptOnce(context, lifecycle, prior, pending);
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
  if (deployPendingExists(context.paths)) {
    // A failed retry is reported and kept; it does not hold back a newer main.
    await retryDeploy(context);
  }
}

async function supersede(context: BusContext, sha: string): Promise<void> {
  const previous = readPending(context.paths);
  if (previous === undefined || previous.sha === sha) {
    return;
  }
  movePending(context, previous, "superseded");
  context.log(`deployment pending ${previous.sha} superseded by pushed ${sha}`);
  await releaseCompleted(context, previous);
}

/** Record the CI build intent before push. A failure leaves main unpushed. */
export async function prepareDeploy(
  context: BusContext,
  gated: GatedWorktree,
  needed: boolean,
  attempt: string,
): Promise<void> {
  if (!needed || context.config.deploy.mode !== "cloudflare") {
    return;
  }
  const branchProblem = hostedBranchProblem(context.config);
  if (branchProblem !== undefined) {
    throw new Error(branchProblem);
  }
  const workflow = join(gated.work, DELIVERY_WORKFLOW_PATH);
  if (lstatSync(workflow, { throwIfNoEntry: false })?.isFile() !== true) {
    throw new Error(`the gated commit needs ${DELIVERY_WORKFLOW_PATH}`);
  }
  await withPendingLifecycle(context, async () => {
    const { config, paths } = context;
    const previous = readPrepared(paths);
    if (previous !== undefined) {
      const current = await remoteMain(
        context.exec,
        context.app.repo,
        config.git.remote,
        config.git.main,
        context.signal,
      );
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
    retirePayloads(context);
    await removeWorktree(context, gated.work);
  });
}

function recordAbandoned(paths: BusPaths, prepared: PreparedDeploy): void {
  writeLines(join(paths.deployDir, `${prepared.sha}.abandoned`), JSON.stringify(prepared));
}

async function promotePrepared(context: BusContext, prepared: CiDeploy): Promise<void> {
  const { paths } = context;
  await supersede(context, prepared.sha);
  renameSync(preparedFile(paths), paths.deployPending);
  fsyncDirectory(paths.dir);
  fsyncDirectory(paths.deployDir);
  context.log(`deployment of ${prepared.sha} staged; it runs when CI passes`);
}

async function recoverPrepared(context: BusContext): Promise<string | undefined> {
  const { config, paths } = context;
  retirePayloads(context);
  const prepared = readPrepared(paths);
  if (prepared === undefined) {
    return undefined;
  }
  if (!isCiDeployment(prepared)) {
    refuseLegacy(context, prepared.sha, preparedFile(paths));
    return undefined;
  }
  try {
    const current = await remoteMain(
      context.exec,
      context.app.repo,
      config.git.remote,
      config.git.main,
      context.signal,
    );
    if (current !== prepared.sha) {
      return undefined;
    }
    const ref = admissionRef(prepared.sha);
    const actual = await git(context.exec, context.app.repo, [
      "ls-remote",
      "--refs",
      config.git.remote,
      ref,
    ]);
    if (actual !== `${prepared.sha}\t${ref}`) {
      context.log(
        `bus: deployment recovery for ${prepared.sha} is missing its exact admission ref`,
      );
      return undefined;
    }
    if (readTrimmed(paths.lastPushSha) !== prepared.sha) {
      writeLines(paths.lastPush, String(context.clock.now()));
      writeLines(paths.lastPushSha, prepared.sha);
    }
    context.events.emit(
      "push",
      prepared.sha,
      `Recovered exact pushed SHA ${prepared.sha}; CI pending.`,
    );
    await promotePrepared(context, prepared);
    await removeWorktree(context, join(paths.dir, `gate-${prepared.sha}`));
    return prepared.sha;
  } catch (error) {
    if (error instanceof Interrupted) {
      throw error;
    }
    context.log(`deployment recovery for ${prepared.sha} deferred: ${String(error)}`);
    return undefined;
  }
}

/** Record that the pushed `sha` is never deployed, with the reason. */
export function skipDeploy(context: BusContext, sha: string, reason: string): void {
  writeLines(context.paths.lastDeploySkippedSha, sha);
  context.events.emit(
    "deploy_skipped",
    sha,
    `Deployment skipped for pushed ${sha}: ${reason}; CI pending until verified.`,
  );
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
  if (needed && context.config.deploy.mode === "cloudflare") {
    const prepared = readPrepared(paths);
    if (prepared?.sha !== sha || !isCiDeployment(prepared)) {
      throw new Error(`no hosted deployment prepared for pushed ${sha}`);
    }
    await promotePrepared(context, prepared);
    return;
  }
  await supersede(context, sha);
  const previous = readPrepared(paths);
  if (previous !== undefined) {
    recordAbandoned(paths, previous);
    unlinkSync(preparedFile(paths));
    fsyncDirectory(paths.deployDir);
    retirePayloads(context);
  }
  if (!needed) {
    skipDeploy(context, sha, "every changed path matches deploy.skipPattern");
  } else {
    writeLines(paths.lastDeployDisabledSha, sha);
    context.events.emit(
      "deploy_disabled",
      sha,
      `Deployment disabled for pushed ${sha}: deploy.mode is none; CI pending until verified.`,
    );
    context.log(`deployment disabled for ${sha}`);
  }
  await removeWorktree(context, gated.work);
}
