// The root status: the root runner's singleton and identity report plus each delivery app's
// read-only bus report. The runner is idle when every app is.
import type { AppLocation } from "../lib/app.ts";
import { cronOf } from "../lib/cron.ts";
import type { Problem } from "../lib/problems.ts";
import { deliveryMode, type ProjectSettings } from "../lib/project-config.ts";
import { nextSlot, systemTimeZone } from "../lib/time.ts";
import { isoSeconds } from "../lib/values.ts";
import { type BusPaths, busPaths } from "../state/paths.ts";
import { deliverySummary } from "./delivery.ts";
import { runnerReport, statusReport } from "./status.ts";

/**
 * A delivery app to report, with its loaded configuration, or undefined with the problems loading
 * it found.
 */
export interface ReportedApp {
  readonly location: AppLocation;
  readonly settings:
    Pick<ProjectSettings, "cron" | "enabled" | "loadLimit" | "loadLimitSource"> | undefined;
  readonly problems: readonly Problem[];
}

/**
 * The next scheduled minute after `now`, in UTC; null when none is due: no `cron`, no running
 * runner, delivery not enabled, or a schedule the runner has not loaded.
 */
export function nextDelivery(
  report: Pick<ReturnType<typeof statusReport>, "configStatus" | "control" | "status">,
  cron: string | undefined,
  now: number,
): string | null {
  if (
    cron === undefined ||
    report.status !== "running" ||
    report.configStatus !== "loaded" ||
    report.control.desired?.state !== "enabled"
  ) {
    return null;
  }
  const slot = nextSlot(systemTimeZone(), cronOf(cron), now);
  return slot === undefined ? null : isoSeconds(slot * 1000);
}

/**
 * One app's status object: its bus report, paths, recent delivery, next scheduled delivery,
 * effective load limit and configuration problems. `now` is in epoch seconds.
 */
export function appReport(app: ReportedApp, now = Math.floor(Date.now() / 1000)) {
  const { location, problems, settings } = app;
  const paths = busPaths(location.state);
  const report = statusReport(paths);
  return {
    ...report,
    appId: location.id,
    config: location.config,
    delivery: deliverySummary(paths),
    deliveryMode: settings === undefined ? null : deliveryMode(settings),
    initialEnabled: settings?.enabled ?? null,
    loadLimit: settings?.loadLimit ?? null,
    loadLimitSource: settings?.loadLimitSource ?? null,
    nextDelivery: nextDelivery(report, settings?.cron, now),
    problems,
    repo: location.repo,
    state: location.state,
    warnings: [],
  };
}

export type AppReport = ReturnType<typeof appReport>;

/** The root runner report with `idle` and the deployment receipt problems of `apps`. */
export function rootRunnerReport(
  paths: BusPaths,
  toolRoot: string | undefined,
  apps: readonly AppReport[],
) {
  return {
    ...runnerReport(paths, toolRoot),
    deploymentReceiptBlockers: apps.flatMap((app) =>
      app.deploymentReceiptBlockers.map((problem) => ({ ...problem, subject: app.appId })),
    ),
    idle: apps.every((app) => app.idle),
    state: paths.dir,
  };
}

/**
 * Whether a source of the report could not be read or parsed, so that a part of the report is
 * unknown. A source that does not exist yet, and a configuration that fails validation, do not
 * count.
 */
export function sourceUnreadable(
  runner: Pick<ReturnType<typeof rootRunnerReport>, "identityStatus">,
  apps: readonly AppReport[],
): boolean {
  return (
    runner.identityStatus === "unreadable" ||
    apps.some(
      (app) =>
        app.control.mismatchReason === "control_invalid" ||
        app.outboxPending === null ||
        app.outboxParked === null ||
        app.deploymentReceiptBlockers.length > 0 ||
        app.idleBlockers.some((blocker) => /^[a-z_]+_unreadable(?::|$)/u.test(blocker)) ||
        app.problems.some(({ code }) => code.endsWith("-unreadable")),
    )
  );
}
