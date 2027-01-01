import type { ParseArgsConfig } from "node:util";

import { isControlReason } from "../lib/values.ts";
import { STOP_TIMEOUT_SECONDS } from "../supervision/lifecycle.ts";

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
  "Each project's default role gets its results and failures. Each --notify ADDRESS (PROJECT or\n" +
  "PROJECT/ROLE) also gets the failures of every project.";

/** With `many`, omitting PROJECT selects every delivery project. */
type ProjectArity = "many" | "none" | "required";

/** An option value check: the problem with a given value, or undefined when it is valid. */
export type OptionCheck = (value: string) => string | undefined;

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

/** Shared by the argument parser, help text and shell completion. */
export const SPECS = {
  check: {
    arguments: "[PROJECT...]",
    details:
      "Without PROJECT, check every delivery project. Two projects must not share a scheduled minute.\n" +
      "Reads local files and Git settings. It runs no gate and makes no network call.",
    options: {},
    project: "many",
    summary: "validate each delivery-kit.json and the pins of the hosted workflow",
  },
  "completion bash": {
    arguments: "",
    details:
      'Add eval "$(delivery-kit completion bash)" to ~/.bashrc. The script needs no update when the\n' +
      "commands change.",
    options: {},
    project: "none",
    summary: "print the script that completes commands, options and names in bash",
  },
  "completion suggest": {
    arguments: "[-- WORD...]",
    details:
      "WORD... is the line up to the cursor; the last word is the one to complete. Prints one suggestion\n" +
      "per line, or <FILE> for file names.",
    options: {},
    project: "none",
    summary: "print suggestions; the script of completion bash runs it on each Tab",
  },
  "delivery pause": {
    arguments: "PROJECT --reason TEXT",
    checks: { reason: REASON_CHECK },
    details:
      "A delivery already underway finishes, and the runner keeps running. New requests wait until\n" +
      "delivery resume. status shows the reason.",
    options: { reason: { type: "string" } },
    project: "required",
    required: ["reason"],
    summary: "stop new deliveries of the project",
  },
  "delivery recheck": {
    arguments: "PROJECT",
    details:
      "First rerun the failed jobs on GitHub; this command reruns nothing. The runner reads the results\n" +
      "once. Unless every run passed, CI stays failure and the command says why." +
      `\nWaits up to ${RECHECK_WAIT_SECONDS} s for the runner. Run it again to wait for the same request.`,
    options: {},
    project: "required",
    summary: "record success for the last push if its failed CI has since passed",
  },
  "delivery resume": {
    arguments: "PROJECT [--reason TEXT]",
    checks: { reason: REASON_CHECK },
    details:
      "Waiting requests start too. Also use it for a project that started paused because its\n" +
      "delivery-kit.json sets enabled to false.",
    options: { reason: { type: "string" } },
    project: "required",
    summary: "allow deliveries of the project again",
  },
  "delivery ship": {
    arguments: "PROJECT",
    details:
      "The gate runs as for a scheduled delivery. The request waits while the project is paused or no\n" +
      "runner runs. Run the command again to retry a commit whose delivery failed; a request that is\n" +
      "still waiting or running stays as it is. A commit that is already pushed is refused.",
    options: {},
    project: "required",
    summary: "ask the runner to deliver the delivered branch's local HEAD now",
  },
  "delivery show": {
    arguments: "PROJECT [REV]",
    details:
      "REV is a commit SHA, branch or tag, by default the local HEAD of the delivered branch.\n" +
      "The state is unmerged, merged (on the local delivered branch), gate-failed, pushed or deployed.\n" +
      "After a cherry-pick or rebase, give the new SHA on the delivered branch.\n" +
      "Reads the checkout and the runner's records. It makes no network call.",
    options: {},
    project: "required",
    revision: true,
    summary: "show how far a commit got, with the CI and deployment of its push",
  },
  "runner run": {
    arguments: "[--notify ADDRESS]... [--notify-file FILE]",
    details: `${NOTIFY_DETAILS}\n--notify-file adds the addresses in FILE, one per line. FILE need not exist.`,
    options: { ...NOTIFY, "notify-file": { type: "string" } },
    project: "none",
    summary: "run the runner in the foreground",
  },
  "runner service": {
    arguments: "",
    details:
      "Run it from a login shell, because the file records this PATH and this Node. Installs nothing.\n" +
      "Linux: a systemd unit for every workspace. Save it as ~/.config/systemd/user/delivery-kit@.service.\n" +
      "macOS: a launchd agent for this workspace. Save it as ~/Library/LaunchAgents/LABEL.plist, by its Label.",
    options: {},
    project: "none",
    summary: "print the systemd unit or launchd agent that runs the runner",
  },
  "runner start": {
    arguments: "[--notify ADDRESS]...",
    details:
      `${NOTIFY_DETAILS}\n` +
      "If the file of runner service is installed, systemd or launchd runs the runner. Otherwise it is\n" +
      "a detached process. Nothing starts while check reports a problem.",
    options: NOTIFY,
    project: "none",
    summary: "start the runner in the background",
  },
  "runner stop": {
    arguments: "[--timeout DURATION]",
    checks: {
      timeout: (value) =>
        durationSeconds(value) === undefined
          ? "must be a positive whole number followed by s, m or h, such as 15m"
          : undefined,
    },
    details: `Waits ${STOP_TIMEOUT_SECONDS / 60}m by default. If a project is still busy, the runner keeps running.`,
    options: { timeout: { type: "string" } },
    project: "none",
    summary: "wait until every project is idle, then stop the runner",
  },
  status: {
    arguments: "[PROJECT...]",
    details:
      "Without PROJECT, show every delivery project. Outside a workspace, show every workspace that has\n" +
      "delivery projects. Reads local records. It does not check the live service.",
    options: {},
    project: "many",
    summary: "show the runner, and each project's last push, CI, deployment and next delivery",
  },
  "workspace move": {
    arguments: "PATH [--dry-run]",
    details:
      "coordination-kit workspace move runs it. By hand, name the folder that the workspace left with\n" +
      "--workspace, and run it again after an interruption. --dry-run changes nothing, and does not ask\n" +
      "whether the workspace in PATH left that folder.",
    options: { "dry-run": { type: "boolean" } },
    path: true,
    project: "none",
    summary: "move Delivery Kit's state to the folder that the workspace moved to",
  },
} as const satisfies Readonly<
  Record<
    string,
    {
      readonly project: ProjectArity;
      readonly arguments: string;
      /** Value checks the parser applies to given options. */
      readonly checks?: Readonly<Record<string, OptionCheck>>;
      readonly details: string;
      readonly options: NonNullable<ParseArgsConfig["options"]>;
      /** Options the parser requires. */
      readonly required?: readonly string[];
      /** Whether the command takes one PATH positional. */
      readonly path?: true;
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
