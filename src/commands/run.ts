// run APP: the resident delivery runner for one app.
import { EXIT_OK, EXIT_REFUSED, type Handler } from "../lib/cli.ts";
import { testOptions } from "../lib/overrides.ts";
import { busContext } from "../runner/context.ts";
import { RunnerRefused, runRunner } from "../runner/run.ts";
import { notifyAddresses, resolveCommand } from "./app.ts";

export const run: Handler = async (io, root, args) => {
  const resolved = resolveCommand(io, root, "run", args);
  if (typeof resolved === "number") {
    return resolved;
  }
  const { config, game, kit, values } = resolved;
  const routing = { kit, notify: notifyAddresses(values) };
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
    await runRunner({ signal: controller.signal }, (startCi, signal) =>
      busContext({ ...testOptions(io.env), env: io.env, signal, startCi }, routing, game, config),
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
