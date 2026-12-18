// deliver APP --key KEY: a user-authorized one-off delivery of the current local main HEAD. It
// records the request only; the resident runner delivers it under the same rules as a scheduled
// delivery.
import { EXIT_INVALID, EXIT_OK, type Handler } from "../lib/cli.ts";
import { spawnExec } from "../lib/exec.ts";
import { errorMessage } from "../lib/values.ts";
import { captureRequest } from "../runner/departure/requests.ts";
import { migrateBeforeCommand } from "../state/migration.ts";
import { busPaths } from "../state/paths.ts";
import { requiredOption, resolveApp } from "./app.ts";

export const deliver: Handler = async (io, root, args) => {
  const resolved = resolveApp(io, root, "deliver", args);
  if (typeof resolved === "number") {
    return resolved;
  }
  const key = requiredOption(resolved.values, "key");
  // CLEANUP (added 2026-12-17): remove once every Delivery Kit root has started an 18.x runner,
  // which renames a receipt named by its request ID, so a repeated key finds it.
  migrateBeforeCommand(io, resolved.deliveryApp.busDir);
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
