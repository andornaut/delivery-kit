import { mkdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";

import { describe, expect, it } from "vitest";

import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED } from "../lib/cli.ts";
import { writeLines } from "../lib/files.ts";
import { sortedJson } from "../lib/json.ts";
import { holdLock } from "../lib/lock.ts";
import { readRecheck, writeRecheck } from "../state/ci-recheck.ts";
import { busPaths, ciStatusFile } from "../state/paths.ts";
import { runAt as run } from "../testing/cli.ts";
import { fixtureProject, makeFixture } from "../testing/fixtures.ts";
import { until } from "../testing/wait.ts";

const PROJECT = "archies-dog-walks";
const SHA = "c".repeat(40);

/** A fixture project whose last push is SHA with the CI result `recorded`, when given. */
function fixture(recorded?: string) {
  const { repos, workspace } = makeFixture();
  const paths = busPaths(fixtureProject(workspace, repos[PROJECT]).busDir);
  mkdirSync(paths.ciDir, { recursive: true });
  if (recorded !== undefined) {
    writeLines(paths.lastPushSha, SHA);
    writeLines(ciStatusFile(paths, SHA), recorded);
  }
  return { paths, workspace };
}

describe("delivery recheck", () => {
  it("refuses without a recorded failure of the last push and records no request", async () => {
    const none = fixture();
    expect(await run(none.workspace, "delivery", "recheck", PROJECT)).toEqual({
      code: EXIT_REFUSED,
      err: `${sortedJson({
        error: "ci-not-failed",
        project: PROJECT,
        reason: `${PROJECT} has no recorded push`,
        workspace: none.workspace,
      })}\n`,
      out: "",
    });
    for (const recorded of ["success", "superseded", "timeout", "running"]) {
      const test = fixture(recorded);
      // eslint-disable-next-line no-await-in-loop
      expect(await run(test.workspace, "delivery", "recheck", PROJECT), recorded).toEqual({
        code: EXIT_REFUSED,
        err: `${sortedJson({
          error: "ci-not-failed",
          project: PROJECT,
          reason: `CI for the last push is ${recorded}, not failure`,
          sha: SHA,
          workspace: test.workspace,
        })}\n`,
        out: "",
      });
      expect(readRecheck(test.paths), recorded).toBeUndefined();
    }
  });

  it("exits 1 for an unreadable push or CI record instead of refusing it as absent", async () => {
    for (const record of ["lastPushSha", "ci"] as const) {
      const { paths, workspace } = fixture("failure");
      const file = record === "ci" ? ciStatusFile(paths, SHA) : paths.lastPushSha;
      rmSync(file);
      mkdirSync(file);
      // eslint-disable-next-line no-await-in-loop
      expect(await run(workspace, "delivery", "recheck", PROJECT), record).toEqual({
        code: EXIT_INVALID,
        err: expect.stringContaining("EISDIR"),
        out: "",
      });
      expect(readRecheck(paths), record).toBeUndefined();
    }
  });

  it.each(["absent", "invalid"])(
    "records a pending request and exits 1 with an %s request and no runner",
    async (previous) => {
      const { paths, workspace } = fixture("failure");
      if (previous === "invalid") {
        writeLines(join(paths.ciDir, "recheck.json"), "{}");
      }
      expect(await run(workspace, "delivery", "recheck", PROJECT)).toEqual({
        code: EXIT_INVALID,
        err: `delivery-kit: ${PROJECT}: no project runner is running; the next runner start rechecks ${SHA}\n`,
        out: `{"schema":1,"projectId":"${PROJECT}","sha":"${SHA}","state":"pending","workspace":"${workspace}"}\n`,
      });
      expect(readRecheck(paths)).toEqual({ schema: 1, sha: SHA, state: "pending" });
    },
  );

  it("prints the outcome the runner records and its reason once, in the format's stream", async () => {
    const unchanged = { reason: "push runs failed: Test (failure)", state: "unchanged" } as const;
    const failed = `delivery-kit: ${PROJECT}: push runs failed: Test (failure)\n`;
    for (const [outcome, format, code, err] of [
      [{ state: "success" }, "json", EXIT_OK, ""],
      [unchanged, "json", EXIT_INVALID, ""],
      [unchanged, "text", EXIT_INVALID, failed],
    ] as const) {
      const { paths, workspace } = fixture("failure");
      const about = { projectId: PROJECT, workspace };
      const out =
        format === "json"
          ? `${sortedJson({ schema: 1, sha: SHA, ...outcome, ...about })}\n`
          : `CI recheck of ${SHA} in ${PROJECT} of ${basename(workspace)}, state unchanged\n`;
      const runner = holdLock(paths.runnerLock);
      try {
        const result = run(workspace, "delivery", "recheck", PROJECT, "--format", format);
        // eslint-disable-next-line no-await-in-loop
        await until(() => readRecheck(paths)?.state === "pending");
        writeRecheck(paths, { schema: 1, sha: SHA, ...outcome });
        // eslint-disable-next-line no-await-in-loop
        expect(await result, `${outcome.state} ${format}`).toEqual({ code, err, out });
      } finally {
        runner.release();
      }
    }
  });
});
