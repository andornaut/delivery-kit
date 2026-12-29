// The runner as a systemd user service: the template unit that `runner service` prints, and the
// instance of a workspace that `runner start` and `runner stop` act on when the unit
// is installed.
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { pinnedCliPath } from "../compatibility.ts";
import { isDirectory } from "../lib/files.ts";
import { errnoCode } from "../lib/values.ts";
import { busPaths } from "../state/paths.ts";
import {
  commandRunner,
  KILL_SECONDS,
  RESTART_SECONDS,
  runChecked,
  type RunCommand,
  type RunnerService,
  type ServiceState,
} from "./service.ts";

/** The file name of the template unit; the instance is the escaped workspace. */
const TEMPLATE = "delivery-kit@.service";
/** A quoted word of a unit file, in which systemd expands `%` and reads `\` and `"`. */
const quoted = (text: string): string =>
  `"${text.replaceAll("%", "%%").replaceAll(/["\\]/gu, "\\$&")}"`;

/** A quoted word of ExecStart, where systemd also expands `$`. */
const execWord = (text: string): string => quoted(text).replaceAll("$", "$$$$");

/** The unit, whose instance `%f` is the workspace: it runs the Delivery Kit that the workspace pins. */
export function unitText({ node, path }: { readonly node: string; readonly path: string }): string {
  const { runnerNotify } = busPaths("%f/.delivery-kit");
  const cli = pinnedCliPath("%f");
  return [
    "[Unit]",
    "Description=Delivery Kit runner of %f",
    "",
    "[Service]",
    `ExecStart=${execWord(node)} "${cli}" runner run --workspace "%f" --notify-file "${runnerNotify}"`,
    "WorkingDirectory=%f",
    `Environment=${quoted(`PATH=${path}`)}`,
    // A push by an agent can wait for a passphrase; without one Git uses the SSH configuration.
    "UnsetEnvironment=SSH_AUTH_SOCK",
    "SyslogIdentifier=delivery-kit",
    // The runner's log lines have a level. What has none is a crash or a usage error.
    "SyslogLevel=warning",
    "Restart=always",
    // Space out restarts to avoid systemd's default start rate limit.
    `RestartSec=${String(RESTART_SECONDS)}`,
    "SuccessExitStatus=143",
    "KillMode=mixed",
    `TimeoutStopSec=${String(KILL_SECONDS)}`,
    "OOMPolicy=continue",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

/** The user's runtime directory, or null when no user service manager runs in it. */
function managerDir(env: NodeJS.ProcessEnv): string | null {
  const dir = env.XDG_RUNTIME_DIR || `/run/user/${String(process.getuid?.())}`;
  return isDirectory(join(dir, "systemd")) ? dir : null;
}

const configDir = (env: NodeJS.ProcessEnv): string =>
  env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config");

/** The unit instance of `workspace`, as systemd-escape --path names it, without a child process. */
function instanceName(workspace: string): string {
  const hex = (text: string) => Buffer.from(text).toString("hex").replaceAll(/../gu, "\\x$&");
  const escaped = workspace.slice(1).replaceAll(/[^\w:./]|^\./gu, hex);
  return `delivery-kit@${escaped.replaceAll("/", "-")}.service`;
}

/** The instance of `workspace` when `systemctl --user enable` made it start at login, else null. */
export function enabledUnit(env: NodeJS.ProcessEnv, workspace: string): string | null {
  const name = instanceName(workspace);
  const link = join(configDir(env), "systemd", "user", "default.target.wants", name);
  return lstatSync(link, { throwIfNoEntry: false }) === undefined ? null : name;
}

/**
 * Look for a workspace instance before the template. An empty file masks the unit,
 * so the first matching path counts even when the file is empty.
 */
export function unitFile(env: NodeJS.ProcessEnv, workspace: string): string | null {
  const runtimeDir = managerDir(env);
  if (runtimeDir === null) {
    return null;
  }
  const home = env.HOME || homedir();
  const configs = (env.XDG_CONFIG_DIRS || "/etc/xdg").split(":");
  const data = env.XDG_DATA_HOME || join(home, ".local", "share");
  const shared = (env.XDG_DATA_DIRS || "/usr/local/share:/usr/share").split(":");
  const libs = ["/usr/local/lib", "/usr/lib"];
  const folders = [
    configDir(env),
    ...configs,
    "/etc",
    runtimeDir,
    "/run",
    data,
    ...shared,
    ...libs,
  ];
  const paths = [instanceName(workspace), TEMPLATE].flatMap((name) =>
    folders.map((folder) => join(folder, "systemd", "user", name)),
  );
  return paths.find((path) => existsSync(path)) ?? null;
}

/** What a unit file sets, without comments, spacing and the paths of the shell that printed it. */
export const unitSettings = (text: string): string =>
  `${text}\n`
    .replaceAll(/^\s*(?:[#;].*)?\n/gmu, "")
    .replaceAll(/[\t ]+/gu, " ")
    .replaceAll(/^ | $/gmu, "")
    .replaceAll(/^(\w+) ?= ?/gmu, "$1=")
    .replace(/^ExecStart=(?:"(?:[^"\\]|\\.)*"|\S+)/mu, "ExecStart=")
    .replace(/^Environment="?PATH=.*/mu, "")
    .trim();

/** systemd's ActiveState as the activity of a service. A unit that waits to restart is activating. */
function activityOf(active: string): ServiceState["activity"] {
  if (active === "active") {
    return "running";
  }
  return active === "inactive" || active === "failed" ? "stopped" : "waiting";
}

/**
 * The installed unit instance of `workspace`. Null when there is no user service manager or
 * `systemctl`, or when the unit is not installed or is masked. Throws when the service manager
 * runs but does not answer, or cannot load the unit.
 */
export function systemdUnit(
  env: NodeJS.ProcessEnv,
  workspace: string,
  makeRun: (env: NodeJS.ProcessEnv) => RunCommand = commandRunner,
): RunnerService | null {
  const runtimeDir = managerDir(env);
  if (runtimeDir === null) {
    return null;
  }
  const run = makeRun({ ...env, XDG_RUNTIME_DIR: runtimeDir });
  const output = (command: string, args: readonly string[]): string =>
    runChecked(run, command, args).stdout;
  if (errnoCode(run("systemctl", ["--version"]).error) === "ENOENT") {
    return null;
  }
  const name = output("systemd-escape", ["--path", `--template=${TEMPLATE}`, workspace]).trim();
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
  const state = () => {
    const shown = show();
    const active = shown.get("ActiveState");
    if (active === undefined) {
      throw new Error(`systemctl shows no ActiveState for ${name}`);
    }
    const pid = Number(shown.get("MainPID"));
    return { activity: activityOf(active), pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null };
  };
  return {
    // Quoted: the name has backslashes.
    log: `journalctl --user -u '${name}'`,
    name,
    start: (warn) => {
      // `start` would wait until a unit that failed restarts by itself.
      const { stderr } = runChecked(run, "systemctl", ["--user", "restart", "--", name]);
      if (stderr.trim() !== "") {
        // Such as a unit file that changed without a daemon-reload.
        warn?.(stderr.trim());
      }
      return () => state().activity !== "running";
    },
    state,
    stop: () => void output("systemctl", ["--user", "stop", "--no-block", "--", name]),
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
