// delivery ship APP --key KEY: a user-authorized one-off delivery of the delivered branch's
// local HEAD. It records the request only; the resident runner delivers it under the same rules
// as a scheduled delivery.
import { EXIT_OK, type Handler } from "../lib/cli.ts";
import { spawnExec } from "../lib/exec.ts";
import { captureRequest } from "../runner/departure/requests.ts";
import { busPaths } from "../state/paths.ts";
import { requiredOption, resolveApp } from "./app.ts";

export const ship: Handler = async (io, root, args) => {
  const { config, deliveryApp, values } = resolveApp(io, root, "delivery ship", args);
  const store = {
    exec: spawnExec,
    main: config.git.main,
    paths: busPaths(deliveryApp.busDir),
    repo: deliveryApp.repo,
  };
  io.out(await captureRequest(store, requiredOption(values, "key")));
  return EXIT_OK;
};
