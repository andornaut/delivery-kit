// Child processes for the bus. Only git, gh and sh (the gate commands) may be spawned; locks
// spawn flock in lock.ts.
import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, constants, openSync } from "node:fs";
import type { Writable } from "node:stream";

import { errnoCode } from "./values.ts";

export interface ExecSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  /** Append stdout and stderr to this file instead of capturing them. */
  readonly logFile?: string;
  /** Put a timed child and its transport in a separate process group. */
  readonly processGroup?: boolean;
  /** Cancel an independently grouped transport during runner shutdown. */
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  /**
   * Stop a process group with SIGTERM, then SIGKILL once this many milliseconds pass with any
   * process left in it. Without it, a stopped group gets SIGKILL at once. The group is stopped in the
   * same way when this process ends without stopping it, as by SIGKILL.
   */
  readonly killGraceMs?: number;
}

export interface ExecResult {
  /** Exit status, or null when the process was killed or could not start. */
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** The signal that ended the process, when one did. */
  readonly signal?: NodeJS.Signals | null;
  /** True only when `timeoutMs` elapsed and the process was killed for it. */
  readonly timedOut?: boolean;
}

export type Exec = (spec: ExecSpec) => Promise<ExecResult>;

const ALLOWED = new Set(["gh", "git", "sh"]);

class ExecRefused extends Error {
  constructor(command: string) {
    super(`refusing to spawn ${command}: not an allowed bus child process`);
    this.name = "ExecRefused";
  }
}

/** How often a stopped group is checked for remaining processes during its grace period. */
const GROUP_POLL_MS = 100;

/** Signal the process group led by `pid`; false when the group no longer exists. */
function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (errnoCode(error) === "ESRCH") {
      return false;
    }
    throw error;
  }
}

/**
 * How long a group is still watched after SIGKILL: a process in uninterruptible sleep exits only
 * once its system call returns.
 */
const KILLED_GROUP_WAIT_MS = 5_000;

/**
 * Resolve once the group led by `pid` is empty. After `graceMs` the group gets SIGKILL and is
 * watched for up to KILLED_GROUP_WAIT_MS more; it resolves then even with processes left.
 */
function reapGroup(pid: number, graceMs: number): Promise<void> {
  const deadline = Date.now() + graceMs;
  let killedDeadline: number | undefined;
  return new Promise((resolve) => {
    const check = (): void => {
      try {
        const left = (killedDeadline ?? deadline) - Date.now();
        if (!signalGroup(pid, 0) || (killedDeadline !== undefined && left <= 0)) {
          resolve();
          return;
        }
        if (killedDeadline === undefined && left <= 0) {
          signalGroup(pid, "SIGKILL");
          killedDeadline = Date.now() + KILLED_GROUP_WAIT_MS;
          setTimeout(check, GROUP_POLL_MS);
          return;
        }
        setTimeout(check, Math.min(GROUP_POLL_MS, left));
      } catch {
        // A group this runner may not signal is not its own; leave it.
        resolve();
      }
    };
    setTimeout(check, Math.min(GROUP_POLL_MS, graceMs));
  });
}

/**
 * Signal the whole group the child leads: stopping only git can leave its SSH transport holding
 * the output pipes open, and a gate step's own children must stop too. A group that cannot be
 * signalled leaves the child alone to signal.
 */
function signalChildGroup(child: ChildProcess, pid: number, signal: NodeJS.Signals): void {
  try {
    signalGroup(pid, signal);
  } catch {
    child.kill(signal);
  }
}

/** The descriptor that appends to `logFile`, created 0600 when missing. */
function openLog(logFile: string): number {
  return openSync(logFile, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, 0o600);
}

/**
 * Runs a command, `$2` and on, beside a guard in its process group. The guard waits for a line on
 * descriptor 3, which this process holds. Its end without a line means that this process is gone, and
 * then the guard stops the group, its own, with `$1` seconds between SIGTERM and SIGKILL. The kernel closes
 * the descriptor however this process ends, so no PID has to be recorded and proven later. The guard is
 * no child of the command.
 */
const GUARDED = `({
  read -r _ <&3 || { trap "" TERM; kill -s TERM 0; sleep "$1"; kill -s KILL 0; }
} >/dev/null 2>&1 &)
shift
exec "$@" 3<&-`;

export const spawnExec: Exec = (spec) => {
  if (!ALLOWED.has(spec.command)) {
    return Promise.reject(new ExecRefused(spec.command));
  }
  if (spec.processGroup === true && spec.signal?.aborted === true) {
    return Promise.resolve({ signal: "SIGTERM", status: null, stderr: "", stdout: "" });
  }
  const logFd = spec.logFile === undefined ? undefined : openLog(spec.logFile);
  const output = logFd ?? "pipe";
  return new Promise((resolve) => {
    const group = spec.processGroup === true;
    const guarded = group && spec.killGraceMs !== undefined;
    const command = guarded ? "sh" : spec.command;
    const args = guarded
      ? ["-c", GUARDED, "sh", String(spec.killGraceMs / 1000), spec.command, ...spec.args]
      : [...spec.args];
    const child = spawn(command, args, {
      cwd: spec.cwd,
      detached: group,
      stdio: ["ignore", output, output, ...(guarded ? (["pipe"] as const) : [])],
      // A timeout reports SIGKILL, so SIGTERM and SIGINT always mean an outside stop.
      ...(spec.timeoutMs === undefined || group
        ? {}
        : { killSignal: "SIGKILL", timeout: spec.timeoutMs }),
    });
    const guard = child.stdio[3] as Writable | null | undefined;
    // The guard may be gone already, with its group.
    guard?.on("error", () => undefined);
    child.once("exit", () => guard?.end("\n", () => guard.destroy()));
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    let settled = false;
    let stopped:
      | { readonly signal: NodeJS.Signals; readonly detail: string; readonly timedOut: boolean }
      | undefined;
    /** Settles once a stopped group with a grace period is empty or killed. */
    let reaped: Promise<void> | undefined;
    // `signal` is what the result reports: SIGTERM for a shutdown, SIGKILL for a timeout.
    const stopGroup = (signal: NodeJS.Signals, detail: string, timedOut = false): void => {
      if (settled || stopped !== undefined || child.pid === undefined) {
        return;
      }
      stopped = { detail, signal, timedOut };
      signalChildGroup(child, child.pid, spec.killGraceMs === undefined ? "SIGKILL" : "SIGTERM");
      if (spec.killGraceMs !== undefined) {
        reaped = reapGroup(child.pid, spec.killGraceMs);
      }
    };
    const abort = (): void => stopGroup("SIGTERM", "");
    const timeout =
      group && spec.timeoutMs !== undefined
        ? setTimeout(
            () =>
              stopGroup("SIGKILL", `\n${spec.command} timed out after ${spec.timeoutMs} ms`, true),
            spec.timeoutMs,
          )
        : undefined;
    const finish = (
      status: number | null,
      extra = "",
      signal: NodeJS.Signals | null = null,
    ): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      if (group) {
        spec.signal?.removeEventListener("abort", abort);
      }
      if (logFd !== undefined) {
        closeSync(logFd);
      }
      // Without a group, only Node's own timeout kills the child, with SIGKILL.
      const timedOut = group
        ? stopped?.timedOut === true
        : spec.timeoutMs !== undefined && child.killed && signal === "SIGKILL";
      const result: ExecResult = {
        signal: stopped?.signal ?? signal,
        status: stopped === undefined ? status : null,
        stderr: Buffer.concat(stderr).toString("utf8") + extra + (stopped?.detail ?? ""),
        stdout: Buffer.concat(stdout).toString("utf8"),
        ...(timedOut ? { timedOut } : {}),
      };
      // A stopped group's remaining processes, such as a container client, get their grace
      // period before the result returns.
      if (reaped === undefined) {
        resolve(result);
      } else {
        void reaped.then(() => resolve(result));
      }
    };
    child.once("error", (error) => finish(null, error.message));
    child.once("close", (status, signal) => finish(status, "", signal));
    if (group) {
      spec.signal?.addEventListener("abort", abort, { once: true });
      if (spec.signal?.aborted === true) {
        abort();
      }
    }
  });
};

/**
 * A child ended by SIGTERM or SIGINT was stopped from outside, by the runner's own shutdown
 * (the signal reaches the whole process group). It is not a failure of what it was doing.
 */
function interrupted(result: ExecResult): boolean {
  return result.signal === "SIGTERM" || result.signal === "SIGINT";
}

export class Interrupted extends Error {
  constructor(what: string) {
    super(`${what} was interrupted`);
    this.name = "Interrupted";
  }
}

/** Rethrow `error` when it is an Interrupted shutdown, so only other errors are handled. */
export function rethrowInterrupted(error: unknown): void {
  if (error instanceof Interrupted) {
    throw error;
  }
}

/** Throw Interrupted when `result` was stopped by SIGTERM or SIGINT. */
export function assertNotInterrupted(what: string, result: ExecResult): ExecResult {
  if (interrupted(result)) {
    throw new Interrupted(what);
  }
  return result;
}

/** Run git and return trimmed stdout, or throw with its diagnostic. */
export async function git(
  exec: Exec,
  cwd: string,
  args: readonly string[],
  options?: Pick<ExecSpec, "processGroup" | "signal" | "timeoutMs">,
): Promise<string> {
  const result = assertNotInterrupted(
    `git ${args[0] ?? ""}`,
    await exec({ args: ["-C", cwd, ...args], command: "git", ...options }),
  );
  if (result.status !== 0) {
    throw new GitError(args, result);
  }
  return result.stdout.trim();
}

class GitError extends Error {
  constructor(args: readonly string[], result: ExecResult) {
    const detail = result.stderr.trim() || `exit ${String(result.status)}`;
    super(`git ${args.join(" ")} failed: ${detail}`);
    this.name = "GitError";
  }
}
