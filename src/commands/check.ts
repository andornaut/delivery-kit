// check [APP...]: validate each delivery app's delivery-kit.json, the Git settings of its
// checkout and its hosted workflow pins, and the schedule across the root's apps. The handler
// writes the outcome as one JSON line; the CLI prints it as text unless --format json is given.
import { type AppLocation, appProblems } from "../lib/app.ts";
import { EXIT_INVALID, EXIT_OK, type Handler, type Io } from "../lib/cli.ts";
import type { AppListing } from "../lib/coordination.ts";
import { cronOf, sharedWeekMinutes } from "../lib/cron.ts";
import { sortedJson } from "../lib/json.ts";
import { cpuCount } from "../lib/overrides.ts";
import { type Problem, problemText } from "../lib/problems.ts";
import {
  type DeliveryMode,
  deliveryMode,
  type LoadLimitSource,
  type ProjectSettings,
} from "../lib/project-config.ts";
import { errorMessage } from "../lib/values.ts";
import { hostedCommits } from "../state/pin.ts";
import { parseAndOpen, resolutionFailure, runningToolRoot, selectedApps } from "./app.ts";
import { hostedPinProblems } from "./hosted-pins.ts";

interface Checked {
  readonly location: AppLocation;
  readonly config: ProjectSettings | undefined;
  readonly problems: Problem[];
}

function checkApp(cpus: number, hosted: ReadonlySet<string>, location: AppLocation): Checked {
  const { problems, settings } = appProblems(cpus, location);
  if (settings !== undefined) {
    try {
      problems.push(...hostedPinProblems(hosted, location.repo));
    } catch (error) {
      problems.push({ code: "workflow-unreadable", message: errorMessage(error) });
    }
  }
  return { config: settings, location, problems };
}

/** The outcome of checking a root: each selected app's problems and the root problems. */
export interface RootCheck {
  readonly apps: readonly {
    readonly appId: string;
    readonly config: string;
    readonly deliveryMode: DeliveryMode | null;
    readonly initialEnabled: boolean | null;
    /** The effective load limit, or null when the configuration does not load. */
    readonly loadLimit: number | null;
    readonly loadLimitSource: LoadLimitSource | null;
    readonly problems: readonly Problem[];
    readonly warnings: readonly Problem[];
  }[];
  readonly problems: readonly Problem[];
  /** Every root and app problem, root problems first. */
  readonly every: readonly Problem[];
}

/**
 * Check the named apps, or every delivery app without a name, and the schedule across the root's
 * apps. A root that lists no delivery apps is a root problem. Throws a resolution failure for an
 * unknown app. Reads files and the local Git configuration only; nothing reaches the network.
 */
export function checkRoot(io: Io, listing: AppListing, named: readonly string[]): RootCheck {
  const selected = selectedApps(listing, named);
  const all = selectedApps(listing, []);
  const toolRoot = runningToolRoot(io);
  const hosted = toolRoot === undefined ? new Set<string>() : hostedCommits(toolRoot);
  const cpus = cpuCount(io.env);
  const checked = all.map((location) => checkApp(cpus, hosted, location));
  const ids = new Set(selected.map((location) => location.id));
  const schedules = checked.flatMap(({ config, location }) =>
    config?.cron === undefined ? [] : [{ cron: cronOf(config.cron), id: location.id }],
  );
  // One root problem per set of apps sharing minutes of the week, naming the first shared minute.
  const problems: Problem[] = sharedWeekMinutes(schedules)
    .filter((shared) => named.length === 0 || shared.ids.some((id) => ids.has(id)))
    .map(({ count, ids: users, minute }) => {
      const more = count === 1 ? "" : ` (${count} shared minutes of the week)`;
      const message = `schedule minute ${minute} of the week is used by ${users.join(", ")}${more}`;
      return { code: "schedule-shared", message };
    });
  if (all.length === 0) {
    problems.push({
      code: "apps-none",
      message: "lists no delivery apps: no listed app checkout holds delivery-kit.json",
      path: listing.root,
    });
  }
  const apps = checked
    .filter(({ location }) => ids.has(location.id))
    .map(({ config, location, problems: found }) => ({
      appId: location.id,
      config: location.config,
      deliveryMode: config === undefined ? null : deliveryMode(config),
      initialEnabled: config?.enabled ?? null,
      loadLimit: config?.loadLimit ?? null,
      loadLimitSource: config?.loadLimitSource ?? null,
      problems: found,
      warnings: [],
    }));
  return { apps, every: [...problems, ...apps.flatMap((entry) => entry.problems)], problems };
}

/**
 * Write `{schema, apps: [{appId, config, deliveryMode, initialEnabled, loadLimit,
 * loadLimitSource, problems, warnings}], ok, problems, warnings}` as one JSON line and repeat each
 * problem on stderr. Top-level problems concern the root, such as a scheduled minute two apps
 * share or a root without delivery apps. Any problem exits 1.
 */
export const check: Handler = (io, root, args) => {
  const opened = parseAndOpen(io, root, "check", args);
  if (typeof opened === "number") {
    return opened;
  }
  const { app, apps: named, listing } = opened;
  let result: RootCheck;
  try {
    result = checkRoot(io, listing, named);
  } catch (error) {
    return resolutionFailure(io, app, error);
  }
  const { apps, every, problems } = result;
  if (every.length > 0) {
    io.err(every.map((problem) => `delivery-kit: ${problemText(problem)}\n`).join(""));
  }
  const ok = every.length === 0;
  io.out(`${sortedJson({ apps, ok, problems, schema: 1, warnings: [] })}\n`);
  return ok ? EXIT_OK : EXIT_INVALID;
};
