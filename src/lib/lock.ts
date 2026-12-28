// Locks are those of flock(2), on an open file description this process owns.
//
// On macOS open(2) takes the lock; see tryOnMac. Elsewhere the process opens the lock file and
// passes that descriptor to `flock FD` from util-linux as its fd 3. flock(2) locks belong to the
// open file description, so the lock stays held after the flock child exits and is released when
// this process closes its descriptor or exits. That is the same lock a shell takes with
// `exec 9>file; flock 9`, so the two exclude each other. Node opens files close-on-exec, so spawned
// children never inherit a lock.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, constants, openSync } from "node:fs";
import { setTimeout } from "node:timers/promises";

import { Interrupted } from "./exec.ts";
import { errnoCode } from "./values.ts";

interface LockOptions {
  /** Fail with LockBusy instead of waiting when another holder has the lock. */
  readonly nonBlocking?: boolean;
  /** Fail with LockBusy after waiting this many seconds. Ignored when nonBlocking. */
  readonly timeoutSeconds?: number;
  /**
   * Open the lock file read-only and never create it; a missing file fails with LockMissing.
   * flock(2) works on a read-only descriptor, so this locks files in read-only trees.
   */
  readonly readOnly?: boolean;
}

export interface LockHandle {
  readonly path: string;
  /** Release the lock. Idempotent. */
  release(): void;
}

export class LockBusy extends Error {
  readonly path: string;

  constructor(path: string) {
    super(`${path}: lock is held by another process`);
    this.name = "LockBusy";
    this.path = path;
  }
}

class LockError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = "LockError";
    this.path = path;
  }
}

class LockMissing extends LockError {
  constructor(path: string) {
    super(path, "lock file does not exist");
    this.name = "LockMissing";
  }
}

// flock exits with this code when -n or -w fails, distinguishing contention from errors.
const CONFLICT_EXIT = 75;
const LOCK_FD = "3";

function flockArgs(options: LockOptions): string[] {
  const args = ["-x", "-E", String(CONFLICT_EXIT)];
  if (options.nonBlocking === true) {
    args.push("-n");
  } else if (options.timeoutSeconds !== undefined) {
    args.push("-w", String(options.timeoutSeconds));
  }
  args.push(LOCK_FD);
  return args;
}

function openLockFile(path: string, options: LockOptions, extra = 0): number {
  if (options.readOnly !== true) {
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND;
    return openSync(path, flags | extra, 0o600);
  }
  try {
    return openSync(path, constants.O_RDONLY | extra);
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT") {
      throw new LockMissing(path);
    }
    // Another holder, for tryOnMac.
    if (code === "EAGAIN") {
      throw error;
    }
    throw new LockError(path, `cannot open (${code ?? "error"})`);
  }
}

function handle(path: string, fd: number): LockHandle {
  let open = true;
  return {
    path,
    release(): void {
      if (open) {
        open = false;
        closeSync(fd);
      }
    },
  };
}

/** How the flock child ended. */
interface Ended {
  readonly detail: string;
  readonly signal: NodeJS.Signals | null;
  readonly status: number | null;
}

function settle(path: string, fd: number, { detail, signal, status }: Ended): LockHandle {
  if (status === 0) {
    return handle(path, fd);
  }
  closeSync(fd);
  if (status === CONFLICT_EXIT) {
    throw new LockBusy(path);
  }
  // A shutdown signal to the whole process group reaches this child too.
  if (signal === "SIGTERM" || signal === "SIGINT") {
    throw new Interrupted(`flock of ${path}`);
  }
  throw new LockError(path, `flock failed (${detail || `status ${String(status)}`})`);
}

const isMac = process.platform === "darwin";
/** The flag of open(2) on macOS that takes an exclusive lock, which Node.js does not name. */
const O_EXLOCK = 0x20;
/** How often a wait on macOS tries again: a waiting open(2) could not be ended. */
const RETRY_MS = 50;

/** One try on macOS: the lock, or null while a wait that began at `started` has time left. */
function tryOnMac(path: string, options: LockOptions, started: number): LockHandle | null {
  const { nonBlocking, timeoutSeconds = Infinity } = options;
  try {
    return handle(path, openLockFile(path, options, O_EXLOCK | constants.O_NONBLOCK));
  } catch (error) {
    if (errnoCode(error) !== "EAGAIN") {
      throw error;
    }
    if (nonBlocking === true || performance.now() - started >= timeoutSeconds * 1000) {
      throw new LockBusy(path);
    }
    return null;
  }
}

function holdOnMac(path: string, options: LockOptions): LockHandle {
  const started = performance.now();
  let lock = tryOnMac(path, options, started);
  while (lock === null) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_MS);
    lock = tryOnMac(path, options, started);
  }
  return lock;
}

async function holdOnMacAsync(path: string, options: LockOptions): Promise<LockHandle> {
  const started = performance.now();
  let lock = tryOnMac(path, options, started);
  while (lock === null) {
    // eslint-disable-next-line no-await-in-loop
    await setTimeout(RETRY_MS);
    lock = tryOnMac(path, options, started);
  }
  return lock;
}

/** Acquire an exclusive lock, blocking the event loop while waiting. */
export function holdLock(path: string, options: LockOptions = {}): LockHandle {
  if (isMac) {
    return holdOnMac(path, options);
  }
  const fd = openLockFile(path, options);
  const result = spawnSync("flock", flockArgs(options), {
    stdio: ["ignore", "ignore", "pipe", fd],
  });
  const detail = result.error?.message ?? result.stderr.toString("utf8").trim();
  const status = result.error === undefined ? result.status : null;
  return settle(path, fd, { detail, signal: result.signal, status });
}

/** True when another holder has the lock; never creates the file, and a missing file is free. */
export function lockHeld(path: string): boolean {
  try {
    holdLock(path, { nonBlocking: true, readOnly: true }).release();
    return false;
  } catch (error) {
    if (error instanceof LockMissing) {
      return false;
    }
    if (error instanceof LockBusy) {
      return true;
    }
    throw error;
  }
}

/** Acquire an exclusive lock without blocking the event loop while waiting. */
export function holdLockAsync(path: string, options: LockOptions = {}): Promise<LockHandle> {
  if (isMac) {
    return holdOnMacAsync(path, options);
  }
  const fd = openLockFile(path, options);
  return new Promise((resolve, reject) => {
    const child = spawn("flock", flockArgs(options), { stdio: ["ignore", "ignore", "pipe", fd] });
    const stderr: Buffer[] = [];
    let done = false;
    const finish = (ended: Ended): void => {
      if (done) {
        return;
      }
      done = true;
      try {
        resolve(settle(path, fd, ended));
      } catch (failure) {
        reject(failure as Error);
      }
    };
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", (error) => finish({ detail: error.message, signal: null, status: null }));
    child.once("close", (status, signal) =>
      finish({ detail: Buffer.concat(stderr).toString("utf8").trim(), signal, status }),
    );
  });
}

/** Run the synchronous `fn` while holding the lock. */
export function withLock<T>(path: string, fn: () => T, options: LockOptions = {}): T {
  const lock = holdLock(path, options);
  try {
    return fn();
  } finally {
    lock.release();
  }
}
