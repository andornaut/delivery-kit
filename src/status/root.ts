// The root status: the root runner's singleton and identity report plus each delivery app's
// read-only bus report. The runner is idle and drained when every app is.
import type { AppLocation } from "../lib/app.ts";
import { type BusPaths, busPaths } from "../state/paths.ts";
import { deliverySummary } from "./delivery.ts";
import { runnerReport, statusReport } from "./status.ts";

/** A delivery app to report, with the problems loading its configuration found. */
export interface ReportedApp {
  readonly location: AppLocation;
  readonly problems: readonly string[];
}

/** One app's status object: its bus report, paths, recent delivery and configuration problems. */
export function appReport(app: ReportedApp) {
  const { location, problems } = app;
  const paths = busPaths(location.state);
  return {
    ...statusReport(paths),
    appId: location.id,
    config: location.config,
    delivery: deliverySummary(paths),
    problems,
    repo: location.repo,
    state: location.state,
  };
}

export type AppReport = ReturnType<typeof appReport>;

/** The root runner report with `idle`, `drained` and the deployment receipt blockers of `apps`. */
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
    drained: apps.every((app) => app.drained),
    idle: apps.every((app) => app.idle),
    state: paths.dir,
  };
}
