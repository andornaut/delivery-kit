// Command options and forms shared by the argument parser and help text.
import type { ParseArgsConfig } from "node:util";

import { STOP_TIMEOUT_SECONDS } from "../supervision/lifecycle.ts";

const NOTIFY = { notify: { multiple: true, type: "string" } } as const;
const NOTIFY_DETAILS =
  "Each event goes to its app's default role. Each --notify ADDR (APP or APP/ROLE) adds a recipient.";

/** Whether a command takes the APP positional: always, optionally (one app or every app), or never. */
export type AppArity = "none" | "optional" | "required";

/**
 * Every command is a top-level verb. APP is a Coordination Kit app ID; the runner commands act on
 * the one root runner and take no APP.
 */
export const SPECS = {
  check: {
    app: "optional",
    arguments: "[APP]",
    details: "With no APP, check every delivery app of the root and the schedule across them.",
    options: {},
    summary: "validate delivery-kit.json and hosted workflow pins",
  },
  deliver: {
    app: "required",
    arguments: "APP --key KEY",
    details:
      "KEY is 1 to 256 characters from A-Z, a-z, 0-9, '.', '_', ':' and '-'.\n" +
      "Reuse the same KEY to retrieve the existing receipt.",
    options: { key: { type: "string" } },
    summary: "record a user-authorized one-off delivery of the current local main HEAD",
  },
  pause: {
    app: "required",
    arguments: "APP --reason TEXT",
    details: "Admitted work finishes; the runner starts no new delivery for the app until resume.",
    options: { reason: { type: "string" } },
    summary: "pause new deliveries for the app without stopping the runner",
  },
  resume: {
    app: "required",
    arguments: "APP [--reason TEXT]",
    details: "The runner admits scheduled and requested deliveries for the app again.",
    options: { reason: { type: "string" } },
    summary: "resume deliveries for the app",
  },
  run: {
    app: "none",
    arguments: "[--notify ADDR]...",
    details: NOTIFY_DETAILS,
    options: NOTIFY,
    summary: "run the root runner for every delivery app in the foreground",
  },
  start: {
    app: "none",
    arguments: "[--notify ADDR]...",
    details: `${NOTIFY_DETAILS}\nThe detached runner gets the absolute --root and the same --notify values.`,
    options: NOTIFY,
    summary: "start the detached root runner",
  },
  status: {
    app: "optional",
    arguments: "[APP]",
    details: "With no APP, report every delivery app of the root.",
    options: {},
    summary: "print the read-only runner and delivery status",
  },
  stop: {
    app: "none",
    arguments: "[--timeout SECONDS]",
    details: `The default timeout is ${STOP_TIMEOUT_SECONDS} seconds.`,
    options: { timeout: { type: "string" } },
    summary: "wait until every app is idle and drained, then stop the root runner",
  },
} as const satisfies Readonly<
  Record<
    string,
    {
      readonly app: AppArity;
      readonly arguments: string;
      readonly details?: string;
      readonly options: NonNullable<ParseArgsConfig["options"]>;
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
