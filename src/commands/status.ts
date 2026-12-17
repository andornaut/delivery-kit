// Read-only runner, idle and drain status as one JSON line.
import { EXIT_OK, type Handler } from "../lib/cli.ts";
import { dumpsJson } from "../lib/json.ts";
import { busPaths } from "../state/paths.ts";
import { deliverySummary } from "../status/delivery.ts";
import { statusReport } from "../status/status.ts";
import { resolveGame } from "./game.ts";
import { commandUsage, SPECS } from "./spec.ts";

const USAGE = commandUsage("status");

export const status: Handler = (io, root, args) => {
  const resolved = resolveGame(io, root, SPECS.status.options, USAGE, args, { inferSoleApp: true });
  if (typeof resolved === "number") {
    return resolved;
  }
  const { game, layout } = resolved;
  const paths = busPaths(game.busDir);
  const report = statusReport(paths, game.repo, layout.mode !== "delivery", layout.root);
  io.out(`${dumpsJson({ ...report, appId: game.id, delivery: deliverySummary(paths) })}\n`);
  return EXIT_OK;
};
