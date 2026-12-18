// pause APP --reason TEXT and resume APP [--reason TEXT]: persist the desired delivery state. The
// app is found in the Coordination Kit app list only, so a delivery-kit.json or Git problem does
// not prevent a pause.
import { mkdirSync } from "node:fs";

import { EXIT_INVALID, EXIT_OK, EXIT_USAGE, type Handler } from "../lib/cli.ts";
import { dumpsJson } from "../lib/json.ts";
import { errorMessage } from "../lib/values.ts";
import { setDesiredDelivery } from "../state/control.ts";
import { locateApp, option } from "./app.ts";
import { commandUsage } from "./spec.ts";

/** The reason resume records when none is given. */
export const DEFAULT_RESUME_REASON = "resumed";

/** A valid control reason: 1 to 4096 characters and not blank. */
export function controlReason(value: string | boolean | undefined): string | undefined {
  return typeof value === "string" && value.trim() !== "" && value.length <= 4096
    ? value
    : undefined;
}

function setState(state: "enabled" | "paused"): Handler {
  const command = state === "paused" ? "pause" : "resume";
  return (io, root, args) => {
    const resolved = locateApp(io, root, command, args);
    if (typeof resolved === "number") {
      return resolved;
    }
    const given = option(resolved.values, "reason");
    const reason =
      given === undefined && state === "enabled" ? DEFAULT_RESUME_REASON : controlReason(given);
    if (reason === undefined) {
      io.err(
        `delivery-kit: ${command} requires --reason with 1 to 4096 characters, not blank\n${commandUsage(command)}\n`,
      );
      return EXIT_USAGE;
    }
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
