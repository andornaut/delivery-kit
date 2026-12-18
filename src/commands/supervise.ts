// start and stop: start the root's one detached runner, or stop it once every app is idle.
import { realpathSync } from "node:fs";

import { deliveryApps, kitStateDir } from "../lib/app.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, type Handler, type Io } from "../lib/cli.ts";
import type { RoleListing } from "../lib/coordination.ts";
import { dumpsJson } from "../lib/json.ts";
import { errorMessage, MESSAGE_ADDRESS } from "../lib/values.ts";
import { readIdentity, recordedNotify } from "../state/identity.ts";
import { type BusPaths, busPaths } from "../state/paths.ts";
import { appReport, rootRunnerReport } from "../status/root.ts";
import {
  type RunnerStatus,
  StartRefused,
  startRunner,
  STOP_TIMEOUT_SECONDS,
  stopRunner,
  systemLifecycle,
} from "../supervision/lifecycle.ts";
import { notifyAddresses, option, parseAndOpen, runningToolRoot, type Values } from "./app.ts";
import { checkRoot } from "./check.ts";

/** The root runner status poll over the delivery apps listed when the command started. */
function rootStatus(io: Io, listing: RoleListing): () => RunnerStatus {
  const paths = busPaths(kitStateDir(listing));
  const apps = deliveryApps(listing);
  const toolRoot = runningToolRoot(io);
  return () =>
    rootRunnerReport(
      paths,
      toolRoot,
      apps.map((location) => appReport({ location, problems: [] })),
    );
}

export const stop: Handler = async (io, root, args) => {
  const opened = parseAndOpen(io, root, "stop", args);
  if (typeof opened === "number") {
    return opened;
  }
  // The parser checks a given --timeout.
  const timeout = Number(option(opened.values, "timeout") ?? STOP_TIMEOUT_SECONDS);
  const paths = busPaths(kitStateDir(opened.listing));
  const result = await stopRunner(
    systemLifecycle(rootStatus(io, opened.listing)),
    { paths },
    timeout,
  );
  io.out(`${dumpsJson(result)}\n`);
  return result.stopped && result.locksFree ? EXIT_OK : EXIT_INVALID;
};

/**
 * The `--notify` addresses for a new runner: the given ones, or without `--notify` the valid
 * addresses the last runner.json of the root records.
 */
export function startNotify(paths: BusPaths, values: Values): readonly string[] {
  if (values.notify !== undefined) {
    return notifyAddresses(values);
  }
  const identity = readIdentity(paths);
  const recorded = identity === null || identity === "unreadable" ? null : recordedNotify(identity);
  return (recorded ?? []).filter((address) => MESSAGE_ADDRESS.test(address));
}

/** The detached runner's arguments: `run` with the absolute root and the --notify values. */
export function runArguments(root: string, notify: readonly string[]): string[] {
  return ["run", "--root", root, ...notify.flatMap((address) => ["--notify", address])];
}

export const start: Handler = async (io, root, args) => {
  const opened = parseAndOpen(io, root, "start", args);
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
    io.err(`delivery-kit: start: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
  const paths = busPaths(kitStateDir(listing));
  try {
    const result = await startRunner(systemLifecycle(rootStatus(io, listing)), {
      check: () => checkRoot(io, listing, undefined).every,
      paths,
      spawn: {
        args: runArguments(listing.root, startNotify(paths, values)),
        cliPath,
        cwd: listing.root,
        env: io.env,
        node: process.execPath,
      },
    });
    io.out(`${dumpsJson(result)}\n`);
    return EXIT_OK;
  } catch (error) {
    if (error instanceof StartRefused) {
      const problems = error.problems.map((problem) => `delivery-kit: ${problem}\n`).join("");
      io.err(`${problems}delivery-kit: start: ${error.message}\n`);
      return error.running ? EXIT_REFUSED : EXIT_INVALID;
    }
    throw error;
  }
};
