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
  /** Give the child and its descendants a group that can be stopped together. */
  readonly processGroup?: boolean;
  /** Cancel an independently grouped transport during runner shutdown. */
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  /**
   * With processGroup, allow this long between SIGTERM and SIGKILL and install a guard
   * for runner death. Without a grace period, cancellation sends SIGKILL immediately.
   */
  readonly killGraceMs?: number;
}

export interface ExecResult {
  /** Exit status, or null when the process was killed or could not start. */
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Group stops report the cause (SIGTERM for shutdown, SIGKILL for timeout), not the final signal. */
  readonly signal?: NodeJS.Signals | null;
  /** Distinguishes a timeout from an unrelated SIGKILL. */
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
        // Stop polling if the group can no longer be probed or signalled.
        resolve();
      }
    };
    setTimeout(check, Math.min(GROUP_POLL_MS, graceMs));
  });
}

/**
 * Stopping Git alone can leave SSH holding the output pipes open. Gate commands
 * can also leave children running. Fall back to the child if signalling the group fails.
 */
function signalChildGroup(child: ChildProcess, pid: number, signal: NodeJS.Signals): void {
  try {
    signalGroup(pid, signal);
  } catch {
    child.kill(signal);
  }
}

function openLog(logFile: string): number {
  return openSync(logFile, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, 0o600);
}

/**
 * The guard shares the command's process group but not its lifetime. The runner writes a
 * newline to descriptor 3 when the child exits. EOF without a line means the runner died,
 * even by SIGKILL. The guard then stops its own group without relying on a saved PID.
 */
const GUARDED = `({
  read -r _ <&3 || { trap "" TERM; kill -s TERM 0; sleep "$1"; kill -s KILL 0; }
} >/dev/null 2>&1 &)
shift
exec "$@" 3<&-`;

function spawnChild(spec: ExecSpec, output: number | "pipe") {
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
    ...(spec.timeoutMs === undefined || group
      ? {}
      : { killSignal: "SIGKILL", timeout: spec.timeoutMs }),
  });
  const guard = child.stdio[3] as Writable | null | undefined;
  // The guard may be gone already, with its group.
  guard?.on("error", () => undefined);
  child.once("exit", () => guard?.end("\n", () => guard.destroy()));
  return { child, group };
}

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
    const { child, group } = spawnChild(spec, output);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    let settled = false;
    let stopped:
      | { readonly signal: NodeJS.Signals; readonly detail: string; readonly timedOut: boolean }
      | undefined;
    let reaped: Promise<void> | undefined;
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

/** Treat SIGTERM and SIGINT as interruptions regardless of who sent the signal. */
function interrupted(result: ExecResult): boolean {
  return result.signal === "SIGTERM" || result.signal === "SIGINT";
}

export class Interrupted extends Error {
  constructor(what: string) {
    super(`${what} was interrupted`);
    this.name = "Interrupted";
  }
}

/** Propagate interruptions so callers handle other errors separately. */
export function rethrowInterrupted(error: unknown): void {
  if (error instanceof Interrupted) {
    throw error;
  }
}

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
