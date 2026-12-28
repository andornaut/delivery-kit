// The runner as a systemd user service: the template unit that `runner unit` prints, and the
// instance of a Coordination Kit root that `runner start` and `runner stop` act on when the unit
// is installed.
import { spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { PACKAGE } from "../compatibility.ts";
import { isDirectory } from "../lib/files.ts";
import { errnoCode } from "../lib/values.ts";
import { busPaths } from "../state/paths.ts";

/** The file name of the template unit; the instance is the escaped root. */
const TEMPLATE = "delivery-kit@.service";
/** Longer than systemd's start limit interval allows five starts in, so it never gives up. */
const RESTART_SECONDS = 30;
/** Above EXIT_WAIT_SECONDS, within which a stopped runner ends its gate. */
export const UNIT_STOP_SECONDS = 180;
const SYSTEMCTL_TIMEOUT_MS = 10_000;

/** A quoted word of a unit file, in which systemd expands `%` and reads `\` and `"`. */
const quoted = (text: string): string =>
  `"${text.replaceAll("%", "%%").replaceAll(/["\\]/gu, "\\$&")}"`;

/** A quoted word of ExecStart, where systemd also expands `$`. */
const execWord = (text: string): string => quoted(text).replaceAll("$", "$$$$");

/** The unit, whose instance `%f` is the root: it runs the Delivery Kit that the root pins. */
export function unitText({ node, path }: { readonly node: string; readonly path: string }): string {
  const { runnerNotify, runnerOut } = busPaths("%f/.delivery-kit");
  const cli = join("%f", "node_modules", PACKAGE, "dist", "cli.js");
  return [
    "[Unit]",
    "Description=Delivery Kit runner of %f",
    "",
    "[Service]",
    `ExecStart=${execWord(node)} "${cli}" runner run --root "%f" --notify-file "${runnerNotify}"`,
    "WorkingDirectory=%f",
    `Environment=${quoted(`PATH=${path}`)}`,
    // A push by an agent can wait for a passphrase; without one Git uses the SSH configuration.
    "UnsetEnvironment=SSH_AUTH_SOCK",
    `StandardOutput=append:${runnerOut}`,
    `StandardError=append:${runnerOut}`,
    "Restart=always",
    `RestartSec=${String(RESTART_SECONDS)}`,
    "SuccessExitStatus=143",
    "KillMode=mixed",
    `TimeoutStopSec=${String(UNIT_STOP_SECONDS)}`,
    "OOMPolicy=continue",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

interface CommandResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error | undefined;
}

export type RunCommand = (command: string, args: readonly string[]) => CommandResult;

interface UnitState {
  /** systemd's ActiveState, such as `active`, `activating` (also while it waits to restart) or `inactive`. */
  readonly active: string;
  /** The PID of the main process, or null without one. */
  readonly mainPid: number | null;
}

/** The unit instance of one root. Each method throws when systemd does not answer. */
export interface RunnerUnit {
  readonly name: string;
  readonly state: () => UnitState;
  /** Start it now, also when it waits to restart. */
  readonly start: () => void;
  /** Ask systemd to stop it, without waiting. */
  readonly stop: () => void;
}

/** Whether a unit in this state runs, starts, stops or waits to restart. */
export function unitUp({ active }: UnitState): boolean {
  return active !== "inactive" && active !== "failed";
}

function runner(env: NodeJS.ProcessEnv, runtimeDir: string): RunCommand {
  return (command, args) =>
    spawnSync(command, args, {
      encoding: "utf8",
      env: { ...env, XDG_RUNTIME_DIR: runtimeDir },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: SYSTEMCTL_TIMEOUT_MS,
    });
}

/**
 * The installed unit instance of `root`. Null when there is no user service manager or
 * `systemctl`, or when the unit is not installed or is masked. Throws when the service manager
 * runs but does not answer, or cannot load the unit.
 */
export function runnerUnit(
  env: NodeJS.ProcessEnv,
  root: string,
  makeRun: typeof runner = runner,
): RunnerUnit | null {
  const runtimeDir = env.XDG_RUNTIME_DIR || `/run/user/${String(process.getuid?.())}`;
  if (!isDirectory(join(runtimeDir, "systemd"))) {
    return null;
  }
  const run = makeRun(env, runtimeDir);
  const output = (command: string, args: readonly string[]): string => {
    const { error, status, stderr, stdout } = run(command, args);
    if (error !== undefined || status !== 0) {
      const cause = error?.message ?? (stderr.trim() || `exit ${String(status)}`);
      throw new Error(`${command} ${args.join(" ")} failed: ${cause}`, { cause: error });
    }
    return stdout;
  };
  if (errnoCode(run("systemctl", ["--version"]).error) === "ENOENT") {
    return null;
  }
  const name = output("systemd-escape", ["--path", `--template=${TEMPLATE}`, root]).trim();
  const show = (): Map<string, string> => {
    const args = ["--user", "show", "--property=LoadState,ActiveState,MainPID", "--", name];
    return new Map(
      output("systemctl", args)
        .trim()
        .split("\n")
        .map((line) => {
          const at = line.indexOf("=");
          return [line.slice(0, at), line.slice(at + 1)];
        }),
    );
  };
  const loaded = show().get("LoadState");
  if (loaded === "not-found" || loaded === "masked") {
    return null;
  }
  if (loaded !== "loaded") {
    throw new Error(`systemd cannot load ${name}: LoadState is ${loaded ?? "unknown"}`);
  }
  return {
    name,
    // `start` would wait until a unit that failed restarts by itself.
    start: () => void output("systemctl", ["--user", "restart", "--", name]),
    state: () => {
      const shown = show();
      const active = shown.get("ActiveState");
      if (active === undefined) {
        throw new Error(`systemctl shows no ActiveState for ${name}`);
      }
      const pid = Number(shown.get("MainPID"));
      return { active, mainPid: Number.isSafeInteger(pid) && pid > 0 ? pid : null };
    },
    stop: () => void output("systemctl", ["--user", "stop", "--no-block", "--", name]),
  };
}

/** Start `unit`, whose output goes to `outputFile`: its main PID, and whether it has ended. */
export function startUnit(unit: RunnerUnit, outputFile: string) {
  // systemd would create the file with a wider mode.
  closeSync(openSync(outputFile, "a", 0o600));
  unit.start();
  return {
    abandon: () => unit.stop(),
    exited: () => unit.state().active !== "active",
    pid: () => unit.state().mainPid ?? -1,
  };
}

/** The Delivery Kit unit in the text of a `/proc/PID/cgroup`, or null. */
export function unitInCgroup(text: string): string | null {
  for (const line of text.split("\n")) {
    const name = line.slice(line.lastIndexOf("/") + 1);
    if (/^delivery-kit@.+\.service$/u.test(name)) {
      return name;
    }
  }
  return null;
}

/** The Delivery Kit unit that the process `pid` runs in; null outside one or when unreadable. */
export function unitOfProcess(pid: number): string | null {
  try {
    return unitInCgroup(readFileSync(`/proc/${String(pid)}/cgroup`, "utf8"));
  } catch {
    return null;
  }
}
