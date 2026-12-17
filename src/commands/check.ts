// check [APP]: validate the workspace configuration and each selected app configuration, and
// print the outcome as one JSON line.
import { EXIT_INVALID, EXIT_OK, EXIT_USAGE, type Handler } from "../lib/cli.ts";
import { dumpsJson } from "../lib/json.ts";
import { loadProjectConfig, type ProjectConfig } from "../lib/project-config.ts";
import { errorMessage } from "../lib/values.ts";
import { hostedBranchProblem } from "../runner/post-push/hosted-config.ts";
import { appLayout, type Layout, layoutOrExit, parseOrUsage } from "./game.ts";
import { hostedPinProblems } from "./hosted-pins.ts";

function checkGame(layout: Layout, game: string): string[] {
  const entry = appLayout(layout, game);
  let config: ProjectConfig;
  try {
    config = loadProjectConfig(entry.configFile);
  } catch (error) {
    return [errorMessage(error)];
  }
  const problems: string[] = [];
  const branchProblem = hostedBranchProblem(config);
  if (branchProblem !== undefined) {
    problems.push(`${entry.configFile}: /git/main: ${branchProblem}`);
  }
  try {
    problems.push(...hostedPinProblems(layout.root, entry.repo));
  } catch (error) {
    problems.push(errorMessage(error));
  }
  return problems;
}

/**
 * Print `{"schema": 1, "ok": BOOL, "apps": [{"appId", "problems"}]}` for the selected apps, by
 * app ID, and repeat each problem on stderr. Any problem exits 1.
 */
export const check: Handler = (io, root, args) => {
  const parsed = parseOrUsage(io, "check", args);
  if (typeof parsed === "number") {
    return parsed;
  }
  const layout = layoutOrExit(io, root);
  if (typeof layout === "number") {
    return layout;
  }
  const games = parsed.app === undefined ? Object.keys(layout.config.apps).sort() : [parsed.app];
  const results: { appId: string; problems: string[] }[] = [];
  for (const game of games) {
    if (!Object.hasOwn(layout.config.apps, game)) {
      io.err(`delivery-kit: unknown app: ${game}\n`);
      return EXIT_USAGE;
    }
    results.push({ appId: game, problems: checkGame(layout, game) });
  }
  const problems = results.flatMap((result) => result.problems);
  if (problems.length > 0) {
    io.err(problems.map((problem) => `delivery-kit: ${problem}\n`).join(""));
  }
  const ok = problems.length === 0;
  // The envelope leads with its schema, as the published contract lists it.
  io.out(`{"schema": 1, "ok": ${String(ok)}, "apps": ${dumpsJson(results)}}\n`);
  return ok ? EXIT_OK : EXIT_INVALID;
};
