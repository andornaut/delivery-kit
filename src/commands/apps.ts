// apps: list the configured apps with their repository and bus paths, read only from
// delivery-workspace.json.
import { parseArgs } from "node:util";

import { EXIT_INVALID, EXIT_OK, type Handler } from "../lib/cli.ts";
import { errorMessage } from "../lib/values.ts";
import { type Layout, loadLayout } from "./game.ts";
import { SPECS } from "./spec.ts";

export const apps: Handler = (io, root, args) => {
  parseArgs({ args, options: SPECS.apps.options, strict: true });
  let layout: Layout;
  try {
    layout = loadLayout(root);
  } catch (error) {
    io.err(`delivery-kit: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
  // The output field order is the published contract.
  /* eslint-disable sort-keys */
  const entries = Object.values(layout.config.apps)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((app) => ({ id: app.id, name: app.name, path: app.repo, bus: app.busDir }));
  io.out(`${JSON.stringify({ schema: 1, apps: entries })}\n`);
  /* eslint-enable sort-keys */
  return EXIT_OK;
};
