import { existsSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ensureDir, readTrimmed, writeLines } from "../../lib/files.ts";
import { ciStatusFile } from "../../state/paths.ts";
import { makeGame, ok, recordingEvents, testContext } from "../../testing/game.ts";
import { CiTasks } from "./ci-tasks.ts";
import { readPending } from "./deploy.ts";
import { DELIVERY_JOB, DELIVERY_WORKFLOW_PATH } from "./remote-deploy.ts";

const SHA = "f".repeat(40);
const RUN_ID = 63;
const ADMISSION = "Protected delivery / Check delivery admission";
const BUILD = "Protected delivery / Build delivery artifact";

function job(name: string, conclusion: string, id: number, attempt = 1) {
  return {
    conclusion,
    head_sha: SHA,
    id,
    name,
    run_attempt: attempt,
    run_id: RUN_ID,
    status: "completed",
  };
}

function setup() {
  const test = makeGame();
  const events = recordingEvents();
  const tasks = new CiTasks(new AbortController().signal);
  const requests: string[] = [];
  const github = {
    attempt: 1,
    conclusion: "failure",
    jobCount: undefined as number | undefined,
    jobs: [] as ReturnType<typeof job>[],
    runSha: SHA,
    status: "completed",
  };
  const context = testContext(test, {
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
      ]);
      const endpoint = args.at(-1)!;
      requests.push(endpoint);
      if (endpoint.includes("/attempts/")) {
        return ok(
          JSON.stringify({
            jobs: github.jobs,
            total_count: github.jobCount ?? github.jobs.length,
          }),
        );
      }
      const repository = { full_name: context.config.git.github, id: 9 };
      return ok(
        JSON.stringify({
          total_count: 1,
          workflow_runs: [
            {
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
            },
          ],
        }),
      );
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
  return { context, events, github, pass, requests, setCi, tasks };
}

describe("hosted deployment observer", () => {
  it.each([
    { jobId: 11, jobs: [job(ADMISSION, "failure", 11)], phase: "admission" },
    {
      jobId: 12,
      jobs: [job(ADMISSION, "success", 11), job(BUILD, "timed_out", 12)],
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
    const { context, events, github, pass, setCi } = setup();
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
});
