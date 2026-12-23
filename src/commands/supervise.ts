// runner start and runner stop: start the root's one detached runner, or stop it once every app
// is idle.
import { realpathSync } from "node:fs";

import { deliveryApps, kitStateDir } from "../lib/app.ts";
import { EXIT_INVALID, EXIT_OK, type Handler, type Io } from "../lib/cli.ts";
import type { AppListing } from "../lib/coordination.ts";
import { sortedJson } from "../lib/json.ts";
import { problemText } from "../lib/problems.ts";
import { errorMessage } from "../lib/values.ts";
import { TRUNCATED } from "../state/events.ts";
import { busPaths } from "../state/paths.ts";
import { type AppReport, appReport, rootRunnerReport } from "../status/root.ts";
import {
  EXIT_WAIT_SECONDS,
  type RunnerStatus,
  StartRefused,
  startRunner,
  STOP_TIMEOUT_SECONDS,
  type StopOutcome,
  stopRunner,
  systemLifecycle,
} from "../supervision/lifecycle.ts";
import { notifyAddresses, option, parseAndOpen, refuse, runningToolRoot } from "./app.ts";
import { checkRoot } from "./check.ts";
import { durationSeconds } from "./spec.ts";

/** The status reports of the delivery apps listed when the command started. */
function appReports(listing: AppListing): () => AppReport[] {
  const apps = deliveryApps(listing);
  return () => apps.map((location) => appReport({ location, problems: [], settings: undefined }));
}

/** The root runner status poll over the delivery apps listed when the command started. */
function rootStatus(io: Io, listing: AppListing): () => RunnerStatus {
  const paths = busPaths(kitStateDir(listing));
  const reports = appReports(listing);
  const toolRoot = runningToolRoot(io);
  return () => rootRunnerReport(paths, toolRoot, reports());
}

/** The most characters of idle blockers a stop failure names. */
const BLOCKERS_LIMIT = 300;

/**
 * Why a stop failed, for stderr. `blockers` are the idle blockers, each with its app, of a runner
 * that was not idle within `timeoutSeconds`.
 */
export function stopFailureText(
  outcome: Pick<StopOutcome, "failure" | "pid" | "problems">,
  timeoutSeconds: number,
  blockers: readonly string[],
): string | undefined {
  const { failure, pid, problems } = outcome;
  if (failure === "receipts") {
    return `cannot verify deployment receipts; ${problems.map(problemText).join("; ")}`;
  }
  if (failure === "not-idle") {
    const all = blockers.join(", ");
    const named = all.length > BLOCKERS_LIMIT ? `${all.slice(0, BLOCKERS_LIMIT)}${TRUNCATED}` : all;
    const waiting = named === "" ? "" : ` (${named})`;
    return `not idle within ${String(timeoutSeconds)} s${waiting}; the runner was left running`;
  }
  if (failure === "identity") {
    const cause =
      pid === null
        ? "runner.json records no PID"
        : `PID ${String(pid)} does not hold the runner identity`;
    return `${cause}; nothing was signalled`;
  }
  return failure === "locks"
    ? `PID ${String(pid)} got SIGTERM but did not release the runner locks within ` +
        `${String(EXIT_WAIT_SECONDS)} s`
    : undefined;
}

export const stop: Handler = async (io, root, args) => {
  const opened = parseAndOpen(io, root, "runner stop", args);
  if (typeof opened === "number") {
    return opened;
  }
  // The parser checks a given --timeout.
  const given = option(opened.values, "timeout");
  const timeout = given === undefined ? STOP_TIMEOUT_SECONDS : (durationSeconds(given) ?? 0);
  const paths = busPaths(kitStateDir(opened.listing));
  const outcome = await stopRunner(
    systemLifecycle(rootStatus(io, opened.listing)),
    { paths },
    timeout,
  );
  const { failure, ...result } = outcome;
  io.out(`${sortedJson(result)}\n`);
  const blockers =
    failure === "not-idle"
      ? appReports(opened.listing)().flatMap((app) =>
          app.idleBlockers.map((blocker) => `${app.appId}: ${blocker}`),
        )
      : [];
  const problem = stopFailureText(outcome, timeout, blockers);
  if (problem !== undefined) {
    io.err(`delivery-kit: runner stop: ${problem}\n`);
  }
  return result.stopped && result.locksFree ? EXIT_OK : EXIT_INVALID;
};

/** The detached runner's arguments: `runner run` with the absolute root and the --notify values. */
export function runArguments(root: string, notify: readonly string[]): string[] {
  return ["runner", "run", "--root", root, ...notify.flatMap((address) => ["--notify", address])];
}

export const start: Handler = async (io, root, args) => {
  const opened = parseAndOpen(io, root, "runner start", args);
  if (typeof opened === "number") {
    return opened;
  }
  const { listing, values } = opened;
  let cliPath: string;
  try {
    if (io.entry === undefined) {
      throw new Error("the running CLI entry is unknown");
    }
    cliPath = realpathSync(io.entry);
  } catch (error) {
    io.err(`delivery-kit: runner start: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
  const paths = busPaths(kitStateDir(listing));
  try {
    const result = await startRunner(systemLifecycle(rootStatus(io, listing)), {
      check: () => checkRoot(io, listing, []).every,
      paths,
      spawn: {
        args: runArguments(listing.root, notifyAddresses(values)),
        cliPath,
        cwd: listing.root,
        env: io.env,
        node: process.execPath,
      },
    });
    io.out(`${sortedJson(result)}\n`);
    return EXIT_OK;
  } catch (error) {
    if (error instanceof StartRefused) {
      if (error.running) {
        return refuse(io, "runner-active", error.message);
      }
      const problems = error.problems.map((problem) => `delivery-kit: ${problemText(problem)}\n`);
      io.err(`${problems.join("")}delivery-kit: runner start: ${error.message}\n`);
      return EXIT_INVALID;
    }
    throw error;
  }
};
