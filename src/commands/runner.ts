// Start one detached runner or stop it after draining.
import { join } from "node:path";

import { APP_COORDINATOR_CLI_RANGE, PACKAGE } from "../compatibility.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_USAGE, type Handler } from "../lib/cli.ts";
import { dumpsJson } from "../lib/json.ts";
import { errorMessage } from "../lib/values.ts";
import { busPaths } from "../state/paths.ts";
import {
  StartRefused,
  startRunner,
  STOP_TIMEOUT_SECONDS,
  stopRunner,
  systemLifecycle,
} from "../supervision/lifecycle.ts";
import { resolveGame } from "./game.ts";
import { deliveryOperator } from "./operator.ts";
import { commandUsage, SPECS } from "./spec.ts";

function runnerResult<T extends { readonly game: string }>(result: T, selector: "app" | "game") {
  if (selector === "game") {
    return result;
  }
  const { game: appId, ...status } = result;
  return { ...status, appId };
}

const STOP_USAGE = commandUsage("runner stop");

/** `--timeout` in seconds: 1 to 9999999, or the default when it is omitted; undefined otherwise. */
export function stopTimeout(value: string | boolean | undefined): number | undefined {
  if (value === undefined) {
    return STOP_TIMEOUT_SECONDS;
  }
  const text = String(value);
  return /^[1-9]\d{0,6}$/u.test(text) ? Number(text) : undefined;
}

export const runnerStop: Handler = async (io, root, args) => {
  const resolved = resolveGame(io, root, SPECS["runner stop"].options, STOP_USAGE, args);
  if (typeof resolved === "number") {
    return resolved;
  }
  const { game, layout, selector, values } = resolved;
  const timeout = stopTimeout(values.timeout);
  if (timeout === undefined) {
    io.err(`delivery-kit: --timeout must be a positive whole number of seconds\n${STOP_USAGE}\n`);
    return EXIT_USAGE;
  }
  const paths = busPaths(game.busDir);
  try {
    deliveryOperator(layout, io.env, game.appId);
  } catch (error) {
    io.err(`delivery-kit: runner stop: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
  const result = await stopRunner(
    systemLifecycle(
      paths,
      game.repo,
      layout.mode === "app" || layout.mode === "adapter" ? APP_COORDINATOR_CLI_RANGE : undefined,
      layout.mode !== "delivery",
    ),
    { game: game.id, paths },
    timeout,
  );
  io.out(`${dumpsJson(runnerResult(result, selector))}\n`);
  return result.stopped && result.locksFree ? EXIT_OK : EXIT_INVALID;
};

const START_USAGE = commandUsage("runner start");

export const runnerStart: Handler = async (io, root, args) => {
  const resolved = resolveGame(io, root, SPECS["runner start"].options, START_USAGE, args);
  if (typeof resolved === "number") {
    return resolved;
  }
  const { game, layout, selector } = resolved;
  const paths = busPaths(game.busDir);
  try {
    deliveryOperator(layout, io.env, game.appId, true);
  } catch (error) {
    io.err(`delivery-kit: runner start: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
  try {
    const lifecycle = systemLifecycle(
      paths,
      game.repo,
      layout.mode === "app" || layout.mode === "adapter" ? APP_COORDINATOR_CLI_RANGE : undefined,
      layout.mode !== "delivery",
    );
    const result = await startRunner(lifecycle, {
      game: game.id,
      paths,
      spawn: {
        cliPath: join(game.repo, "node_modules", PACKAGE, "dist", "cli.js"),
        coordinatorRoot: layout.root,
        cwd: game.repo,
        env: io.env,
        node: process.execPath,
      },
    });
    io.out(`${dumpsJson(runnerResult(result, selector))}\n`);
    return EXIT_OK;
  } catch (error) {
    if (error instanceof StartRefused) {
      io.err(`delivery-kit: runner start: ${error.message}\n`);
      return EXIT_INVALID;
    }
    throw error;
  }
};
