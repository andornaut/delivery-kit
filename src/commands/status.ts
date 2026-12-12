// status --app ID [--resources]: the read-only runner, idle and drain report as one JSON line, or
// with --resources the reporting-only resource information.
import { APP_COORDINATOR_CLI_RANGE } from "../compatibility.ts";
import { EXIT_OK, type Handler } from "../lib/cli.ts";
import { dumpsJson } from "../lib/json.ts";
import { testOptions } from "../lib/overrides.ts";
import { busContext } from "../runner/context.ts";
import { resourceReport } from "../runner/observation/resources.ts";
import { busPaths } from "../state/paths.ts";
import { deliverySummary } from "../status/delivery.ts";
import { statusReport } from "../status/status.ts";
import { resolveGame, usesAppAdapter } from "./game.ts";
import { commandUsage, SPECS } from "./spec.ts";

const USAGE = commandUsage("status");

export const status: Handler = async (io, root, args) => {
  const resolved = resolveGame(io, root, SPECS.status.options, USAGE, args, { inferSoleApp: true });
  if (typeof resolved === "number") {
    return resolved;
  }
  const { config, game, layout, values } = resolved;
  if (values.resources === true) {
    const context = busContext(
      { ...testOptions(io.env), log: (line) => io.err(`${line}\n`) },
      layout,
      game,
      config,
    );
    io.out(await resourceReport(context));
    return EXIT_OK;
  }
  const paths = busPaths(game.busDir);
  const report = statusReport(
    paths,
    game.repo,
    usesAppAdapter(layout) ? APP_COORDINATOR_CLI_RANGE : undefined,
    layout.mode !== "delivery",
    layout.root,
  );
  io.out(`${dumpsJson({ ...report, appId: game.id, delivery: deliverySummary(paths) })}\n`);
  return EXIT_OK;
};
