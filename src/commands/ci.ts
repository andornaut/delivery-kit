// delivery recheck PROJECT: ask the project runner to re-read, once, the push runs of the last push whose
// recorded CI result is failure. The runner, the only writer of CI state, records the outcome in
// ci/recheck.json; the command waits a bounded time for it.
import { EXIT_INVALID, EXIT_OK, type Handler, type Io } from "../lib/cli.ts";
import { sleepMs } from "../lib/clock.ts";
import { readRecord } from "../lib/files.ts";
import { sortedJson } from "../lib/json.ts";
import { lockHeld } from "../lib/lock.ts";
import { Refusal } from "../lib/problems.ts";
import { SHA_PATTERN } from "../lib/values.ts";
import {
  readRecheck,
  type RecheckRecord,
  withRecheckLock,
  writeRecheck,
} from "../state/ci-recheck.ts";
import { type BusPaths, busPaths, ciStatusFile } from "../state/paths.ts";
import { assertRunner, locateProject } from "./project.ts";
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

/** Wait for the outcome, a replacement request or the deadline. */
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

/** The project and the folder of its workspace. */
interface About {
  readonly projectId: string;
  readonly workspace: string;
}

function report(io: Io, about: About, record: RecheckRecord, problem: string | undefined): number {
  io.out(`${sortedJson({ ...record, ...about })}\n`);
  if (problem === undefined) {
    return EXIT_OK;
  }
  // A JSON result holds the runner's reason, so stderr does not repeat it.
  if (io.format === "json" && problem === record.reason) {
    return EXIT_INVALID;
  }
  throw new Error(problem);
}

export const recheck: Handler = async (io, search, args) => {
  const { listing, location, project } = locateProject(search, "delivery recheck", args);
  assertRunner(listing);
  const about = { projectId: project, workspace: listing.workspace };
  const paths = busPaths(location.state);
  const sha = readRecord(paths.lastPushSha);
  if (sha === undefined || !SHA_PATTERN.test(sha)) {
    throw new Refusal("ci-not-failed", `${project} has no recorded push`, { project });
  }
  const recorded = readRecord(ciStatusFile(paths, sha));
  if (recorded !== "failure") {
    throw new Refusal(
      "ci-not-failed",
      `CI for the last push is ${recorded ?? "unrecorded"}, not failure`,
      { project, sha },
    );
  }
  const pending = await request(paths, sha);
  if (!lockHeld(paths.runnerLock)) {
    return report(
      io,
      about,
      pending,
      `no project runner is running; the next runner start rechecks ${sha}`,
    );
  }
  const record = await outcome(paths, sha, Date.now() + RECHECK_WAIT_SECONDS * 1000);
  if (record.sha !== sha) {
    return report(io, about, record, `a request for ${record.sha} replaced the recheck of ${sha}`);
  }
  if (record.state === "pending") {
    return report(
      io,
      about,
      record,
      `the runner has not rechecked ${sha} within ${RECHECK_WAIT_SECONDS} s; ` +
        "run the command again to wait for the same request",
    );
  }
  return report(io, about, record, record.state === "success" ? undefined : record.reason);
};
