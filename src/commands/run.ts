// run --app ID: the resident delivery runner for one game.
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, type Handler } from "../lib/cli.ts";
import { testOptions } from "../lib/overrides.ts";
import { errorMessage } from "../lib/values.ts";
import type { DeliveryApp } from "../lib/workspace.ts";
import { busContext } from "../runner/context.ts";
import { RunnerRefused, runRunner } from "../runner/run.ts";
import { appLayout, type Layout, loadLayout, resolveGame } from "./game.ts";
import { deliveryOperator } from "./operator.ts";
import { commandUsage, SPECS } from "./spec.ts";

const USAGE = commandUsage("run");

/** Resolve the current adapter while preserving the original app and bus paths. */
export function currentResidentLayout(
  layout: Layout,
  env: NodeJS.ProcessEnv,
  game: DeliveryApp,
): Layout {
  const current = loadLayout(layout.root, env);
  const app = appLayout(current, game.appId);
  if (
    current.mode !== "adapter" ||
    layout.mode !== "adapter" ||
    current.adapterPath !== layout.adapterPath ||
    current.legacyWire !== layout.legacyWire ||
    app.busDir !== game.busDir ||
    app.repo !== game.repo
  ) {
    throw new Error("the app workspace layout changed; restart at a safe boundary");
  }
  return current;
}

export const run: Handler = async (io, root, args) => {
  const resolved = resolveGame(io, root, SPECS.run.options, USAGE, args);
  if (typeof resolved === "number") {
    return resolved;
  }
  const { config, game, layout } = resolved;
  const authorizeDeparture =
    layout.mode === "adapter"
      ? () => {
          deliveryOperator(currentResidentLayout(layout, io.env, game), io.env, game.appId, true);
        }
      : undefined;
  try {
    if (layout.mode === "adapter") {
      deliveryOperator(layout, io.env, game.appId, true);
    }
  } catch (error) {
    io.err(`delivery-kit: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
  const controller = new AbortController();
  let exit = EXIT_OK;
  const stop = (code: number) => (): void => {
    exit = code;
    controller.abort();
  };
  const onInt = stop(130);
  const onTerm = stop(143);
  process.once("SIGINT", onInt);
  process.once("SIGTERM", onTerm);
  try {
    await runRunner(
      {
        ...(authorizeDeparture === undefined ? {} : { authorizeDeparture }),
        signal: controller.signal,
      },
      (startCi, signal) =>
        busContext({ ...testOptions(io.env), signal, startCi }, layout, game, config),
    );
  } catch (error) {
    if (error instanceof RunnerRefused) {
      io.err(`delivery-kit: ${error.message}\n`);
      return EXIT_REFUSED;
    }
    throw error;
  } finally {
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
  }
  return exit;
};
