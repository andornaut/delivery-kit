import { mkdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED } from "../lib/cli.ts";
import { writeLines } from "../lib/files.ts";
import { sortedJson } from "../lib/json.ts";
import { holdLock } from "../lib/lock.ts";
import { readRecheck, writeRecheck } from "../state/ci-recheck.ts";
import { busPaths, ciStatusFile } from "../state/paths.ts";
import { runAt as run } from "../testing/cli.ts";
import { fixtureProject, makeFixture } from "../testing/fixtures.ts";
import { until } from "../testing/wait.ts";
import { RECHECK_WAIT_SECONDS } from "./spec.ts";

const PROJECT = "archies-dog-walks";
const SHA = "c".repeat(40);
const OTHER = "d".repeat(40);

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

  it.each([
    ["no request", ""],
    ["an invalid request", "{}"],
    ["a pending request for another push", sortedJson({ schema: 1, sha: OTHER, state: "pending" })],
    ["an answered request", sortedJson({ schema: 1, sha: SHA, state: "unchanged" })],
  ])(
    "records a pending request and exits 1 with %s before it and no runner",
    async (_name, previous) => {
      const { paths, workspace } = fixture("failure");
      if (previous !== "") {
        writeLines(join(paths.ciDir, "recheck.json"), previous);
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
    const replaced = `delivery-kit: ${PROJECT}: a request for ${OTHER} replaced the recheck of ${SHA}\n`;
    const cases = [
      [{ state: "success" }, "json", EXIT_OK, ""],
      [unchanged, "json", EXIT_INVALID, ""],
      [unchanged, "text", EXIT_INVALID, failed],
      [{ sha: OTHER, state: "success" }, "json", EXIT_INVALID, replaced],
    ] as const;
    // Together, so that the test waits for one poll and not for one of each case.
    await Promise.all(
      cases.map(async ([outcome, format, code, err]) => {
        const { paths, workspace } = fixture("failure");
        const about = { projectId: PROJECT, workspace };
        const out =
          format === "json"
            ? `${sortedJson({ schema: 1, sha: SHA, ...outcome, ...about })}\n`
            : `${PROJECT} of ${basename(workspace)}: CI recheck of ${SHA}, unchanged\n`;
        const runner = holdLock(paths.runnerLock);
        try {
          const result = run(workspace, "delivery", "recheck", PROJECT, "--format", format);
          await until(() => readRecheck(paths)?.state === "pending");
          writeRecheck(paths, { schema: 1, sha: SHA, ...outcome });
          expect(await result, `${outcome.state} ${format}`).toEqual({ code, err, out });
        } finally {
          runner.release();
        }
      }),
    );
  });

  it("exits 1 and leaves the request pending when the runner does not answer in time", async () => {
    const { paths, workspace } = fixture("failure");
    const runner = holdLock(paths.runnerLock);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const result = run(workspace, "delivery", "recheck", PROJECT);
      await until(() => readRecheck(paths)?.state === "pending");
      vi.setSystemTime(Date.now() + RECHECK_WAIT_SECONDS * 1000);
      expect(await result).toMatchObject({
        code: EXIT_INVALID,
        err: expect.stringContaining(`the runner has not rechecked ${SHA} within`),
      });
      expect(readRecheck(paths)).toEqual({ schema: 1, sha: SHA, state: "pending" });
    } finally {
      vi.useRealTimers();
      runner.release();
    }
  });
});
