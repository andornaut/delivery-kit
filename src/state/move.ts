// Take the state folder of a workspace to another folder. `.delivery-kit/` appears there in one step, by a
// rename, so it is always whole. After a copy from another filesystem it names the folder it came from until
// the old one is deleted, so a repeat after an interruption knows the old one as a leftover.
import {
  closeSync,
  cpSync,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";

import { fsyncDirectory, removeDurable } from "../lib/durable.ts";
import { readRecord, writeLines } from "../lib/files.ts";
import { holdLock, LockBusy, type LockHandle, lockHeld } from "../lib/lock.ts";
import { Refusal } from "../lib/problems.ts";
import { kitStateDir } from "../lib/project.ts";
import { errnoCode } from "../lib/values.ts";
import { busPaths, GATE_WORKTREE_NAME } from "./paths.ts";

/** The copy in progress, which a repeat starts again. */
const ARRIVING = ".arriving-delivery-kit";

const stateOf = (workspace: string): string => kitStateDir({ workspace });
const originFile = (workspace: string): string => join(stateOf(workspace), "moved-from");

/** Whether `workspace` has a state folder with contents. */
function hasState(workspace: string): boolean {
  const dir = stateOf(workspace);
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat === undefined) {
    return false;
  }
  if (!stat.isDirectory()) {
    throw new Refusal("state-conflict", `${dir} is not a folder`);
  }
  return readdirSync(dir).length > 0;
}

const active = (workspace: string): Refusal =>
  new Refusal("runner-active", `a runner is running in ${workspace}; stop it first`);

/** Whether there is state to move from `from` to `to`. Refuses what the move would refuse, and changes nothing. */
export function stateToMove(from: string, to: string): boolean {
  const [found, occupied] = [hasState(from), hasState(to)];
  for (const workspace of [from, to]) {
    if (lockHeld(busPaths(stateOf(workspace)).runnerLock)) {
      throw active(workspace);
    }
  }
  if (found && occupied && readRecord(originFile(to)) !== from) {
    throw new Refusal("state-conflict", `${stateOf(to)} has state of its own`);
  }
  return found;
}

function holdRunnerLock(workspace: string): LockHandle {
  try {
    return holdLock(busPaths(stateOf(workspace)).runnerLock, { nonBlocking: true });
  } catch (error) {
    throw error instanceof LockBusy ? active(workspace) : error;
  }
}

/** Git knows a gate worktree by its path, so one that moved could never be removed. */
function removeGateWorktrees(state: string): void {
  const projects = join(state, "projects");
  for (const project of existsSync(projects) ? readdirSync(projects) : []) {
    const bus = join(projects, project, "bus");
    for (const name of existsSync(bus) ? readdirSync(bus) : []) {
      if (GATE_WORKTREE_NAME.test(name)) {
        rmSync(join(bus, name), { force: true, recursive: true });
      }
    }
  }
}

/** Sync `dir` and everything in it. */
function fsyncTree(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      fsyncTree(path);
    } else if (entry.isFile()) {
      const fd = openSync(path, "r");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
  }
  fsyncDirectory(dir);
}

function copyState(from: string, to: string): void {
  const arriving = join(to, ARRIVING);
  rmSync(arriving, { force: true, recursive: true });
  // Retention goes by the times of the files.
  cpSync(stateOf(from), arriving, {
    preserveTimestamps: true,
    recursive: true,
    verbatimSymlinks: true,
  });
  writeLines(join(arriving, "moved-from"), from);
  fsyncTree(arriving);
  renameSync(arriving, stateOf(to));
  fsyncDirectory(to);
}

/**
 * Move the state that `stateToMove` found. The runner lock of `from` is held, and a rename takes it along, so
 * no runner starts on a part of the state. `rename` is replaced in tests.
 */
export function moveState(
  from: string,
  to: string,
  rename: (from: string, to: string) => void = renameSync,
): void {
  const lock = holdRunnerLock(from);
  try {
    if (!hasState(to)) {
      removeGateWorktrees(stateOf(from));
      try {
        rename(stateOf(from), stateOf(to));
        fsyncDirectory(to);
        fsyncDirectory(from);
        return;
      } catch (error) {
        if (errnoCode(error) !== "EXDEV") {
          throw error;
        }
      }
      copyState(from, to);
    }
    rmSync(stateOf(from), { force: true, recursive: true });
    fsyncDirectory(from);
  } finally {
    lock.release();
  }
}

/** Forget where the state of `to` came from, once `from` has none. */
export function endMove(from: string, to: string): void {
  if (existsSync(stateOf(to)) && readRecord(originFile(to)) === from) {
    removeDurable(originFile(to));
  }
}
