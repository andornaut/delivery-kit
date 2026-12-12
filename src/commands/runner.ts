// Start one detached runner or stop it after draining.
import { APP_COORDINATOR_CLI_RANGE } from "../compatibility.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_USAGE, type Handler } from "../lib/cli.ts";
import { dumpsJson } from "../lib/json.ts";
import { errorMessage } from "../lib/values.ts";
import { busPaths } from "../state/paths.ts";
import { deliveryInstallation } from "../state/pin.ts";
import {
  StartRefused,
  startRunner,
  STOP_TIMEOUT_SECONDS,
  stopRunner,
  systemLifecycle,
} from "../supervision/lifecycle.ts";
import { resolveGame, usesAppAdapter } from "./game.ts";
import { deliveryOperator } from "./operator.ts";
import { commandUsage, SPECS } from "./spec.ts";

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
  const { game, layout, values } = resolved;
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
      usesAppAdapter(layout) ? APP_COORDINATOR_CLI_RANGE : undefined,
      layout.mode !== "delivery",
    ),
    { appId: game.id, paths },
    timeout,
  );
  io.out(`${dumpsJson(result)}\n`);
  return result.stopped && result.locksFree ? EXIT_OK : EXIT_INVALID;
};

const START_USAGE = commandUsage("runner start");

export const runnerStart: Handler = async (io, root, args) => {
  const resolved = resolveGame(io, root, SPECS["runner start"].options, START_USAGE, args);
  if (typeof resolved === "number") {
    return resolved;
  }
  const { game, layout } = resolved;
  const paths = busPaths(game.busDir);
  let cliPath: string;
  try {
    deliveryOperator(layout, io.env, game.appId, true);
    cliPath = deliveryInstallation(layout.root, game.repo).cliPath;
  } catch (error) {
    io.err(`delivery-kit: runner start: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
  try {
    const lifecycle = systemLifecycle(
      paths,
      game.repo,
      usesAppAdapter(layout) ? APP_COORDINATOR_CLI_RANGE : undefined,
      layout.mode !== "delivery",
    );
    const result = await startRunner(lifecycle, {
      appId: game.id,
      paths,
      spawn: {
        cliPath,
        coordinatorRoot: layout.root,
        cwd: game.repo,
        env: io.env,
        node: process.execPath,
      },
    });
    io.out(`${dumpsJson(result)}\n`);
    return EXIT_OK;
  } catch (error) {
    if (error instanceof StartRefused) {
      io.err(`delivery-kit: runner start: ${error.message}\n`);
      return EXIT_INVALID;
    }
    throw error;
  }
};
