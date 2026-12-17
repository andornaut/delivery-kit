// Command options and forms shared by the argument parser and help text.
import { type CommandSpec, formSynopsis, usageText } from "../lib/cli.ts";
import { STOP_TIMEOUT_SECONDS } from "../supervision/lifecycle.ts";

const BINARY = "delivery-kit";
/** The placeholder each string option shows in help. */
const VALUES: Readonly<Record<string, string>> = {
  app: "ID",
  id: "SAFE_ID",
  reason: "TEXT",
  requester: "ROLE",
  scope: "app:ID|ID",
  state: "enabled|paused",
  timeout: "SECONDS",
};
export const APP_OPTIONS = { app: { type: "string" } } as const;
const FOREGROUND = {
  forms: [["app"]],
  options: APP_OPTIONS,
  summary: "run one app's resident delivery runner in the foreground",
} as const;
/** Commands are top-level verbs or verbs in the runner group. */
export const SPECS = {
  "check-config": {
    details: "With no --app, check every app in the workspace.",
    forms: [["app?"]],
    options: APP_OPTIONS,
    summary:
      "validate the workspace configuration, optional registry and route, and each delivery-kit.json",
  },
  control: {
    details:
      "Coordinated workspaces default to the configured bus owner. Standalone control requires --requester.",
    forms: [["app", "state", "reason", "requester?"]],
    options: {
      ...APP_OPTIONS,
      reason: { type: "string" },
      requester: { type: "string" },
      state: { type: "string" },
    },
    summary: "persist the requested delivery state without starting a runner",
  },
  request: {
    details: "Reuse the same --id to retrieve the existing request receipt.",
    forms: [["app", "id"]],
    options: { ...APP_OPTIONS, id: { type: "string" } },
    summary: "record a user-authorized one-off departure request",
  },
  run: FOREGROUND,
  "runner run": FOREGROUND,
  "runner start": {
    forms: [["app"]],
    options: APP_OPTIONS,
    summary: "start one detached runner for the app",
  },
  "runner stop": {
    details: `The default timeout is ${STOP_TIMEOUT_SECONDS} seconds.`,
    forms: [["app", "timeout?"]],
    options: { ...APP_OPTIONS, timeout: { type: "string" } },
    summary: "wait until the app's runner is idle and drained, then stop it",
  },
  status: {
    details:
      "With no selector, use the sole app in the workspace. Use --resources for a human-readable resource report.",
    forms: [
      ["app?", "resources?"],
      ["scope", "resources?"],
    ],
    options: { ...APP_OPTIONS, resources: { type: "boolean" }, scope: { type: "string" } },
    summary:
      "print the read-only runner and delivery status, or with --resources the resource report",
  },
} as const satisfies Readonly<Record<string, CommandSpec & { readonly details?: string }>>;
export type Command = keyof typeof SPECS;
/** One `COMMAND ...` line per accepted form. */
export function synopsis(command: Command): string[] {
  return formSynopsis(VALUES, command, SPECS[command]);
}
/** The usage line a command prints with a usage error. */
export function commandUsage(command: Command): string {
  return usageText(BINARY, synopsis(command));
}
