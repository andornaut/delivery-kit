// delivery show PROJECT [REV]: how far one commit, by default the local HEAD of the delivered branch,
// has gone, from the checkout and the runner's records only.
import { EXIT_OK, type Handler } from "../lib/cli.ts";
import { sortedJson } from "../lib/json.ts";
import { busPaths } from "../state/paths.ts";
import { commitReport, commitSha } from "../status/commit.ts";
import { resolveProject } from "./project.ts";

export const show: Handler = (io, root, args) => {
  const { config, deliveryProject, project, revision } = resolveProject(
    io,
    root,
    "delivery show",
    args,
  );
  const sha = commitSha(deliveryProject.repo, revision ?? `refs/heads/${config.git.main}`);
  if (sha === undefined) {
    const named = revision === undefined ? `the local ${config.git.main}` : "REV";
    throw new Error(`${named} names no commit in ${deliveryProject.repo}`);
  }
  const report = commitReport(
    busPaths(deliveryProject.busDir),
    { git: config.git, repo: deliveryProject.repo },
    sha,
  );
  io.out(`${sortedJson({ ...report, projectId: project, schema: 1 })}\n`);
  return EXIT_OK;
};
