import { mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { readTrimmed, writeLines } from "../../lib/files.ts";
import { holdLock } from "../../lib/lock.ts";
import { readRecheck, writeRecheck } from "../../state/ci-recheck.ts";
import { ciStatusFile } from "../../state/paths.ts";
import { FIXTURE_GITHUB } from "../../testing/fixtures.ts";
import {
  fakeExec,
  makeProject,
  manualClock,
  recordingEvents,
  testContext,
} from "../../testing/project.ts";
import { NO_RUNS_SETTLE_SECONDS, resumeStoppedCi, unfinishedCi, watchCi } from "./ci.ts";
import { recheckCi } from "./ci-recheck.ts";
import {
  ciDecision,
  type CiOutcome,
  ciOutcomeCause,
  pushRuns,
  type RunJob,
  type RunsState,
  runsState,
} from "./ci-runs.ts";
import type { CiSource } from "./ci-source.ts";
import { recordSkipped } from "./final.ts";

const SHA = "c".repeat(40);
/** A later commit on the delivered branch. */
const LATER = "e".repeat(40);

type Row = Record<string, unknown>;

/** One workflow per test run name. */
const WORKFLOWS = ["Lint", "Test", "Delivery", "Tag", "Pull", "Other", "Fork"];

/** A push workflow run of SHA on main in the fixture repository. */
function runRow(
  id: number,
  name: string,
  status: string,
  conclusion: string | null,
  fields: Row = {},
): Row {
  return {
    conclusion,
    event: "push",
    head_branch: "main",
    head_sha: SHA,
    id,
    name,
    path: `.github/workflows/${name.toLowerCase()}.yml`,
    repository: { full_name: FIXTURE_GITHUB },
    run_attempt: 1,
    status,
    workflow_id: WORKFLOWS.indexOf(name) + 1,
    ...fields,
  };
}

function job(name: string, conclusion: string | null, status = "completed"): RunJob {
  return { conclusion, name, status };
}

/** No newer runs on the delivered branch, and no commit descends from another. */
const NO_SUPERSESSION = {
  branchRuns: () => Promise.resolve([]),
  descends: () => Promise.resolve(false),
} satisfies Pick<CiSource, "branchRuns" | "descends">;

/**
 * Each poll's run rows in turn (the last repeats), the jobs of each `id/attempt`, and the newer
 * runs and ancestry that supersession reads.
 */
function source(
  polls: Row[][],
  jobs: Record<string, RunJob[]> = {},
  later: Partial<Pick<CiSource, "branchRuns" | "descends">> = {},
): CiSource & { jobReads: string[]; runReads: () => number } {
  const jobReads: string[] = [];
  let runReads = 0;
  return {
    ...NO_SUPERSESSION,
    ...later,
    jobReads,
    jobs: (_context, run) => {
      const key = `${run.id}/${run.attempt}`;
      jobReads.push(key);
      return Promise.resolve((jobs[key] ?? []).map((row) => ({ ...row })));
    },
    runReads: () => runReads,
    runs: () => {
      runReads += 1;
      return Promise.resolve(polls.length > 1 ? (polls.shift() ?? []) : (polls[0] ?? []));
    },
  };
}

function setup() {
  const clock = manualClock(1_800_000_000);
  const events = recordingEvents();
  const context = testContext(makeProject(), { clock, events });
  return {
    clock,
    context,
    events,
    status: () => readFileSync(join(context.paths.ciDir, `${SHA}.status`), "utf8"),
  };
}

describe("watchCi", () => {
  it("succeeds once every push run completes with passed or skipped jobs, and records them", async () => {
    const { context, events, status } = setup();
    const ci = source(
      [
        [runRow(1, "Lint", "in_progress", null), runRow(2, "Test", "completed", "success")],
        [runRow(1, "Lint", "completed", "success"), runRow(2, "Test", "completed", "success")],
      ],
      {
        "1/1": [job("lint", "success")],
        "2/1": [job("unit", "success"), job("e2e", "skipped")],
      },
    );
    expect(await watchCi(context, SHA, { source: ci })).toBe("success");
    expect(status()).toBe("success\n");
    // A completed attempt's jobs are read once.
    expect(ci.jobReads).toEqual(["2/1", "1/1"]);
    const recorded: unknown = JSON.parse(
      readFileSync(join(context.paths.ciDir, `${SHA}.json`), "utf8"),
    );
    expect(recorded).toEqual([
      expect.objectContaining({ jobs: [job("lint", "success")], name: "Lint" }),
      expect.objectContaining({ jobs: [job("unit", "success"), job("e2e", "skipped")] }),
    ]);
    expect(events.list.map(([kind]) => kind)).toEqual(["ci_success"]);
    expect(events.list.at(-1)?.[2]).toBe(
      `CI success for ${SHA}; deployment completion is tracked separately.`,
    );
  });

  it("reports a skipped or superseded deployment once CI passes, before recording the result", async () => {
    const passing = source([[runRow(1, "Test", "completed", "success")]]);
    for (const [final, detail] of [
      ["deploy_skipped", `Deployment skipped for pushed ${SHA}: no deploy; CI passed.`],
      ["deploy_superseded", `Deployment of ${SHA} superseded by a later push; CI passed.`],
    ] as const) {
      const { context, events, status } = setup();
      if (final === "deploy_skipped") {
        recordSkipped(context.paths, SHA, "no deploy");
      } else {
        mkdirSync(context.paths.deployDir, { recursive: true });
        writeLines(join(context.paths.deployDir, `${SHA}.superseded`), "{}");
      }
      const recorded: string[] = [];
      const emit: typeof events.emit = (type, ...rest) => {
        const current = readTrimmed(ciStatusFile(context.paths, SHA)) ?? "unrecorded";
        recorded.push(`${type} while ${current}`);
        return events.emit(type, ...rest);
      };
      // eslint-disable-next-line no-await-in-loop
      await watchCi({ ...context, events: { ...events, emit } }, SHA, { source: passing });
      // An interruption after the report leaves the watch running, so the next runner repeats it.
      expect(recorded.at(-1)).toBe(`${final} while running`);
      expect(events.list.at(-1)).toEqual([final, SHA, detail]);
      expect(status()).toBe("success\n");
    }
  });

  it("fails on a failed job even when its run concluded success, and on a failed run", async () => {
    const jobFailed = setup();
    const quiet = source([[runRow(1, "Test", "completed", "success")]], {
      "1/1": [job("unit", "success"), job("flaky", "failure")],
    });
    expect(await watchCi(jobFailed.context, SHA, { source: quiet })).toBe("failure");
    expect(jobFailed.status()).toBe("failure\n");
    const detail = jobFailed.events.list.at(-1)?.[2] ?? "";
    expect(detail).toContain("push runs failed: Test / flaky (failure);");
    expect(detail).toContain("Delivery Kit does not rerun CI.");
    expect(
      detail.endsWith(
        "merge a fix on main, or, once GitHub reruns pass, run " +
          `\`delivery-kit delivery recheck ${jobFailed.context.project.id}\``,
      ),
    ).toBe(true);
    const runFailed = setup();
    const cancelled = source([
      [runRow(1, "Lint", "in_progress", null), runRow(2, "Test", "completed", "cancelled")],
    ]);
    expect(await watchCi(runFailed.context, SHA, { source: cancelled })).toBe("failure");
    expect(runFailed.events.list.at(-1)?.[2]).toContain("push runs failed: Test (cancelled);");
  });

  it("passes a commit with no push run only once the settle time has passed", async () => {
    const { clock, context } = setup();
    const started = clock.time;
    const ci = source([[]]);
    expect(await watchCi(context, SHA, { source: ci })).toBe("success");
    expect(clock.time - started).toBe(NO_RUNS_SETTLE_SECONDS);
    expect(ci.runReads()).toBe(NO_RUNS_SETTLE_SECONDS / context.config.ci.pollSeconds + 1);
  });

  it("waits for a push run that appears before the settle time passes", async () => {
    const { context } = setup();
    const ci = source([[], [runRow(1, "Test", "queued", null)]]);
    expect(await watchCi(context, SHA, { source: ci })).toBe("timeout");
    expect(ci.runReads()).toBeGreaterThan(3);
  });

  it("times out naming the incomplete push runs", async () => {
    const { context, events } = setup();
    const ci = source([[runRow(1, "Test", "in_progress", null)]]);
    expect(await watchCi(context, SHA, { source: ci })).toBe("timeout");
    expect(events.list.at(-1)?.[0]).toBe("ci_timeout");
    expect(events.list.at(-1)?.[2]).toContain("(push runs still incomplete: Test (in_progress));");
  });

  it.each([0, 1])("limits sleep to the time left after a %i-second query", async (elapsed) => {
    const { clock, context } = setup();
    const started = clock.time;
    const config = { ...context.config, ci: { pollSeconds: 60, timeoutSeconds: 1 } };
    const ci = source([[runRow(1, "Test", "queued", null)]]);
    const runs: CiSource["runs"] = (...args) => {
      clock.time += elapsed;
      return ci.runs(...args);
    };
    expect(await watchCi({ ...context, config }, SHA, { source: { ...ci, runs } })).toBe("timeout");
    expect(clock.time - started).toBe(1);
    expect(ci.runReads()).toBe(1);
  });

  it("polls once even when the deadline passes before the first poll", async () => {
    const { clock, context, status } = setup();
    // The clock crosses the whole deadline between starting the watch and its first poll.
    const now = clock.now;
    clock.now = () => {
      const value = now();
      clock.time += context.config.ci.timeoutSeconds;
      return value;
    };
    const ci = source([[runRow(1, "Lint", "completed", "failure")]]);
    expect(await watchCi(context, SHA, { source: ci })).toBe("failure");
    expect(ci.runReads()).toBe(1);
    expect(status()).toBe("failure\n");
  });

  it("names the last query error in the timeout detail, and only while it is the last", async () => {
    const failing = setup();
    const notFound: CiSource = {
      ...NO_SUPERSESSION,
      jobs: () => Promise.resolve([]),
      runs: () => Promise.reject(new Error("GitHub API returned 404")),
    };
    expect(await watchCi(failing.context, SHA, { source: notFound })).toBe("timeout");
    expect(failing.events.list.at(-1)?.[2]).toContain(
      "(no push runs found; last query error: Error GitHub API returned 404);",
    );
    const recovered = setup();
    let polls = 0;
    const flaky: CiSource = {
      ...NO_SUPERSESSION,
      jobs: () => Promise.resolve([]),
      runs: () => {
        polls += 1;
        return polls === 1
          ? Promise.reject(new Error("GitHub API returned 403"))
          : Promise.resolve([runRow(1, "Test", "in_progress", null)]);
      },
    };
    expect(await watchCi(recovered.context, SHA, { source: flaky })).toBe("timeout");
    expect(recovered.events.list.at(-1)?.[2]).not.toContain("last query error");
    // The log shows the failure when it happens, its repeats as routine, and its end.
    const line = `CI of ${SHA.slice(0, 12)} not read: Error GitHub API returned`;
    expect(failing.context.lines.slice(0, 2)).toEqual([
      expect.stringMatching(new RegExp(`^warning ${line} 404; next try in `, "u")),
      expect.stringMatching(new RegExp(`^debug ${line} 404; next try in `, "u")),
    ]);
    expect(recovered.context.lines).toEqual([
      expect.stringMatching(new RegExp(`^warning ${line} 403; next try in `, "u")),
      `info reading the CI of ${SHA.slice(0, 12)} works again after 1 failure`,
    ]);
  });

  it("reads the push runs and jobs through gh, and names gh's stderr on a failed query", async () => {
    const runs = [
      runRow(7, "Test", "completed", "success"),
      runRow(8, "Delivery", "in_progress", null, {
        path: ".github/workflows/delivery-artifact.yml",
      }),
    ];
    const exec = fakeExec((spec) => {
      const path = spec.args.at(-1) ?? "";
      const body = path.includes("/jobs?")
        ? { jobs: [job("unit", "success")], total_count: 1 }
        : { total_count: runs.length, workflow_runs: runs };
      return { status: 0, stderr: "", stdout: JSON.stringify(body) };
    });
    const context = testContext(makeProject(), { exec });
    const offline = fakeExec(() => ({
      status: 1,
      stderr: "error connecting to api.github.com\ncheck your internet connection\n",
      stdout: "",
    }));
    const events = recordingEvents();
    const failing = testContext(makeProject(), { events, exec: offline });
    // The delivery workflow's own run is left out, so it does not hold the watch.
    expect(await watchCi(context, SHA)).toBe("success");
    const api = (path: string) => [
      ...["api", "--hostname", "github.com", "--method", "GET"],
      `repos/${FIXTURE_GITHUB}/${path}`,
    ];
    expect(exec.calls.map((call) => call.args)).toEqual([
      api(`actions/runs?event=push&head_sha=${SHA}&per_page=100&page=1`),
      api("actions/runs/7/attempts/1/jobs?per_page=100&page=1"),
    ]);
    expect(await watchCi(failing, SHA)).toBe("timeout");
    expect(events.list.at(-1)?.[2]).toContain(
      "last query error: Error GitHub CLI metadata query failed (exit 1): " +
        "error connecting to api.github.com);",
    );
  });

  it.each([
    ["exit 4", { status: 4, stderr: "To get started, run: gh auth login", stdout: "" }],
    ["HTTP 401", { status: 1, stderr: "gh: Bad credentials (HTTP 401)", stdout: "" }],
  ])("reports %s of gh as lost authentication, not as a timeout", async (_, refusal) => {
    const { context, events, status } = setup();
    const exec = fakeExec(() => refusal);
    expect(await watchCi({ ...context, exec }, SHA)).toBe("unauthenticated");
    expect(exec.calls).toHaveLength(1);
    expect(status()).toBe("unauthenticated\n");
    expect(events.list.at(-1)?.[0]).toBe("ci_unauthenticated");
    expect(events.list.at(-1)?.[2]).toContain(
      "GitHub authentication failed; completion not confirmed.",
    );
  });

  it("restarts a timed-out or unauthenticated watch and leaves the others", () => {
    const started: string[] = [];
    const context = testContext(makeProject(), { startCi: (sha) => started.push(sha) });
    mkdirSync(context.paths.ciDir, { recursive: true });
    const shas = ["a", "b", "c", "d"].map((letter) => letter.repeat(40));
    ["timeout", "unauthenticated", "failure", "running"].forEach((value, index) =>
      writeFileSync(join(context.paths.ciDir, `${shas[index] ?? ""}.status`), `${value}\n`),
    );
    resumeStoppedCi(context, [...shas, shas[0], undefined]);
    expect(started).toEqual([shas[0], shas[1]]);
    resumeStoppedCi(context, [shas[1]]);
    expect(context.lines).toEqual([
      `info CI watch resumed for ${"a".repeat(12)}`,
      `info CI watch resumed for ${"b".repeat(12)}`,
      `debug CI watch resumed for ${"b".repeat(12)}`,
    ]);
  });

  it("names the cause of each outcome for the log", () => {
    const state = { ...runsState([]), failed: ["Test / unit (failure)", "Lint (failure)"] };
    const cause = (result: CiOutcome, extra: Partial<RunsState> = {}) =>
      ciOutcomeCause(1800, result, { ...state, ...extra });
    expect(cause("failure")).toBe("Test / unit (failure), Lint (failure)");
    expect(cause("failure", { notSuperseded: "Test has no newer push run on main" })).toBe(
      "Test / unit (failure), Lint (failure); not superseded: Test has no newer push run on main",
    );
    expect(cause("superseded", { supersededBy: LATER })).toBe(
      `the push of ${LATER} cancelled its push runs`,
    );
    expect(cause("timeout", { queryError: "HTTP 502" })).toBe(
      "the watch timed out after 30 min: no push runs found; last query error: HTTP 502",
    );
    expect(cause("unauthenticated")).toBe("GitHub refused authentication");
    expect(cause("success")).toBe("");
  });

  it("treats only a missing ci/ directory as nothing to resume", () => {
    const { context } = setup();
    expect(unfinishedCi(context.paths)).toEqual([]);
    writeFileSync(context.paths.ciDir, "");
    expect(() => unfinishedCi(context.paths)).toThrow(/ENOTDIR/);
  });

  it("distinguishes unreadable last push and status records from missing ones", () => {
    const { context } = setup();
    const { paths } = context;
    mkdirSync(paths.lastPushSha);
    expect(() => unfinishedCi(paths)).toThrow(/EISDIR/u);
    rmSync(paths.lastPushSha, { recursive: true });
    writeLines(paths.lastPushSha, SHA);
    expect(unfinishedCi(paths)).toEqual([SHA]);
    mkdirSync(ciStatusFile(paths, SHA), { recursive: true });
    expect(() => unfinishedCi(paths)).toThrow(/EISDIR/u);
  });

  it("leaves an unreadable status intact instead of starting a new watch", async () => {
    const { context } = setup();
    const status = ciStatusFile(context.paths, SHA);
    mkdirSync(context.paths.ciDir, { recursive: true });
    symlinkSync(status, status);
    const ci = source([[]]);
    await expect(watchCi(context, SHA, { source: ci })).rejects.toThrow(/ELOOP/u);
    expect(() => readFileSync(status)).toThrow(/ELOOP/u);
    expect(ci.runReads()).toBe(0);
  });

  it("resumes a running watch with its original deadline and settle time", async () => {
    const { clock, context } = setup();
    mkdirSync(context.paths.ciDir, { recursive: true });
    const status = join(context.paths.ciDir, `${SHA}.status`);
    const running = (age: number): void => {
      writeFileSync(status, "running\n");
      utimesSync(status, clock.time - age, clock.time - age);
    };
    running(context.config.ci.timeoutSeconds - 120);
    expect(unfinishedCi(context.paths)).toEqual([SHA]);
    const pending = source([[runRow(1, "Test", "in_progress", null)]]);
    expect(await watchCi(context, SHA, { source: pending })).toBe("timeout");
    expect(pending.runReads()).toBe(2);
    // The settle time also counts from the original start, here long past.
    running(600);
    const none = source([[]]);
    expect(await watchCi(context, SHA, { source: none })).toBe("success");
    expect(none.runReads()).toBe(1);
  });

  it("returns busy while another watcher holds ci/<sha>.lock", async () => {
    const { context } = setup();
    mkdirSync(context.paths.ciDir, { recursive: true });
    const lock = holdLock(join(context.paths.ciDir, `${SHA}.lock`));
    expect(await watchCi(context, SHA, { source: source([[]]) })).toBe("busy");
    lock.release();
  });
});

describe("recheckCi", () => {
  const OLD_RUNS = '[{"old":true}]\n';

  /** A last push of `pushed` whose CI result is `recorded`, with a pending recheck of SHA. */
  function recheckSetup(recorded = "failure", pushed = SHA) {
    const test = setup();
    const { paths } = test.context;
    writeLines(paths.lastPushSha, pushed);
    mkdirSync(paths.ciDir, { recursive: true });
    writeLines(ciStatusFile(paths, SHA), recorded);
    writeFileSync(join(paths.ciDir, `${SHA}.json`), OLD_RUNS);
    writeRecheck(paths, { schema: 1, sha: SHA, state: "pending" });
    return {
      ...test,
      request: () => readRecheck(paths),
      runs: () => readFileSync(join(paths.ciDir, `${SHA}.json`), "utf8"),
    };
  }

  it.each(["push", "status"])(
    "keeps the request pending when the %s record cannot be read",
    async (record) => {
      const test = recheckSetup();
      const { paths } = test.context;
      const file = record === "push" ? paths.lastPushSha : ciStatusFile(paths, SHA);
      rmSync(file);
      mkdirSync(file);
      await expect(recheckCi(test.context, { source: source([]) })).rejects.toThrow(/EISDIR/u);
      expect(test.request()?.state).toBe("pending");
    },
  );

  it("reports an invalid request to the runner and hides it from the command reader", async () => {
    const test = recheckSetup();
    writeLines(join(test.context.paths.ciDir, "recheck.json"), "{}");
    await expect(recheckCi(test.context, { source: source([]) })).rejects.toThrow("recheck.json");
    expect(test.request()).toBeUndefined();
  });

  it("records success, the runs and ci_success once every rerun passes", async () => {
    const test = recheckSetup();
    const rerun = { run_attempt: 2 };
    const ci = source(
      [
        [
          runRow(1, "Lint", "completed", "success"),
          runRow(2, "Test", "completed", "success", rerun),
        ],
      ],
      { "1/1": [job("lint", "success")], "2/2": [job("unit", "success")] },
    );
    await recheckCi(test.context, { source: ci });
    expect(test.status()).toBe("success\n");
    expect(JSON.parse(test.runs())).toEqual([
      expect.objectContaining({ attempt: 1, name: "Lint" }),
      expect.objectContaining({ attempt: 2, jobs: [job("unit", "success")], name: "Test" }),
    ]);
    expect(test.events.list).toEqual([
      [
        "ci_success",
        SHA,
        `CI success for ${SHA} on recheck: every push run now passes; deployment completion is tracked separately.`,
      ],
    ]);
    expect(test.request()).toEqual({ schema: 1, sha: SHA, state: "success" });
    // The outcome is recorded once; a later pass finds no pending request.
    await recheckCi(test.context, { source: ci });
    expect(ci.runReads()).toBe(1);
  });

  it("preserves failed CI when another push lands during the recheck", async () => {
    const test = recheckSetup();
    const ci = source([[runRow(1, "Test", "completed", "success")]]);
    const jobs: CiSource["jobs"] = () => {
      writeLines(test.context.paths.lastPushSha, LATER);
      return Promise.resolve([]);
    };
    await recheckCi(test.context, { source: { ...ci, jobs } });
    expect(test.status()).toBe("failure\n");
    expect(test.runs()).toBe(OLD_RUNS);
    expect(test.events.list).toEqual([]);
    expect(test.request()).toMatchObject({
      reason: `${SHA} is no longer the last push`,
      state: "unchanged",
    });
  });

  it("reports a skipped deployment once a rerun passes", async () => {
    const test = recheckSetup();
    recordSkipped(test.context.paths, SHA, "no deploy");
    await recheckCi(test.context, {
      source: source([[runRow(1, "Test", "completed", "success")]]),
    });
    expect(test.events.list.map(([kind]) => kind)).toEqual(["ci_success", "deploy_skipped"]);
  });

  it("changes nothing while a run still fails or is incomplete, and records why", async () => {
    for (const [runs, reason] of [
      [
        [runRow(1, "Test", "completed", "failure")],
        "push runs failed: Test (failure), Test / unit (failure)",
      ],
      [[runRow(1, "Test", "in_progress", null)], "push runs still incomplete: Test (in_progress)"],
      [[], "no push runs found"],
    ] as const) {
      const test = recheckSetup();
      // eslint-disable-next-line no-await-in-loop
      await recheckCi(test.context, {
        source: source([[...runs]], { "1/1": [job("unit", "failure")] }),
      });
      expect(test.status(), reason).toBe("failure\n");
      expect(test.runs(), reason).toBe(OLD_RUNS);
      expect(test.events.list, reason).toEqual([]);
      expect(test.request(), reason).toEqual({ reason, schema: 1, sha: SHA, state: "unchanged" });
      const short = SHA.slice(0, 12);
      expect(test.context.lines).toEqual([
        `info CI recheck of ${short} changed nothing: ${reason.replaceAll(SHA, short)}`,
      ]);
    }
  });

  it("reports a failed GitHub query, and reads GitHub again for the next request", async () => {
    const test = recheckSetup();
    const passing = source([[runRow(1, "Test", "completed", "success")]]);
    const offline = () => Promise.reject(new Error("offline"));
    await recheckCi(test.context, { source: { ...passing, runs: offline } });
    expect(test.request()).toMatchObject({
      reason: "the GitHub query failed: Error offline",
      state: "unchanged",
    });
    expect(test.status()).toBe("failure\n");
    writeRecheck(test.context.paths, { schema: 1, sha: SHA, state: "pending" });
    await recheckCi(test.context, { source: passing });
    expect(test.status()).toBe("success\n");
  });

  it("keeps the request pending when a shutdown cuts its query short", async () => {
    const test = recheckSetup();
    const shutdown = new AbortController();
    const runs = () => {
      shutdown.abort();
      return Promise.reject(new Error("gh ended"));
    };
    await recheckCi(test.context, { signal: shutdown.signal, source: { ...source([]), runs } });
    expect(test.request()?.state).toBe("pending");
  });

  it("reads nothing from GitHub for a commit that is no longer the last push or did not fail", async () => {
    for (const [recorded, pushed, reason] of [
      ["failure", LATER, `${SHA} is no longer the last push`],
      ["success", SHA, `CI for ${SHA} is success, not failure`],
      ["superseded", SHA, `CI for ${SHA} is superseded, not failure`],
    ] as const) {
      const test = recheckSetup(recorded, pushed);
      const ci = source([[runRow(1, "Test", "completed", "success")]]);
      // eslint-disable-next-line no-await-in-loop
      await recheckCi(test.context, { source: ci });
      expect(ci.runReads(), reason).toBe(0);
      expect(test.status(), reason).toBe(`${recorded}\n`);
      expect(test.events.list, reason).toEqual([]);
      expect(test.request(), reason).toEqual({ reason, schema: 1, sha: SHA, state: "unchanged" });
      const short = SHA.slice(0, 12);
      expect(test.context.lines).toEqual([
        `info CI recheck of ${short} changed nothing: ${reason.replaceAll(SHA, short)}`,
      ]);
    }
  });
});

describe("pushRuns", () => {
  const delivered = { branch: "main", repository: FIXTURE_GITHUB };

  it("keeps the newest run of each push workflow on the delivered branch of the repository", () => {
    const rows = [
      runRow(1, "Test", "completed", "failure"),
      runRow(5, "Test", "completed", "success", { run_attempt: 2 }),
      runRow(2, "Lint", "in_progress", null, { repository: { full_name: "OWNER/Game" } }),
      runRow(3, "Delivery", "queued", null, {
        path: ".github/workflows/delivery-artifact.yml@refs/heads/main",
      }),
      runRow(4, "Tag", "queued", null, { head_branch: "delivery-kit-admitted/sha" }),
      runRow(6, "Pull", "queued", null, { event: "pull_request" }),
      runRow(9, "Other", "queued", null, { head_sha: "d".repeat(40) }),
      runRow(10, "Fork", "queued", null, { repository: { full_name: "someone/game" } }),
    ];
    expect(pushRuns(delivered, SHA, rows)).toEqual([
      expect.objectContaining({ id: 2, name: "Lint", status: "in_progress" }),
      expect.objectContaining({ attempt: 2, conclusion: "success", id: 5, name: "Test" }),
    ]);
  });

  it("fails a completed run that neither succeeded nor was skipped", () => {
    for (const conclusion of ["action_required", "neutral", "stale", "timed_out", null]) {
      const runs = pushRuns(delivered, SHA, [runRow(1, "Test", "completed", conclusion)]);
      expect(ciDecision(true, runsState(runs)), String(conclusion)).toBe("failure");
    }
  });

  it("refuses a malformed run of the commit", () => {
    expect(() =>
      pushRuns(delivered, SHA, [runRow(1, "Test", "completed", "success", { workflow_id: 0 })]),
    ).toThrow("malformed GitHub workflow run");
  });
});

describe("a cancelled push run", () => {
  /** A newer push run of the Test workflow on the delivered branch for LATER. */
  const newer = (fields: Row = {}) =>
    runRow(9, "Test", "in_progress", null, { head_sha: LATER, ...fields });
  const descends = (ancestor: string, descendant: string) =>
    Promise.resolve(ancestor === SHA && descendant === LATER);

  it("is superseded by a newer push run of its workflow for a descendant commit", async () => {
    const { context, events, status } = setup();
    const checked: [string, string][] = [];
    const ci = source(
      [[runRow(1, "Lint", "in_progress", null), runRow(2, "Test", "completed", "cancelled")]],
      {},
      {
        branchRuns: (_context, workflowId) => Promise.resolve(workflowId === 2 ? [newer()] : []),
        descends: (_context, ancestor, descendant) => {
          checked.push([ancestor, descendant]);
          return descends(ancestor, descendant);
        },
      },
    );
    expect(await watchCi(context, SHA, { source: ci })).toBe("superseded");
    expect(status()).toBe("superseded\n");
    expect(checked).toEqual([[SHA, LATER]]);
    expect(events.list.map(([kind]) => kind)).toEqual(["ci_superseded"]);
    expect(events.list.at(-1)?.[2]).toContain(
      `CI superseded for pushed ${SHA}: push runs cancelled: Test (cancelled); each cancelled ` +
        `workflow has a newer push run for ${LATER}, which descends from ${SHA}.`,
    );
  });

  it("is superseded when its cancelled jobs alone failed it", async () => {
    const { context } = setup();
    const ci = source(
      [[runRow(2, "Test", "completed", "failure")]],
      {
        "2/1": [job("unit", "success"), job("e2e", "cancelled")],
      },
      { branchRuns: () => Promise.resolve([newer()]), descends: (_c, a, d) => descends(a, d) },
    );
    expect(await watchCi(context, SHA, { source: ci })).toBe("superseded");
  });

  it.each([
    ["without a newer run", [], "Test has no newer push run on main"],
    [
      "with a newer run on an unrelated commit",
      [newer({ head_sha: "d".repeat(40) })],
      `the newer Test push run is for ${"d".repeat(40)}, which does not descend from ${SHA}`,
    ],
    [
      "with a newer run on another branch",
      [newer({ head_branch: "feature" })],
      "Test has no newer push run on main",
    ],
    [
      "with a newer run of another workflow",
      [newer({ workflow_id: 6 })],
      "Test has no newer push run on main",
    ],
    [
      "with a newer run on the same commit",
      [newer({ head_sha: SHA })],
      "Test has no newer push run on main",
    ],
    ["with only an older run", [newer({ id: 1 })], "Test has no newer push run on main"],
  ])("fails %s", async (_title, rows, reason) => {
    const { context, events, status } = setup();
    const ci = source(
      [[runRow(2, "Test", "completed", "cancelled")]],
      {},
      {
        branchRuns: () => Promise.resolve(rows),
        descends: (_c, a, d) => descends(a, d),
      },
    );
    expect(await watchCi(context, SHA, { source: ci })).toBe("failure");
    expect(status()).toBe("failure\n");
    expect(events.list.at(-1)?.[0]).toBe("ci_failure");
    expect(events.list.at(-1)?.[2]).toContain(
      `push runs failed: Test (cancelled); not superseded: ${reason}; watch stopped on red`,
    );
  });

  it("fails closed when the ancestry check fails", async () => {
    const { context, events } = setup();
    const ci = source(
      [[runRow(2, "Test", "completed", "cancelled")]],
      {},
      {
        branchRuns: () => Promise.resolve([newer()]),
        descends: () => Promise.reject(new Error("GitHub API returned 502")),
      },
    );
    expect(await watchCi(context, SHA, { source: ci })).toBe("failure");
    expect(events.list.at(-1)?.[2]).toContain(
      "not superseded: the supersession check for Test failed: Error GitHub API returned 502;",
    );
  });

  it("leaves the watch running when a shutdown cuts the supersession check short", async () => {
    const { context, events, status } = setup();
    const shutdown = new AbortController();
    const ci = source(
      [[runRow(2, "Test", "completed", "cancelled")]],
      {},
      {
        branchRuns: () => {
          shutdown.abort();
          return Promise.reject(new Error("gh ended"));
        },
      },
    );
    expect(await watchCi(context, SHA, { signal: shutdown.signal, source: ci })).toBe("busy");
    expect(status()).toBe("running\n");
    expect(events.list).toEqual([]);
  });

  it.each([
    ["beside a run that failed otherwise", "failure", "cancelled"],
    ["with a job that failed otherwise", "success", "failure"],
  ])("fails without a supersession check %s", async (_, lint, unit) => {
    const { context } = setup();
    let listings = 0;
    const ci = source(
      [[runRow(1, "Lint", "completed", lint), runRow(2, "Test", "completed", "cancelled")]],
      { "2/1": [job("unit", unit)] },
      {
        branchRuns: () => {
          listings += 1;
          return Promise.resolve([newer()]);
        },
        descends: (_c, a, d) => descends(a, d),
      },
    );
    expect(await watchCi(context, SHA, { source: ci })).toBe("failure");
    expect(listings).toBe(0);
  });
});
