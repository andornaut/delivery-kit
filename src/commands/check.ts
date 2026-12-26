// check [PROJECT...]: validate each delivery project's delivery-kit.json, the Git settings of its
// checkout and its hosted workflow pins, and the schedule across the root's projects. The handler
// writes the outcome as one JSON line; the CLI prints it as text unless --format json is given.
import { EXIT_INVALID, EXIT_OK, type Handler, type Io } from "../lib/cli.ts";
import type { ProjectListing } from "../lib/coordination.ts";
import { cronOf, sharedWeekMinutes } from "../lib/cron.ts";
import { sortedJson } from "../lib/json.ts";
import { cpuCount } from "../lib/overrides.ts";
import type { Problem } from "../lib/problems.ts";
import { type ProjectLocation, projectProblems } from "../lib/project.ts";
import type { ProjectSettings } from "../lib/project-config.ts";
import { hostedCommits } from "../state/pin.ts";
import { hostedPinProblems } from "./hosted-pins.ts";
import { parseAndOpen, runningToolRoot, selectedProjects } from "./project.ts";

interface Checked {
  readonly location: ProjectLocation;
  readonly config: ProjectSettings | undefined;
  readonly problems: Problem[];
}

function checkProject(
  cpus: number,
  hosted: ReadonlySet<string>,
  location: ProjectLocation,
): Checked {
  const { problems, settings } = projectProblems(cpus, location);
  if (settings !== undefined) {
    problems.push(...hostedPinProblems(hosted, location.repo));
  }
  return { config: settings, location, problems };
}

/** The outcome of checking a root: each selected project's problems and the root problems. */
export interface RootCheck {
  readonly projects: readonly {
    readonly projectId: string;
    readonly config: string;
    readonly problems: readonly Problem[];
    readonly warnings: readonly Problem[];
  }[];
  readonly problems: readonly Problem[];
  /** Every root and project problem, root problems first, each project problem with its project as subject. */
  readonly every: readonly Problem[];
}

/**
 * Check the named projects, or every delivery project without a name, and the schedule across the root's
 * projects. A root that lists no delivery projects is a root problem. Throws for a named project that does not
 * resolve. Reads files and the local Git configuration only; nothing reaches the network.
 */
export function checkRoot(io: Io, listing: ProjectListing, named: readonly string[]): RootCheck {
  const selected = selectedProjects(listing, named);
  const all = selectedProjects(listing, []);
  const toolRoot = runningToolRoot(io);
  const hosted = toolRoot === undefined ? new Set<string>() : hostedCommits(toolRoot);
  const cpus = cpuCount(io.env);
  const checked = all.map((location) => checkProject(cpus, hosted, location));
  const ids = new Set(selected.map((location) => location.id));
  const schedules = checked.flatMap(({ config, location }) =>
    config?.cron === undefined ? [] : [{ cron: cronOf(config.cron), id: location.id }],
  );
  // One root problem per set of projects sharing minutes of the week, naming the first shared minute.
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
      path: listing.root,
    });
  }
  const projects = checked
    .filter(({ location }) => ids.has(location.id))
    .map(({ location, problems: found }) => ({
      config: location.config,
      problems: found,
      projectId: location.id,
      warnings: [],
    }));
  const every = [
    ...problems,
    ...projects.flatMap(({ problems: found, projectId }) =>
      found.map((problem) => ({ ...problem, subject: projectId })),
    ),
  ];
  return { every, problems, projects };
}

/**
 * Write `{schema, projects: [{projectId, config, problems, warnings}], ok, problems, warnings}` as one JSON
 * line. Top-level problems concern the root, such as a scheduled minute two projects share or a root
 * without delivery projects. Any problem exits 1.
 */
export const check: Handler = (io, root, args) => {
  const { listing, projects: named } = parseAndOpen(io, root, "check", args);
  const { every, problems, projects } = checkRoot(io, listing, named);
  const ok = every.length === 0;
  io.out(`${sortedJson({ ok, problems, projects, schema: 1, warnings: [] })}\n`);
  return ok ? EXIT_OK : EXIT_INVALID;
};
