// Deployment of already-gated assets after the exact pushed SHA passes CI.
import {
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";

import { fsyncDirectory, SHA_PATTERN } from "@andornaut/coordination-kit/build/shared";

import { git, Interrupted, WRANGLER_ENTRY } from "../../lib/exec.ts";
import { ensureDir, errnoCode, readTrimmed, writeLines } from "../../lib/files.ts";
import { type BusPaths, ciStatusFile } from "../../state/paths.ts";
import type { BusContext } from "../context.ts";
import {
  beginDeliveryWork,
  type DeploymentAttempt,
  endDeliveryWork,
  type PendingLifecycle,
  updateDeliveryWork,
  withPendingLifecycle,
} from "../session.ts";
import { remoteMain, removeWorktree } from "../trunk.ts";
import { resumeStoppedCi } from "./ci.ts";
import { hostedBranchProblem } from "./hosted-config.ts";
import { removePayload, verifyPayload } from "./payload.ts";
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
} from "./pending-deploy.ts";
import { admissionRef, DELIVERY_WORKFLOW_PATH, observeRemoteDeployment } from "./remote-deploy.ts";

export { deployPendingExists, readPending } from "./pending-deploy.ts";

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

function failureEvent(context: BusContext, sha: string): void {
  if (SHA_PATTERN.test(sha)) {
    context.events.emit(
      "deploy_failure",
      sha,
      [
        `Deployment blocked/failed for pushed ${sha}; retained pending assets; inspect configuration,`,
        "the remote main and artifacts before the next retry. Fix forward with a new merge on main.",
      ].join(" "),
    );
  }
}

async function finishPending(
  context: BusContext,
  pending: PendingDeploy,
): Promise<boolean | undefined> {
  const { config, paths } = context;
  const { sha } = pending;
  if (config.deploy.mode !== "cloudflare") {
    context.log(`deployment pending for ${sha}; deploy.mode must be cloudflare before retrying`);
    return false;
  }
  let current: string | undefined;
  try {
    current = await remoteMain(context.exec, context.game.repo, config.git.remote, config.git.main);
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
  if (isCiDeployment(pending)) {
    return observeHosted(context, pending);
  }
  const log = join(paths.deployDir, `${sha}.log`);
  const status = await upload(context, pending, log);
  if (status === undefined) {
    return false;
  }
  if (status !== 0) {
    context.events.emit(
      "deploy_failure",
      sha,
      [
        `Deployment FAILED for pushed ${sha}; gated assets retained;`,
        "retry at the next departure, or fix forward with a new merge on main.",
      ].join(" "),
    );
    context.log(`DEPLOY FAILED ${sha}; retained assets for the next departure; see ${log}`);
    return false;
  }
  await completePending(context, pending, `Deployment success for exact pushed ${sha}; CI passed.`);
  return true;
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

function legacyAssets(work: string, sha: string): boolean {
  try {
    return (
      readTrimmed(join(work, ".bus-built.sha")) === sha &&
      statSync(join(work, "dist")).isDirectory() &&
      statSync(join(work, WRANGLER_ENTRY)).isFile()
    );
  } catch {
    return false;
  }
}

/** Wrangler may create local scratch. It never receives the immutable payload as its cwd. */
async function upload(
  context: BusContext,
  pending: Exclude<PendingDeploy, CiDeploy>,
  log: string,
): Promise<number | null | undefined> {
  const { paths } = context;
  const { sha } = pending;
  let scratch: string | undefined;
  try {
    let work: string;
    if ("work" in pending) {
      work = pending.work;
      if (!legacyAssets(work, sha)) {
        context.log(`deployment assets or ${WRANGLER_ENTRY} missing for legacy pending ${sha}`);
        return undefined;
      }
    } else {
      try {
        const sealed = verifyPayload(paths.deployDir, pending.digest);
        scratch = mkdtempSync(join(paths.deployDir, "upload-"));
        cpSync(sealed, scratch, {
          mode: constants.COPYFILE_FICLONE,
          preserveTimestamps: true,
          recursive: true,
          verbatimSymlinks: true,
        });
        work = scratch;
      } catch (error) {
        context.log(`deployment of ${sha} refused: ${String(error)}; sealed payload retained`);
        return undefined;
      }
    }
    ensureDir(paths.deployDir);
    context.events.emit(
      "deploy_retry",
      sha,
      `Deployment pending/retrying exact pushed ${sha} using verified assets; CI passed.`,
    );
    context.log(`deploying gated assets for ${sha}; log ${log}`);
    const result = await context.exec({
      args: [
        WRANGLER_ENTRY,
        "deploy",
        "--config",
        "wrangler.jsonc",
        "--no-bundle",
        "--tag",
        sha.slice(0, 8),
        "--message",
        `Scheduled bus ${sha}`,
      ],
      command: process.execPath,
      cwd: work,
      logFile: log,
    });
    return result.status;
  } finally {
    if (scratch !== undefined) {
      try {
        rmSync(scratch, { force: true, recursive: true });
      } catch (error) {
        context.log(`bus: deployment scratch cleanup deferred: ${String(error)}`);
      }
    }
  }
}

/** Deploy `pending`, reporting a failure; true once deployed. */
async function attempt(context: BusContext, pending: PendingDeploy): Promise<boolean> {
  // Hosted work runs upstream. Serialize local reconciliation without claiming a local deploy.
  if (isCiDeployment(pending)) {
    return (await finishPending(context, pending)) === true;
  }
  // A matching durable pending pointer proves this batch was already pushed.
  const activity = beginDeliveryWork(context, "deploying", pending.sha, true);
  try {
    const outcome = await finishPending(context, pending);
    if (outcome !== false) {
      return outcome === true;
    }
    if (activity !== undefined) {
      updateDeliveryWork(context, activity, "failed", pending.sha);
    }
    failureEvent(context, pending.sha);
    return false;
  } catch (error) {
    if (!(error instanceof Interrupted) && activity !== undefined) {
      updateDeliveryWork(context, activity, "failed", pending.sha);
    }
    throw error;
  } finally {
    if (activity !== undefined) {
      endDeliveryWork(context, activity);
    }
  }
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
 * CI has not passed yet, or the retry deployed. A red CI waits for a fix merged on main.
 */
export async function retryDeploy(context: BusContext): Promise<boolean> {
  return withPendingLifecycle(context, async (lifecycle, prior) => {
    const pending = readPending(context.paths);
    if (pending === undefined) {
      return true;
    }
    const ci = readTrimmed(ciStatusFile(context.paths, pending.sha));
    if (ci !== "success") {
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
        context.game.repo,
        config.git.remote,
        config.git.main,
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

async function promotePrepared(context: BusContext, prepared: PreparedDeploy): Promise<void> {
  const { paths } = context;
  if (prepared.schema === 1) {
    verifyPayload(paths.deployDir, prepared.digest);
  }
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
  try {
    const current = await remoteMain(
      context.exec,
      context.game.repo,
      config.git.remote,
      config.git.main,
    );
    if (current !== prepared.sha) {
      return undefined;
    }
    if (isCiDeployment(prepared)) {
      const ref = admissionRef(prepared.sha);
      const actual = await git(context.exec, context.game.repo, [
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
 * After a successful push: record the pending deployment, which runs once CI passes, or skip it
 * and drop the worktree. Never deploys before CI.
 */
export async function stageDeploy(
  context: BusContext,
  gated: GatedWorktree,
  needed: boolean,
): Promise<void> {
  return withPendingLifecycle(context, () => stagePending(context, gated, needed));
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
    if (prepared?.sha !== sha) {
      throw new Error(`no deployment prepared for pushed ${sha}`);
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
    context.events.emit(
      "deploy_disabled",
      sha,
      `Deployment disabled for pushed ${sha}: deploy.mode is none; CI pending until verified.`,
    );
    context.log(`deployment disabled for ${sha}`);
  }
  await removeWorktree(context, gated.work);
}
