// The root status: the root runner's singleton and identity report plus each delivery app's
// read-only bus report. The runner is idle when every app is.
import type { AppLocation } from "../lib/app.ts";
import { cronOf } from "../lib/cron.ts";
import type { Problem } from "../lib/problems.ts";
import { deliveryMode, type ProjectConfig, type ProjectSettings } from "../lib/project-config.ts";
import { nextSlot, systemTimeZone } from "../lib/time.ts";
import { isoSeconds } from "../lib/values.ts";
import { deploymentReceipts } from "../state/deployment-receipts.ts";
import { type BusPaths, busPaths } from "../state/paths.ts";
import { type Skip, skipReason } from "../state/skip.ts";
import { commitSha } from "./commit.ts";
import { deliverySummary } from "./delivery.ts";
import { runnerReport, statusReport } from "./status.ts";

/** A delivery app to report; `settings` is undefined with the problems that loading them found. */
export interface ReportedApp {
  /** The loaded configuration with its Git settings, or undefined with any problem. */
  readonly config: Pick<ProjectConfig, "git"> | undefined;
  readonly location: AppLocation;
  readonly settings:
    Pick<ProjectSettings, "cron" | "enabled" | "loadLimit" | "loadLimitSource"> | undefined;
  readonly problems: readonly Problem[];
}

/** Why the runner skips the delivered branch's local HEAD; null when it does not or is unknown. */
function skippedHead(app: ReportedApp, paths: BusPaths): Skip | null {
  const { config, location } = app;
  const head = config && commitSha(location.repo, `refs/heads/${config.git.main}`);
  return (head && skipReason(paths, head)) || null;
}

/**
 * The next scheduled minute after `now`, in UTC; null when none is due: no `cron`, no running
 * runner, delivery not enabled, a schedule the runner has not loaded, or a HEAD it skips until
 * another commit is merged.
 */
export function nextDelivery(
  report: Pick<ReturnType<typeof statusReport>, "configStatus" | "control" | "status"> & {
    readonly headSkipped: Skip | null;
  },
  cron: string | undefined,
  now: number,
): string | null {
  if (
    cron === undefined ||
    report.headSkipped !== null ||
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
  const headSkipped = skippedHead(app, paths);
  return {
    ...report,
    appId: location.id,
    config: location.config,
    delivery: deliverySummary(paths),
    deliveryMode: settings === undefined ? null : deliveryMode(settings),
    headSkipped,
    initialEnabled: settings?.enabled ?? null,
    loadLimit: settings?.loadLimit ?? null,
    loadLimitSource: settings?.loadLimitSource ?? null,
    nextDelivery: nextDelivery({ ...report, headSkipped }, settings?.cron, now),
    problems,
    repo: location.repo,
    state: location.state,
    warnings: [],
  };
}

export type AppReport = ReturnType<typeof appReport>;

/** The root runner report, with `idle` over `apps`. */
export function rootRunnerReport(
  paths: BusPaths,
  toolRoot: string | undefined,
  apps: readonly AppReport[],
) {
  return {
    ...runnerReport(paths, toolRoot),
    idle: apps.every((app) => app.idle),
    state: paths.dir,
  };
}

/** The deployment receipt problems of `apps`, each with its app as subject. */
export function receiptProblems(apps: readonly AppLocation[]): Problem[] {
  return apps.flatMap(({ id, state }) =>
    deploymentReceipts(busPaths(state)).problems.map((problem) => ({ ...problem, subject: id })),
  );
}

/** An idle blocker for a record that cannot be read or parsed. */
const UNREADABLE_BLOCKER = /^(?:[a-z_]+_unreadable|deploy_(?:prepared|pending)_invalid)(?::|$)/u;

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
        app.idleBlockers.some((blocker) => UNREADABLE_BLOCKER.test(blocker)) ||
        app.problems.some(({ code }) => code.endsWith("-unreadable")),
    )
  );
}
