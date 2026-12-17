// App selection from delivery-workspace.json and the committed delivery-kit.json.
import { parseArgs } from "node:util";

import { EXIT_INVALID, EXIT_USAGE, type Io } from "../lib/cli.ts";
import { loadProjectConfig, type ProjectConfig } from "../lib/project-config.ts";
import { errorMessage } from "../lib/values.ts";
import {
  type DeliveryApp,
  type DeliveryWorkspace,
  readDeliveryWorkspace,
} from "../lib/workspace.ts";
import { type Command, commandUsage, SPECS } from "./spec.ts";

export type Layout = DeliveryWorkspace;

export function loadLayout(root: string): Layout {
  const layout = readDeliveryWorkspace(root);
  if (layout === undefined) {
    throw new Error("configure delivery-workspace.json");
  }
  return layout;
}

export function appLayout(layout: Layout, appId: string): DeliveryApp {
  const app = layout.config.apps[appId];
  if (app === undefined) {
    throw new Error(`unknown app: ${appId}`);
  }
  return app;
}

export interface ResolvedApp {
  readonly layout: Layout;
  readonly game: DeliveryApp;
  readonly config: ProjectConfig;
}

export interface ParsedArgs {
  /** The APP positional, or undefined when an optional one is omitted. */
  readonly app: string | undefined;
  readonly values: Readonly<Record<string, string | boolean | undefined>>;
}

/**
 * Parse a command's options and its APP positional: exactly one for most commands, at most one
 * for those that cover every app without it. Throws on a usage error.
 */
export function parseCommandArgs(command: Command, args: string[]): ParsedArgs {
  const spec = SPECS[command];
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    args,
    options: spec.options,
    strict: true,
  });
  if (positionals.length > 1) {
    throw new Error(`unexpected argument: ${positionals[1]}`);
  }
  const [app] = positionals;
  if (app === undefined && spec.app === "one") {
    throw new Error(`${command} requires APP`);
  }
  // Every command option is a string option.
  return { app, values: values as Readonly<Record<string, string | undefined>> };
}

/** Parse the arguments, or print the problem with the usage and return EXIT_USAGE. */
export function parseOrUsage(io: Io, command: Command, args: string[]): ParsedArgs | number {
  try {
    return parseCommandArgs(command, args);
  } catch (error) {
    io.err(`delivery-kit: ${errorMessage(error)}\n${commandUsage(command)}\n`);
    return EXIT_USAGE;
  }
}

/** Load the workspace, or print the problem and return EXIT_INVALID. */
export function layoutOrExit(io: Io, root: string): Layout | number {
  try {
    return loadLayout(root);
  } catch (error) {
    io.err(`delivery-kit: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
}

/** Resolve a configured app and its delivery-kit.json, or print the problem and return a code. */
export function resolveApp(io: Io, layout: Layout, appId: string): ResolvedApp | number {
  if (!Object.hasOwn(layout.config.apps, appId)) {
    io.err(`delivery-kit: unknown app: ${appId}\n`);
    return EXIT_USAGE;
  }
  const game = appLayout(layout, appId);
  try {
    return { config: loadProjectConfig(game.configFile), game, layout };
  } catch (error) {
    io.err(`delivery-kit: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
}

/** Parse a one-app command and resolve its app, or print the problem and return a code. */
export function resolveCommand(
  io: Io,
  root: string,
  command: Command,
  args: string[],
): (ResolvedApp & ParsedArgs & { readonly app: string }) | number {
  const parsed = parseOrUsage(io, command, args);
  if (typeof parsed === "number") {
    return parsed;
  }
  const { app } = parsed;
  if (app === undefined) {
    io.err(`delivery-kit: ${command} requires APP\n${commandUsage(command)}\n`);
    return EXIT_USAGE;
  }
  const layout = layoutOrExit(io, root);
  if (typeof layout === "number") {
    return layout;
  }
  const resolved = resolveApp(io, layout, app);
  return typeof resolved === "number" ? resolved : { ...resolved, ...parsed, app };
}
