// start and stop: start the root's one detached runner, or stop it once every app is idle and
// drained.
import { realpathSync } from "node:fs";

import { deliveryApps, kitStateDir } from "../lib/app.ts";
import {
  EXIT_INVALID,
  EXIT_OK,
  EXIT_REFUSED,
  EXIT_USAGE,
  type Handler,
  type Io,
} from "../lib/cli.ts";
import type { RoleListing } from "../lib/coordination.ts";
import { dumpsJson } from "../lib/json.ts";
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
import { notifyAddresses, option, parseAndOpen, runningToolRoot } from "./app.ts";
import { commandUsage } from "./spec.ts";

/** `--timeout` in seconds: 1 to 9999999, or the default when it is omitted; undefined otherwise. */
export function stopTimeout(value: string | boolean | undefined): number | undefined {
  if (value === undefined) {
    return STOP_TIMEOUT_SECONDS;
  }
  const text = String(value);
  return /^[1-9]\d{0,6}$/u.test(text) ? Number(text) : undefined;
}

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
  const timeout = stopTimeout(option(opened.values, "timeout"));
  if (timeout === undefined) {
    io.err(
      `delivery-kit: --timeout must be a positive whole number of seconds\n${commandUsage("stop")}\n`,
    );
    return EXIT_USAGE;
  }
  const paths = busPaths(kitStateDir(opened.listing));
  const result = await stopRunner(
    systemLifecycle(rootStatus(io, opened.listing)),
    { paths },
    timeout,
  );
  io.out(`${dumpsJson(result)}\n`);
  return result.stopped && result.locksFree ? EXIT_OK : EXIT_INVALID;
};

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
  try {
    const result = await startRunner(systemLifecycle(rootStatus(io, listing)), {
      paths: busPaths(kitStateDir(listing)),
      spawn: {
        args: runArguments(listing.root, notifyAddresses(values)),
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
      io.err(`delivery-kit: start: ${error.message}\n`);
      return error.running ? EXIT_REFUSED : EXIT_INVALID;
    }
    throw error;
  }
};
