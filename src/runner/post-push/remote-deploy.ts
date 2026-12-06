// Observe the producer workflow. GitHub owns the protected deployment job.
import { SHA_PATTERN } from "@andornaut/coordination-kit/build/shared";

import { assertNotInterrupted } from "../../lib/exec.ts";
import { isRecord } from "../../lib/values.ts";
import type { BusContext } from "../context.ts";

export const DELIVERY_WORKFLOW = "delivery-artifact.yml";
export const DELIVERY_WORKFLOW_PATH = `.github/workflows/${DELIVERY_WORKFLOW}`;
export const DELIVERY_BUILD_JOB = "Protected delivery / Build delivery artifact";
export const DELIVERY_JOB = "Protected delivery / Deploy to Cloudflare";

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
  const seen = new Set<number>();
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
      seen.has(run_number)
    ) {
      throw new Error("ambiguous GitHub deployment run identity");
    }
    seen.add(run_number);
    if (newest === undefined || run_number > newest.number) {
      newest = { attempt: run_attempt, conclusion, id, number: run_number, status };
    }
  }
  return newest;
}

export async function observeRemoteDeployment(
  context: BusContext,
  sha: string,
): Promise<RemoteDeployment | undefined> {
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
  if (run === undefined) {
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
  const matching = jobs.filter(({ name }) => name === DELIVERY_JOB);
  const job = matching[0];
  if (
    matching.length !== 1 ||
    job === undefined ||
    !positiveInteger(job.id) ||
    job.run_id !== run.id ||
    job.head_sha !== sha ||
    job.status !== "completed"
  ) {
    throw new Error("missing or ambiguous protected GitHub deployment job");
  }
  const state =
    run.conclusion === "success" && job.conclusion === "success" ? "success" : "failure";
  return { ...binding, jobId: job.id, state };
}
