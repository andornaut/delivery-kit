// Observe the producer workflow. GitHub owns the protected deployment job.
import { SHA_PATTERN } from "@andornaut/coordination-kit/build/shared";

import { assertNotInterrupted } from "../../lib/exec.ts";
import { isRecord } from "../../lib/values.ts";
import type { BusContext } from "../context.ts";

export const DELIVERY_WORKFLOW = "delivery-artifact.yml";
export const DELIVERY_WORKFLOW_PATH = `.github/workflows/${DELIVERY_WORKFLOW}`;
export const DELIVERY_JOB = "Protected delivery / Deploy to Cloudflare";
const ADMISSION_JOB = "Protected delivery / Check delivery admission";
const BUILD_JOB = "Protected delivery / Build delivery artifact";

const FAILED = new Set<unknown>([
  "action_required",
  "cancelled",
  "failure",
  "stale",
  "startup_failure",
  "timed_out",
]);

/** The protected, lightweight ref pushed atomically with a gated main update. */
export function admissionRef(sha: string): string {
  if (!SHA_PATTERN.test(sha)) {
    throw new Error("invalid delivery admission SHA");
  }
  return `refs/tags/delivery-kit-admitted/${sha}`;
}

interface Run {
  readonly id: number;
  readonly attempt: number;
  readonly number: number;
  readonly status: unknown;
  readonly conclusion: unknown;
}

export interface RemoteDeployment {
  readonly attempt: number;
  readonly jobId: number | null;
  readonly runId: number;
  readonly state: "waiting" | "failure" | "success";
}

interface RemoteObservation extends RemoteDeployment {
  readonly failure?: string;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

async function list(
  context: BusContext,
  path: string,
  field: "workflow_runs" | "jobs",
): Promise<Record<string, unknown>[]> {
  const result = assertNotInterrupted(
    "observe GitHub deployment",
    await context.exec({
      args: ["api", "--hostname", "github.com", "--method", "GET", path],
      command: "gh",
      timeoutMs: 25_000,
    }),
  );
  if (result.status !== 0) {
    throw new Error(`GitHub deployment observation unavailable (exit ${String(result.status)})`);
  }
  const data: unknown = JSON.parse(result.stdout);
  const rows = isRecord(data) ? data[field] : undefined;
  if (
    !isRecord(data) ||
    !Array.isArray(rows) ||
    !rows.every(isRecord) ||
    rows.length > 100 ||
    data.total_count !== rows.length
  ) {
    throw new Error(`incomplete GitHub deployment ${field} response`);
  }
  return rows;
}

function newestExactRun(
  context: BusContext,
  sha: string,
  rows: readonly Record<string, unknown>[],
): Run | undefined {
  const { github, main } = context.config.git;
  const slug = github.toLowerCase();
  const paths = new Set([
    DELIVERY_WORKFLOW_PATH,
    `${DELIVERY_WORKFLOW_PATH}@${main}`,
    `${DELIVERY_WORKFLOW_PATH}@refs/heads/${main}`,
  ]);
  let newest: Run | undefined;
  const seenIds = new Set<number>();
  const seenNumbers = new Set<number>();
  for (const row of rows) {
    const {
      conclusion,
      event,
      head_branch,
      head_repository,
      head_sha,
      id,
      path,
      repository,
      run_attempt,
      run_number,
      status,
    } = row;
    if (
      event !== "push" ||
      head_branch !== main ||
      head_sha !== sha ||
      typeof path !== "string" ||
      !paths.has(path) ||
      !isRecord(repository) ||
      !isRecord(head_repository) ||
      typeof repository.full_name !== "string" ||
      typeof head_repository.full_name !== "string" ||
      repository.full_name.toLowerCase() !== slug ||
      head_repository.full_name.toLowerCase() !== slug
    ) {
      continue;
    }
    if (
      !positiveInteger(repository.id) ||
      repository.id !== head_repository.id ||
      !positiveInteger(id) ||
      !positiveInteger(run_attempt) ||
      !positiveInteger(run_number) ||
      seenIds.has(id) ||
      seenNumbers.has(run_number)
    ) {
      throw new Error("ambiguous GitHub deployment run identity");
    }
    seenIds.add(id);
    seenNumbers.add(run_number);
    if (newest === undefined || run_number > newest.number) {
      newest = { attempt: run_attempt, conclusion, id, number: run_number, status };
    }
  }
  return newest;
}

interface Job {
  readonly id: number;
  readonly conclusion: unknown;
}

function exactJob(
  jobs: readonly Record<string, unknown>[],
  run: Run,
  sha: string,
  name: string,
): Job | undefined {
  const matching = jobs.filter((job) => job.name === name);
  const job = matching[0];
  if (job === undefined) {
    return undefined;
  }
  if (
    matching.length !== 1 ||
    !positiveInteger(job.id) ||
    jobs.filter(({ id }) => id === job.id).length !== 1 ||
    job.run_id !== run.id ||
    job.head_sha !== sha ||
    (job.run_attempt !== undefined && job.run_attempt !== run.attempt) ||
    job.status !== "completed"
  ) {
    throw new Error(`incomplete or ambiguous GitHub deployment job: ${name}`);
  }
  return { conclusion: job.conclusion, id: job.id };
}

function completedDeployment(
  jobs: readonly Record<string, unknown>[],
  run: Run,
  sha: string,
): RemoteObservation | undefined {
  const admission = exactJob(jobs, run, sha, ADMISSION_JOB);
  const build = exactJob(jobs, run, sha, BUILD_JOB);
  const deploy = exactJob(jobs, run, sha, DELIVERY_JOB);
  const binding = { attempt: run.attempt, runId: run.id };
  // On a failed-jobs-only retry the successful producing build can be in an earlier attempt.
  // The protected deployment job verifies that producing job and the immutable artifact.
  if (
    deploy?.conclusion === "success" &&
    run.conclusion === "success" &&
    (admission === undefined || admission.conclusion === "success") &&
    (build === undefined || build.conclusion === "success")
  ) {
    return { ...binding, jobId: deploy.id, state: "success" };
  }
  if (FAILED.has(run.conclusion)) {
    const phases = [
      ["admission", admission],
      ["build", build],
      ["deployment", deploy],
    ] as const;
    const failed = phases.find(([, job]) => job !== undefined && FAILED.has(job.conclusion));
    if (failed?.[1] !== undefined) {
      const [phase, job] = failed;
      return {
        ...binding,
        failure: `${phase} ended with ${String(job.conclusion)}`,
        jobId: job.id,
        state: "failure",
      };
    }
  }
  // A pending admitted push can miss the eligibility job's bounded marker visibility wait.
  // This is the callable's successful probe followed by two explicit skips.
  if (
    run.conclusion === "success" &&
    admission?.conclusion === "success" &&
    build?.conclusion === "skipped" &&
    deploy?.conclusion === "skipped"
  ) {
    return {
      ...binding,
      failure: "admission skipped the build and deployment of an admitted push",
      jobId: admission.id,
      state: "failure",
    };
  }
  return undefined;
}

export async function observeRemoteDeployment(
  context: BusContext,
  sha: string,
  previous?: RemoteDeployment,
): Promise<RemoteObservation | undefined> {
  const { github, main } = context.config.git;
  if (!SHA_PATTERN.test(sha) || !/^[a-z0-9-]+\/(?!\.{1,2}$)[a-z0-9_.-]+$/iu.test(github)) {
    throw new Error("invalid GitHub deployment repository or source SHA");
  }
  const actions = `repos/${github}/actions`;
  const query = new URLSearchParams({
    branch: main,
    event: "push",
    head_sha: sha,
    per_page: "100",
  });
  const run = newestExactRun(
    context,
    sha,
    await list(
      context,
      `${actions}/workflows/${DELIVERY_WORKFLOW}/runs?${query.toString()}`,
      "workflow_runs",
    ),
  );
  if (
    run === undefined ||
    (previous?.state === "failure" && run.id === previous.runId && run.attempt <= previous.attempt)
  ) {
    return undefined;
  }
  const binding = { attempt: run.attempt, runId: run.id };
  if (run.status !== "completed") {
    return { ...binding, jobId: null, state: "waiting" };
  }
  const jobs = await list(
    context,
    `${actions}/runs/${run.id}/attempts/${run.attempt}/jobs?per_page=100`,
    "jobs",
  );
  return completedDeployment(jobs, run, sha);
}
