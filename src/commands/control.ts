// pause APP --reason TEXT and resume APP [--reason TEXT]: persist the desired delivery state. The
// app is found in the Coordination Kit app list only, so a delivery-kit.json or Git problem does
// not prevent a pause.
import { mkdirSync } from "node:fs";

import { EXIT_INVALID, EXIT_OK, type Handler } from "../lib/cli.ts";
import { dumpsJson } from "../lib/json.ts";
import { errorMessage } from "../lib/values.ts";
import { setDesiredDelivery } from "../state/control.ts";
import { migrateBeforeCommand } from "../state/migration.ts";
import { locateApp, option } from "./app.ts";

/** The reason resume records when none is given. */
export const DEFAULT_RESUME_REASON = "resumed";

function setState(state: "enabled" | "paused"): Handler {
  const command = state === "paused" ? "pause" : "resume";
  return (io, root, args) => {
    const resolved = locateApp(io, root, command, args);
    if (typeof resolved === "number") {
      return resolved;
    }
    // The parser requires a pause reason and checks any given reason.
    const reason = option(resolved.values, "reason") ?? DEFAULT_RESUME_REASON;
    // CLEANUP (added 2026-12-17): remove once every Delivery Kit root has started an 18.x runner,
    // which rewrites a control record that names a requester.
    migrateBeforeCommand(io, resolved.location.state);
    try {
      mkdirSync(resolved.location.state, { recursive: true });
      const record = setDesiredDelivery({ dir: resolved.location.state }, { reason, state });
      io.out(`${dumpsJson(record.desired)}\n`);
      return EXIT_OK;
    } catch (error) {
      io.err(`delivery-kit: ${errorMessage(error)}\n`);
      return EXIT_INVALID;
    }
  };
}

export const pause = setState("paused");
export const resume = setState("enabled");
