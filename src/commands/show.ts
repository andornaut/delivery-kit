// delivery show APP --commit REV: how far one commit has gone, from the checkout and the runner's
// records only.
import { EXIT_INVALID, EXIT_OK, type Handler } from "../lib/cli.ts";
import { sortedJson } from "../lib/json.ts";
import { busPaths } from "../state/paths.ts";
import { commitReport, commitSha } from "../status/commit.ts";
import { requiredOption, resolveApp } from "./app.ts";

export const show: Handler = (io, root, args) => {
  const resolved = resolveApp(io, root, "delivery show", args);
  if (typeof resolved === "number") {
    return resolved;
  }
  const { app, config, deliveryApp, values } = resolved;
  const revision = requiredOption(values, "commit");
  const sha = commitSha(deliveryApp.repo, revision);
  if (sha === undefined) {
    io.err(`delivery-kit: ${revision} names no commit in ${deliveryApp.repo}\n`);
    return EXIT_INVALID;
  }
  const report = commitReport(
    busPaths(deliveryApp.busDir),
    { git: config.git, repo: deliveryApp.repo },
    sha,
  );
  io.out(`${sortedJson({ ...report, appId: app, schema: 1 })}\n`);
  return EXIT_OK;
};
