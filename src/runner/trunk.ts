// The runner reads local main in the canonical checkout and queries remote main with ls-remote.
// It leaves the canonical checkout's branch refs and HEAD untouched. Removing a detached gate
// worktree updates the repository's worktree metadata.
import { existsSync } from "node:fs";

import { assertNotInterrupted, type Exec, git, gitOk } from "../lib/exec.ts";
import { readTrimmed, writeLines } from "../lib/files.ts";
import { type BusPaths, gateFailedFile } from "../state/paths.ts";
import type { BusContext } from "./context.ts";

const REMOTE_HEAD_TIMEOUT_MS = 25_000;

/** The exact commit local main points at. */
export function mainHead(exec: Exec, repo: string, main: string): Promise<string> {
  return git(exec, repo, ["rev-parse", "--verify", `refs/heads/${main}^{commit}`]);
}

/** Record `sha` as the last push, now. */
export function recordPush(context: BusContext, sha: string): void {
  writeLines(context.paths.lastPush, String(context.clock.now()));
  writeLines(context.paths.lastPushSha, sha);
}

/** The app remote's main SHA, or undefined when the remote has no such branch. */
export async function remoteMain(
  context: BusContext,
  signal = context.signal,
): Promise<string | undefined> {
  const { main, remote } = context.config.git;
  const line = await git(
    context.exec,
    context.app.repo,
    ["ls-remote", remote, `refs/heads/${main}`],
    {
      processGroup: true,
      ...(signal === undefined ? {} : { signal }),
      timeoutMs: REMOTE_HEAD_TIMEOUT_MS,
    },
  );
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

type Skip = "gate-failed" | "pushed";

/** Why `head` must not depart: it is the last pushed SHA, or its gate already failed. */
export function skipReason(paths: BusPaths, head: string): Skip | undefined {
  if (readTrimmed(paths.lastPushSha) === head) {
    return "pushed";
  }
  return existsSync(gateFailedFile(paths, head)) ? "gate-failed" : undefined;
}

export async function removeWorktree(
  context: Pick<BusContext, "app" | "exec">,
  work: string,
): Promise<void> {
  await gitOk(context.exec, context.app.repo, ["worktree", "remove", "--force", work]);
}
