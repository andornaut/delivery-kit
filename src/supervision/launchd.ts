// The runner as a launchd agent on macOS: the property list that `runner unit` prints for a root, and
// the installed agent that `runner start` and `runner stop` act on.
import { createHash } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import { pinnedCliPath } from "../compatibility.ts";
import { isFile } from "../lib/files.ts";
import { errnoCode } from "../lib/values.ts";
import { busPaths } from "../state/paths.ts";
import {
  commandError,
  commandRunner,
  KILL_SECONDS,
  RESTART_SECONDS,
  type RunCommand,
  type RunnerService,
  type ServiceState,
} from "./service.ts";

/** launchctl's exit status when the domain has no such service. */
const NOT_LOADED = 113;
/** What `bootout` exits with when the agent is gone (ESRCH), or still stopping (EINPROGRESS). */
const STOP_ACCEPTED: readonly (number | null)[] = [0, 3, 36, NOT_LOADED];

/** The agent's label: the root's folder name, for people, and a digest that tells equal names apart. */
export function agentLabel(root: string): string {
  const name = basename(root).replaceAll(/[^A-Za-z0-9-]+/gu, "-");
  const digest = createHash("sha256").update(root).digest("hex").slice(0, 12);
  return `delivery-kit.${name}.${digest}`;
}

function xmlText(text: string): string {
  if (/\p{Cc}/u.test(text)) {
    throw new Error(`a property list cannot hold the control character in ${JSON.stringify(text)}`);
  }
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

type PlistValue = boolean | number | string | readonly string[] | Readonly<Record<string, string>>;

function plistValue(value: PlistValue, indent: string): string {
  if (typeof value === "boolean") {
    return `${indent}<${String(value)}/>`;
  }
  if (typeof value === "number") {
    return `${indent}<integer>${String(value)}</integer>`;
  }
  if (typeof value === "string") {
    return `${indent}<string>${xmlText(value)}</string>`;
  }
  const inner = `${indent}\t`;
  return Array.isArray(value)
    ? [
        `${indent}<array>`,
        ...(value as string[]).map((item) => plistValue(item, inner)),
        `${indent}</array>`,
      ].join("\n")
    : `${indent}<dict>\n${plistEntries(value as Record<string, string>, inner)}\n${indent}</dict>`;
}

function plistEntries(values: Readonly<Record<string, PlistValue>>, indent: string): string {
  return Object.entries(values)
    .map(([key, value]) => `${indent}<key>${xmlText(key)}</key>\n${plistValue(value, indent)}`)
    .join("\n");
}

/** The property list of the agent that runs the Delivery Kit that `root` pins. */
export function agentPlist(input: {
  readonly node: string;
  readonly path: string;
  readonly root: string;
}): string {
  const { node, path, root } = input;
  const { runnerNotify, runnerOut } = busPaths(join(root, ".delivery-kit"));
  const values = {
    // SSH takes an empty SSH_AUTH_SOCK for no agent, which could wait for a passphrase during a push.
    EnvironmentVariables: { PATH: path, SSH_AUTH_SOCK: "" },
    ExitTimeOut: KILL_SECONDS,
    KeepAlive: true,
    Label: agentLabel(root),
    // Any other type gets less CPU time and disk bandwidth, which would slow the gates.
    ProcessType: "Interactive",
    ProgramArguments: [
      ...[node, pinnedCliPath(root), "runner", "run", "--root", root],
      ...["--notify-file", runnerNotify],
    ],
    RunAtLoad: true,
    StandardErrorPath: runnerOut,
    StandardOutPath: runnerOut,
    ThrottleInterval: RESTART_SECONDS,
    WorkingDirectory: root,
  };
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" ' +
      '"http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    plistEntries(values, "\t"),
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

/** Where the agent of `root` is installed. */
export const agentFile = (env: NodeJS.ProcessEnv, root: string): string =>
  join(env.HOME || homedir(), "Library", "LaunchAgents", `${agentLabel(root)}.plist`);

/** What a property list sets, without comments, spacing and the paths of the shell that printed it. */
export const agentSettings = (text: string): string =>
  text
    .replaceAll(/<!--.*?-->/gsu, "")
    .replaceAll(/>\s+</gu, "><")
    .replace(/(?<=<key>PATH<\/key><string>)[^<]*/u, "")
    .replace(/(?<=<key>ProgramArguments<\/key><array><string>)[^<]*/u, "")
    .trim();

/** A number that `launchctl print` shows for the service itself, not for a part of it. */
function shown(text: string, name: string): number | null {
  const match = new RegExp(`^\\t${name} = (\\d+)$`, "mu").exec(text);
  return match === null ? null : Number(match[1]);
}

/**
 * The installed agent of `root`: the one whose property list is in the user's LaunchAgents folder,
 * loaded or not. Null without that file.
 */
export function launchAgent(
  env: NodeJS.ProcessEnv,
  root: string,
  run: RunCommand = commandRunner(env),
): RunnerService | null {
  const name = agentLabel(root);
  const file = agentFile(env, root);
  if (!isFile(file)) {
    return null;
  }
  const domain = `gui/${String(process.getuid?.())}`;
  const service = `${domain}/${name}`;
  const { runnerOut } = busPaths(join(root, ".delivery-kit"));
  const launchctl = (args: readonly string[], accepted: readonly (number | null)[] = [0]) => {
    const result = run("launchctl", args);
    if (result.error !== undefined || !accepted.includes(result.status)) {
      throw commandError("launchctl", args, result);
    }
    return result;
  };
  const read = (): ServiceState & { readonly runs: number } => {
    const { status, stdout } = launchctl(["print", service], [0, NOT_LOADED]);
    if (status === NOT_LOADED) {
      return { activity: "stopped", pid: null, runs: 0 };
    }
    const pid = shown(stdout, "pid");
    return {
      activity: pid === null ? "waiting" : "running",
      pid,
      runs: shown(stdout, "runs") ?? 0,
    };
  };
  return {
    log: runnerOut,
    name,
    start: () => {
      // launchd would create the file with a wider mode.
      closeSync(openSync(runnerOut, "a", 0o600));
      const before = read();
      if (before.activity === "stopped") {
        launchctl(["bootstrap", domain, file]);
      } else if (before.pid === null) {
        launchctl(["kickstart", service]);
      }
      // launchd starts the process after it answers, so no PID only means an end once it has run.
      const earlier = before.pid === null ? before.runs : before.runs - 1;
      return () => {
        const { pid, runs } = read();
        return pid === null && runs > earlier;
      };
    },
    state: () => {
      const { activity, pid } = read();
      return { activity, pid };
    },
    stop: () => {
      const args = ["bootout", service];
      const result = run("launchctl", args);
      // launchctl may wait for the runner, which can take longer than the command may.
      if (errnoCode(result.error) !== "ETIMEDOUT" && !STOP_ACCEPTED.includes(result.status)) {
        throw commandError("launchctl", args, result);
      }
    },
  };
}
