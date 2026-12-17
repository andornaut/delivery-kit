// status APP: the app's read-only runner, idle and drain status as one JSON line.
import { EXIT_OK, type Handler } from "../lib/cli.ts";
import { dumpsJson } from "../lib/json.ts";
import { busPaths } from "../state/paths.ts";
import { deliverySummary } from "../status/delivery.ts";
import { statusReport } from "../status/status.ts";
import { resolveCommand } from "./app.ts";

export const status: Handler = (io, root, args) => {
  const resolved = resolveCommand(io, root, "status", args);
  if (typeof resolved === "number") {
    return resolved;
  }
  const { game, location } = resolved;
  const paths = busPaths(game.busDir);
  io.out(
    `${dumpsJson({
      ...statusReport(paths, game.repo),
      appId: game.id,
      config: location.config,
      delivery: deliverySummary(paths),
      repo: location.repo,
      state: location.state,
    })}\n`,
  );
  return EXIT_OK;
};
