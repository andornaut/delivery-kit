// The gated push: the gate runs in a detached worktree of the exact commit, which is pushed only
// after a pass. The next gated delivery retries incomplete worktree cleanup. Scheduled deliveries
// skip a SHA while its gate failure record exists. A new one-off request removes the record.
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { changedFiles, runGate, treeFingerprint } from "../../gate/gate.ts";
import { git, rethrowInterrupted } from "../../lib/exec.ts";
import { ensureDir, writeLines } from "../../lib/files.ts";
import { errorMessage } from "../../lib/values.ts";
import { GATE_WORKTREE_NAME, gateFailedFile, gateWorktreeDir } from "../../state/paths.ts";
import { clearPushIntent } from "../../state/push-intent.ts";
import type { BusContext } from "../context.ts";
import { deployNeeded, prepareDeploy } from "../post-push/deploy.ts";
import { endAlerts } from "../session.ts";
import { removeWorktree } from "../trunk.ts";
import { type Attempt, blocked, REMEDY, unlisted } from "./attempt.ts";
import { finishGatedPush, pushHead } from "./push.ts";

type GateFailure = Extract<Awaited<ReturnType<typeof runGate>>, { readonly ok: false }>;

/** Gate `head` in a fresh worktree, then push it; `changed` decides whether it is deployed. */
export async function gateAndPush(
  context: BusContext,
  attempt: Attempt,
  head: string,
  changed: readonly string[] | undefined,
): Promise<number> {
  const { config, paths, project } = context;
  if (unlisted(context, head)) {
    return 1;
  }
  const needed = deployNeeded(config.deploy?.skipPattern, changed);
  const work = gateWorktreeDir(paths, head);
  // Deliveries are serialized, so an earlier one, such as one a crash ended, left any found here.
  const left = readdirSync(paths.dir).filter((name) => GATE_WORKTREE_NAME.test(name));
  for (const stale of new Set([work, ...left.map((name) => join(paths.dir, name))])) {
    // Git locks the repository's worktree metadata.
    // eslint-disable-next-line no-await-in-loop
    await removeWorktree(context, stale);
  }
  try {
    await git(context.exec, project.repo, ["worktree", "add", "-q", "--detach", work, head]);
    return await gateWorktree(context, attempt, { needed, sha: head, work });
  } catch (error) {
    await removeWorktree(context, work);
    throw error;
  }
}

/** A fresh log directory for one gate attempt at `sha`. */
function gateLogs(context: BusContext, sha: string): string {
  const directory = join(context.paths.gateLogsDir, `gate-${sha.slice(0, 12)}`);
  mkdirSync(directory, { recursive: true });
  return mkdtempSync(join(directory, "attempt."));
}

/** Record a gate that did not pass, unless it could not run, and report it. */
async function gateFailed(
  context: BusContext,
  attempt: Attempt,
  gated: { readonly sha: string; readonly work: string },
  outcome: GateFailure,
): Promise<number> {
  const { paths } = context;
  const { sha: head, work } = gated;
  if (outcome.failure === "infrastructure") {
    await removeWorktree(context, work);
    return blocked(context, attempt, "gate_blocked", {
      cause: outcome.reason,
      message:
        `${outcome.reason}; main ${head} was not gated and stays unpushed; no gate-failed record ` +
        "is written",
      remedy: `${context.nextDelivery} gates it again`,
    });
  }
  const refused = outcome.failure === "refused";
  ensureDir(paths.gateFailedDir);
  writeLines(
    gateFailedFile(paths, head),
    attempt.when,
    refused ? "source" : "gate",
    outcome.reason,
  );
  await removeWorktree(context, work);
  const [type, cause] = refused
    ? (["gate_blocked", `the gate refused main ${head} (${outcome.reason})`] as const)
    : (["gate_failed", `the gate failed for main ${head}: ${outcome.reason}`] as const);
  return blocked(context, attempt, type, {
    cause: outcome.failure === "step" ? `${outcome.reason}; log ${outcome.log}` : outcome.reason,
    message: `${cause}; main stays unpushed and no scheduled delivery gates this SHA again`,
    refused,
    remedy: refused
      ? REMEDY.fix
      : `${REMEDY.fix}, or, when the commit is not the cause, ` +
        `\`delivery-kit delivery ship ${context.project.id}\` gates it again`,
  });
}

/** Gate the exact-commit worktree `gated.work`, then push it. */
async function gateWorktree(
  context: BusContext,
  attempt: Attempt,
  gated: { readonly needed: boolean; readonly sha: string; readonly work: string },
): Promise<number> {
  const { needed, sha: head, work } = gated;
  const logs = gateLogs(context, head);
  context.log(`gate started for ${head}; logs in ${logs}`);
  const before = await treeFingerprint(context.exec, work);
  const unchanged = async (): Promise<string | undefined> => {
    const changed = changedFiles(before, await treeFingerprint(context.exec, work));
    return changed && `gate discarded: files changed during checks: ${changed}`;
  };
  const outcome = await runGate(context, unchanged, {
    logs,
    onCaptured: (sha) =>
      context.events.emit(
        "attempt_captured",
        attempt.key,
        `${attempt.when} captured verified gate snapshot for main ${sha}.`,
        { sha },
      ),
    sha: head,
    work,
  });
  if (!outcome.ok) {
    return gateFailed(context, attempt, { sha: head, work }, outcome);
  }
  endAlerts(context, "gate_blocked");
  for (const line of outcome.output.split("\n").filter((row) => row !== "")) {
    context.log(line, "debug");
  }
  // The gate outcome a completion consumer needs; gate_skipped is the docs-only counterpart.
  context.events.emit("gate_passed", head, `Gate passed for ${head}.`);
  // A passing gate's logs have served their purpose; a failed gate keeps them for diagnosis.
  rmSync(logs, { force: true, recursive: true });
  // The gate can take long.
  if (unlisted(context, head)) {
    await removeWorktree(context, work);
    return 1;
  }
  try {
    await prepareDeploy(context, { sha: head, work }, needed, attempt.key);
  } catch (error) {
    rethrowInterrupted(error);
    // No push was attempted for this checkout.
    await removeWorktree(context, work);
    return blocked(context, attempt, "gate_blocked", {
      cause: errorMessage(error),
      message: `CI deployment for ${head} could not be prepared (${errorMessage(error)}); nothing pushed`,
      point: "prepare",
      remedy: REMEDY.operator,
    });
  }
  endAlerts(context, "prepare");
  const failed = await pushHead(
    context,
    attempt,
    { deploy: needed, gated: true, sha: head },
    needed && context.config.deploy !== undefined,
  );
  if (failed !== undefined) {
    await removeWorktree(context, work);
    return failed;
  }
  await finishGatedPush(context, attempt, { sha: head, work }, needed, false);
  clearPushIntent(context.paths);
  return 0;
}
