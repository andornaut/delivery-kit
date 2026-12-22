// Command options and forms shared by the argument parser and help text.
import type { ParseArgsConfig } from "node:util";

import { REQUEST_KEY_PATTERN } from "../state/request-receipts.ts";
import { STOP_TIMEOUT_SECONDS } from "../supervision/lifecycle.ts";

const NOTIFY = { notify: { multiple: true, type: "string" } } as const;
const NOTIFY_DETAILS =
  "Results and failures go to each app's default crew. Each --notify ADDRESS (APP or APP/CREW)\n" +
  "also gets every app's failures.";

/**
 * Whether a command takes APP positionals: exactly one, any number (none selects every app), or
 * none.
 */
export type AppArity = "many" | "none" | "required";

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
 * `status` and `check` are top-level verbs; the per-app delivery actions and the runner commands
 * are verbs of the `delivery` and `runner` nouns. APP is a Coordination Kit app ID; the runner
 * commands act on the one root runner and take no APP. The parser rejects a missing required
 * option or a value that fails its check as a usage error, before the Coordination Kit root is
 * resolved.
 */
export const SPECS = {
  check: {
    app: "many",
    arguments: "[APP...]",
    details:
      "With no APP, check every delivery app of the root and the schedule across scheduled apps.\n" +
      "Reads local files and Git settings only; makes no network call.",
    options: {},
    summary: "validate delivery-kit.json and hosted workflow pins",
  },
  "delivery pause": {
    app: "required",
    arguments: "APP --reason TEXT",
    checks: { reason: REASON_CHECK },
    details:
      "Admitted work finishes; the runner starts no new delivery for the app until delivery resume.",
    options: { reason: { type: "string" } },
    required: ["reason"],
    summary: "pause new deliveries for the app without stopping the runner",
  },
  "delivery recheck": {
    app: "required",
    arguments: "APP",
    details:
      "Run it once GitHub reruns of the last push's failed CI have passed. The app runner\n" +
      "re-reads the push runs once and records success only when every run now passes;\n" +
      "otherwise CI stays failure and the output gives the reason.\n" +
      `Waits up to ${RECHECK_WAIT_SECONDS} s for the runner; run it again to wait for the same request.`,
    options: {},
    summary: "re-read the failed CI of the last push and record success if every run passes",
  },
  "delivery resume": {
    app: "required",
    arguments: "APP [--reason TEXT]",
    checks: { reason: REASON_CHECK },
    details:
      "The runner admits deliveries for the app again, including an app initially paused by configuration.",
    options: { reason: { type: "string" } },
    summary: "resume deliveries for the app",
  },
  "delivery ship": {
    app: "required",
    arguments: "APP --key KEY",
    checks: {
      key: (value) =>
        REQUEST_KEY_PATTERN.test(value)
          ? undefined
          : "must be 1 to 256 characters from A-Z, a-z, 0-9, '.', '_', ':' and '-'",
    },
    details:
      "KEY is 1 to 256 characters from A-Z, a-z, 0-9, '.', '_', ':' and '-'.\n" +
      "Reuse the same KEY to retrieve the existing receipt. Omit cron for one-off-only delivery.",
    options: { key: { type: "string" } },
    required: ["key"],
    summary: "record a user-authorized one-off delivery of the delivered branch's local HEAD",
  },
  "delivery show": {
    app: "required",
    arguments: "APP --commit REV",
    checks: {
      commit: (value) =>
        /^[^-\s]\S*$/u.test(value) ? undefined : "must be a commit SHA, branch or tag",
    },
    details:
      "The state is unmerged, merged (on the local delivered branch), pushed or deployed. Reads the\n" +
      "checkout and the runner's records only; makes no network call. A commit that was cherry-picked\n" +
      "or rebased has a new SHA: give the one on the delivered branch.",
    options: { commit: { type: "string" } },
    required: ["commit"],
    summary: "print whether a commit is merged, pushed, passed CI and deployed",
  },
  "runner run": {
    app: "none",
    arguments: "[--notify ADDRESS]...",
    details: NOTIFY_DETAILS,
    options: NOTIFY,
    summary: "run the root runner for every delivery app in the foreground",
  },
  "runner start": {
    app: "none",
    arguments: "[--notify ADDRESS]...",
    details:
      `${NOTIFY_DETAILS}\nWithout --notify, the runner has no other recipients.\n` +
      "The detached runner gets the absolute --root and those --notify values.\n" +
      "Nothing starts while check reports a problem. An app with enabled false starts paused on first claim.",
    options: NOTIFY,
    summary: "start the detached root runner",
  },
  "runner stop": {
    app: "none",
    arguments: "[--timeout DURATION]",
    checks: {
      timeout: (value) =>
        durationSeconds(value) === undefined
          ? "must be a positive whole number followed by s, m or h, such as 15m"
          : undefined,
    },
    details: `The default timeout is ${STOP_TIMEOUT_SECONDS / 60}m.`,
    options: { timeout: { type: "string" } },
    summary: "wait until every app is idle, then stop the root runner",
  },
  status: {
    app: "many",
    arguments: "[APP...]",
    details: "With no APP, report every delivery app of the root.",
    options: {},
    summary: "print the read-only runner and delivery status",
  },
} as const satisfies Readonly<
  Record<
    string,
    {
      readonly app: AppArity;
      readonly arguments: string;
      /** Value checks the parser applies to given options. */
      readonly checks?: Readonly<Record<string, OptionCheck>>;
      readonly details?: string;
      readonly options: NonNullable<ParseArgsConfig["options"]>;
      /** Options the parser requires. */
      readonly required?: readonly string[];
      readonly summary: string;
    }
  >
>;
export type Command = keyof typeof SPECS;
export function synopsis(command: Command): string {
  return `${command} ${SPECS[command].arguments}`;
}

export function commandUsage(command: Command): string {
  return `usage: delivery-kit ${synopsis(command)}`;
}
