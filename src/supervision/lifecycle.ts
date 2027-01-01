// Start the workspace's one runner, or stop it once every project is idle: through the service manager when
// its service is installed, else as a detached process.
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { dirname } from "node:path";

import { sleepMs } from "../lib/clock.ts";
import { ensureDir, writeLines } from "../lib/files.ts";
import { type Problem, ProblemsError, Refusal } from "../lib/problems.ts";
import type { BusPaths } from "../state/paths.ts";
import type { RunnerService } from "./service.ts";

/** Default `runner stop --timeout`, in seconds. */
export const STOP_TIMEOUT_SECONDS = 900;
/** How long `runner start` waits for the runner to hold its lock and record runner.json. */
export const START_WAIT_SECONDS = 30;
/** How long a stop waits for the runner lock to be released and the service to be stopped. */
export const EXIT_WAIT_SECONDS = 150;
const POLL_MS = 1000;

/**
 * The summary each status poll needs: whether the runner lock is held, the PID and recipients of the
 * runner whose identity is current, and every project's idleness and deployment receipt problems.
 */
export interface RunnerStatus {
  readonly running: boolean;
  /** Null unless runner.lock is held with the token that runner.json records beside this PID. */
  readonly pid: number | null;
  readonly notify: readonly string[] | null;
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
  /** Keep a runner that exited from being started again; resolves once a next start can follow. */
  readonly abandon: () => Promise<void>;
}

interface SpawnSpec {
  readonly node: string;
  readonly cliPath: string;
  /** The CLI arguments: `runner run` and its options. */
  readonly args: readonly string[];
  readonly cwd: string;
  /** runner.out in the workspace state: the runner's stdout and stderr are appended here. */
  readonly output: string;
  readonly env: NodeJS.ProcessEnv;
}

/** The workspace runner's state paths and service. */
export interface Target {
  readonly paths: BusPaths;
  /** The workspace's installed service, or null without one. */
  readonly service: RunnerService | null;
}

interface StopResult {
  readonly schema: 2;
  /** Null when no runner ran, or when the one that holds the lock is not identified. */
  readonly pid: number | null;
  readonly stopped: boolean;
  /** The unreadable or invalid deployment receipts that refused the stop. */
  readonly problems: readonly Problem[];
}

/**
 * Why a stop failed: the runner was not idle before the timeout (`not-idle`), the holder of
 * the lock is not identified (`identity`), the signalled runner kept its lock (`lock`), a deployment
 * receipt is unreadable or invalid (`receipts`), or the service manager did not stop the service (`service`).
 */
type StopFailure = "identity" | "lock" | "not-idle" | "receipts" | "service";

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
 * Wait until the runner is idle, then send SIGTERM to the PID of its current identity, through the service
 * manager when its service runs that PID. A service that is not stopped is stopped in any case, since it
 * would start a runner again. Wait for the runner lock to be free and the service to be stopped. On a
 * timeout, or when the holder of the lock is not identified, the runner is left untouched. An unreadable or
 * invalid deployment receipt refuses the stop immediately, also when no runner runs. `onBusy` is called
 * once, when the wait for an idle runner begins.
 */
export async function stopRunner(
  lifecycle: Lifecycle,
  target: Target,
  timeoutSeconds: number = STOP_TIMEOUT_SECONDS,
  onBusy: () => void = () => undefined,
): Promise<StopOutcome> {
  const { service } = target;
  const result = (
    failure: StopFailure | null,
    pid: number | null,
    problems: readonly Problem[] = [],
  ): StopOutcome => ({ failure, pid, problems, schema: 2, stopped: failure === null });
  const deadline = lifecycle.now() + timeoutSeconds * 1000;
  let report = lifecycle.status();
  let waiting = false;
  for (;;) {
    const blockers = report.receiptProblems;
    if (blockers.length > 0) {
      return result("receipts", report.pid, blockers);
    }
    if (!report.running || report.idle) {
      break;
    }
    if (lifecycle.now() >= deadline) {
      return result("not-idle", report.pid);
    }
    if (!waiting) {
      waiting = true;
      onBusy();
    }
    // eslint-disable-next-line no-await-in-loop
    await lifecycle.sleep(POLL_MS);
    report = lifecycle.status();
  }
  const { pid } = report;
  if (report.running && pid === null) {
    return result("identity", null);
  }
  const before = service?.state();
  if (before !== undefined && before.activity !== "stopped") {
    // Also beside a detached runner: the service manager would start its own once the lock is free.
    service?.stop();
  }
  if (pid !== null && before?.pid !== pid) {
    try {
      lifecycle.kill(pid, "SIGTERM");
    } catch {
      // It exited between the check and the signal; the lock check below decides.
    }
  }
  const lockHeld = () => lifecycle.status().running;
  const stopped = await waitFor(
    lifecycle,
    () => !lockHeld() && (service === null || service.state().activity === "stopped"),
  );
  return result(stopped ? null : lockHeld() ? "lock" : "service", pid);
}

function startService(
  lifecycle: Lifecycle,
  service: RunnerService,
  warn?: (text: string) => void,
): StartedRunner {
  const exited = service.start(warn);
  return {
    abandon: async () => {
      service.stop();
      await waitFor(lifecycle, () => service.state().activity === "stopped");
    },
    exited,
    pid: () => service.state().pid ?? -1,
  };
}

interface StartResult {
  readonly schema: 2;
  /** Whether this start started the runner; false when it already ran. */
  readonly started: boolean;
  /** The process that holds the runner lock under a current identity. */
  readonly pid: number;
  readonly warnings: readonly Problem[];
}

const recipients = (notify: readonly string[]): string =>
  [...new Set(notify)].sort().join(", ") || "nobody";

/** The warning that the running runner notifies other addresses than the `given` ones. */
function notifyWarnings(recorded: readonly string[], given: readonly string[]): Problem[] {
  const [notified, asked] = [recipients(recorded), recipients(given)];
  return notified === asked
    ? []
    : [
        {
          code: "notify-different",
          message:
            `the running runner notifies ${notified}, not ${asked}; ` +
            "to change it, run runner stop, then runner start",
        },
      ];
}

/**
 * Report a runner that already runs under a current identity, before any check. Throw a Refusal while
 * another holder has the workspace lock, and a ProblemsError when a deployment receipt is
 * unreadable or invalid or the workspace check reports a problem. Otherwise start the workspace's installed service,
 * or without one spawn the given CLI detached. Resolve once the held lock and a
 * current runner.json record attest startup, within START_WAIT_SECONDS.
 */
export async function startRunner(
  lifecycle: Lifecycle,
  target: Target & {
    /** The workspace check: the problems `check` reports for every project and the workspace. */
    readonly check: () => readonly Problem[];
    /** The complete `--notify` set, recorded for later starts by the service manager. */
    readonly notify: readonly string[];
    readonly spawn: Omit<SpawnSpec, "output">;
    /** Gets what the service manager says although the start succeeded. */
    readonly warn?: (text: string) => void;
  },
): Promise<StartResult> {
  const { paths, service } = target;
  const report = lifecycle.status();
  if (report.pid !== null) {
    const warnings = notifyWarnings(report.notify ?? [], target.notify);
    return { pid: report.pid, schema: 2, started: false, warnings };
  }
  if (report.running) {
    throw new Refusal(
      "runner-active",
      "the runner lock is held, but runner.json does not identify its holder; nothing started",
    );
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
    service === null
      ? lifecycle.spawnRunner({ ...target.spawn, output: paths.runnerOut })
      : startService(lifecycle, service, target.warn);
  const output = service?.log ?? paths.runnerOut;
  const deadline = lifecycle.now() + START_WAIT_SECONDS * 1000;
  for (;;) {
    const report = lifecycle.status();
    const { pid } = report;
    if (pid !== null && child.pid() === pid) {
      return { pid, schema: 2, started: true, warnings: [] };
    }
    if (child.exited()) {
      // eslint-disable-next-line no-await-in-loop
      await child.abandon();
      if (report.running) {
        // Another start got the lock first.
        throw new Refusal("runner-active", "another runner is already running");
      }
      throw new Error(`the runner exited during startup; see ${output}`);
    }
    if (lifecycle.now() >= deadline) {
      throw new Error(
        `the runner did not come up within ${START_WAIT_SECONDS} s and was left running; see ${output}`,
      );
    }
    // eslint-disable-next-line no-await-in-loop
    await lifecycle.sleep(POLL_MS);
  }
}

/** The production seams, with `status` reporting the workspace runner. */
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
        return {
          abandon: () => Promise.resolve(),
          exited: () => exited,
          pid: () => child.pid ?? -1,
        };
      } finally {
        closeSync(output);
      }
    },
    status,
  };
}
