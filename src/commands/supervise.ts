// runner start and runner stop: start the root's one detached runner, or stop it once every app
// is idle.
import { realpathSync } from "node:fs";

import { deliveryApps, kitStateDir } from "../lib/app.ts";
import { EXIT_INVALID, EXIT_OK, type Handler, type Io } from "../lib/cli.ts";
import type { RoleListing } from "../lib/coordination.ts";
import { sortedJson } from "../lib/json.ts";
import { problemText } from "../lib/problems.ts";
import { errorMessage } from "../lib/values.ts";
import { busPaths } from "../state/paths.ts";
import { appReport, rootRunnerReport } from "../status/root.ts";
import {
  type RunnerStatus,
  StartRefused,
  startRunner,
  STOP_TIMEOUT_SECONDS,
  stopRunner,
  systemLifecycle,
} from "../supervision/lifecycle.ts";
import { notifyAddresses, option, parseAndOpen, refuse, runningToolRoot } from "./app.ts";
import { checkRoot } from "./check.ts";
import { durationSeconds } from "./spec.ts";

/** The root runner status poll over the delivery apps listed when the command started. */
function rootStatus(io: Io, listing: RoleListing): () => RunnerStatus {
  const paths = busPaths(kitStateDir(listing));
  const apps = deliveryApps(listing);
  const toolRoot = runningToolRoot(io);
  return () =>
    rootRunnerReport(
      paths,
      toolRoot,
      apps.map((location) => appReport({ location, problems: [], settings: undefined })),
    );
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
  const result = await stopRunner(
    systemLifecycle(rootStatus(io, opened.listing)),
    { paths },
    timeout,
  );
  io.out(`${sortedJson(result)}\n`);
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
