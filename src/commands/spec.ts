// Command options and forms shared by the argument parser and help text.
import type { ParseArgsConfig } from "node:util";

import { STOP_TIMEOUT_SECONDS } from "../supervision/lifecycle.ts";

/** How many APP positionals a command takes: exactly one, or none for every app. */
export type AppArity = "one" | "optional";

/** Every command is a top-level verb whose only positional names the app. */
export const SPECS = {
  check: {
    app: "optional",
    arguments: "[APP]",
    details: "With no APP, check every app in the workspace.",
    options: {},
    summary: "validate the workspace configuration and each delivery-kit.json",
  },
  deliver: {
    app: "one",
    arguments: "APP --key KEY",
    details:
      "KEY is 1 to 256 characters from A-Z, a-z, 0-9, '.', '_', ':' and '-'.\n" +
      "Reuse the same KEY to retrieve the existing receipt.",
    options: { key: { type: "string" } },
    summary: "record a user-authorized one-off delivery of the current local main HEAD",
  },
  pause: {
    app: "one",
    arguments: "APP --reason TEXT",
    details: "Admitted work finishes; the runner starts no new delivery until resume.",
    options: { reason: { type: "string" } },
    summary: "pause new deliveries for the app without stopping its runner",
  },
  resume: {
    app: "one",
    arguments: "APP [--reason TEXT]",
    details: "The runner admits scheduled and requested deliveries again.",
    options: { reason: { type: "string" } },
    summary: "resume deliveries for the app",
  },
  run: {
    app: "one",
    arguments: "APP",
    options: {},
    summary: "run one app's resident delivery runner in the foreground",
  },
  start: {
    app: "one",
    arguments: "APP",
    options: {},
    summary: "start one detached runner for the app",
  },
  status: {
    app: "optional",
    arguments: "[APP]",
    details: "With no APP, print every configured app's status as one JSON line.",
    options: {},
    summary: "print the read-only runner and delivery status",
  },
  stop: {
    app: "one",
    arguments: "APP [--timeout SECONDS]",
    details: `The default timeout is ${STOP_TIMEOUT_SECONDS} seconds.`,
    options: { timeout: { type: "string" } },
    summary: "wait until the app's runner is idle and drained, then stop it",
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
