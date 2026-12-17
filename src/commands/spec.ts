// Command options and forms shared by the argument parser and help text.
import type { ParseArgsConfig } from "node:util";

import { STOP_TIMEOUT_SECONDS } from "../supervision/lifecycle.ts";

const NOTIFY = { notify: { multiple: true, type: "string" } } as const;
const NOTIFY_DETAILS =
  "Each event goes to APP's default role. Each --notify ADDR (APP or APP/ROLE) adds a recipient.";

/** Every command is a top-level verb whose one positional is the Coordination Kit app ID. */
export const SPECS = {
  check: {
    arguments: "APP",
    options: {},
    summary: "validate the app's delivery-kit.json and hosted workflow pins",
  },
  deliver: {
    arguments: "APP --key KEY",
    details:
      "KEY is 1 to 256 characters from A-Z, a-z, 0-9, '.', '_', ':' and '-'.\n" +
      "Reuse the same KEY to retrieve the existing receipt.",
    options: { key: { type: "string" } },
    summary: "record a user-authorized one-off delivery of the current local main HEAD",
  },
  pause: {
    arguments: "APP --reason TEXT",
    details: "Admitted work finishes; the runner starts no new delivery until resume.",
    options: { reason: { type: "string" } },
    summary: "pause new deliveries for the app without stopping its runner",
  },
  resume: {
    arguments: "APP [--reason TEXT]",
    details: "The runner admits scheduled and requested deliveries again.",
    options: { reason: { type: "string" } },
    summary: "resume deliveries for the app",
  },
  run: {
    arguments: "APP [--notify ADDR]...",
    details: NOTIFY_DETAILS,
    options: NOTIFY,
    summary: "run the app's resident delivery runner in the foreground",
  },
  start: {
    arguments: "APP [--notify ADDR]...",
    details: `${NOTIFY_DETAILS}\nThe detached runner gets the absolute --root and the same --notify values.`,
    options: NOTIFY,
    summary: "start one detached runner for the app",
  },
  status: {
    arguments: "APP",
    options: {},
    summary: "print the app's read-only runner and delivery status",
  },
  stop: {
    arguments: "APP [--timeout SECONDS]",
    details: `The default timeout is ${STOP_TIMEOUT_SECONDS} seconds.`,
    options: { timeout: { type: "string" } },
    summary: "wait until the app's runner is idle and drained, then stop it",
  },
} as const satisfies Readonly<
  Record<
    string,
    {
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
