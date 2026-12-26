// The root status: the root runner's singleton and identity report plus each delivery project's
// read-only bus report. The runner is idle when every project is.
import { cronOf } from "../lib/cron.ts";
import type { Problem } from "../lib/problems.ts";
import type { ProjectLocation } from "../lib/project.ts";
import { deliveryMode, type ProjectConfig, type ProjectSettings } from "../lib/project-config.ts";
import { nextSlot, systemTimeZone } from "../lib/time.ts";
import { isoSeconds } from "../lib/values.ts";
import { deploymentReceipts } from "../state/deployment-receipts.ts";
import { type BusPaths, busPaths } from "../state/paths.ts";
import { type Skip, skipReason } from "../state/skip.ts";
import { commitSha } from "./commit.ts";
import { deliverySummary } from "./delivery.ts";
import { runnerReport, statusReport } from "./status.ts";

/** A delivery project to report; `settings` is undefined with the problems that loading them found. */
export interface ReportedProject {
  /** The loaded configuration with its Git settings, or undefined with any problem. */
  readonly config: Pick<ProjectConfig, "git"> | undefined;
  readonly location: ProjectLocation;
  readonly settings:
    Pick<ProjectSettings, "cron" | "enabled" | "loadLimit" | "loadLimitSource"> | undefined;
  readonly problems: readonly Problem[];
}

/** Why the runner skips the delivered branch's local HEAD; null when it does not or is unknown. */
function skippedHead(project: ReportedProject, paths: BusPaths): Skip | null {
  const { config, location } = project;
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
 * One project's status object: its bus report, paths, recent delivery, next scheduled delivery,
 * effective load limit and configuration problems. `now` is in epoch seconds.
 */
export function projectReport(project: ReportedProject, now = Math.floor(Date.now() / 1000)) {
  const { location, problems, settings } = project;
  const paths = busPaths(location.state);
  const report = statusReport(paths);
  const headSkipped = skippedHead(project, paths);
  return {
    ...report,
    config: location.config,
    delivery: deliverySummary(paths),
    deliveryMode: settings === undefined ? null : deliveryMode(settings),
    headSkipped,
    initialEnabled: settings?.enabled ?? null,
    loadLimit: settings?.loadLimit ?? null,
    loadLimitSource: settings?.loadLimitSource ?? null,
    nextDelivery: nextDelivery({ ...report, headSkipped }, settings?.cron, now),
    problems,
    projectId: location.id,
    repo: location.repo,
    state: location.state,
    warnings: [],
  };
}

export type ProjectReport = ReturnType<typeof projectReport>;

/** The root runner report, with `idle` over `projects`. */
export function rootRunnerReport(
  paths: BusPaths,
  toolRoot: string | undefined,
  projects: readonly ProjectReport[],
) {
  return {
    ...runnerReport(paths, toolRoot),
    idle: projects.every((project) => project.idle),
    state: paths.dir,
  };
}

/** The deployment receipt problems of `projects`, each with its project as subject. */
export function receiptProblems(projects: readonly ProjectLocation[]): Problem[] {
  return projects.flatMap(({ id, state }) =>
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
  projects: readonly ProjectReport[],
): boolean {
  return (
    runner.identityStatus === "unreadable" ||
    projects.some(
      (project) =>
        project.control.mismatchReason === "control_invalid" ||
        project.outboxPending === null ||
        project.outboxParked === null ||
        project.idleBlockers.some((blocker) => UNREADABLE_BLOCKER.test(blocker)) ||
        project.problems.some(({ code }) => code.endsWith("-unreadable")),
    )
  );
}
