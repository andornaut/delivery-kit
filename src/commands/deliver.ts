// delivery ship APP: a user-authorized one-off delivery of the delivered branch's
// local HEAD. It records the request only; the resident runner delivers it under the same rules
// as a scheduled delivery.
import { EXIT_OK, type Handler } from "../lib/cli.ts";
import { spawnExec } from "../lib/exec.ts";
import { captureRequest } from "../runner/delivery/requests.ts";
import { busPaths } from "../state/paths.ts";
import { resolveApp } from "./app.ts";

export const ship: Handler = async (io, root, args) => {
  const { app, config, deliveryApp } = resolveApp(io, root, "delivery ship", args);
  const store = {
    appId: app,
    exec: spawnExec,
    main: config.git.main,
    paths: busPaths(deliveryApp.busDir),
    repo: deliveryApp.repo,
  };
  io.out(await captureRequest(store));
  return EXIT_OK;
};
