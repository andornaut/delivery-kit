// delivery pause PROJECT --reason TEXT and delivery resume PROJECT [--reason TEXT]: persist the desired
// delivery state. The project is found in the Coordination Kit project list only, so a delivery-kit.json
// or Git problem does not prevent a pause.
import { mkdirSync } from "node:fs";

import { EXIT_OK, type Handler } from "../lib/cli.ts";
import { sortedJson } from "../lib/json.ts";
import { setDesiredDelivery } from "../state/control.ts";
import { assertRunner, locateProject, option } from "./project.ts";

/** The reason `delivery resume` records when none is given. */
export const DEFAULT_RESUME_REASON = "resumed";

function setState(state: "enabled" | "paused"): Handler {
  const command = state === "paused" ? "delivery pause" : "delivery resume";
  return (io, search, args) => {
    const { listing, location, project, values } = locateProject(search, command, args);
    assertRunner(listing);
    // The parser requires a pause reason and checks any given reason.
    const reason = option(values, "reason") ?? DEFAULT_RESUME_REASON;
    mkdirSync(location.state, { recursive: true });
    const record = setDesiredDelivery({ dir: location.state }, { reason, state });
    const about = { projectId: project, schema: 1, workspace: listing.workspace };
    io.out(`${sortedJson({ ...record.desired, ...about })}\n`);
    return EXIT_OK;
  };
}

export const pause = setState("paused");
export const resume = setState("enabled");
