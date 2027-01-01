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

/** The version of the status report, which a Delivery Kit of another workspace must have as well. */
const STATUS_SCHEMA = 2;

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
  const { pid } = report;
  const file = installedFile(host(io), workspace);
  const runner = {
    ...report,
    service: pid === null ? null : serviceOfRunner(host(io), workspace, pid),
    serviceOutdated: file && file.outdated,
    // For the text alone, which names the file.
    ...(io.format === "text" && file !== null ? { serviceFile: file.path } : {}),
  };
  return {
    complete: !sourceUnreadable(runner, projects),
    report: { projects, runner, schema: STATUS_SCHEMA, workspace },
  };
}

function pinnedStatus(io: Io, cli: string, workspace: string): Reported {
  const failed = (error: string, reason: string): Reported => ({
    complete: false,
    report: { error, reason, schema: STATUS_SCHEMA, workspace },
  });
  // Use the working directory so the pinned CLI need not support --workspace.
  const result = spawnSync(process.execPath, [cli, "status", "--format", "json"], {
    cwd: workspace,
    encoding: "utf8",
    env: io.env,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: OTHER_TIMEOUT_MS,
  });
  try {
    const report: unknown = JSON.parse(result.stdout);
    if (isRecord(report) && report.schema !== STATUS_SCHEMA) {
      return failed(
        "status-unsupported",
        "its Delivery Kit prints another status schema than this one reads; " +
          "run status in that workspace or upgrade its Delivery Kit",
      );
    }
    if (isRecord(report)) {
      return { complete: result.status === EXIT_OK, report: { ...report, workspace } };
    }
  } catch {
    // Fall back to the refusal or diagnostic on stderr.
  }
  const { code = "status-failed", reason = result.error?.message ?? firstLine(result.stderr) } =
    refusalOf(result.stderr) ?? {};
  return failed(code, reason);
}

export const status: Handler = (io, search, args) => {
  const { found, projects } = parseAndFind(search, "status", args);
  if (!isSeveral(found)) {
    const { complete, report } = workspaceStatus(io, found, projects);
    io.out(`${sortedJson(report)}\n`);
    return complete ? EXIT_OK : EXIT_INVALID;
  }
  const reported = found
    .filter((one) => "error" in one || deliveryProjects(one).length > 0)
    .map((listing): Reported => {
      if ("error" in listing) {
        return { complete: false, report: { ...listing, schema: STATUS_SCHEMA } };
      }
      const cli = otherPinnedCli(io.entry, listing.workspace);
      return cli === undefined
        ? workspaceStatus(io, listing, [])
        : pinnedStatus(io, cli, listing.workspace);
    });
  const workspaces = reported.map(({ report }) => report);
  io.out(`${sortedJson({ schema: STATUS_SCHEMA, workspaces })}\n`);
  return reported.every(({ complete }) => complete) ? EXIT_OK : EXIT_INVALID;
};
