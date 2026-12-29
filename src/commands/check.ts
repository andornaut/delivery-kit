// check [PROJECT...]: validate each delivery project's delivery-kit.json, the Git settings of its
// checkout, its hosted workflow pins and its tracked paths, and the schedule across the workspace's
// projects. The handler writes the outcome as one JSON line; the CLI prints it as text unless --format json is given.
import { join } from "node:path";

import { gitSync } from "../lib/checkout.ts";
import { EXIT_INVALID, EXIT_OK, type Handler, type Io } from "../lib/cli.ts";
import type { ProjectListing } from "../lib/coordination.ts";
import { cronOf, sharedWeekMinutes } from "../lib/cron.ts";
import { sortedJson } from "../lib/json.ts";
import type { Problem } from "../lib/problems.ts";
import { type ProjectLocation, projectProblems, projectsWithoutFolder } from "../lib/project.ts";
import type { ProjectSettings } from "../lib/project-config.ts";
import { forbiddenPath } from "../lib/tracked-paths.ts";
import { hostedCommits } from "../state/pin.ts";
import { hostedPinProblems } from "./hosted-pins.ts";
import { parseAndOpen, runningToolRoot, selectedProjects } from "./project.ts";

interface Checked {
  readonly location: ProjectLocation;
  readonly config: ProjectSettings | undefined;
  readonly problems: Problem[];
  readonly warnings: readonly Problem[];
}

/**
 * The tracked path for which the gate would refuse the local delivered branch. It is a warning, since a
 * problem would keep the runner from starting for the other projects.
 */
function forbiddenPathWarnings(repo: string, main: string): Problem[] {
  const args = ["ls-tree", "-r", "-z", "--name-only", "--full-tree", `refs/heads/${main}`];
  const path = forbiddenPath(gitSync(repo, args).out.split("\0"));
  return path === undefined
    ? []
    : [
        {
          code: "tracked-path-forbidden",
          message: `is tracked on ${main}; the gate refuses every commit that has it`,
          path: join(repo, path),
        },
      ];
}

function checkProject(hosted: ReadonlySet<string>, location: ProjectLocation): Checked {
  const { config, problems, settings } = projectProblems(location);
  const warnings =
    config === undefined ? [] : forbiddenPathWarnings(location.repo, config.git.main);
  if (settings !== undefined) {
    problems.push(...hostedPinProblems(hosted, location.repo));
  }
  return { config: settings, location, problems, warnings };
}

/** The outcome of checking a workspace: each selected project's problems and the workspace problems. */
interface WorkspaceCheck {
  readonly projects: readonly {
    readonly projectId: string;
    readonly config: string;
    readonly problems: readonly Problem[];
    readonly warnings: readonly Problem[];
  }[];
  readonly problems: readonly Problem[];
  /** A listed project without its folder, unless projects are named. It keeps no other project from running. */
  readonly warnings: readonly Problem[];
  /** Every problem, those of the workspace first, each project problem with its project as subject. */
  readonly every: readonly Problem[];
}

/**
 * Check the named projects, or every delivery project without a name, and the schedule across the projects
 * of the workspace. A workspace that lists no delivery projects is a problem. Throws for a named project that
 * does not resolve. Reads files and the local Git configuration only; nothing reaches the network.
 */
export function checkWorkspace(
  io: Io,
  listing: ProjectListing,
  named: readonly string[],
): WorkspaceCheck {
  const selected = selectedProjects(listing, named);
  const all = named.length === 0 ? selected : selectedProjects(listing, []);
  const toolRoot = runningToolRoot(io);
  const hosted = toolRoot === undefined ? new Set<string>() : hostedCommits(toolRoot);
  const checked = all.map((location) => checkProject(hosted, location));
  const ids = new Set(selected.map((location) => location.id));
  const schedules = checked.flatMap(({ config, location }) =>
    config?.cron === undefined ? [] : [{ cron: cronOf(config.cron), id: location.id }],
  );
  // One workspace problem per set of projects sharing minutes of the week, naming the first shared minute.
  const problems: Problem[] = sharedWeekMinutes(schedules)
    .filter((shared) => named.length === 0 || shared.ids.some((id) => ids.has(id)))
    .map(({ count, ids: users, minute }) => {
      const more = count === 1 ? "" : ` (${count} shared minutes of the week)`;
      const message = `schedule minute ${minute} of the week is used by ${users.join(", ")}${more}`;
      return { code: "schedule-shared", message };
    });
  if (all.length === 0) {
    problems.push({
      code: "projects-none",
      message: "lists no delivery projects: no listed project checkout holds delivery-kit.json",
      path: listing.workspace,
    });
  }
  const projects = checked
    .filter(({ location }) => ids.has(location.id))
    .map(({ location, problems: found, warnings: warned }) => ({
      config: location.config,
      problems: found,
      projectId: location.id,
      warnings: warned,
    }));
  const every = [
    ...problems,
    ...projects.flatMap(({ problems: found, projectId }) =>
      found.map((problem) => ({ ...problem, subject: projectId })),
    ),
  ];
  const warnings = (named.length === 0 ? projectsWithoutFolder(listing) : []).map(
    ({ path, project }) => ({
      code: "project-folder-missing",
      message: `the folder of the listed project ${project} does not exist, so it is not checked or delivered`,
      path: path as string,
      subject: project,
    }),
  );
  return { every, problems, projects, warnings };
}

/**
 * Write `{schema, projects: [{projectId, config, problems, warnings}], ok, problems, warnings, workspace}` as one JSON
 * line. Top-level problems concern the workspace, such as a scheduled minute two projects share or a workspace
 * without delivery projects. Any problem exits 1.
 */
export const check: Handler = (io, search, args) => {
  const { listing, projects: named } = parseAndOpen(search, "check", args);
  const { every, problems, projects, warnings } = checkWorkspace(io, listing, named);
  const ok = every.length === 0;
  io.out(
    `${sortedJson({ ok, problems, projects, schema: 1, warnings, workspace: listing.workspace })}\n`,
  );
  return ok ? EXIT_OK : EXIT_INVALID;
};
