// Argument parsing and root resolution shared by every command: the Coordination Kit root lists
// the apps, and each APP positional names one of them.
import { realpathSync } from "node:fs";
import { parseArgs, type ParseArgsConfig } from "node:util";

import { type AppLocation, type DeliveryApp, deliveryApps, loadApp, namedApp } from "../lib/app.ts";
import { type Io, UsageError } from "../lib/cli.ts";
import {
  type AppListing,
  type CoordinationKit,
  listApps,
  openCoordinationKit,
} from "../lib/coordination.ts";
import { cpuCount } from "../lib/overrides.ts";
import { Refusal } from "../lib/problems.ts";
import { APP_ID, type ProjectConfig } from "../lib/project-config.ts";
import { compareText, MESSAGE_ADDRESS } from "../lib/values.ts";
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
  /** The REV positional after APP, for a command that takes one. */
  readonly revision: string | undefined;
  readonly values: Values;
}

/** A REV positional: a commit SHA, branch or tag that Git cannot read as an option. */
const REVISION = /^[^-\s]\S*$/u;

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

/** The options and positionals of a command line, or a UsageError that names no option value. */
function parsedArgs(command: Command, args: string[]) {
  const options: NonNullable<ParseArgsConfig["options"]> = SPECS[command].options;
  const parsed = parseArgs({ allowPositionals: true, args, options, strict: false, tokens: true });
  for (const token of parsed.tokens) {
    if (token.kind !== "option") {
      continue;
    }
    const { inlineValue, name, rawName, value } = token;
    if (!Object.hasOwn(options, name)) {
      throw new UsageError(`unknown option ${rawName}`);
    }
    // Every option takes a value; one that looks like an option needs the --NAME=VALUE form.
    if (value === undefined || (!inlineValue && /^-./u.test(value))) {
      throw new UsageError(`${rawName} needs a value`);
    }
  }
  return { positionals: parsed.positionals, values: parsed.values as Values };
}

/**
 * Parse a command's options and its APP and REV positionals, if it takes any, and apply the
 * command's required options and value checks. Throws a UsageError.
 */
export function parseCommandArgs(command: Command, args: string[]): ParsedArgs {
  const spec = SPECS[command];
  const { positionals, values } = parsedArgs(command, args);
  const limit = { many: Infinity, none: 0, required: 1 }[spec.app];
  // The argument can be the rest of an unquoted option value, so it is not printed.
  if (positionals.length > limit + ("revision" in spec ? 1 : 0)) {
    throw new UsageError("unexpected argument");
  }
  if (positionals.length === 0 && spec.app === "required") {
    throw new UsageError("APP is required");
  }
  const apps = [...new Set(positionals.slice(0, limit))];
  if (!apps.every((app) => APP_ID.test(app))) {
    throw new UsageError("APP must be an app ID");
  }
  const revision = positionals[limit];
  if (revision !== undefined && !REVISION.test(revision)) {
    throw new UsageError("REV must be a commit SHA, branch or tag");
  }
  for (const name of "required" in spec ? spec.required : []) {
    if (values[name] === undefined) {
      throw new UsageError(`--${name} is required`);
    }
  }
  for (const [name, check] of Object.entries("checks" in spec ? spec.checks : {})) {
    const value = option(values, name);
    const problem = value === undefined ? undefined : (check as OptionCheck)(value);
    if (problem !== undefined) {
      throw new UsageError(`--${name} ${problem}`);
    }
  }
  if (!notifyAddresses(values).every((address) => MESSAGE_ADDRESS.test(address))) {
    throw new UsageError("--notify must be APP or APP/ROLE");
  }
  return { app: apps.length === 1 ? apps[0] : undefined, apps, revision, values };
}

/** The Coordination Kit at a root and its `session list`. */
export interface OpenRoot {
  readonly kit: CoordinationKit;
  readonly listing: AppListing;
}

/** Parse a command and open its root. A refusal of the root names the command's one app. */
export function parseAndOpen(
  io: Io,
  root: string,
  command: Command,
  args: string[],
): OpenRoot & ParsedArgs {
  const parsed = parseCommandArgs(command, args);
  try {
    const kit = openCoordinationKit(io.env, root);
    return { ...parsed, kit, listing: listApps(io.env, kit) };
  } catch (error) {
    if (error instanceof Refusal && parsed.app !== undefined) {
      throw new Refusal(error.code, error.reason, { app: parsed.app });
    }
    throw error;
  }
}

export interface LocatedApp extends OpenRoot {
  readonly app: string;
  readonly revision: string | undefined;
  readonly values: Values;
  readonly location: AppLocation;
}

export interface ResolvedApp extends LocatedApp {
  readonly deliveryApp: DeliveryApp;
  readonly config: ProjectConfig;
}

/**
 * Parse a command with a required APP and find that app in the Coordination Kit app list without
 * loading its delivery-kit.json or Git settings.
 */
export function locateApp(io: Io, root: string, command: Command, args: string[]): LocatedApp {
  const opened = parseAndOpen(io, root, command, args);
  const app = opened.app as string;
  return { ...opened, app, location: namedApp(opened.listing, app) };
}

/** Parse a command with a required APP and load that app. */
export function resolveApp(io: Io, root: string, command: Command, args: string[]): ResolvedApp {
  const located = locateApp(io, root, command, args);
  const { app: deliveryApp, config } = loadApp(cpuCount(io.env), located.location);
  return { ...located, config, deliveryApp };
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

/** The named apps in app ID order, or every delivery app without a name. */
export function selectedApps(listing: AppListing, apps: readonly string[]): AppLocation[] {
  if (apps.length === 0) {
    return deliveryApps(listing);
  }
  return apps.map((app) => namedApp(listing, app)).sort((a, b) => compareText(a.id, b.id));
}
