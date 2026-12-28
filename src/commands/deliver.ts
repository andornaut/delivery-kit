// delivery ship PROJECT: a user-authorized one-off delivery of the delivered branch's
// local HEAD. It records the request only; the resident runner delivers it under the same rules
// as a scheduled delivery.
import { EXIT_OK, type Handler } from "../lib/cli.ts";
import { spawnExec } from "../lib/exec.ts";
import { captureRequest } from "../runner/delivery/requests.ts";
import { busPaths } from "../state/paths.ts";
import { assertRunner, resolveProject } from "./project.ts";

export const ship: Handler = async (io, root, args) => {
  const resolved = resolveProject(io, root, "delivery ship", args);
  const { config, deliveryProject, project } = resolved;
  assertRunner(resolved.listing);
  const store = {
    exec: spawnExec,
    main: config.git.main,
    paths: busPaths(deliveryProject.busDir),
    projectId: project,
    repo: deliveryProject.repo,
  };
  io.out(await captureRequest(store));
  return EXIT_OK;
};
