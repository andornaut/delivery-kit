// runner start, runner stop and runner service: start the root's one runner, stop it once every project
// is idle, or print the file that makes it a service.
import { realpathSync } from "node:fs";

import { pinnedCliPath } from "../compatibility.ts";
import { EXIT_INVALID, EXIT_OK, type Handler, type Io } from "../lib/cli.ts";
import type { ProjectListing } from "../lib/coordination.ts";
import { sortedJson } from "../lib/json.ts";
import { ProblemsError } from "../lib/problems.ts";
import { deliveryProjects, kitStateDir } from "../lib/project.ts";
import { TRUNCATED } from "../state/events.ts";
import { busPaths } from "../state/paths.ts";
import {
  type ProjectReport,
  projectReport,
  receiptProblems,
  rootRunnerReport,
} from "../status/root.ts";
import {
  EXIT_WAIT_SECONDS,
  type RunnerStatus,
  startRunner,
  STOP_TIMEOUT_SECONDS,
  type StopOutcome,
  stopRunner,
  systemLifecycle,
} from "../supervision/lifecycle.ts";
import { installedService, serviceFile } from "../supervision/platform.ts";
import { checkRoot } from "./check.ts";
import {
  host,
  notifyAddresses,
  option,
  parseAndOpen,
  parseCommandArgs,
  runningToolRoot,
} from "./project.ts";
import { durationSeconds } from "./spec.ts";

/** The status reports of the delivery projects listed when the command started. */
function projectReports(listing: ProjectListing): () => ProjectReport[] {
  const projects = deliveryProjects(listing);
  return () =>
    projects.map((location) =>
      projectReport({ config: undefined, location, problems: [], settings: undefined }),
    );
}

/** The root runner status poll over the delivery projects listed when the command started. */
function rootStatus(io: Io, listing: ProjectListing): () => RunnerStatus {
  const paths = busPaths(kitStateDir(listing));
  const reports = projectReports(listing);
  const toolRoot = runningToolRoot(io);
  const projects = deliveryProjects(listing);
  return () => ({
    ...rootRunnerReport(paths, toolRoot, reports()),
    receiptProblems: receiptProblems(projects),
  });
}

/** The most characters of idle blockers a stop failure names. */
const BLOCKERS_LIMIT = 300;

/** The idle blockers in parentheses after a space, or nothing without any. */
function blockersText(blockers: readonly string[]): string {
  const all = blockers.join(", ");
  const named = all.length > BLOCKERS_LIMIT ? `${all.slice(0, BLOCKERS_LIMIT)}${TRUNCATED}` : all;
  return named === "" ? "" : ` (${named})`;
}

/**
 * Why a stop failed, for stderr, when its result reports no problem. `blockers` are the idle
 * blockers, each with its project, of a runner that was not idle within `timeoutSeconds`.
 */
export function stopFailureText(
  outcome: Pick<StopOutcome, "failure" | "pid">,
  timeoutSeconds: number,
  blockers: readonly string[],
): string | undefined {
  const { failure, pid } = outcome;
  if (failure === "not-idle") {
    return `not idle within ${String(timeoutSeconds)} s${blockersText(blockers)}; the runner was left running`;
  }
  if (failure === "identity") {
    const cause =
      pid === null
        ? "runner.json records no PID"
        : `PID ${String(pid)} does not hold the runner identity`;
    return `${cause}; nothing was signalled`;
  }
  if (failure === "service") {
    return `the service manager did not stop the runner within ${String(EXIT_WAIT_SECONDS)} s`;
  }
  if (failure === "lock" && pid === null) {
    // No runner held the lock when the stop began.
    return `a runner started during the stop and held the runner lock after ${String(EXIT_WAIT_SECONDS)} s`;
  }
  return failure === "lock"
    ? `PID ${String(pid)} got SIGTERM but did not release the runner lock within ` +
        `${String(EXIT_WAIT_SECONDS)} s`
    : undefined;
}

export const stop: Handler = async (io, root, args) => {
  const { listing, values } = parseAndOpen(io, root, "runner stop", args);
  // The parser checks a given --timeout.
  const given = option(values, "timeout");
  const timeout = given === undefined ? STOP_TIMEOUT_SECONDS : (durationSeconds(given) ?? 0);
  const paths = busPaths(kitStateDir(listing));
  const target = { paths, service: installedService(host(io), listing.root) };
  const idleBlockers = () =>
    projectReports(listing)().flatMap((project) =>
      project.idleBlockers.map((blocker) => `${project.projectId}: ${blocker}`),
    );
  const onBusy = () => {
    if (io.format === "text") {
      const waiting = `waiting up to ${String(timeout)} s until idle${blockersText(idleBlockers())}`;
      io.err(`delivery-kit: runner stop: ${waiting}\n`);
    }
  };
  const lifecycle = systemLifecycle(rootStatus(io, listing));
  const outcome = await stopRunner(lifecycle, target, timeout, onBusy);
  const { failure, ...result } = outcome;
  io.out(`${sortedJson(result)}\n`);
  if (failure === "receipts") {
    // A JSON result holds the problems, so stderr does not repeat them.
    if (io.format === "json") {
      return EXIT_INVALID;
    }
    throw new ProblemsError(result.problems);
  }
  const blockers = failure === "not-idle" ? idleBlockers() : [];
  const problem = stopFailureText(outcome, timeout, blockers);
  if (problem !== undefined) {
    throw new Error(`runner stop: ${problem}`);
  }
  return EXIT_OK;
};

/** The detached runner's arguments: `runner run` with the absolute root and the --notify values. */
export function runArguments(root: string, notify: readonly string[]): string[] {
  return ["runner", "run", "--root", root, ...notify.flatMap((address) => ["--notify", address])];
}

/** The Delivery Kit CLI in the root's own `node_modules`, or undefined without one. */
function ownCli(root: string): string | undefined {
  try {
    return realpathSync.native(pinnedCliPath(root));
  } catch {
    return undefined;
  }
}

export const service: Handler = (io, root, args) => {
  parseCommandArgs("runner service", args);
  const { PATH } = io.env;
  if (!PATH) {
    throw new Error("PATH is not set, and the runner needs it");
  }
  // Text in both formats: neither platform's file is JSON.
  io.out(
    serviceFile(host(io).platform, {
      node: process.execPath,
      path: PATH,
      root: () => parseAndOpen(io, root, "runner service", args).listing.root,
    }),
  );
  return EXIT_OK;
};

export const start: Handler = async (io, root, args) => {
  const { listing, values } = parseAndOpen(io, root, "runner start", args);
  if (io.entry === undefined) {
    throw new Error("the running CLI entry is unknown");
  }
  const cliPath = realpathSync.native(io.entry);
  const notify = notifyAddresses(values);
  const result = await startRunner(systemLifecycle(rootStatus(io, listing)), {
    check: () => checkRoot(io, listing, []).every,
    notify,
    paths: busPaths(kitStateDir(listing)),
    // The service runs the root's own copy, so it cannot start another one.
    service: ownCli(listing.root) === cliPath ? installedService(host(io), listing.root) : null,
    spawn: {
      args: runArguments(listing.root, notify),
      cliPath,
      cwd: listing.root,
      env: io.env,
      node: process.execPath,
    },
    warn: (text) => {
      if (io.format === "text") {
        io.err(`delivery-kit: runner start: ${text}\n`);
      }
    },
  });
  io.out(`${sortedJson(result)}\n`);
  return EXIT_OK;
};
