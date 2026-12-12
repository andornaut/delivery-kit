// check-config: validate the selected workspace, registry, route and app configuration.
import { basename } from "node:path";

import {
  type Layout as CoordinatedLayout,
  type Registry,
  resolveRole,
  validateRegistry,
} from "@andornaut/coordination-kit/build/registry";
import { readRoleRoute, routeRecipient } from "@andornaut/coordination-kit/build/review";

import { EXIT_INVALID, EXIT_OK, EXIT_USAGE, type Handler } from "../lib/cli.ts";
import { readJsonIfExists } from "../lib/durable.ts";
import { addressedRoles, loadProjectConfig, type ProjectConfig } from "../lib/project-config.ts";
import { errorMessage } from "../lib/values.ts";
import { hostedBranchProblem } from "../runner/post-push/hosted-config.ts";
import { appLayout, type Layout, loadLayout, parseAppOptions } from "./game.ts";
import { SPECS } from "./spec.ts";
import { workerParentProblems } from "./worker-parents.ts";

function checkGame(
  layout: Layout,
  registry: Registry | undefined,
  rawRegistry: unknown,
  game: string,
): string[] {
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
  if (config.reports.project !== undefined && config.reports.project !== entry.name) {
    problems.push(
      `${entry.configFile}: /reports/project must be ${entry.name}, the name in ${basename(layout.configFile)}`,
    );
  }
  if (layout.mode === "delivery") {
    return problems;
  }
  problems.push(...workerParentProblems(rawRegistry, entry.configFile, config));
  if (registry !== undefined) {
    for (const role of addressedRoles(config)) {
      try {
        resolveRole(registry, role);
      } catch (error) {
        problems.push(`${entry.configFile}: ${errorMessage(error)}`);
      }
    }
  }
  return problems;
}
/** Validate the selected route and resolve its recipient from the host app. */
function checkRoute(layout: CoordinatedLayout): string[] {
  try {
    const route = readRoleRoute(layout);
    if (route !== null) {
      routeRecipient(layout, route);
    }
    return [];
  } catch (error) {
    return [`${layout.routeFile}: ${errorMessage(error)}`];
  }
}
export const checkConfig: Handler = (io, root, args) => {
  const { selector, values } = parseAppOptions(SPECS["check-config"].options, args);
  let layout: Layout;
  try {
    layout = loadLayout(root);
  } catch (error) {
    io.err(`delivery-kit: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
  const problems: string[] = [];
  let registry: Registry | undefined;
  let rawRegistry: unknown;
  if (layout.mode !== "delivery") {
    try {
      rawRegistry = readJsonIfExists(layout.registryFile);
      registry =
        rawRegistry === undefined ? undefined : validateRegistry(layout.config, rawRegistry);
    } catch (error) {
      problems.push(errorMessage(error));
    }
  }
  const games = values.game === undefined ? Object.keys(layout.config.apps) : [values.game];
  for (const game of games) {
    if (!Object.hasOwn(layout.config.apps, game)) {
      io.err(`delivery-kit: unknown ${selector}: ${game}\n`);
      return EXIT_USAGE;
    }
    problems.push(...checkGame(layout, registry, rawRegistry, game));
  }
  if (layout.mode !== "delivery") {
    problems.push(...checkRoute(layout));
  }
  if (problems.length > 0) {
    io.err(problems.map((problem) => `delivery-kit: ${problem}\n`).join(""));
    return EXIT_INVALID;
  }
  const registryNote =
    layout.mode === "delivery"
      ? "standalone delivery"
      : registry === undefined
        ? "registry absent; role names not resolved"
        : `registry revision ${registry.revision}`;
  io.out(
    `delivery-kit: configuration accepted (${games.join(", ") || "no games"}; ${registryNote})\n`,
  );
  return EXIT_OK;
};
