// start APP and stop APP: start one detached runner or stop it after draining.
import { realpathSync } from "node:fs";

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
import { notifyAddresses, option, resolveCommand } from "./app.ts";
import { commandUsage } from "./spec.ts";

/** `--timeout` in seconds: 1 to 9999999, or the default when it is omitted; undefined otherwise. */
export function stopTimeout(value: string | boolean | undefined): number | undefined {
  if (value === undefined) {
    return STOP_TIMEOUT_SECONDS;
  }
  const text = String(value);
  return /^[1-9]\d{0,6}$/u.test(text) ? Number(text) : undefined;
}

export const stop: Handler = async (io, root, args) => {
  const resolved = resolveCommand(io, root, "stop", args);
  if (typeof resolved === "number") {
    return resolved;
  }
  const { game, values } = resolved;
  const timeout = stopTimeout(option(values, "timeout"));
  if (timeout === undefined) {
    io.err(
      `delivery-kit: --timeout must be a positive whole number of seconds\n${commandUsage("stop")}\n`,
    );
    return EXIT_USAGE;
  }
  const paths = busPaths(game.busDir);
  const result = await stopRunner(
    systemLifecycle(paths, game.repo),
    { appId: game.id, paths },
    timeout,
  );
  io.out(`${dumpsJson(result)}\n`);
  return result.stopped && result.locksFree ? EXIT_OK : EXIT_INVALID;
};

/** The detached runner's arguments: `run APP` with the absolute root and the --notify values. */
export function runArguments(root: string, app: string, notify: readonly string[]): string[] {
  return ["run", app, "--root", root, ...notify.flatMap((address) => ["--notify", address])];
}

export const start: Handler = async (io, root, args) => {
  const resolved = resolveCommand(io, root, "start", args);
  if (typeof resolved === "number") {
    return resolved;
  }
  const { game, kit, values } = resolved;
  const paths = busPaths(game.busDir);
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
    const lifecycle = systemLifecycle(paths, game.repo);
    const result = await startRunner(lifecycle, {
      appId: game.id,
      paths,
      spawn: {
        args: runArguments(kit.root, game.id, notifyAddresses(values)),
        cliPath,
        cwd: game.repo,
        env: io.env,
        node: process.execPath,
      },
    });
    io.out(`${dumpsJson(result)}\n`);
    return EXIT_OK;
  } catch (error) {
    if (error instanceof StartRefused) {
      io.err(`delivery-kit: start: ${error.message}\n`);
      return EXIT_INVALID;
    }
    throw error;
  }
};
