// deliver APP --key KEY: a user-authorized one-off delivery of the current local main HEAD. It
// records the request only; the resident runner delivers it under the same rules as a scheduled
// delivery.
import { EXIT_INVALID, EXIT_OK, EXIT_USAGE, type Handler } from "../lib/cli.ts";
import { spawnExec } from "../lib/exec.ts";
import { errorMessage } from "../lib/values.ts";
import { captureRequest } from "../runner/departure/requests.ts";
import { busPaths } from "../state/paths.ts";
import { option, resolveApp } from "./app.ts";
import { commandUsage } from "./spec.ts";

export const deliver: Handler = async (io, root, args) => {
  const resolved = resolveApp(io, root, "deliver", args);
  if (typeof resolved === "number") {
    return resolved;
  }
  const key = option(resolved.values, "key");
  if (typeof key !== "string") {
    io.err(`delivery-kit: deliver requires --key KEY\n${commandUsage("deliver")}\n`);
    return EXIT_USAGE;
  }
  try {
    const store = {
      exec: spawnExec,
      main: resolved.config.git.main,
      paths: busPaths(resolved.deliveryApp.busDir),
      repo: resolved.deliveryApp.repo,
    };
    io.out(await captureRequest(store, key));
    return EXIT_OK;
  } catch (error) {
    io.err(`delivery-kit: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
};
