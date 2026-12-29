import { realpathSync } from "node:fs";
import { parseArgs, type ParseArgsConfig } from "node:util";

import { type Io, UsageError } from "../lib/cli.ts";
import {
  type Found,
  isSeveral,
  type ProjectListing,
  type WorkspaceSearch,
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
import type { ProjectConfig } from "../lib/project-config.ts";
import { compareText, MESSAGE_ADDRESS, PROJECT_ID } from "../lib/values.ts";
import { busPaths } from "../state/paths.ts";
import { toolRootOf } from "../state/pin.ts";
import { assertRunnerProtocol } from "../status/status.ts";
import type { Host } from "../supervision/platform.ts";
import { type Command, type OptionCheck, SPECS } from "./spec.ts";

type Values = Readonly<Record<string, string | readonly string[] | boolean | undefined>>;

interface ParsedArgs {
  /** Set only when the command names one distinct project. */
  readonly project: string | undefined;
  /** The PROJECT positionals, once each in the order given; empty selects every delivery project. */
  readonly projects: readonly string[];
  /** The PATH positional, for a command that takes one. */
  readonly path: string | undefined;
  /** The REV positional after PROJECT, for a command that takes one. */
  readonly revision: string | undefined;
  readonly values: Values;
}

/** Reject whitespace and leading dashes here. Git resolves the revision later. */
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
    if (options[name]?.type === "boolean") {
      if (value !== undefined) {
        throw new UsageError(`${rawName} takes no value`);
      }
      continue;
    }
    // A value that looks like an option needs the --NAME=VALUE form.
    if (value === undefined || (!inlineValue && /^-./u.test(value))) {
      throw new UsageError(`${rawName} needs a value`);
    }
  }
  return { positionals: parsed.positionals, values: parsed.values as Values };
}

export function parseCommandArgs(command: Command, args: string[]): ParsedArgs {
  const spec = SPECS[command];
  const { positionals, values } = parsedArgs(command, args);
  const limit = { many: Infinity, none: 0, required: 1 }[spec.project];
  const takesPath = "path" in spec;
  // The argument can be the rest of an unquoted option value, so it is not printed.
  if (positionals.length > limit + ("revision" in spec || takesPath ? 1 : 0)) {
    throw new UsageError("unexpected argument");
  }
  if (positionals.length === 0 && spec.project === "required") {
    throw new UsageError("PROJECT is required");
  }
  const projects = [...new Set(positionals.slice(0, limit))];
  if (!projects.every((project) => PROJECT_ID.test(project))) {
    throw new UsageError("PROJECT must be a project ID");
  }
  const path = takesPath ? positionals[limit] : undefined;
  if (takesPath && !path) {
    throw new UsageError("PATH is required");
  }
  const revision = takesPath ? undefined : positionals[limit];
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
  const project = projects.length === 1 ? projects[0] : undefined;
  return { path, project, projects, revision, values };
}

/** Parse a command and find its workspace, by the first project when it names any. */
export function parseAndFind(
  search: WorkspaceSearch,
  command: Command,
  args: string[],
): ParsedArgs & { readonly found: Found } {
  const parsed = parseCommandArgs(command, args);
  return { ...parsed, found: search.find(parsed.projects[0]) };
}

/** Parse a command that acts on one workspace and find it; outside one, refuse and list them. */
export function parseAndOpen(
  search: WorkspaceSearch,
  command: Command,
  args: string[],
): ParsedArgs & { readonly listing: ProjectListing } {
  const { found, ...parsed } = parseAndFind(search, command, args);
  if (isSeveral(found)) {
    const workspaces = found.map(({ workspace }) => workspace);
    const choices = workspaces.length === 0 ? "there is none" : workspaces.join(", ");
    throw new Refusal(
      "workspace-required",
      `the working directory is in no workspace; name one with --workspace: ${choices}`,
      { workspaces },
    );
  }
  return { ...parsed, listing: found };
}

interface LocatedProject {
  readonly listing: ProjectListing;
  readonly project: string;
  readonly revision: string | undefined;
  readonly values: Values;
  readonly location: ProjectLocation;
}

interface ResolvedProject extends LocatedProject {
  readonly deliveryProject: DeliveryProject;
  readonly config: ProjectConfig;
}

/**
 * Parse a command with a required PROJECT and find that project in the Coordination Kit project list without
 * loading its delivery-kit.json or Git settings.
 */
export function locateProject(
  search: WorkspaceSearch,
  command: Command,
  args: string[],
): LocatedProject {
  const opened = parseAndOpen(search, command, args);
  const project = opened.project as string;
  return { ...opened, location: namedProject(opened.listing, project), project };
}

export function host(io: Io): Host {
  return { env: io.env, platform: io.platform ?? process.platform };
}

/** Refuse when the workspace's running runner does not understand what this command writes. */
export function assertRunner(listing: ProjectListing): void {
  assertRunnerProtocol(busPaths(kitStateDir(listing)));
}

/** Parse a command with a required PROJECT and load that project. */
export function resolveProject(
  search: WorkspaceSearch,
  command: Command,
  args: string[],
): ResolvedProject {
  const located = locateProject(search, command, args);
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

/** Return projects in ID order. An empty selection means every delivery project. */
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
