// Command options and forms shared by the argument parser and help text.
import type { ParseArgsConfig } from "node:util";

import { STOP_TIMEOUT_SECONDS } from "../supervision/lifecycle.ts";

/** The global option that names the workspace. */
export const WORKSPACE_OPTION = "workspace";
/** The global options, each with the placeholder of its value, or null for a flag. */
export const GLOBAL_OPTIONS: Readonly<Record<string, string | null>> = {
  [WORKSPACE_OPTION]: "DIR",
  format: "text|json",
  help: null,
  version: null,
};

const NOTIFY = { notify: { multiple: true, type: "string" } } as const;
const NOTIFY_DETAILS =
  "Results and failures go to each project's default role. Each --notify ADDRESS (PROJECT or PROJECT/ROLE)\n" +
  "also gets every project's failures.";

/**
 * Whether a command takes PROJECT positionals: exactly one, any number (none selects every project), or
 * none.
 */
type ProjectArity = "many" | "none" | "required";

/** An option value check: the problem with a given value, or undefined when it is valid. */
export type OptionCheck = (value: string) => string | undefined;

/** A valid control reason: 1 to 4096 characters and not blank. */
export function isControlReason(value: string): boolean {
  return value.trim() !== "" && value.length <= 4096;
}

/** A `--timeout` DURATION: 1 to 9999999 without leading zeros, then `s`, `m` or `h`. */
const DURATION = /^([1-9]\d{0,6})([hms])$/u;
const UNIT_SECONDS: Readonly<Record<string, number>> = { h: 3600, m: 60, s: 1 };

/** The seconds in a `--timeout` DURATION, or undefined when it is not one. */
export function durationSeconds(value: string): number | undefined {
  const match = DURATION.exec(value);
  return match === null ? undefined : Number(match[1]) * (UNIT_SECONDS[match[2] as string] ?? 1);
}

/** How long `delivery recheck` waits for the runner: one observer minute and the GitHub reads. */
export const RECHECK_WAIT_SECONDS = 90;

const REASON_CHECK: OptionCheck = (value) =>
  isControlReason(value) ? undefined : "must have 1 to 4096 characters, not blank";

/**
 * `status` and `check` are top-level verbs; the per-project delivery actions and the runner commands
 * are verbs of the `delivery` and `runner` nouns. PROJECT is a Coordination Kit project ID; the runner
 * commands act on the one workspace runner and take no PROJECT. The parser rejects a missing required
 * option or a value that fails its check as a usage error, before the workspace is
 * opened.
 */
export const SPECS = {
  check: {
    arguments: "[PROJECT...]",
    details:
      "With no PROJECT, check every delivery project of the workspace and the schedule across scheduled projects.\n" +
      "Reads local files and Git settings only; makes no network call.",
    options: {},
    project: "many",
    summary: "validate delivery-kit.json and hosted workflow pins",
  },
  "completion bash": {
    arguments: "",
    details:
      'Add eval "$(delivery-kit completion bash)" to ~/.bashrc. Writes no file. The script holds no\n' +
      "command names, so a new version needs no new script.",
    options: {},
    project: "none",
    summary: "print the script that completes commands, options and names in bash",
  },
  "completion suggest": {
    arguments: "[-- WORD...]",
    details:
      "Takes the words before the cursor, of which the last is the one to complete. Prints one\n" +
      "suggestion per line, or <FILE> for file names. Reads only.",
    options: {},
    project: "none",
    summary: "run by that script on each Tab, not by hand",
  },
  "delivery pause": {
    arguments: "PROJECT --reason TEXT",
    checks: { reason: REASON_CHECK },
    details:
      "Admitted work finishes; the runner starts no new delivery for the project until delivery resume.",
    options: { reason: { type: "string" } },
    project: "required",
    required: ["reason"],
    summary: "pause new deliveries for the project without stopping the runner",
  },
  "delivery recheck": {
    arguments: "PROJECT",
    details:
      "Run it once GitHub reruns of the last push's failed CI have passed. The project runner\n" +
      "re-reads the push runs once and records success only when every run now passes;\n" +
      "otherwise CI stays failure and the output gives the reason.\n" +
      `Waits up to ${RECHECK_WAIT_SECONDS} s for the runner; run it again to wait for the same request.`,
    options: {},
    project: "required",
    summary: "re-read the failed CI of the last push and record success if every run passes",
  },
  "delivery resume": {
    arguments: "PROJECT [--reason TEXT]",
    checks: { reason: REASON_CHECK },
    details:
      "The runner admits deliveries for the project again, including a project initially paused by configuration.",
    options: { reason: { type: "string" } },
    project: "required",
    summary: "resume deliveries for the project",
  },
  "delivery ship": {
    arguments: "PROJECT",
    details:
      "Run it again to join the request in progress for that commit, or to retry one that ended\n" +
      "without shipping it. The gate of a HEAD that failed it runs again. A HEAD that is already\n" +
      "pushed is refused.\n" +
      "Omit cron for one-off-only delivery.",
    options: {},
    project: "required",
    summary: "record a user-authorized one-off delivery of the delivered branch's local HEAD",
  },
  "delivery show": {
    arguments: "PROJECT [REV]",
    details:
      "REV is a commit SHA, branch or tag, by default the local HEAD of the delivered branch.\n" +
      "The state is unmerged, merged (on the local delivered branch), gate-failed, pushed or deployed.\n" +
      "Reads the checkout and the runner's records only; makes no network call. A commit that was cherry-picked\n" +
      "or rebased has a new SHA: give the one on the delivered branch.",
    options: {},
    project: "required",
    revision: true,
    summary: "print whether a commit is merged, pushed, passed CI and deployed",
  },
  "runner run": {
    arguments: "[--notify ADDRESS]... [--notify-file FILE]",
    details: `${NOTIFY_DETAILS}\n--notify-file adds the addresses in FILE, one per line; none while it does not exist.`,
    options: { ...NOTIFY, "notify-file": { type: "string" } },
    project: "none",
    summary: "run the workspace runner for every delivery project in the foreground",
  },
  "runner service": {
    arguments: "",
    details:
      "Run it from a login shell: the file records this PATH and this Node. Installs nothing.\n" +
      "Linux: a systemd unit for every workspace. Save it as ~/.config/systemd/user/delivery-kit@.service.\n" +
      "macOS: a launchd agent for this workspace. Save it as ~/Library/LaunchAgents/LABEL.plist, by its Label.",
    options: {},
    project: "none",
    summary: "print the systemd unit or launchd agent of the workspace runner",
  },
  "runner start": {
    arguments: "[--notify ADDRESS]...",
    details:
      `${NOTIFY_DETAILS}\nWithout --notify, the runner has no other recipients.\n` +
      "With the file of runner service installed, systemd or launchd runs it. Otherwise it is detached.\n" +
      "Nothing starts while check reports a problem. A project with enabled false starts paused on first claim.",
    options: NOTIFY,
    project: "none",
    summary: "start the workspace runner, in the background",
  },
  "runner stop": {
    arguments: "[--timeout DURATION]",
    checks: {
      timeout: (value) =>
        durationSeconds(value) === undefined
          ? "must be a positive whole number followed by s, m or h, such as 15m"
          : undefined,
    },
    details: `The default timeout is ${STOP_TIMEOUT_SECONDS / 60}m.`,
    options: { timeout: { type: "string" } },
    project: "none",
    summary: "wait until every project is idle, then stop the workspace runner",
  },
  status: {
    arguments: "[PROJECT...]",
    details: "With no PROJECT, report every delivery project of the workspace.",
    options: {},
    project: "many",
    summary: "print the read-only runner and delivery status",
  },
} as const satisfies Readonly<
  Record<
    string,
    {
      readonly project: ProjectArity;
      readonly arguments: string;
      /** Value checks the parser applies to given options. */
      readonly checks?: Readonly<Record<string, OptionCheck>>;
      readonly details?: string;
      readonly options: NonNullable<ParseArgsConfig["options"]>;
      /** Options the parser requires. */
      readonly required?: readonly string[];
      /** Whether a REV positional may follow PROJECT. */
      readonly revision?: true;
      readonly summary: string;
    }
  >
>;
export type Command = keyof typeof SPECS;
export const COMMANDS = Object.keys(SPECS) as readonly Command[];

/** The command that `args` start with and the arguments after it. */
export function commandOf(
  args: readonly string[],
): { readonly command: Command; readonly rest: string[] } | undefined {
  const command = COMMANDS.find((name) =>
    name.split(" ").every((word, index) => args[index] === word),
  );
  return command === undefined
    ? undefined
    : { command, rest: args.slice(command.split(" ").length) };
}

export function synopsis(command: Command): string {
  return `${command} ${SPECS[command].arguments}`.trimEnd();
}

export function commandUsage(command: Command): string {
  return `usage: delivery-kit ${synopsis(command)}`;
}
