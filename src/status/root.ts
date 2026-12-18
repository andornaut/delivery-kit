// The root status: the root runner's singleton and identity report plus each delivery app's
// read-only bus report. The runner is idle when every app is.
import type { AppLocation } from "../lib/app.ts";
import type { ProjectSettings } from "../lib/project-config.ts";
import { type BusPaths, busPaths } from "../state/paths.ts";
import { deliverySummary } from "./delivery.ts";
import { runnerReport, statusReport } from "./status.ts";

/**
 * A delivery app to report, with its loaded configuration, or undefined with the problems loading
 * it found.
 */
export interface ReportedApp {
  readonly location: AppLocation;
  readonly config: Pick<ProjectSettings, "loadLimit" | "loadLimitSource"> | undefined;
  readonly problems: readonly string[];
}

/**
 * One app's status object: its bus report, paths, recent delivery, effective load limit and
 * configuration problems.
 */
export function appReport(app: ReportedApp) {
  const { config, location, problems } = app;
  const paths = busPaths(location.state);
  return {
    ...statusReport(paths),
    appId: location.id,
    config: location.config,
    delivery: deliverySummary(paths),
    load_limit: config?.loadLimit ?? null,
    load_limit_source: config?.loadLimitSource ?? null,
    problems,
    repo: location.repo,
    state: location.state,
  };
}

export type AppReport = ReturnType<typeof appReport>;

/** The root runner report with `idle` and the deployment receipt blockers of `apps`. */
export function rootRunnerReport(
  paths: BusPaths,
  toolRoot: string | undefined,
  apps: readonly AppReport[],
) {
  return {
    ...runnerReport(paths, toolRoot),
    deployment_receipt_blockers: apps.flatMap((app) =>
      app.deployment_receipt_blockers.map((blocker) => `${app.appId}: ${blocker}`),
    ),
    idle: apps.every((app) => app.idle),
    state: paths.dir,
  };
}
