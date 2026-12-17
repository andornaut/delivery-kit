// Command options and forms shared by the argument parser and help text.
import type { ParseArgsConfig } from "node:util";

import { STOP_TIMEOUT_SECONDS } from "../supervision/lifecycle.ts";

const APP_OPTIONS = { app: { type: "string" } } as const;

/** Commands are top-level verbs or verbs in the runner group. */
export const SPECS = {
  apps: {
    arguments: "",
    details: "Print one JSON line with each app's ID, name, repository and bus path, by ID.",
    options: {},
    summary: "list the configured apps from delivery-workspace.json",
  },
  "check-config": {
    arguments: "[--app ID]",
    details: "With no --app, check every app in the workspace.",
    options: APP_OPTIONS,
    summary: "validate the workspace configuration and each delivery-kit.json",
  },
  control: {
    arguments: "--app ID --state enabled|paused --reason TEXT --requester ROLE",
    details: "Supply --requester for attribution.",
    options: {
      ...APP_OPTIONS,
      reason: { type: "string" },
      requester: { type: "string" },
      state: { type: "string" },
    },
    summary: "persist the requested delivery state without starting a runner",
  },
  request: {
    arguments: "--app ID --id SAFE_ID",
    details: "Reuse the same --id to retrieve the existing request receipt.",
    options: { ...APP_OPTIONS, id: { type: "string" } },
    summary: "record a user-authorized one-off departure request",
  },
  run: {
    arguments: "--app ID",
    options: APP_OPTIONS,
    summary: "run one app's resident delivery runner in the foreground",
  },
  "runner start": {
    arguments: "--app ID",
    options: APP_OPTIONS,
    summary: "start one detached runner for the app",
  },
  "runner stop": {
    arguments: "--app ID [--timeout SECONDS]",
    details: `The default timeout is ${STOP_TIMEOUT_SECONDS} seconds.`,
    options: { ...APP_OPTIONS, timeout: { type: "string" } },
    summary: "wait until the app's runner is idle and drained, then stop it",
  },
  status: {
    arguments: "[--app ID]",
    details: "With no selector, use the sole app in the workspace.",
    options: APP_OPTIONS,
    summary: "print the read-only runner and delivery status",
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
  const { arguments: words } = SPECS[command];
  return words === "" ? command : `${command} ${words}`;
}

export function commandUsage(command: Command): string {
  return `usage: delivery-kit ${synopsis(command)}`;
}
