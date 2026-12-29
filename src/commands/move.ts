import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { EXIT_OK, type Handler, type Io, UsageError } from "../lib/cli.ts";
import { earlierRoots, openCoordinationKit } from "../lib/coordination.ts";
import { sortedJson } from "../lib/json.ts";
import { Refusal } from "../lib/problems.ts";
import { kitStateDir } from "../lib/project.ts";
import { errnoCode } from "../lib/values.ts";
import { endMove, moveState, stateToMove } from "../state/move.ts";
import { leftService } from "../supervision/platform.ts";
import { host, parseCommandArgs } from "./project.ts";

/** The real path of `path`, of which the last parts need not exist. */
function realFolder(path: string): string {
  try {
    // As macOS stores it: the label of a launchd agent depends on the case.
    return realpathSync.native(path);
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") {
      throw error;
    }
    return join(realFolder(dirname(path)), basename(path));
  }
}

/** Refuse unless the workspace at `to` left `from`: a move by hand could split a workspace. */
function assertLeft(io: Io, from: string, to: string): void {
  const roots = earlierRoots(io.env, openCoordinationKit(io.env, to));
  if (roots === undefined) {
    throw new Refusal(
      "workspace-unrelated",
      `the Coordination Kit in ${to} does not tell which folders the workspace left; it needs a newer release`,
    );
  }
  if (!roots.includes(from)) {
    throw new Refusal(
      "workspace-unrelated",
      `the workspace in ${to} did not move there from ${from}; move it with coordination-kit workspace move`,
    );
  }
}

export const move: Handler = (io, search, args) => {
  const { path, values } = parseCommandArgs("workspace move", args);
  if (search.named === undefined) {
    throw new UsageError("--workspace is required: the folder that the workspace left");
  }
  const from = realFolder(search.named);
  const to = realFolder(resolve(io.cwd, path!));
  const state = kitStateDir({ workspace: from });
  if (to === from || to === state || to.startsWith(`${state}/`)) {
    throw new Refusal(
      "path-invalid",
      to === from ? `the state is in ${to} already` : `${to} is in the state folder that moves`,
    );
  }
  const dryRun = values["dry-run"] === true;
  const moved = stateToMove(from, to);
  if (!dryRun) {
    if (moved) {
      assertLeft(io, from, to);
      moveState(from, to);
    }
    endMove(from, to);
  }
  const left = leftService(host(io), from, to);
  const warnings = left === null ? [] : [left];
  io.out(`${sortedJson({ dryRun, from, moved, schema: 1, warnings, workspace: to })}\n`);
  return EXIT_OK;
};
