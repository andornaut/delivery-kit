// status [APP...]: the root runner's and the delivery apps' read-only status. The handler writes
// one JSON line; the CLI prints it as text unless --format json is given.
import { appProblems, kitStateDir } from "../lib/app.ts";
import { EXIT_OK, type Handler } from "../lib/cli.ts";
import { sortedJson } from "../lib/json.ts";
import { cpuCount } from "../lib/overrides.ts";
import { busPaths } from "../state/paths.ts";
import { appReport, rootRunnerReport } from "../status/root.ts";
import { parseAndOpen, resolutionFailure, runningToolRoot, selectedApps } from "./app.ts";

export const status: Handler = (io, root, args) => {
  const opened = parseAndOpen(io, root, "status", args);
  if (typeof opened === "number") {
    return opened;
  }
  const { app, apps: named, listing } = opened;
  let selected;
  try {
    selected = selectedApps(listing, named);
  } catch (error) {
    return resolutionFailure(io, app, error);
  }
  const cpus = cpuCount(io.env);
  const report = (location: (typeof selected)[number]) =>
    appReport({ ...appProblems(cpus, location), location });
  const apps = selected.map(report);
  // The runner is idle only when every delivery app is, whichever apps are selected.
  const all = named.length === 0 ? apps : selectedApps(listing, []).map(report);
  const runner = rootRunnerReport(busPaths(kitStateDir(listing)), runningToolRoot(io), all);
  io.out(`${sortedJson({ apps, runner, schema: 1 })}\n`);
  return EXIT_OK;
};
