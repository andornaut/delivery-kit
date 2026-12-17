// run --app ID: the resident delivery runner for one game.
import { EXIT_OK, EXIT_REFUSED, type Handler } from "../lib/cli.ts";
import { testOptions } from "../lib/overrides.ts";
import { errorMessage } from "../lib/values.ts";
import { busContext } from "../runner/context.ts";
import { RunnerRefused, runRunner } from "../runner/run.ts";
import { appLayout, loadLayout, resolveGame } from "./game.ts";
import { commandUsage, SPECS } from "./spec.ts";

const USAGE = commandUsage("run");

export const run: Handler = async (io, root, args) => {
  const resolved = resolveGame(io, root, SPECS.run.options, USAGE, args);
  if (typeof resolved === "number") {
    return resolved;
  }
  const { config, game, layout } = resolved;
  const validateDeparture = () => {
    const current = appLayout(loadLayout(layout.root), game.appId);
    if (current.busDir !== game.busDir || current.repo !== game.repo) {
      throw new Error("the app workspace layout changed; restart at a safe boundary");
    }
  };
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
        authorizeDeparture: validateDeparture,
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
