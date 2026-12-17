// check-config: validate the selected workspace and app configurations.
import { EXIT_INVALID, EXIT_OK, EXIT_USAGE, type Handler } from "../lib/cli.ts";
import { loadProjectConfig, type ProjectConfig } from "../lib/project-config.ts";
import { errorMessage } from "../lib/values.ts";
import { hostedBranchProblem } from "../runner/post-push/hosted-config.ts";
import { appLayout, type Layout, loadLayout, parseAppOptions } from "./game.ts";
import { hostedPinProblems } from "./hosted-pins.ts";
import { SPECS } from "./spec.ts";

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

export const checkConfig: Handler = (io, root, args) => {
  const values = parseAppOptions(SPECS["check-config"].options, args);
  let layout: Layout;
  try {
    layout = loadLayout(root);
  } catch (error) {
    io.err(`delivery-kit: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
  const problems: string[] = [];
  const games = values.app === undefined ? Object.keys(layout.config.apps) : [values.app];
  for (const game of games) {
    if (!Object.hasOwn(layout.config.apps, game)) {
      io.err(`delivery-kit: unknown app: ${game}\n`);
      return EXIT_USAGE;
    }
    problems.push(...checkGame(layout, game));
  }
  if (problems.length > 0) {
    io.err(problems.map((problem) => `delivery-kit: ${problem}\n`).join(""));
    return EXIT_INVALID;
  }
  io.out(`delivery-kit: configuration accepted (${games.join(", ")})\n`);
  return EXIT_OK;
};
