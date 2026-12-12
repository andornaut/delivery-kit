// run --game ID: the resident delivery runner for one game.
import { readRegistry, RegistryMissing } from "@andornaut/coordination-kit/build/registry";

import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, type Handler } from "../lib/cli.ts";
import { testOptions } from "../lib/overrides.ts";
import { errorMessage } from "../lib/values.ts";
import { busContext } from "../runner/context.ts";
import { RunnerRefused, runRunner } from "../runner/run.ts";
import { appLayout, loadLayout, resolveGame } from "./game.ts";
import { deliveryOperator } from "./operator.ts";
import { commandUsage, SPECS } from "./spec.ts";

const USAGE = commandUsage("run");

export const run: Handler = async (io, root, args) => {
  const resolved = resolveGame(io, root, SPECS.run.options, USAGE, args);
  if (typeof resolved === "number") {
    return resolved;
  }
  const { config, game, layout } = resolved;
  const authorizeDeparture =
    layout.mode === "app" || layout.mode === "adapter"
      ? () => {
          const current = loadLayout(layout.root, io.env);
          const app = appLayout(current, game.appId);
          if (
            current.mode !== layout.mode ||
            (current.mode === "adapter" &&
              layout.mode === "adapter" &&
              current.adapterPath !== layout.adapterPath) ||
            app.busDir !== game.busDir ||
            app.repo !== game.repo
          ) {
            throw new Error("the app workspace layout changed; restart at a safe boundary");
          }
          deliveryOperator(current, io.env, game.appId, true);
        }
      : undefined;
  // A registry with non-canonical conversation IDs stops the runner before any native call;
  // every send still resolves the registry again at send time.
  try {
    if (layout.mode === "app" || layout.mode === "adapter") {
      deliveryOperator(layout, io.env, game.appId, true);
    } else if (layout.mode !== "delivery") {
      readRegistry(layout);
    }
  } catch (error) {
    if (layout.mode === "app" || layout.mode === "adapter" || !(error instanceof RegistryMissing)) {
      io.err(`delivery-kit: ${errorMessage(error)}\n`);
      return EXIT_INVALID;
    }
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
      (startCi) => busContext({ ...testOptions(io.env), startCi }, layout, game, config),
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
