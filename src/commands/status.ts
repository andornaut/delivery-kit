// status [PROJECT...]: the read-only status of a workspace's runner and delivery projects, or of every
// workspace with delivery projects outside one. The handler writes one JSON line; the CLI prints it as
// text unless --format json is given. It exits 1 when a source of the report could not be read.
import { spawnSync } from "node:child_process";

import { otherPinnedCli } from "../compatibility.ts";
import { EXIT_INVALID, EXIT_OK, type Handler, type Io } from "../lib/cli.ts";
import { firstLine, isSeveral, type ProjectListing, refusalOf } from "../lib/coordination.ts";
import { sortedJson } from "../lib/json.ts";
import { deliveryProjects, kitStateDir, projectProblems } from "../lib/project.ts";
import { isRecord } from "../lib/values.ts";
import { busPaths } from "../state/paths.ts";
import { projectReport, sourceUnreadable, workspaceRunnerReport } from "../status/workspace.ts";
import { installedFile, serviceOfRunner } from "../supervision/platform.ts";
import { host, parseAndFind, runningToolRoot, selectedProjects } from "./project.ts";

const OTHER_TIMEOUT_MS = 60_000;

interface Reported {
  readonly complete: boolean;
  readonly report: Readonly<Record<string, unknown>>;
}

function workspaceStatus(io: Io, listing: ProjectListing, named: readonly string[]): Reported {
  const { workspace } = listing;
  const selected = selectedProjects(listing, named);
  const reportOf = (location: (typeof selected)[number]) =>
    projectReport({ ...projectProblems(location), location });
  const projects = selected.map(reportOf);
  // The runner is idle only when every delivery project is, whichever projects are selected.
  const all = named.length === 0 ? projects : selectedProjects(listing, []).map(reportOf);
  const report = workspaceRunnerReport(busPaths(kitStateDir(listing)), runningToolRoot(io), all);
  const pid = report.identityStatus === "current" ? report.identity?.pid : undefined;
  const file = installedFile(host(io), workspace);
  const runner = {
    ...report,
    service: pid ? serviceOfRunner(host(io), workspace, pid) : null,
    serviceOutdated: file && file.outdated,
    // For the text alone, which names the file.
    ...(io.format === "text" && file !== null ? { serviceFile: file.path } : {}),
  };
  return {
    complete: !sourceUnreadable(runner, projects),
    report: { projects, runner, schema: 1, workspace },
  };
}

/** The report of the Delivery Kit that `workspace` pins, of any version, or why it gave none. */
function pinnedStatus(io: Io, cli: string, workspace: string): Reported {
  // Every version takes its working directory as the workspace.
  const result = spawnSync(process.execPath, [cli, "status", "--format", "json"], {
    cwd: workspace,
    encoding: "utf8",
    env: io.env,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: OTHER_TIMEOUT_MS,
  });
  try {
    const report: unknown = JSON.parse(result.stdout);
    if (isRecord(report)) {
      return { complete: result.status === EXIT_OK, report: { ...report, workspace } };
    }
  } catch {
    // It printed no report.
  }
  const { code = "status-failed", reason = result.error?.message ?? firstLine(result.stderr) } =
    refusalOf(result.stderr) ?? {};
  return { complete: false, report: { error: code, reason, schema: 1, workspace } };
}

export const status: Handler = (io, search, args) => {
  const { found, projects } = parseAndFind(search, "status", args);
  if (!isSeveral(found)) {
    const { complete, report } = workspaceStatus(io, found, projects);
    io.out(`${sortedJson(report)}\n`);
    return complete ? EXIT_OK : EXIT_INVALID;
  }
  // As in its own folder, the Delivery Kit that a workspace pins reports on it.
  const reported = found
    .filter((one) => "error" in one || deliveryProjects(one).length > 0)
    .map((listing): Reported => {
      if ("error" in listing) {
        return { complete: false, report: { ...listing, schema: 1 } };
      }
      const cli = otherPinnedCli(io.entry, listing.workspace);
      return cli === undefined
        ? workspaceStatus(io, listing, [])
        : pinnedStatus(io, cli, listing.workspace);
    });
  io.out(`${sortedJson({ schema: 1, workspaces: reported.map(({ report }) => report) })}\n`);
  return reported.every(({ complete }) => complete) ? EXIT_OK : EXIT_INVALID;
};
