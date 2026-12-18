// Argument parsing and root resolution shared by every command: the Coordination Kit root lists
// the apps, and each APP positional names one of them.
import { realpathSync } from "node:fs";
import { parseArgs } from "node:util";

import { type AppLocation, type DeliveryApp, deliveryApps, loadApp, namedApp } from "../lib/app.ts";
import { EXIT_INVALID, EXIT_REFUSED, EXIT_USAGE, type Io } from "../lib/cli.ts";
import {
  type CoordinationKit,
  CoordinationRefusal,
  openCoordinationKit,
  roleList,
  type RoleListing,
} from "../lib/coordination.ts";
import { sortedJson } from "../lib/json.ts";
import { cpuCount } from "../lib/overrides.ts";
import { APP_ID, type ProjectConfig } from "../lib/project-config.ts";
import { errorMessage, MESSAGE_ADDRESS } from "../lib/values.ts";
import { toolRootOf } from "../state/pin.ts";
import { type Command, type OptionCheck, SPECS } from "./spec.ts";

export type Values = Readonly<Record<string, string | readonly string[] | boolean | undefined>>;

export interface ParsedArgs {
  /**
   * The one APP positional, or undefined when the command takes none or is given none or several.
   */
  readonly app: string | undefined;
  /** The APP positionals, once each in the order given; empty selects every delivery app. */
  readonly apps: readonly string[];
  readonly values: Values;
}

/** A failure to resolve one named app, with that app. */
export class NamedAppFailure extends Error {
  readonly app: string;
  readonly failure: unknown;

  constructor(app: string, failure: unknown) {
    super(errorMessage(failure));
    this.app = app;
    this.failure = failure;
  }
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

/** A required string option's value, which parseCommandArgs has ensured is present. */
export function requiredOption(values: Values, name: string): string {
  const value = option(values, name);
  if (value === undefined) {
    throw new Error(`--${name} is missing`);
  }
  return value;
}

/**
 * Parse a command's options and its APP positionals, if it takes any, and apply the command's
 * required options and value checks. Throws on a usage error.
 */
export function parseCommandArgs(command: Command, args: string[]): ParsedArgs {
  const spec = SPECS[command];
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    args,
    options: spec.options,
    strict: true,
  });
  const limit = { many: Infinity, none: 0, required: 1 }[spec.app];
  const extra = positionals[limit];
  if (extra !== undefined) {
    throw new Error(`unexpected argument: ${extra}`);
  }
  if (positionals.length === 0 && spec.app === "required") {
    throw new Error(`${command} requires APP`);
  }
  for (const app of positionals) {
    if (!APP_ID.test(app)) {
      throw new Error(`APP ${app}: must be an app ID`);
    }
  }
  const apps = [...new Set(positionals)];
  const parsed = values as Values;
  for (const name of "required" in spec ? spec.required : []) {
    if (parsed[name] === undefined) {
      throw new Error(`${command} requires --${name}`);
    }
  }
  for (const [name, check] of Object.entries("checks" in spec ? spec.checks : {})) {
    const value = option(parsed, name);
    const problem = value === undefined ? undefined : (check as OptionCheck)(value);
    if (problem !== undefined) {
      throw new Error(`--${name} ${problem}`);
    }
  }
  for (const address of notifyAddresses(parsed)) {
    if (!MESSAGE_ADDRESS.test(address)) {
      throw new Error(`--notify ${address}: must be APP or APP/ROLE`);
    }
  }
  return { app: apps.length === 1 ? apps[0] : undefined, apps, values: parsed };
}

/** Parse the arguments, or print the problem and return EXIT_USAGE; the dispatcher adds a hint. */
export function parseOrUsage(io: Io, command: Command, args: string[]): ParsedArgs | number {
  try {
    return parseCommandArgs(command, args);
  } catch (error) {
    io.err(`delivery-kit: ${errorMessage(error)}\n`);
    return EXIT_USAGE;
  }
}

/**
 * Print a resolution failure: a refusal as one JSON line (exit 3), anything else as exit 1. A
 * NamedAppFailure names its app in place of `given`.
 */
export function resolutionFailure(io: Io, given: string | undefined, failure: unknown): number {
  const named = failure instanceof NamedAppFailure;
  const app = named ? failure.app : given;
  const error = named ? failure.failure : failure;
  if (error instanceof CoordinationRefusal) {
    io.err(
      `${sortedJson(app === undefined ? { error: error.code } : { app, error: error.code })}\n`,
    );
    return EXIT_REFUSED;
  }
  io.err(`delivery-kit: ${errorMessage(error)}\n`);
  return EXIT_INVALID;
}

/** The Coordination Kit at a root and its `role list`. */
export interface OpenRoot {
  readonly kit: CoordinationKit;
  readonly listing: RoleListing;
}

/** Open the Coordination Kit at `root` and read its apps. Throws on a problem. */
export function openRoot(io: Io, root: string): OpenRoot {
  const kit = openCoordinationKit(io.env, root);
  return { kit, listing: roleList(io.env, kit) };
}

/** Parse a command and open its root, or print the problem and return a code. */
export function parseAndOpen(
  io: Io,
  root: string,
  command: Command,
  args: string[],
): (OpenRoot & ParsedArgs) | number {
  const parsed = parseOrUsage(io, command, args);
  if (typeof parsed === "number") {
    return parsed;
  }
  try {
    return { ...parsed, ...openRoot(io, root) };
  } catch (error) {
    return resolutionFailure(io, parsed.app, error);
  }
}

export interface LocatedApp extends OpenRoot {
  readonly app: string;
  readonly values: Values;
  readonly location: AppLocation;
}

export interface ResolvedApp extends LocatedApp {
  readonly deliveryApp: DeliveryApp;
  readonly config: ProjectConfig;
}

/**
 * Parse a command with a required APP and find that app in the Coordination Kit app list without
 * loading its delivery-kit.json or Git settings, or print the problem and return a code.
 */
export function locateApp(
  io: Io,
  root: string,
  command: Command,
  args: string[],
): LocatedApp | number {
  const opened = parseAndOpen(io, root, command, args);
  if (typeof opened === "number") {
    return opened;
  }
  const app = opened.app as string;
  try {
    return { ...opened, app, location: namedApp(opened.listing, app) };
  } catch (error) {
    return resolutionFailure(io, app, error);
  }
}

/** Parse a command with a required APP and load that app, or print the problem and return a code. */
export function resolveApp(
  io: Io,
  root: string,
  command: Command,
  args: string[],
): ResolvedApp | number {
  const located = locateApp(io, root, command, args);
  if (typeof located === "number") {
    return located;
  }
  try {
    const { app: deliveryApp, config } = loadApp(cpuCount(io.env), located.location);
    return { ...located, config, deliveryApp };
  } catch (error) {
    io.err(`delivery-kit: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
}

/** The package directory of the running CLI, or undefined when it is unknown. */
export function runningToolRoot(io: Io): string | undefined {
  if (io.entry === undefined || io.entry === "") {
    return undefined;
  }
  try {
    return toolRootOf(realpathSync(io.entry));
  } catch {
    return undefined;
  }
}

/**
 * The named apps in app ID order, or every delivery app without a name. Throws a NamedAppFailure
 * for the first named app that does not resolve.
 */
export function selectedApps(listing: RoleListing, apps: readonly string[]): AppLocation[] {
  if (apps.length === 0) {
    return deliveryApps(listing);
  }
  return apps
    .map((app) => {
      try {
        return namedApp(listing, app);
      } catch (error) {
        throw new NamedAppFailure(app, error);
      }
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** An app's loaded configuration, or undefined with the problem loading it. */
export function appConfig(
  cpus: number,
  location: AppLocation,
): { readonly config: ProjectConfig | undefined; readonly problems: string[] } {
  try {
    return { config: loadApp(cpus, location).config, problems: [] };
  } catch (error) {
    return { config: undefined, problems: [errorMessage(error)] };
  }
}
