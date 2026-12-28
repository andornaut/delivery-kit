// delivery ship PROJECT: a user-authorized one-off delivery of the delivered branch's
// local HEAD. It records the request only; the resident runner delivers it under the same rules
// as a scheduled delivery.
import { EXIT_OK, type Handler } from "../lib/cli.ts";
import { spawnExec } from "../lib/exec.ts";
import { sortedJson } from "../lib/json.ts";
import { printable } from "../lib/values.ts";
import { captureRequest } from "../runner/delivery/requests.ts";
import { readDeliveryControl } from "../state/control.ts";
import { busPaths } from "../state/paths.ts";
import type { RequestRecord } from "../state/request-receipts.ts";
import { assertRunner, resolveProject } from "./project.ts";

/** Why the project is paused, or undefined when it is not or its control cannot tell. */
function pauseReason(dir: string): string | undefined {
  try {
    const { desired } = readDeliveryControl({ dir });
    return desired.state === "paused" ? desired.reason : undefined;
  } catch {
    return undefined;
  }
}

export const ship: Handler = async (io, search, args) => {
  const resolved = resolveProject(search, "delivery ship", args);
  const { config, deliveryProject, listing, project } = resolved;
  assertRunner(listing);
  const store = {
    exec: spawnExec,
    main: config.git.main,
    paths: busPaths(deliveryProject.busDir),
    projectId: project,
    remote: config.git.remote,
    repo: deliveryProject.repo,
  };
  const receipt = JSON.parse(await captureRequest(store)) as RequestRecord;
  const about = { projectId: project, schema: 1, workspace: listing.workspace };
  io.out(`${sortedJson({ ...receipt, ...about })}\n`);
  const paused = io.format === "text" ? pauseReason(deliveryProject.busDir) : undefined;
  if (paused !== undefined && receipt.state === "pending") {
    io.err(
      `delivery-kit: ${project} is paused (${printable(paused)}); the request waits for ` +
        `\`delivery resume ${project}\`\n`,
    );
  }
  return EXIT_OK;
};
