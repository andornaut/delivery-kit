// delivery recheck APP: ask the app runner to re-read, once, the push runs of the last push whose
// recorded CI result is failure. The runner, the only writer of CI state, records the outcome in
// ci/recheck.json; the command waits a bounded time for it.
import { EXIT_INVALID, EXIT_OK, type Handler, type Io } from "../lib/cli.ts";
import { sleepMs } from "../lib/clock.ts";
import { readTrimmed } from "../lib/files.ts";
import { sortedJson } from "../lib/json.ts";
import { errorMessage, SHA_PATTERN } from "../lib/values.ts";
import {
  readRecheck,
  type RecheckRecord,
  withRecheckLock,
  writeRecheck,
} from "../state/ci-recheck.ts";
import { type BusPaths, busPaths, ciStatusFile } from "../state/paths.ts";
import { lockHeld } from "../status/locks.ts";
import { locateApp, refuse } from "./app.ts";
import { RECHECK_WAIT_SECONDS } from "./spec.ts";

const POLL_MS = 1000;

/** Record a pending request for `sha`, joining one that is already pending for it. */
function request(paths: BusPaths, sha: string): Promise<RecheckRecord> {
  return withRecheckLock(paths, () => {
    const current = readRecheck(paths);
    if (current?.state === "pending" && current.sha === sha) {
      return current;
    }
    const record: RecheckRecord = { schema: 1, sha, state: "pending" };
    writeRecheck(paths, record);
    return record;
  });
}

/** The request once the runner has recorded the outcome for `sha`, or at the deadline. */
async function outcome(paths: BusPaths, sha: string, deadline: number): Promise<RecheckRecord> {
  for (;;) {
    const current = readRecheck(paths);
    if (current !== undefined && (current.sha !== sha || current.state !== "pending")) {
      return current;
    }
    if (Date.now() >= deadline) {
      return current ?? { schema: 1, sha, state: "pending" };
    }
    // Polling is the mechanism: the runner writes the outcome in its own process.
    // eslint-disable-next-line no-await-in-loop
    await sleepMs(POLL_MS);
  }
}

function report(io: Io, record: RecheckRecord, problem: string | undefined): number {
  io.out(`${sortedJson(record)}\n`);
  if (problem === undefined) {
    return EXIT_OK;
  }
  io.err(`delivery-kit: ${problem}\n`);
  return EXIT_INVALID;
}

export const recheck: Handler = async (io, root, args) => {
  const located = locateApp(io, root, "delivery recheck", args);
  if (typeof located === "number") {
    return located;
  }
  const { app } = located;
  const paths = busPaths(located.location.state);
  const sha = readTrimmed(paths.lastPushSha);
  if (sha === undefined || !SHA_PATTERN.test(sha)) {
    return refuse(io, "ci-not-failed", "the app has no recorded push", { app });
  }
  const recorded = readTrimmed(ciStatusFile(paths, sha));
  if (recorded !== "failure") {
    return refuse(
      io,
      "ci-not-failed",
      `CI for the last push is ${recorded ?? "unrecorded"}, not failure`,
      { app, sha },
    );
  }
  try {
    const pending = await request(paths, sha);
    if (!lockHeld(paths.runnerLock)) {
      return report(io, pending, `no app runner is running; the next runner start rechecks ${sha}`);
    }
    const record = await outcome(paths, sha, Date.now() + RECHECK_WAIT_SECONDS * 1000);
    if (record.sha !== sha) {
      return report(io, record, `a request for ${record.sha} replaced the recheck of ${sha}`);
    }
    if (record.state === "pending") {
      return report(
        io,
        record,
        `the runner has not rechecked ${sha} within ${RECHECK_WAIT_SECONDS} s; ` +
          "run the command again to wait for the same request",
      );
    }
    return report(io, record, record.state === "success" ? undefined : record.reason);
  } catch (error) {
    io.err(`delivery-kit: ${errorMessage(error)}\n`);
    return EXIT_INVALID;
  }
};
