// The runner as a service of the user's service manager. Each platform's module implements
// RunnerService; `runner start` and `runner stop` act on one without knowing which.
import { spawnSync } from "node:child_process";

import { errnoCode } from "../lib/values.ts";

/** How long the service manager waits before it starts a runner that ended again. */
export const RESTART_SECONDS = 30;
/** When the service manager kills a runner that it stops: above lifecycle.ts's EXIT_WAIT_SECONDS. */
export const KILL_SECONDS = 180;
const COMMAND_TIMEOUT_MS = 10_000;

export interface ServiceState {
  /** `waiting` when it starts, stops or waits to be started again. */
  readonly activity: "running" | "stopped" | "waiting";
  /** The PID of the main process, or null without one. */
  readonly pid: number | null;
}

/** The installed service of one workspace. Each method throws when the service manager does not answer. */
export interface RunnerService {
  readonly name: string;
  /** The command or file that shows why a runner did not start. */
  readonly log: string;
  readonly state: () => ServiceState;
  /**
   * Start it now, also when it waits; returns whether the runner has since ended. `warn` gets what the
   * service manager says although the start succeeded.
   */
  readonly start: (warn?: (text: string) => void) => () => boolean;
  /** Ask for a stop, without waiting for it. The service manager does not start it again. */
  readonly stop: () => void;
}

interface CommandResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error | undefined;
}

export type RunCommand = (command: string, args: readonly string[]) => CommandResult;

export function commandRunner(
  env: NodeJS.ProcessEnv,
  timeout: number = COMMAND_TIMEOUT_MS,
): RunCommand {
  return (command, args) =>
    spawnSync(command, args, {
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "pipe"],
      timeout,
    });
}

/** The error of a command that failed, with its cause. */
function commandError(
  command: string,
  args: readonly string[],
  { error, status, stderr }: CommandResult,
): Error {
  const cause = error?.message ?? (stderr.trim() || `exit ${String(status)}`);
  return new Error(`${command} ${args.join(" ")} failed: ${cause}`, { cause: error });
}

/** Run a command, and throw unless its exit status or the code of its error is one of `accepted`. */
export function runChecked(
  run: RunCommand,
  command: string,
  args: readonly string[],
  accepted: readonly (number | string | null)[] = [0],
): CommandResult {
  const result = run(command, args);
  if (
    !accepted.includes(
      result.error === undefined ? result.status : (errnoCode(result.error) ?? null),
    )
  ) {
    throw commandError(command, args, result);
  }
  return result;
}
