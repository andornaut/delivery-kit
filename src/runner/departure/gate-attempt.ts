import { lstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

import { writeLines } from "../../lib/files.ts";
import { errorMessage } from "../../lib/values.ts";
import type { BusContext } from "../context.ts";

type GateStatus =
  | "checking"
  | "passed"
  | "step-failed"
  | "refused"
  | "infrastructure-failed"
  | "interrupted"
  | "unknown";

interface GateAssociation {
  readonly sha: string;
  readonly slot: number;
  readonly requestKey?: string;
}

/** Associate only the fresh scratch that this invocation owns. */
export function openGateAttempt(context: BusContext, association: GateAssociation) {
  const { requestKey, sha, slot } = association;
  const directory = join(context.paths.gateLogsDir, `gate-${sha.slice(0, 12)}`);
  mkdirSync(directory, { recursive: true });
  const logs = mkdtempSync(join(directory, "attempt."));
  writeLines(join(logs, "commit.sha"), sha);
  const identity = lstatSync(logs);
  const record = (status: GateStatus, payload: string | null, nextBoundary: string): void => {
    writeLines(
      `${logs}.json`,
      JSON.stringify({
        association: requestKey === undefined ? { scheduledAt: slot } : { requestKey },
        nextBoundary,
        owner: { appId: context.app.id, kind: "runner" },
        payload,
        schema: 1,
        sha,
        status,
      }),
    );
  };
  try {
    record("checking", logs, "gate outcome");
  } catch (error) {
    context.log(`bus: could not record gate scratch ${logs}: ${errorMessage(error)}`);
  }
  return {
    finish(status: Exclude<GateStatus, "checking">): void {
      try {
        record(
          status,
          logs,
          status === "passed"
            ? "remove checked attempt logs"
            : "operator confirms diagnostic use ended",
        );
        if (status !== "passed") {
          return;
        }
        const current = lstatSync(logs);
        if (
          !current.isDirectory() ||
          current.dev !== identity.dev ||
          current.ino !== identity.ino
        ) {
          throw new Error("attempt directory identity changed");
        }
        rmSync(logs, { recursive: true });
        record(status, null, "closed");
      } catch (error) {
        context.log(`bus: could not finalize gate scratch ${logs}: ${errorMessage(error)}`);
      }
    },
    logs,
  };
}
