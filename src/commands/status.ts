// status [APP]: read-only runner, idle and drain status as one JSON line, for one app or all.
import { EXIT_OK, type Handler } from "../lib/cli.ts";
import { dumpsJson } from "../lib/json.ts";
import type { DeliveryApp } from "../lib/workspace.ts";
import { busPaths } from "../state/paths.ts";
import { deliverySummary } from "../status/delivery.ts";
import { statusReport } from "../status/status.ts";
import { type Layout, layoutOrExit, parseOrUsage, resolveApp } from "./game.ts";

function appStatus(layout: Layout, game: DeliveryApp): Record<string, unknown> {
  const paths = busPaths(game.busDir);
  const report = statusReport(paths, game.repo, layout.root);
  return { ...report, appId: game.id, delivery: deliverySummary(paths) };
}

export const status: Handler = (io, root, args) => {
  const parsed = parseOrUsage(io, "status", args);
  if (typeof parsed === "number") {
    return parsed;
  }
  const layout = layoutOrExit(io, root);
  if (typeof layout === "number") {
    return layout;
  }
  if (parsed.app !== undefined) {
    const resolved = resolveApp(io, layout, parsed.app);
    if (typeof resolved === "number") {
      return resolved;
    }
    io.out(`${dumpsJson(appStatus(layout, resolved.game))}\n`);
    return EXIT_OK;
  }
  const entries: string[] = [];
  for (const appId of Object.keys(layout.config.apps).sort()) {
    const resolved = resolveApp(io, layout, appId);
    if (typeof resolved === "number") {
      return resolved;
    }
    const { game } = resolved;
    entries.push(dumpsJson({ ...appStatus(layout, game), bus: game.busDir, path: game.repo }));
  }
  // The envelope leads with its schema, as the published contract lists it.
  io.out(`{"schema": 1, "apps": [${entries.join(", ")}]}\n`);
  return EXIT_OK;
};
