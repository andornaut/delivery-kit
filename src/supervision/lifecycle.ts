// Start the root's one runner, or stop it once every project is idle: through systemd when its unit
// is installed, else as a detached process.
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

import { sleepMs } from "../lib/clock.ts";
import { ensureDir, writeLines } from "../lib/files.ts";
import { type Problem, ProblemsError, Refusal } from "../lib/problems.ts";
import type { BusPaths } from "../state/paths.ts";
import { type RunnerUnit, startUnit, unitUp } from "./systemd.ts";

/** Default `runner stop --timeout`, in seconds. */
export const STOP_TIMEOUT_SECONDS = 900;
/** How long `runner start` waits for the runner to hold its lock and record runner.json. */
export const START_WAIT_SECONDS = 30;
/** How long a stop waits for the runner lock to be released. */
export const EXIT_WAIT_SECONDS = 150;
const POLL_MS = 1000;

/**
 * The summary each status poll needs: the root runner's lock and identity, and every project's
 * idleness and deployment receipt problems.
 */
export interface RunnerStatus {
  readonly runnerLockHeld: boolean;
  readonly identityStatus: string;
  readonly identity: Record<string, unknown> | null;
  readonly idle: boolean;
  readonly receiptProblems: readonly Problem[];
}

export interface Lifecycle {
  /** The read-only status report. */
  readonly status: () => RunnerStatus;
  readonly fileExists: (path: string) => boolean;
  /** Send a signal to a process. */
  readonly kill: (pid: number, signal: NodeJS.Signals) => void;
  /** Start the runner detached. */
  readonly spawnRunner: (spec: SpawnSpec) => StartedRunner;
  /** Epoch milliseconds. */
  readonly now: () => number;
  readonly sleep: (milliseconds: number) => Promise<void>;
}

/** A runner that was just started. */
interface StartedRunner {
  readonly pid: () => number;
  /** Whether it has already exited. */
  readonly exited: () => boolean;
  /** Keep a runner that exited from being started again. */
  readonly abandon: () => void;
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
  /** The root's installed systemd unit, or null without one. */
  readonly unit: RunnerUnit | null;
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
  /** The unreadable or invalid deployment receipts that refused the stop. */
  readonly problems: readonly Problem[];
  readonly warnings: readonly Problem[];
}

/**
 * Why a stop failed: the runner was not idle before the timeout (`not-idle`), no recorded PID holds
 * the runner identity (`identity`), the signalled runner kept its lock (`lock`), a deployment
 * receipt is unreadable or invalid (`receipts`), or systemd did not stop the unit (`unit`).
 */
export type StopFailure = "identity" | "lock" | "not-idle" | "receipts" | "unit";

/** The printed stop result with the failure, which is not printed; null when the stop succeeded. */
export type StopOutcome = StopResult & { readonly failure: StopFailure | null };

/** Poll for `condition` for up to EXIT_WAIT_SECONDS; whether it came true. */
async function waitFor(lifecycle: Lifecycle, condition: () => boolean): Promise<boolean> {
  const deadline = lifecycle.now() + EXIT_WAIT_SECONDS * 1000;
  for (;;) {
    if (condition()) {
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
 * Wait until the runner is idle, then send SIGTERM to the PID in runner.json, through systemd when
 * its unit runs that PID, and wait for the runner lock to be free. A unit without a runner that
 * holds the lock, such as one that waits to restart, is stopped too. On a timeout, or when
 * the PID no longer holds the runner identity, the runner is left untouched. An unreadable or
 * invalid deployment receipt refuses the stop immediately, also when no runner runs.
 */
export async function stopRunner(
  lifecycle: Lifecycle,
  target: Target,
  timeoutSeconds: number = STOP_TIMEOUT_SECONDS,
): Promise<StopOutcome> {
  const { paths, unit } = target;
  const result = (
    fields: Omit<StopOutcome, "failure" | "problems" | "schema" | "warnings"> &
      Partial<Pick<StopOutcome, "failure" | "problems">>,
  ): StopOutcome => ({ failure: null, problems: [], schema: 1, warnings: [], ...fields });
  const deadline = lifecycle.now() + timeoutSeconds * 1000;
  let report = lifecycle.status();
  for (;;) {
    const blockers = report.receiptProblems;
    if (blockers.length > 0) {
      return result({
        failure: "receipts",
        method: "none",
        pid: report.runnerLockHeld ? recordedPid(paths) : null,
        problems: blockers,
        stopped: false,
      });
    }
    if (!report.runnerLockHeld || report.idle) {
      break;
    }
    if (lifecycle.now() >= deadline) {
      return result({
        failure: "not-idle",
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
  if (!report.runnerLockHeld) {
    let stopped = true;
    if (unit !== null && unitUp(unit.state())) {
      unit.stop();
      stopped = await waitFor(lifecycle, () => !unitUp(unit.state()));
    }
    return result({ failure: stopped ? null : "unit", method: "none", pid: null, stopped });
  }
  if (pid === null || !holdsIdentity(report, pid)) {
    return result({ failure: "identity", method: "none", pid, stopped: false });
  }
  if (unit?.state().mainPid === pid) {
    // systemd would start a runner again that only got a signal.
    unit.stop();
  } else {
    try {
      lifecycle.kill(pid, "SIGTERM");
    } catch {
      // It exited between the check and the signal; the lock check below decides.
    }
  }
  const freed = await waitFor(lifecycle, () => !lifecycle.status().runnerLockHeld);
  return result({
    failure: freed ? null : "lock",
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

/**
 * Throw a Refusal while the root lock is held, and a ProblemsError when a deployment receipt is
 * unreadable or invalid or the root check reports a problem. Otherwise start the root's systemd unit,
 * or without one spawn the given CLI detached. Resolve once the held lock and a
 * current runner.json record attest startup, within START_WAIT_SECONDS.
 */
export async function startRunner(
  lifecycle: Lifecycle,
  target: Target & {
    /** The root check: the problems `check` reports for every project and the root. */
    readonly check: () => readonly Problem[];
    /** The complete `--notify` set, recorded for later starts by systemd. */
    readonly notify: readonly string[];
    readonly spawn: Omit<SpawnSpec, "output">;
  },
): Promise<StartResult> {
  const { paths, unit } = target;
  const report = lifecycle.status();
  if (report.runnerLockHeld) {
    throw new Refusal("runner-active", "the root runner is already running; nothing started");
  }
  const blockers = report.receiptProblems;
  if (blockers.length > 0) {
    throw new ProblemsError(blockers);
  }
  const problems = target.check();
  if (problems.length > 0) {
    throw new ProblemsError(problems);
  }
  if (!lifecycle.fileExists(target.spawn.cliPath)) {
    throw new Error(`${target.spawn.cliPath} is missing`);
  }
  ensureDir(paths.dir);
  writeLines(paths.runnerNotify, ...target.notify);
  const child =
    unit === null
      ? lifecycle.spawnRunner({ ...target.spawn, output: paths.runnerOut })
      : startUnit(unit);
  // Quoted: the name of a unit has backslashes.
  const output = unit === null ? paths.runnerOut : `journalctl --user -u '${unit.name}'`;
  const deadline = lifecycle.now() + START_WAIT_SECONDS * 1000;
  for (;;) {
    const report = lifecycle.status();
    const pid = recordedPid(paths);
    const up =
      report.runnerLockHeld && pid !== null && holdsIdentity(report, pid) && child.pid() === pid;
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
      child.abandon();
      throw new Error(`the runner exited during startup; see ${output}`);
    }
    if (lifecycle.now() >= deadline) {
      throw new Error(`the runner did not come up within ${START_WAIT_SECONDS} s; see ${output}`);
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
        return { abandon: () => undefined, exited: () => exited, pid: () => child.pid ?? -1 };
      } finally {
        closeSync(output);
      }
    },
    status,
  };
}
