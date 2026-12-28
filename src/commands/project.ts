// Argument parsing and root resolution shared by every command: the Coordination Kit root lists
// the projects, and each PROJECT positional names one of them.
import { realpathSync } from "node:fs";
import { parseArgs, type ParseArgsConfig } from "node:util";

import { type Io, UsageError } from "../lib/cli.ts";
import {
  type CoordinationKit,
  listProjects,
  openCoordinationKit,
  type ProjectListing,
} from "../lib/coordination.ts";
import { Refusal } from "../lib/problems.ts";
import {
  type DeliveryProject,
  deliveryProjects,
  kitStateDir,
  loadProject,
  namedProject,
  type ProjectLocation,
} from "../lib/project.ts";
import { PROJECT_ID, type ProjectConfig } from "../lib/project-config.ts";
import { compareText, MESSAGE_ADDRESS } from "../lib/values.ts";
import { busPaths } from "../state/paths.ts";
import { toolRootOf } from "../state/pin.ts";
import { assertRunnerProtocol } from "../status/status.ts";
import type { Host } from "../supervision/platform.ts";
import { type Command, type OptionCheck, SPECS } from "./spec.ts";

export type Values = Readonly<Record<string, string | readonly string[] | boolean | undefined>>;

export interface ParsedArgs {
  /**
   * The one PROJECT positional, or undefined when the command takes none or is given none or several.
   */
  readonly project: string | undefined;
  /** The PROJECT positionals, once each in the order given; empty selects every delivery project. */
  readonly projects: readonly string[];
  /** The REV positional after PROJECT, for a command that takes one. */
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
 * Parse a command's options and its PROJECT and REV positionals, if it takes any, and apply the
 * command's required options and value checks. Throws a UsageError.
 */
export function parseCommandArgs(command: Command, args: string[]): ParsedArgs {
  const spec = SPECS[command];
  const { positionals, values } = parsedArgs(command, args);
  const limit = { many: Infinity, none: 0, required: 1 }[spec.project];
  // The argument can be the rest of an unquoted option value, so it is not printed.
  if (positionals.length > limit + ("revision" in spec ? 1 : 0)) {
    throw new UsageError("unexpected argument");
  }
  if (positionals.length === 0 && spec.project === "required") {
    throw new UsageError("PROJECT is required");
  }
  const projects = [...new Set(positionals.slice(0, limit))];
  if (!projects.every((project) => PROJECT_ID.test(project))) {
    throw new UsageError("PROJECT must be a project ID");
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
    throw new UsageError("--notify must be PROJECT or PROJECT/ROLE");
  }
  return { project: projects.length === 1 ? projects[0] : undefined, projects, revision, values };
}

/** The Coordination Kit at a root and its `session list`. */
export interface OpenRoot {
  readonly kit: CoordinationKit;
  readonly listing: ProjectListing;
}

/** Parse a command and open its root. A refusal of the root names the command's one project. */
export function parseAndOpen(
  io: Io,
  root: string,
  command: Command,
  args: string[],
): OpenRoot & ParsedArgs {
  const parsed = parseCommandArgs(command, args);
  try {
    const kit = openCoordinationKit(io.env, root);
    return { ...parsed, kit, listing: listProjects(io.env, kit) };
  } catch (error) {
    if (error instanceof Refusal && parsed.project !== undefined) {
      throw new Refusal(error.code, error.reason, { project: parsed.project });
    }
    throw error;
  }
}

export interface LocatedProject extends OpenRoot {
  readonly project: string;
  readonly revision: string | undefined;
  readonly values: Values;
  readonly location: ProjectLocation;
}

export interface ResolvedProject extends LocatedProject {
  readonly deliveryProject: DeliveryProject;
  readonly config: ProjectConfig;
}

/**
 * Parse a command with a required PROJECT and find that project in the Coordination Kit project list without
 * loading its delivery-kit.json or Git settings.
 */
export function locateProject(
  io: Io,
  root: string,
  command: Command,
  args: string[],
): LocatedProject {
  const opened = parseAndOpen(io, root, command, args);
  const project = opened.project as string;
  return { ...opened, location: namedProject(opened.listing, project), project };
}

/** What the choice of a service manager depends on. */
export function host(io: Io): Host {
  return { env: io.env, platform: io.platform ?? process.platform };
}

/** Refuse when the root's running runner does not understand what this command writes. */
export function assertRunner(listing: ProjectListing): void {
  assertRunnerProtocol(busPaths(kitStateDir(listing)));
}

/** Parse a command with a required PROJECT and load that project. */
export function resolveProject(
  io: Io,
  root: string,
  command: Command,
  args: string[],
): ResolvedProject {
  const located = locateProject(io, root, command, args);
  const { config, project: deliveryProject } = loadProject(located.location);
  return { ...located, config, deliveryProject };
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

/** The named projects in project ID order, or every delivery project without a name. */
export function selectedProjects(
  listing: ProjectListing,
  projects: readonly string[],
): ProjectLocation[] {
  if (projects.length === 0) {
    return deliveryProjects(listing);
  }
  return projects
    .map((project) => namedProject(listing, project))
    .sort((a, b) => compareText(a.id, b.id));
}
