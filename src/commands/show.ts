// delivery show APP --commit REV: how far one commit has gone, from the checkout and the runner's
// records only.
import { EXIT_OK, type Handler } from "../lib/cli.ts";
import { sortedJson } from "../lib/json.ts";
import { busPaths } from "../state/paths.ts";
import { commitReport, commitSha } from "../status/commit.ts";
import { requiredOption, resolveApp } from "./app.ts";

export const show: Handler = (io, root, args) => {
  const { app, config, deliveryApp, values } = resolveApp(io, root, "delivery show", args);
  const sha = commitSha(deliveryApp.repo, requiredOption(values, "commit"));
  if (sha === undefined) {
    throw new Error(`--commit names no commit in ${deliveryApp.repo}`);
  }
  const report = commitReport(
    busPaths(deliveryApp.busDir),
    { git: config.git, repo: deliveryApp.repo },
    sha,
  );
  io.out(`${sortedJson({ ...report, appId: app, schema: 1 })}\n`);
  return EXIT_OK;
};
