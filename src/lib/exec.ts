// Child processes for the bus. Only git, docker, gh and the game's own Wrangler (run by this
// Node binary from the game's node_modules) may be spawned; locks spawn flock in lock.ts.
import { spawn } from "node:child_process";
import { closeSync, constants, openSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";

interface BinaryStdout {
  /** The caller owns the exclusively opened file and its lifetime. */
  readonly file: FileHandle;
  readonly maxBytes: number;
}

export interface ExecSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  /** Append stdout and stderr to this file instead of capturing them. */
  readonly logFile?: string;
  readonly timeoutMs?: number;
  /** Stream raw gh stdout to the open file. Requires a deadline and no logFile. */
  readonly binaryStdout?: BinaryStdout;
}

export interface ExecResult {
  /** Exit status, or null when the process was killed or could not start. */
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** The signal that ended the process, when one did. */
  readonly signal?: NodeJS.Signals | null;
}

export type Exec = (spec: ExecSpec) => Promise<ExecResult>;

export const WRANGLER_ENTRY = "node_modules/wrangler/bin/wrangler.js";
const ALLOWED = new Set(["docker", "gh", "git"]);

class ExecRefused extends Error {
  constructor(command: string) {
    super(`refusing to spawn ${command}: not an allowed bus child process`);
    this.name = "ExecRefused";
  }
}

function allowed(spec: ExecSpec): boolean {
  if (ALLOWED.has(spec.command)) {
    return true;
  }
  return spec.command === process.execPath && spec.args[0] === WRANGLER_ENTRY;
}

/** Stream at most one pipe chunk at a time and bound stderr independently. */
async function spawnBinary(spec: ExecSpec, output: BinaryStdout): Promise<ExecResult> {
  const { timeoutMs } = spec;
  if (
    spec.command !== "gh" ||
    spec.logFile !== undefined ||
    timeoutMs === undefined ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    !Number.isSafeInteger(output.maxBytes) ||
    output.maxBytes <= 0
  ) {
    throw new Error("binary stdout requires gh, an explicit timeout and a positive byte limit");
  }

  const child = spawn(spec.command, [...spec.args], {
    cwd: spec.cwd,
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: timeoutMs,
  });
  const stderr = Buffer.alloc(8192);
  let captured = 0;
  child.stderr.on("data", (chunk: Buffer) => {
    captured += chunk.copy(stderr, captured);
  });
  // Spawn failures also emit close. Wait for that boundary before handing the file back.
  child.on("error", () => undefined);
  const closed = new Promise<ExecResult>((resolve) => {
    child.once("close", (status, signal) =>
      resolve({ signal, status, stderr: stderr.toString("utf8", 0, captured), stdout: "" }),
    );
  });
  try {
    let bytes = 0;
    // The pipe pauses while a chunk is written. writeFile handles partial writes.
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      bytes += chunk.length;
      if (bytes > output.maxBytes) {
        throw new Error("GitHub artifact download exceeded its byte limit");
      }
      await output.file.writeFile(chunk);
    }
  } catch (error) {
    child.kill("SIGKILL");
    await closed;
    throw error;
  }
  return closed;
}

export const spawnExec: Exec = (spec) => {
  if (!allowed(spec)) {
    return Promise.reject(new ExecRefused(spec.command));
  }
  if (spec.binaryStdout !== undefined) {
    return spawnBinary(spec, spec.binaryStdout);
  }
  const logFd =
    spec.logFile === undefined
      ? undefined
      : openSync(spec.logFile, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, 0o600);
  const output = logFd ?? "pipe";
  return new Promise((resolve) => {
    const child = spawn(spec.command, [...spec.args], {
      cwd: spec.cwd,
      stdio: ["ignore", output, output],
      // A timeout kills with SIGKILL, so SIGTERM and SIGINT always mean an outside stop.
      ...(spec.timeoutMs === undefined ? {} : { killSignal: "SIGKILL", timeout: spec.timeoutMs }),
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    let settled = false;
    const finish = (
      status: number | null,
      extra = "",
      signal: NodeJS.Signals | null = null,
    ): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (logFd !== undefined) {
        closeSync(logFd);
      }
      resolve({
        signal,
        status,
        stderr: Buffer.concat(stderr).toString("utf8") + extra,
        stdout: Buffer.concat(stdout).toString("utf8"),
      });
    };
    child.once("error", (error) => finish(null, error.message));
    child.once("close", (status, signal) => finish(status, "", signal));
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
export async function git(exec: Exec, cwd: string, args: readonly string[]): Promise<string> {
  const result = assertNotInterrupted(
    `git ${args[0] ?? ""}`,
    await exec({ args: ["-C", cwd, ...args], command: "git" }),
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
