// Start the root's one detached runner, or signal it once every app is idle.
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

import { sleepMs } from "../lib/clock.ts";
import { ensureDir } from "../lib/files.ts";
import { type Problem, problemText } from "../lib/problems.ts";
import type { BusPaths } from "../state/paths.ts";

/** Default `runner stop --timeout`, in seconds. */
export const STOP_TIMEOUT_SECONDS = 900;
/** How long `runner start` waits for the runner to hold its locks and record runner.json. */
export const START_WAIT_SECONDS = 30;
/** How long a stop waits for both runner locks to be released. */
export const EXIT_WAIT_SECONDS = 150;
const POLL_MS = 1000;

/**
 * The summary each status poll needs: the root runner's locks and identity, and every app's
 * idleness.
 */
export interface RunnerStatus {
  readonly runnerLockHeld: boolean;
  readonly loopLockHeld: boolean;
  readonly identityStatus: string;
  readonly identity: Record<string, unknown> | null;
  readonly idle: boolean;
  readonly deploymentReceiptBlockers: readonly Problem[];
}

export interface Lifecycle {
  /** The read-only status report. */
  readonly status: () => RunnerStatus;
  readonly fileExists: (path: string) => boolean;
  /** Send a signal to a process. */
  readonly kill: (pid: number, signal: NodeJS.Signals) => void;
  /** Start the runner detached; its PID, and a check for whether it has already exited. */
  readonly spawnRunner: (spec: SpawnSpec) => { readonly pid: number; exited(): boolean };
  /** Epoch milliseconds. */
  readonly now: () => number;
  readonly sleep: (milliseconds: number) => Promise<void>;
}

interface SpawnSpec {
  readonly node: string;
  readonly cliPath: string;
  /** The CLI arguments: `runner run` and its options. */
  readonly args: readonly string[];
  readonly cwd: string;
  /** runner.out in the root state: the runner's stdout and stderr are appended here. */
  readonly output: string;
  readonly env: NodeJS.ProcessEnv;
}

/** The root runner's state paths. */
export interface Target {
  readonly paths: BusPaths;
}

function running(report: RunnerStatus): boolean {
  return report.runnerLockHeld || report.loopLockHeld;
}

/** The PID runner.json records, or null when it is absent or unreadable. */
function recordedPid(paths: BusPaths): number | null {
  try {
    const value = JSON.parse(readFileSync(paths.runnerJson, "utf8")) as { pid?: unknown };
    return Number.isSafeInteger(value.pid) && (value.pid as number) > 0
      ? (value.pid as number)
      : null;
  } catch {
    return null;
  }
}

/**
 * Whether `pid` still holds the runner identity: runner.lock is held with the token
 * runner.json records (identityStatus `current`), and that identity names `pid`.
 */
function holdsIdentity(report: RunnerStatus, pid: number): boolean {
  return report.identityStatus === "current" && report.identity?.pid === pid;
}

interface StopResult {
  readonly schema: 1;
  readonly pid: number | null;
  readonly method: "signal" | "none";
  readonly stopped: boolean;
  readonly locksFree: boolean;
  /** The unreadable or invalid deployment receipts that refused the stop. */
  readonly problems: readonly Problem[];
  readonly warnings: readonly Problem[];
}

/**
 * Why a stop failed: the runner was not idle before the timeout (`not-idle`), no recorded PID holds
 * the runner identity (`identity`), the signalled runner kept its locks (`locks`), or a deployment
 * receipt is unreadable or invalid (`receipts`).
 */
export type StopFailure = "identity" | "locks" | "not-idle" | "receipts";

/** The printed stop result with the failure, which is not printed; null when the stop succeeded. */
export type StopOutcome = StopResult & { readonly failure: StopFailure | null };

/** Poll until both locks are free or the deadline passes; whether they are free. */
async function locksFreed(lifecycle: Lifecycle, deadline: number): Promise<boolean> {
  for (;;) {
    if (!running(lifecycle.status())) {
      return true;
    }
    if (lifecycle.now() >= deadline) {
      return false;
    }
    // eslint-disable-next-line no-await-in-loop
    await lifecycle.sleep(POLL_MS);
  }
}

/**
 * Wait until the runner is idle, then send SIGTERM to the PID in runner.json, and wait for both
 * locks to be free. On a timeout, or when the PID no longer holds the runner identity, the runner
 * is left untouched. An unreadable or invalid deployment receipt refuses the stop immediately,
 * including when both locks are already free.
 */
export async function stopRunner(
  lifecycle: Lifecycle,
  target: Target,
  timeoutSeconds: number = STOP_TIMEOUT_SECONDS,
): Promise<StopOutcome> {
  const { paths } = target;
  const result = (
    fields: Omit<StopOutcome, "failure" | "problems" | "schema" | "warnings"> &
      Partial<Pick<StopOutcome, "failure" | "problems">>,
  ): StopOutcome => ({ failure: null, problems: [], schema: 1, warnings: [], ...fields });
  const deadline = lifecycle.now() + timeoutSeconds * 1000;
  let report = lifecycle.status();
  for (;;) {
    const blockers = report.deploymentReceiptBlockers;
    if (blockers.length > 0) {
      return result({
        failure: "receipts",
        locksFree: !running(report),
        method: "none",
        pid: running(report) ? recordedPid(paths) : null,
        problems: blockers,
        stopped: false,
      });
    }
    if (!running(report) || report.idle) {
      break;
    }
    if (lifecycle.now() >= deadline) {
      return result({
        failure: "not-idle",
        locksFree: false,
        method: "none",
        pid: recordedPid(paths),
        stopped: false,
      });
    }
    // eslint-disable-next-line no-await-in-loop
    await lifecycle.sleep(POLL_MS);
    report = lifecycle.status();
  }
  const pid = recordedPid(paths);
  if (!running(report)) {
    return result({ locksFree: true, method: "none", pid: null, stopped: true });
  }
  if (pid === null || !holdsIdentity(report, pid)) {
    return result({ failure: "identity", locksFree: false, method: "none", pid, stopped: false });
  }
  try {
    lifecycle.kill(pid, "SIGTERM");
  } catch {
    // It exited between the check and the signal; the lock check below decides.
  }
  const freed = await locksFreed(lifecycle, lifecycle.now() + EXIT_WAIT_SECONDS * 1000);
  return result({
    failure: freed ? null : "locks",
    locksFree: freed,
    method: "signal",
    pid,
    stopped: freed,
  });
}

interface StartResult {
  readonly schema: 1;
  readonly started: true;
  readonly pid: number;
  readonly method: "spawn";
  readonly status: {
    readonly running: boolean;
    readonly idle: boolean;
  };
}

export class StartRefused extends Error {
  /** True when the root runner is already running. */
  readonly running: boolean;
  /** The root check problems that refused startup, if any. */
  readonly problems: readonly Problem[];
  constructor(message: string, running = false, problems: readonly Problem[] = []) {
    super(message);
    this.running = running;
    this.problems = problems;
  }
}

/**
 * Refuse startup while either root lock is held, when a deployment receipt is unreadable or
 * invalid, or when the root check reports a problem. Spawn the given CLI detached. Resolve once
 * both locks and a current runner.json record attest startup, within START_WAIT_SECONDS.
 */
export async function startRunner(
  lifecycle: Lifecycle,
  target: Target & {
    /** The root check: the problems `check` reports for every app and the root. */
    readonly check: () => readonly Problem[];
    readonly spawn: Omit<SpawnSpec, "output">;
  },
): Promise<StartResult> {
  const { paths } = target;
  const report = lifecycle.status();
  if (running(report)) {
    throw new StartRefused("the root runner is already running; nothing started", true);
  }
  const blockers = report.deploymentReceiptBlockers;
  if (blockers.length > 0) {
    throw new StartRefused(
      `cannot verify deployment receipts; ${blockers.map(problemText).join("; ")}`,
    );
  }
  const problems = target.check();
  if (problems.length > 0) {
    throw new StartRefused("the root check reported problems; nothing started", false, problems);
  }
  if (!lifecycle.fileExists(target.spawn.cliPath)) {
    throw new StartRefused(`${target.spawn.cliPath} is missing`);
  }
  const child = lifecycle.spawnRunner({ ...target.spawn, output: paths.runnerOut });
  const deadline = lifecycle.now() + START_WAIT_SECONDS * 1000;
  for (;;) {
    const report = lifecycle.status();
    const pid = recordedPid(paths);
    const up =
      report.runnerLockHeld &&
      report.loopLockHeld &&
      pid !== null &&
      holdsIdentity(report, pid) &&
      child.pid === pid;
    if (up) {
      return {
        method: "spawn",
        pid,
        schema: 1,
        started: true,
        status: { idle: report.idle, running: true },
      };
    }
    if (child.exited()) {
      throw new StartRefused(`the runner exited during startup; see ${paths.runnerOut}`);
    }
    if (lifecycle.now() >= deadline) {
      throw new StartRefused(
        `the runner did not come up within ${START_WAIT_SECONDS} s; see ${paths.runnerOut}`,
      );
    }
    // eslint-disable-next-line no-await-in-loop
    await lifecycle.sleep(POLL_MS);
  }
}

/** The production seams, with `status` reporting the root runner. */
export function systemLifecycle(status: () => RunnerStatus): Lifecycle {
  return {
    fileExists: existsSync,
    kill: (pid, signal) => process.kill(pid, signal),
    now: () => Date.now(),
    sleep: (milliseconds) => sleepMs(milliseconds),
    spawnRunner(spec) {
      ensureDir(dirname(spec.output));
      const output = openSync(spec.output, "a", 0o600);
      try {
        const child = spawn(spec.node, [spec.cliPath, ...spec.args], {
          cwd: spec.cwd,
          detached: true,
          env: spec.env,
          stdio: ["ignore", output, output],
        });
        let exited = false;
        child.once("exit", () => {
          exited = true;
        });
        child.once("error", () => {
          exited = true;
        });
        child.unref();
        return { exited: () => exited, pid: child.pid ?? -1 };
      } finally {
        closeSync(output);
      }
    },
    status,
  };
}
