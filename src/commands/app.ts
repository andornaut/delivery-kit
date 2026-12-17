// Argument parsing and app resolution shared by every command: the APP positional resolves to its
// checkout through Coordination Kit, then to its delivery-kit.json and state directory.
import { parseArgs } from "node:util";

import { type AppLocation, type DeliveryApp, loadApp, locateApp } from "../lib/app.ts";
import { EXIT_INVALID, EXIT_REFUSED, EXIT_USAGE, type Io } from "../lib/cli.ts";
import {
  appCheckout,
  type CoordinationKit,
  CoordinationRefusal,
  openCoordinationKit,
} from "../lib/coordination.ts";
import { dumpsJson } from "../lib/json.ts";
import { APP_ID, type ProjectConfig } from "../lib/project-config.ts";
import { errorMessage, MESSAGE_ADDRESS } from "../lib/values.ts";
import { type Command, commandUsage, SPECS } from "./spec.ts";

export type Values = Readonly<Record<string, string | readonly string[] | boolean | undefined>>;

export interface ParsedArgs {
  readonly app: string;
  readonly values: Values;
}

/** The `--notify` addresses, once each. */
export function notifyAddresses(values: Values): readonly string[] {
  const { notify } = values;
  return Array.isArray(notify) ? [...new Set(notify as string[])] : [];
}

/** A string option's value; undefined when it is absent. */
export function option(values: Values, name: string): string | undefined {
  const value = values[name];
  return typeof value === "string" ? value : undefined;
}

/** Parse a command's options and its one APP positional. Throws on a usage error. */
export function parseCommandArgs(command: Command, args: string[]): ParsedArgs {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    args,
    options: SPECS[command].options,
    strict: true,
  });
  const [app, extra] = positionals;
  if (extra !== undefined) {
    throw new Error(`unexpected argument: ${extra}`);
  }
  if (app === undefined) {
    throw new Error(`${command} requires APP`);
  }
  if (!APP_ID.test(app)) {
    throw new Error(`APP ${app}: must be an app ID`);
  }
  const parsed = values as Values;
  for (const address of notifyAddresses(parsed)) {
    if (!MESSAGE_ADDRESS.test(address)) {
      throw new Error(`--notify ${address}: must be APP or APP/ROLE`);
    }
  }
  return { app, values: parsed };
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

/** Print a resolution failure: a refusal as one JSON line (exit 3), anything else as exit 1. */
export function resolutionFailure(io: Io, app: string, error: unknown): number {
  if (error instanceof CoordinationRefusal) {
    io.err(`${dumpsJson({ app, error: error.code })}\n`);
    return EXIT_REFUSED;
  }
  io.err(`delivery-kit: ${errorMessage(error)}\n`);
  return EXIT_INVALID;
}

export interface LocatedApp {
  readonly kit: CoordinationKit;
  readonly location: AppLocation;
}

/** Resolve APP through the Coordination Kit at `root` to its paths. Throws on a problem. */
export function locate(io: Io, root: string, app: string): LocatedApp {
  const kit = openCoordinationKit(io.env, root);
  return { kit, location: locateApp(io.env, appCheckout(io.env, kit, app)) };
}

export interface ResolvedCommand extends LocatedApp, ParsedArgs {
  readonly game: DeliveryApp;
  readonly config: ProjectConfig;
}

/** Parse a command and load its app, or print the problem and return a code. */
export function resolveCommand(
  io: Io,
  root: string,
  command: Command,
  args: string[],
): ResolvedCommand | number {
  const parsed = parseOrUsage(io, command, args);
  if (typeof parsed === "number") {
    return parsed;
  }
  let located: LocatedApp;
  try {
    located = locate(io, root, parsed.app);
  } catch (error) {
    return resolutionFailure(io, parsed.app, error);
  }
  try {
    const { app: game, config } = loadApp(located.location, parsed.app);
    return { ...parsed, ...located, config, game };
  } catch (error) {
    io.err(`delivery-kit: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
}
