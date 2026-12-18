// check [APP...]: validate each delivery app's delivery-kit.json, the Git settings of its checkout and
// its hosted workflow pins, and the schedule across the root's apps, and print the outcome as one
// JSON line.
import { type AppLocation, sharedPathProblem } from "../lib/app.ts";
import { checkoutGit } from "../lib/checkout.ts";
import { EXIT_INVALID, EXIT_OK, type Handler, type Io } from "../lib/cli.ts";
import type { RoleListing } from "../lib/coordination.ts";
import { cronOf, type SharedMinute, sharedWeekMinutes } from "../lib/cron.ts";
import { dumpsJson } from "../lib/json.ts";
import { cpuCount } from "../lib/overrides.ts";
import {
  type LoadLimitSource,
  loadProjectConfig,
  type ProjectSettings,
} from "../lib/project-config.ts";
import { errorMessage } from "../lib/values.ts";
import { packageIdentity } from "../state/pin.ts";
import { parseAndOpen, resolutionFailure, runningToolRoot, selectedApps } from "./app.ts";
import { hostedPinProblems } from "./hosted-pins.ts";

interface Checked {
  readonly location: AppLocation;
  readonly config: ProjectSettings | undefined;
  readonly problems: string[];
}

function checkApp(cpus: number, source: string | null, location: AppLocation): Checked {
  const derived = checkoutGit(location.repo);
  let config: ProjectSettings;
  try {
    config = loadProjectConfig(cpus, location.config);
  } catch (error) {
    return { config: undefined, location, problems: [errorMessage(error), ...derived.problems] };
  }
  const problems: string[] = [];
  const shared = sharedPathProblem(location);
  if (shared !== undefined) {
    problems.push(shared);
  }
  problems.push(...derived.problems);
  try {
    problems.push(...hostedPinProblems(source, location.repo));
  } catch (error) {
    problems.push(errorMessage(error));
  }
  return { config, location, problems };
}

/** The minutes of the week that apps share, by the apps that share them. */
function sharedMinutes(apps: readonly Checked[]): SharedMinute[] {
  return sharedWeekMinutes(
    apps.flatMap(({ config, location }) =>
      config === undefined ? [] : [{ cron: cronOf(config.cron), id: location.id }],
    ),
  );
}

/** The root problem for apps that share minutes of the week, naming the first shared minute. */
function sharedProblem(shared: SharedMinute): string {
  const more = shared.count === 1 ? "" : ` (${shared.count} shared minutes of the week)`;
  return `schedule minute ${shared.minute} of the week is used by ${shared.ids.join(", ")}${more}`;
}

/** The outcome of checking a root: each selected app's problems and the root problems. */
export interface RootCheck {
  readonly apps: readonly {
    readonly appId: string;
    readonly config: string;
    /** The effective load limit, or null when the configuration does not load. */
    readonly loadLimit: number | null;
    readonly loadLimitSource: LoadLimitSource | null;
    readonly problems: readonly string[];
  }[];
  readonly problems: readonly string[];
  /** Every root and app problem, root problems first. */
  readonly every: readonly string[];
}

/**
 * Check the named apps, or every delivery app without a name, and the schedule across the root's
 * apps. A root that lists no delivery apps is a root problem. Throws a resolution failure for an
 * unknown app. Reads files and the local Git configuration only; nothing reaches the network.
 */
export function checkRoot(io: Io, listing: RoleListing, named: readonly string[]): RootCheck {
  const selected = selectedApps(listing, named);
  const all = selectedApps(listing, []);
  const toolRoot = runningToolRoot(io);
  const source = toolRoot === undefined ? null : packageIdentity(toolRoot).sourceCommit;
  const cpus = cpuCount(io.env);
  const checked = all.map((location) => checkApp(cpus, source, location));
  const ids = new Set(selected.map((location) => location.id));
  const problems = sharedMinutes(checked)
    .filter((shared) => named.length === 0 || shared.ids.some((id) => ids.has(id)))
    .map(sharedProblem);
  if (all.length === 0) {
    problems.push(
      `${listing.root} lists no delivery apps: no listed app checkout holds delivery-kit.json`,
    );
  }
  const apps = checked
    .filter(({ location }) => ids.has(location.id))
    .map(({ config, location, problems: found }) => ({
      appId: location.id,
      config: location.config,
      loadLimit: config?.loadLimit ?? null,
      loadLimitSource: config?.loadLimitSource ?? null,
      problems: found,
    }));
  return { apps, every: [...problems, ...apps.flatMap((entry) => entry.problems)], problems };
}

/**
 * Print `{"schema": 1, "ok", "problems", "apps": [{"appId", "config", "loadLimit",
 * "loadLimitSource", "problems"}]}` and repeat each problem on stderr. Top-level problems concern
 * the root, such as a scheduled minute two apps share or a root without delivery apps. Any problem
 * exits 1.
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
    io.err(every.map((problem) => `delivery-kit: ${problem}\n`).join(""));
  }
  const ok = every.length === 0;
  // The envelope leads with its schema, as the published contract lists it.
  io.out(`{"schema": 1, ${dumpsJson({ apps, ok, problems }).slice(1)}\n`);
  return ok ? EXIT_OK : EXIT_INVALID;
};
