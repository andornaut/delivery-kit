// The delivery projects of a workspace: each listed project whose checkout holds
// delivery-kit.json. The file names no project: its project is the listed project whose path holds it.
// Delivery Kit keeps all its state in `<workspace>/.delivery-kit/`: the workspace runner's identity and
// locks there, and each project's bus in `projects/<id>/bus/`.
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { checkoutGit } from "./checkout.ts";
import type { ListedProject, ProjectListing } from "./coordination.ts";
import { nameOf, type Problem, ProblemsError, Refusal } from "./problems.ts";
import {
  loadProjectConfig,
  PROJECT_ID,
  type ProjectConfig,
  type ProjectSettings,
} from "./project-config.ts";
import { ValidationError } from "./validate.ts";
import { compareText, errorMessage } from "./values.ts";

export const CONFIG_FILE = "delivery-kit.json";

export interface DeliveryProject {
  /** The Coordination Kit project ID. */
  readonly id: string;
  /** The real path of the project checkout. */
  readonly repo: string;
  readonly configFile: string;
  /** The bus state directory: runner state, locks, outbox and receipts. */
  readonly busDir: string;
}

/** A project's ID and absolute checkout, configuration and state paths. */
export interface ProjectLocation {
  readonly id: string;
  readonly repo: string;
  readonly config: string;
  readonly state: string;
  /** The other listed projects whose path is this checkout; a delivery project's path holds only it. */
  readonly sharedWith: readonly string[];
}

/** Delivery Kit's state directory: `.delivery-kit` in the workspace. */
export function kitStateDir(listing: Pick<ProjectListing, "workspace">): string {
  return join(listing.workspace, ".delivery-kit");
}

function exists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function realPath(path: string): string {
  return exists(path) ? realpathSync(path) : path;
}

function location(
  listing: ProjectListing,
  listed: ListedProject,
  checkout: string,
): ProjectLocation {
  const repo = realPath(checkout);
  return {
    config: join(repo, CONFIG_FILE),
    id: listed.project,
    repo,
    sharedWith: listing.projects
      .filter(
        ({ path, project }) =>
          project !== listed.project && path !== null && realPath(path) === repo,
      )
      .map(({ project }) => project),
    state: join(kitStateDir(listing), "projects", listed.project, "bus"),
  };
}

/**
 * The delivery projects, sorted by ID: listed projects with a valid ID and a checkout that holds
 * delivery-kit.json. Projects without a path or without that file are not delivery projects.
 */
export function deliveryProjects(listing: ProjectListing): ProjectLocation[] {
  return listing.projects
    .filter(
      ({ path, project }) =>
        PROJECT_ID.test(project) && path !== null && exists(join(path, CONFIG_FILE)),
    )
    .map((listed) => location(listing, listed, listed.path as string))
    .sort((a, b) => compareText(a.id, b.id));
}

/** The listed projects whose folder does not exist: whether they are delivery projects is unknown. */
export function projectsWithoutFolder(listing: ProjectListing): ListedProject[] {
  return listing.projects.filter(({ path }) => path !== null && !exists(path));
}

/**
 * The named project. An unlisted project (`project-unknown`) and one without a path (`project-path-missing`)
 * throw a Refusal; a checkout without delivery-kit.json throws an Error.
 */
export function namedProject(listing: ProjectListing, project: string): ProjectLocation {
  const entry = listing.projects.find((listed) => listed.project === project);
  if (entry === undefined) {
    throw new Refusal(
      "project-unknown",
      `Coordination Kit does not list ${project} in ${nameOf(listing.workspace)}`,
      { project },
    );
  }
  if (entry.path === null) {
    throw new Refusal(
      "project-path-missing",
      `Coordination Kit lists ${project} without a path in ${nameOf(listing.workspace)}`,
      {
        project,
      },
    );
  }
  const found = location(listing, entry, entry.path);
  if (!exists(found.config)) {
    throw new Error(`${project} is not a delivery project: ${found.config} is missing`);
  }
  return found;
}

/** The problems with a project's delivery-kit.json, one per validation issue. */
function configProblems(path: string, error: unknown): Problem[] {
  return error instanceof ValidationError
    ? error.issues.map((message) => ({ code: "config-invalid", message, path }))
    : [
        {
          code: "config-unreadable",
          // The problem names the path itself.
          message: errorMessage(error).replace(`${path}: `, ""),
          path,
        },
      ];
}

/**
 * A project's delivery-kit.json settings, undefined when the file does not load, and its
 * configuration as loaded, undefined with any problem, with every problem: the file, other listed
 * projects sharing its path and the checkout's Git settings.
 */
export function projectProblems(location: ProjectLocation): {
  readonly config: ProjectConfig | undefined;
  readonly problems: Problem[];
  readonly settings: ProjectSettings | undefined;
} {
  let settings: ProjectSettings | undefined;
  const problems: Problem[] = [];
  try {
    settings = loadProjectConfig(location.config);
  } catch (error) {
    problems.push(...configProblems(location.config, error));
  }
  if (location.sharedWith.length > 0) {
    const ids = [location.id, ...location.sharedWith].sort().join(", ");
    problems.push({
      code: "project-path-shared",
      message: `is the path of Coordination Kit projects ${ids}; each project path holds at most one project`,
      path: location.repo,
    });
  }
  const derived = checkoutGit(location.repo);
  problems.push(...derived.problems);
  const config =
    settings === undefined || derived.git === undefined || problems.length > 0
      ? undefined
      : { ...settings, git: derived.git };
  return { config, problems, settings };
}

/**
 * Load the project's delivery-kit.json and derive its checkout's Git settings; throws a
 * ProblemsError with every problem when any is found.
 */
export function loadProject(location: ProjectLocation): {
  readonly project: DeliveryProject;
  readonly config: ProjectConfig;
} {
  const { config, problems } = projectProblems(location);
  if (config === undefined) {
    throw new ProblemsError(problems);
  }
  return {
    config,
    project: {
      busDir: location.state,
      configFile: location.config,
      id: location.id,
      repo: location.repo,
    },
  };
}
