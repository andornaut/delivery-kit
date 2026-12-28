// status [PROJECT...]: the root runner's and the delivery projects' read-only status. The handler writes
// one JSON line; the CLI prints it as text unless --format json is given. It exits 1 when a source of
// the report could not be read.
import { EXIT_INVALID, EXIT_OK, type Handler } from "../lib/cli.ts";
import { sortedJson } from "../lib/json.ts";
import { kitStateDir, projectProblems } from "../lib/project.ts";
import { busPaths } from "../state/paths.ts";
import { projectReport, rootRunnerReport, sourceUnreadable } from "../status/root.ts";
import { installedFile, serviceOfRunner } from "../supervision/platform.ts";
import { host, parseAndOpen, runningToolRoot, selectedProjects } from "./project.ts";

export const status: Handler = (io, root, args) => {
  const { listing, projects: named } = parseAndOpen(io, root, "status", args);
  const selected = selectedProjects(listing, named);
  const reportOf = (location: (typeof selected)[number]) =>
    projectReport({ ...projectProblems(location), location });
  const projects = selected.map(reportOf);
  // The runner is idle only when every delivery project is, whichever projects are selected.
  const all = named.length === 0 ? projects : selectedProjects(listing, []).map(reportOf);
  const report = rootRunnerReport(busPaths(kitStateDir(listing)), runningToolRoot(io), all);
  const pid = report.identityStatus === "current" ? report.identity?.pid : undefined;
  const file = installedFile(host(io), listing.root);
  const runner = {
    ...report,
    service: pid ? serviceOfRunner(host(io), listing.root, pid) : null,
    serviceOutdated: file && file.outdated,
    // For the text alone, which names the file.
    ...(io.format === "text" && file !== null ? { serviceFile: file.path } : {}),
  };
  io.out(`${sortedJson({ projects, runner, schema: 1 })}\n`);
  return sourceUnreadable(runner, projects) ? EXIT_INVALID : EXIT_OK;
};
