import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { holdLock } from "../../lib/lock.ts";
import { fakeExec, makeApp, manualClock, recordingEvents, testContext } from "../../testing/app.ts";
import {
  type CheckRun,
  ciOutcomeDetail,
  GitHubAuthError,
  latestRuns,
  requiredDecision,
  requiredState,
  resumeStoppedCi,
  unfinishedCi,
  watchCi,
} from "./ci.ts";

const SHA = "c".repeat(40);

function run(id: number, name: string, status: string, conclusion: string | null): CheckRun {
  return { conclusion, id, name, status };
}

function setup() {
  const clock = manualClock(1_800_000_000);
  const events = recordingEvents();
  const context = testContext(makeApp(), { clock, events });
  return {
    clock,
    context,
    events,
    status: () => readFileSync(join(context.paths.ciDir, `${SHA}.status`), "utf8"),
  };
}

describe("watchCi", () => {
  it("succeeds once every required check completes, and records the summary", async () => {
    const { context, events, status } = setup();
    const polls = [
      [run(1, "Lint", "in_progress", null)],
      [run(1, "Lint", "completed", "success"), run(2, "Test", "completed", "skipped")],
    ];
    const result = await watchCi(context, SHA, {
      checks: () => Promise.resolve(polls.shift() ?? []),
    });
    expect(result).toBe("success");
    expect(status()).toBe("success\n");
    expect(readFileSync(join(context.paths.ciDir, `${SHA}.json`), "utf8")).toBe(
      [
        '[{"conclusion": "success", "name": "Lint", "required": true, "status": "completed"},',
        '{"conclusion": "skipped", "name": "Test", "required": true, "status": "completed"}]\n',
      ].join(" "),
    );
    expect(events.list.map(([kind]) => kind)).toEqual(["ci_pending", "ci_success"]);
  });

  it("stops on the first failed check and on timeout", async () => {
    const failed = setup();
    const failing = () => Promise.resolve([run(1, "Lint", "completed", "failure")]);
    expect(await watchCi(failed.context, SHA, { checks: failing })).toBe("failure");
    expect(failed.status()).toBe("failure\n");
    const slow = setup();
    const pending = () => Promise.resolve([run(1, "Lint", "completed", "success")]);
    expect(await watchCi(slow.context, SHA, { checks: pending })).toBe("timeout");
    expect(slow.events.list.at(-1)?.[0]).toBe("ci_timeout");
  });

  it("decides from the latest run of each required name alone", () => {
    const required = new Set(["Lint", "Test"]);
    const decide = (rows: CheckRun[]) =>
      requiredDecision(requiredState(required, latestRuns(rows)));
    const lint = run(1, "Lint", "completed", "success");
    expect(decide([lint])).toBeUndefined();
    expect(decide([lint, run(2, "Test", "in_progress", null)])).toBeUndefined();
    expect(decide([lint, run(2, "Test", "completed", "cancelled")])).toBe("failure");
    expect(decide([lint, run(2, "Test", "completed", "neutral")])).toBe("success");
    // A job a docs-only change skips passes; a skipped run that is still queued does not decide.
    expect(decide([lint, run(2, "Test", "completed", "skipped")])).toBe("success");
    expect(decide([lint, run(2, "Test", "queued", "skipped")])).toBeUndefined();
    expect(decide([lint, run(2, "Test", "completed", "timed_out")])).toBe("failure");
    expect(
      decide([lint, run(2, "Test", "completed", "failure"), run(3, "Test", "queued", null)]),
    ).toBe(undefined);
    expect(decide([run(9, "Other", "completed", "failure")])).toBeUndefined();
  });

  it("polls the checks once even when the deadline passes before the first poll", async () => {
    const { clock, context, status } = setup();
    // The clock crosses the whole deadline between starting the watch and its first poll.
    const now = clock.now;
    clock.now = () => {
      const value = now();
      clock.time += context.config.ci.timeoutSeconds;
      return value;
    };
    let polls = 0;
    const result = await watchCi(context, SHA, {
      checks: () => {
        polls += 1;
        return Promise.resolve([run(1, "Lint", "completed", "failure")]);
      },
    });
    expect(polls).toBe(1);
    expect(result).toBe("failure");
    expect(status()).toBe("failure\n");
  });

  it("names the last query error in the timeout detail, and only while it is the last", async () => {
    const failing = setup();
    const notFound = () => Promise.reject(new Error("GitHub API returned 404"));
    expect(await watchCi(failing.context, SHA, { checks: notFound })).toBe("timeout");
    expect(failing.events.list.at(-1)?.[2]).toContain(
      "(required checks with no run: Lint, Test; still incomplete: none; last query error: " +
        "Error GitHub API returned 404);",
    );
    const recovered = setup();
    const polls: (() => Promise<CheckRun[]>)[] = [
      () => Promise.reject(new Error("GitHub API returned 403")),
    ];
    const checks = () => (polls.shift() ?? (() => Promise.resolve([])))();
    expect(await watchCi(recovered.context, SHA, { checks })).toBe("timeout");
    expect(recovered.events.list.at(-1)?.[2]).not.toContain("last query error");
  });

  it("names the GitHub CLI's stderr when a failed query has no HTTP status", async () => {
    const exec = fakeExec(() => ({
      status: 1,
      stderr: "error connecting to api.github.com\ncheck your internet connection\n",
      stdout: "",
    }));
    const events = recordingEvents();
    const context = testContext(makeApp(), { events, exec });
    const bin = mkdtempSync(join(tmpdir(), "ci-gh-"));
    try {
      // The fake exec answers for gh; the file only puts gh on PATH.
      writeFileSync(join(bin, "gh"), "", { mode: 0o700 });
      vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
      expect(await watchCi(context, SHA)).toBe("timeout");
      expect(events.list.at(-1)?.[2]).toContain(
        "last query error: Error GitHub CLI metadata query failed (exit 1): " +
          "error connecting to api.github.com);",
      );
    } finally {
      vi.unstubAllEnvs();
      rmSync(bin, { force: true, recursive: true });
    }
  });

  it("reports lost GitHub authentication as its own cause, not as a timeout", async () => {
    const { context, events, status } = setup();
    let polls = 0;
    const result = await watchCi(context, SHA, {
      checks: () => {
        polls += 1;
        return Promise.reject(new GitHubAuthError("the GitHub CLI is not authenticated"));
      },
    });
    expect(result).toBe("unauthenticated");
    expect(polls).toBe(1);
    expect(status()).toBe("unauthenticated\n");
    expect(events.list.at(-1)?.[0]).toBe("ci_auth_failed");
  });

  it("restarts a timed-out or unauthenticated watch and leaves the others", () => {
    const started: string[] = [];
    const context = testContext(makeApp(), { startCi: (sha) => started.push(sha) });
    mkdirSync(context.paths.ciDir, { recursive: true });
    const shas = ["a", "b", "c", "d"].map((letter) => letter.repeat(40));
    ["timeout", "unauthenticated", "failure", "running"].forEach((value, index) =>
      writeFileSync(join(context.paths.ciDir, `${shas[index] ?? ""}.status`), `${value}\n`),
    );
    resumeStoppedCi(context, [...shas, shas[0], undefined]);
    expect(started).toEqual([shas[0], shas[1]]);
  });

  it("treats only a missing ci/ directory as nothing to resume", () => {
    const { context } = setup();
    expect(unfinishedCi(context.paths)).toEqual([]);
    writeFileSync(context.paths.ciDir, "");
    expect(() => unfinishedCi(context.paths)).toThrow(/ENOTDIR/);
  });

  it("resumes a running watch with its original deadline", async () => {
    const { clock, context } = setup();
    mkdirSync(context.paths.ciDir, { recursive: true });
    const status = join(context.paths.ciDir, `${SHA}.status`);
    writeFileSync(status, "running\n");
    const started = clock.time - context.config.ci.timeoutSeconds + 120;
    utimesSync(status, started, started);
    expect(unfinishedCi(context.paths)).toEqual([SHA]);
    let polls = 0;
    const result = await watchCi(context, SHA, {
      checks: () => {
        polls += 1;
        return Promise.resolve([]);
      },
    });
    expect(result).toBe("timeout");
    expect(polls).toBe(2);
  });

  it("returns busy while another watcher holds ci/<sha>.lock", async () => {
    const { context } = setup();
    mkdirSync(context.paths.ciDir, { recursive: true });
    const lock = holdLock(join(context.paths.ciDir, `${SHA}.lock`));
    expect(await watchCi(context, SHA, { checks: () => Promise.resolve([]) })).toBe("busy");
    lock.release();
  });
});

describe("ciOutcomeDetail", () => {
  const SHA_A = "a".repeat(40);
  const state = {
    failed: ["Test (failure)"],
    incomplete: ["Build (in_progress)"],
    missing: ["Lint"],
  };

  it("names the result, the failed runs and the timeout's incomplete checks", () => {
    expect(ciOutcomeDetail(600, SHA_A, "success", state)).toBe(
      `CI success for ${SHA_A}; deployment completion is tracked separately.`,
    );
    expect(ciOutcomeDetail(600, SHA_A, "failure", state)).toContain(
      `CI FAILED for pushed ${SHA_A}: required runs failed: Test (failure); watch stopped on red;`,
    );
    expect(ciOutcomeDetail(600, SHA_A, "unauthenticated", state)).toContain(
      "GitHub authentication failed; completion not confirmed.",
    );
    expect(ciOutcomeDetail(600, SHA_A, "timeout", state)).toContain(
      "the watch timed out after 600 seconds (required checks with no run: Lint; still " +
        "incomplete: Build (in_progress));",
    );
    expect(
      ciOutcomeDetail(600, SHA_A, "timeout", { failed: [], incomplete: [], missing: [] }),
    ).toContain("(required checks with no run: none; still incomplete: none)");
  });
});
