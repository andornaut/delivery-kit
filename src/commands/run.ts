// runner run: the root runner for every delivery app of the Coordination Kit root, in the
// foreground.
import { deliveryApps, kitStateDir } from "../lib/app.ts";
import { EXIT_OK, type Handler } from "../lib/cli.ts";
import { cpuCount, testOptions } from "../lib/overrides.ts";
import { Refusal } from "../lib/problems.ts";
import { busContext } from "../runner/context.ts";
import { RootStopped, runRoot } from "../runner/root.ts";
import { RunnerRefused } from "../runner/run.ts";
import { busPaths } from "../state/paths.ts";
import { notifyAddresses, parseAndOpen } from "./app.ts";

export const run: Handler = async (io, root, args) => {
  const { kit, listing, values } = parseAndOpen(io, root, "runner run", args);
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
    await runRoot(
      { cpus: () => cpuCount(io.env), notify: routing.notify, signal: controller.signal },
      busPaths(kitStateDir(listing)),
      deliveryApps(listing),
      (app, config, startCi, signal) =>
        busContext({ ...testOptions(io.env), env: io.env, signal, startCi }, routing, app, config),
    );
  } catch (error) {
    if (error instanceof RunnerRefused) {
      throw new Refusal("runner-active", error.message);
    }
    if (error instanceof RootStopped && error.refused) {
      throw new Refusal("app-runners-active", error.message);
    }
    throw error;
  } finally {
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
  }
  return exit;
};
