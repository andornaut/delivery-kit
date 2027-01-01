import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ensureDir, readTrimmed, writeLines } from "../../lib/files.ts";
import { readPending } from "../../state/deployment-receipts.ts";
import { ciStatusFile } from "../../state/paths.ts";
import {
  makeProject,
  manualClock,
  ok,
  recordingEvents,
  testContext,
} from "../../testing/project.ts";
import { DELIVERY_WORKFLOW_PATH } from "../hosted-workflow.ts";
import { CiTasks } from "./ci-tasks.ts";
import { DELIVERY_JOB, DEPLOY_STEP } from "./remote-deploy.ts";

const SHA = "f".repeat(40);
const RUN_ID = 63;
const ADMISSION = "Protected delivery / Check delivery admission";
const BUILD = "Protected delivery / Build delivery artifact";

type Row = Record<string, unknown>;

function job(name: string, conclusion: string, id: number, attempt = 1, step = conclusion) {
  return {
    conclusion,
    head_sha: SHA,
    id,
    name,
    run_attempt: attempt,
    run_id: RUN_ID,
    status: "completed",
    steps: [{ conclusion: step, name: DEPLOY_STEP, status: "completed" }],
  };
}

function setup() {
  const test = makeProject();
  const clock = manualClock(1_800_000_000);
  const events = recordingEvents();
  const tasks = new CiTasks(new AbortController().signal);
  const requests: string[] = [];
  const github = {
    attempt: 1,
    conclusion: "failure",
    refusal: undefined as string | undefined,
    jobCount: undefined as number | undefined,
    jobs: [] as Row[],
    /** The runs GitHub lists, by default the delivery run alone. */
    runs: (run: Row): Row[] => [run],
    runSha: SHA,
    status: "completed",
  };
  const context = testContext(test, {
    clock,
    events,
    exec: async ({ args, command }) => {
      if (command === "git" && args[2] === "ls-remote") {
        return ok(`${SHA}\trefs/heads/main\n`);
      }
      expect([command, ...args.slice(0, -1)]).toEqual([
        "gh",
        "api",
        "--hostname",
        "github.com",
        "--method",
        "GET",
        "--include",
      ]);
      const endpoint = args.at(-1)!;
      requests.push(endpoint);
      if (github.refusal !== undefined) {
        return {
          ...ok(`${github.refusal}\r\n\r\n{}`),
          status: 1,
          stderr: "gh: API rate limit exceeded (HTTP 403)",
        };
      }
      if (endpoint.includes("/attempts/")) {
        return ok(
          JSON.stringify({
            jobs: github.jobs,
            total_count: github.jobCount ?? github.jobs.length,
          }),
        );
      }
      const repository = { full_name: context.config.git.github, id: 9 };
      const runs = github.runs({
        conclusion: github.conclusion,
        event: "push",
        head_branch: "main",
        head_repository: repository,
        head_sha: github.runSha,
        id: RUN_ID,
        path: DELIVERY_WORKFLOW_PATH,
        repository,
        run_attempt: github.attempt,
        run_number: 5,
        status: github.status,
      });
      return ok(JSON.stringify({ total_count: runs.length, workflow_runs: runs }));
    },
  });
  writeLines(
    context.paths.deployPending,
    JSON.stringify({ attempt: "local", schema: 2, sha: SHA }),
  );
  ensureDir(context.paths.ciDir);
  const setCi = (status: string) => writeLines(ciStatusFile(context.paths, SHA), status);
  setCi("success");
  const pass = () => {
    tasks.observeDeployment(context);
    return tasks.drain();
  };
  return { clock, context, events, github, pass, requests, setCi, tasks };
}

describe("hosted deployment observer", () => {
  it.each([
    {
      delay: 121,
      name: "primary quota reset",
      response:
        "HTTP/2.0 403 Forbidden\r\nX-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: 1800000120",
      wait: "2 min",
    },
    {
      delay: 90,
      name: "secondary retry hint",
      response: "HTTP/2.0 429 Too Many Requests\r\nRetry-After: 90",
      wait: "90 s",
    },
    {
      delay: 60,
      name: "default delay without a hint",
      response: "HTTP/2.0 429 Too Many Requests",
      wait: "60 s",
    },
  ])("waits for the $name and preserves the receipt", async ({ delay, response, wait }) => {
    const { clock, context, events, github, pass, requests } = setup();
    github.refusal = response;
    const pending = readPending(context.paths);
    await pass();
    clock.time += delay - 1;
    await pass();
    expect(requests).toHaveLength(1);
    expect(readPending(context.paths)).toEqual(pending);
    expect(events.list).toEqual([]);
    github.refusal = undefined;
    github.status = "in_progress";
    clock.time += 1;
    await pass();
    expect(requests).toHaveLength(2);
    expect(context.lines).toEqual([
      `warning deployment of ${SHA.slice(0, 12)} not observed: GitHub limits the requests; ` +
        `next try in ${wait}`,
      "info observing the deployment works again after 1 failure",
    ]);
  });

  it("logs a pending deployment that cannot be read once, until it can", async () => {
    const { context, github, pass } = setup();
    github.status = "in_progress";
    const pending = readFileSync(context.paths.deployPending, "utf8");
    writeLines(context.paths.deployPending, "{");
    await pass();
    await pass();
    writeLines(context.paths.deployPending, pending.trim());
    await pass();
    expect(context.lines).toEqual([
      expect.stringMatching(/^error pending deployment unreadable: /u),
      expect.stringMatching(/^debug pending deployment unreadable: /u),
      "info reading the pending deployment works again after 2 failures",
    ]);
  });

  it.each([
    { jobId: 11, jobs: [job(ADMISSION, "timed_out", 11)], phase: "admission" },
    {
      jobId: 12,
      jobs: [job(ADMISSION, "success", 11), job(BUILD, "cancelled", 12)],
      phase: "build",
    },
  ])(
    "reports the exact $phase failure when GitHub skips deployment",
    async ({ jobId, jobs, phase }) => {
      const { context, events, github, pass, requests, setCi, tasks } = setup();
      setCi("running");
      github.jobs = [...jobs, job(DELIVERY_JOB, "skipped", 13)];
      tasks.observeDeployment(context);
      await pass();
      await pass();
      expect(requests.filter((path) => path.includes("/attempts/"))).toHaveLength(1);
      expect(events.list).toEqual([
        [
          "deploy_failure",
          `${SHA}:${RUN_ID}:1:${jobId}`,
          expect.stringContaining(`job ${jobId}: ${phase} ended with`),
          SHA,
        ],
      ]);
      expect(readPending(context.paths)).toMatchObject({
        remote: { attempt: 1, jobId, runId: RUN_ID, state: "failure" },
      });
      expect(existsSync(context.paths.lastDeploySha)).toBe(false);
    },
  );

  it("keeps observing a failed run and reconciles a successful protected-job-only retry", async () => {
    const { context, events, github, pass, requests } = setup();
    github.jobs = [job(DELIVERY_JOB, "failure", 13)];
    await pass();

    github.attempt = 2;
    github.conclusion = "success";
    github.status = "in_progress";
    await pass();
    expect(readPending(context.paths)).toMatchObject({ remote: { state: "failure" } });

    github.status = "completed";
    github.jobs = [job(DELIVERY_JOB, "success", 21, 2)];
    github.runSha = "a".repeat(40);
    await pass();
    expect(existsSync(context.paths.lastDeploySha)).toBe(false);

    github.runSha = SHA;
    await pass();
    await pass();
    expect(readPending(context.paths)).toBeUndefined();
    expect(existsSync(context.paths.lastDeploySha)).toBe(true);
    expect(existsSync(join(context.paths.deployDir, `${SHA}.completed`))).toBe(true);
    expect(events.list.map(([kind]) => kind)).toEqual(["deploy_failure", "deploy_success"]);
    expect(requests.filter((path) => path.includes("/attempts/"))).toEqual([
      expect.stringContaining("/attempts/1/jobs"),
      expect.stringContaining("/attempts/2/jobs"),
    ]);
  });

  it("waits for local CI proof even after the exact protected job succeeds", async () => {
    const { context, events, github, pass, requests, setCi } = setup();
    github.conclusion = "success";
    github.jobs = [job(DELIVERY_JOB, "success", 13)];
    setCi("failure");
    await pass();
    expect(readTrimmed(ciStatusFile(context.paths, SHA))).toBe("failure");
    expect(readPending(context.paths)).not.toHaveProperty("remote");
    expect(existsSync(context.paths.lastDeploySha)).toBe(false);
    expect(events.list).toEqual([]);

    setCi("success");
    await pass();
    expect(readPending(context.paths)).toBeUndefined();
    expect(events.list.map(([kind]) => kind)).toEqual(["deploy_success"]);
    expect(requests.filter((path) => path.includes("/attempts/"))).toHaveLength(1);
  });

  it("defers incomplete and mismatched evidence before reporting a verified admission skip", async () => {
    const { context, events, github, pass } = setup();
    github.conclusion = "success";
    github.jobs = [job(DELIVERY_JOB, "skipped", 13)];
    await pass();
    github.jobs.push(job(BUILD, "skipped", 12), job(ADMISSION, "success", 11, 2));
    await pass();
    github.jobs[2] = job(ADMISSION, "success", 11);
    github.jobCount = 4;
    await pass();
    expect(events.list).toEqual([]);
    expect(readPending(context.paths)).not.toHaveProperty("remote");

    github.jobCount = undefined;
    await pass();
    expect(events.list).toEqual([
      ["deploy_failure", expect.any(String), expect.stringContaining("admission skipped"), SHA],
    ]);
  });
  it.each([
    // The protected job skipped its deploy step after a later push superseded the commit.
    ["the hosted run", [job(BUILD, "success", 12), job(DELIVERY_JOB, "success", 13, 1, "skipped")]],
    [
      "the build, before the protected job,",
      [job(ADMISSION, "success", 11), job(BUILD, "success", 12), job(DELIVERY_JOB, "skipped", 13)],
    ],
  ])("retires a pending deployment that %s ended as superseded", async (_, jobs) => {
    const { context, events, github, pass } = setup();
    github.conclusion = "success";
    github.jobs = jobs;
    await pass();
    expect(readPending(context.paths)).toBeUndefined();
    expect(existsSync(join(context.paths.deployDir, `${SHA}.superseded`))).toBe(true);
    expect(existsSync(context.paths.lastDeploySha)).toBe(false);
    expect(events.list.map(([kind, key]) => [kind, key])).toEqual([["deploy_superseded", SHA]]);
  });

  it("leaves a hosted refusal of failed CI to the CI report", async () => {
    const { context, events, github, pass, setCi } = setup();
    setCi("failure");
    github.jobs = [job(DELIVERY_JOB, "failure", 13)];
    await pass();
    expect(events.list).toEqual([]);
    expect(readPending(context.paths)).toMatchObject({ remote: { state: "failure" } });
  });

  it.each([
    { ci: "failure", reported: [] },
    { ci: "success", reported: ["deploy_failure"] },
  ])("holds a failed protected job until the CI watch ends with $ci", async ({ ci, reported }) => {
    const { context, events, github, pass, setCi } = setup();
    setCi("running");
    github.jobs = [job(DELIVERY_JOB, "failure", 13)];
    await pass();
    expect(events.list).toEqual([]);
    expect(readPending(context.paths)).not.toHaveProperty("remote");

    setCi(ci);
    await pass();
    expect(events.list.map(([kind]) => kind)).toEqual(reported);
    expect(readPending(context.paths)).toMatchObject({ remote: { state: "failure" } });
    expect(readPending(context.paths)?.remote).not.toHaveProperty("failedPhase");
  });

  const deployed = job(DELIVERY_JOB, "success", 13);
  const fork = { full_name: "someone/game", id: 9 };

  it.each<[string, { jobs?: Row[]; runs?: (run: Row) => Row[] }]>([
    ["a run of another event", { runs: (run) => [{ ...run, event: "workflow_dispatch" }] }],
    ["a run on another branch", { runs: (run) => [{ ...run, head_branch: "feature" }] }],
    ["a run of another workflow", { runs: (run) => [{ ...run, path: ".github/workflows/x.yml" }] }],
    [
      "a run in another repository",
      { runs: (run) => [{ ...run, head_repository: fork, repository: fork }] },
    ],
    [
      "an older run while a newer one is in progress",
      { runs: (run) => [run, { ...run, id: 64, run_number: 6, status: "in_progress" }] },
    ],
    ["a run that failed", { runs: (run) => [{ ...run, conclusion: "failure" }] }],
    ["a run whose build failed", { jobs: [job(BUILD, "failure", 12), deployed] }],
    ["a job of another run", { jobs: [{ ...deployed, run_id: 62 }] }],
    ["a job of another commit", { jobs: [{ ...deployed, head_sha: "a".repeat(40) }] }],
    ["a job that has not completed", { jobs: [{ ...deployed, status: "in_progress" }] }],
    ["a job that GitHub lists twice", { jobs: [deployed, { ...deployed, id: 14 }] }],
    ["a deploy step that failed", { jobs: [job(DELIVERY_JOB, "success", 13, 1, "failure")] }],
    ["a job without its deploy step", { jobs: [{ ...deployed, steps: [] }] }],
  ])("does not report success from %s", async (_, { jobs = [deployed], runs }) => {
    const { context, events, github, pass } = setup();
    github.conclusion = "success";
    github.jobs = jobs;
    github.runs = runs ?? github.runs;
    await pass();
    expect(readPending(context.paths)).not.toHaveProperty("remote");
    expect(existsSync(context.paths.lastDeploySha)).toBe(false);
    expect(events.list).toEqual([]);
  });
});
