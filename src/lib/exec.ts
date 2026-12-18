// Child processes for the bus. Only git, gh and sh (the gate commands) may be spawned; locks
// spawn flock in lock.ts.
import { spawn } from "node:child_process";
import { closeSync, constants, openSync } from "node:fs";

import { errnoCode } from "./files.ts";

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

function allowed(spec: ExecSpec): boolean {
  return ALLOWED.has(spec.command);
}

export const spawnExec: Exec = (spec) => {
  if (!allowed(spec)) {
    return Promise.reject(new ExecRefused(spec.command));
  }
  if (spec.processGroup === true && spec.signal?.aborted === true) {
    return Promise.resolve({ signal: "SIGTERM", status: null, stderr: "", stdout: "" });
  }
  const logFd =
    spec.logFile === undefined
      ? undefined
      : openSync(spec.logFile, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, 0o600);
  const output = logFd ?? "pipe";
  return new Promise((resolve) => {
    const group = spec.processGroup === true;
    const child = spawn(spec.command, [...spec.args], {
      cwd: spec.cwd,
      detached: group,
      stdio: ["ignore", output, output],
      // A timeout kills with SIGKILL, so SIGTERM and SIGINT always mean an outside stop.
      ...(spec.timeoutMs === undefined || group
        ? {}
        : { killSignal: "SIGKILL", timeout: spec.timeoutMs }),
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    let settled = false;
    let stopped:
      | { readonly signal: NodeJS.Signals; readonly detail: string; readonly timedOut: boolean }
      | undefined;
    const stopGroup = (signal: NodeJS.Signals, detail: string, timedOut = false): void => {
      if (settled || stopped !== undefined || child.pid === undefined) {
        return;
      }
      stopped = { detail, signal, timedOut };
      try {
        // Killing only git can leave its SSH transport holding the output pipes open.
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (errnoCode(error) !== "ESRCH") {
          child.kill("SIGKILL");
        }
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
      resolve({
        signal: stopped?.signal ?? signal,
        status: stopped === undefined ? status : null,
        stderr: Buffer.concat(stderr).toString("utf8") + extra + (stopped?.detail ?? ""),
        stdout: Buffer.concat(stdout).toString("utf8"),
        ...(timedOut ? { timedOut } : {}),
      });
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
    super(`${what} was stopped by a shutdown signal`);
    this.name = "Interrupted";
  }
}

/** Throw Interrupted when `result` was stopped by a shutdown signal. */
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

/** Run git and report only success. */
export async function gitOk(exec: Exec, cwd: string, args: readonly string[]): Promise<boolean> {
  return (await exec({ args: ["-C", cwd, ...args], command: "git" })).status === 0;
}
