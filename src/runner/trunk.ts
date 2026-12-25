// The runner reads local main in the canonical checkout and queries remote main with ls-remote.
// It leaves the canonical checkout's branch refs and HEAD untouched. Removing a detached gate
// worktree updates the repository's worktree metadata.
import { existsSync } from "node:fs";

import { assertNotInterrupted, type Exec, type ExecSpec, git } from "../lib/exec.ts";
import { readTrimmed, writeLines } from "../lib/files.ts";
import { type BusPaths, gateFailedFile } from "../state/paths.ts";
import type { BusContext } from "./context.ts";
import { endAlerts } from "./session.ts";

const REMOTE_READ_TIMEOUT_MS = 25_000;

/** One bounded read of the app remote, in its own process group, cancelled by `signal`. */
export function remoteRead(
  signal: AbortSignal | undefined,
): Pick<ExecSpec, "processGroup" | "signal" | "timeoutMs"> {
  return {
    processGroup: true,
    ...(signal === undefined ? {} : { signal }),
    timeoutMs: REMOTE_READ_TIMEOUT_MS,
  };
}

/** The exact commit local main points at. */
export function mainHead(exec: Exec, repo: string, main: string): Promise<string> {
  return git(exec, repo, ["rev-parse", "--verify", `refs/heads/${main}^{commit}`]);
}

/** Record `sha` as the last push, now. It ends a reported push failure or unexpected error. */
export function recordPush(context: BusContext, sha: string): void {
  writeLines(context.paths.lastPush, String(context.clock.now()));
  writeLines(context.paths.lastPushSha, sha);
  endAlerts(context, "departure", "push");
}

/**
 * The app remote's main SHA, or undefined when the remote has no such branch. A successful
 * read, a deployment's included, ends a reported remote outage.
 */
export async function remoteMain(
  context: BusContext,
  signal = context.signal,
): Promise<string | undefined> {
  const { main, remote } = context.config.git;
  const line = await git(
    context.exec,
    context.app.repo,
    ["ls-remote", remote, `refs/heads/${main}`],
    remoteRead(signal),
  );
  endAlerts(context, "fetch");
  const sha = line.split(/\s+/)[0];
  return sha === undefined || sha === "" ? undefined : sha;
}

/**
 * The documentation path prefix. A departure whose every changed path starts with it pushes
 * without a gate and never deploys.
 */
export const DOCS_PREFIX = "docs/";

/**
 * The paths changed from `from` to `to`, each side of a rename listed separately, or undefined
 * when the range is unknown: no previous remote main, or a commit this checkout does not have.
 */
export async function changedPaths(
  exec: Exec,
  repo: string,
  from: string | undefined,
  to: string,
): Promise<string[] | undefined> {
  if (from === undefined) {
    return undefined;
  }
  const diff = assertNotInterrupted(
    "git diff",
    await exec({
      args: ["-C", repo, "diff", "--name-only", "--no-renames", from, to],
      command: "git",
    }),
  );
  if (diff.status !== 0) {
    return undefined;
  }
  return diff.stdout.split("\n").filter((name) => name !== "");
}

/** A known, non-empty range whose every changed path is under DOCS_PREFIX. */
export function docsOnly(paths: readonly string[] | undefined): boolean {
  return (
    paths !== undefined && paths.length > 0 && paths.every((path) => path.startsWith(DOCS_PREFIX))
  );
}

export type Skip = "gate-failed" | "pushed";

/** Why `head` must not depart, from local records: it was pushed last, or its gate failed. */
export function skipReason(paths: BusPaths, head: string): Skip | undefined {
  if (readTrimmed(paths.lastPushSha) === head) {
    return "pushed";
  }
  return existsSync(gateFailedFile(paths, head)) ? "gate-failed" : undefined;
}

/** Remove the gate worktree `work`. An absent one is fine; one that stays is logged. */
export async function removeWorktree(
  context: Pick<BusContext, "app" | "exec" | "log">,
  work: string,
): Promise<void> {
  const removed = await context.exec({
    args: ["-C", context.app.repo, "worktree", "remove", "--force", work],
    command: "git",
  });
  if (removed.status !== 0 && existsSync(work)) {
    const cause = removed.stderr.trim() || `exit ${String(removed.status)}`;
    context.log(`bus: gate worktree ${work} not removed (${cause})`);
  }
}
