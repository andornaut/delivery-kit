// Observe the producer workflow. GitHub owns the protected deployment job.
import { assertNotInterrupted } from "../../lib/exec.ts";
import { isRecord, positiveInteger, SHA_PATTERN } from "../../lib/values.ts";
import type { RemoteDeploymentReceipt } from "../../state/deployment-receipts.ts";
import type { BusContext } from "../context.ts";

const DELIVERY_WORKFLOW = "delivery-artifact.yml";
export const DELIVERY_WORKFLOW_PATH = `.github/workflows/${DELIVERY_WORKFLOW}`;
export const DELIVERY_JOB = "Protected delivery / Deploy to Cloudflare";
/** The credential-bearing step of the protected job, skipped when a later push superseded it. */
export const DEPLOY_STEP = "Deploy the validated Build Output";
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

type Phase = "admission" | "build" | "deployment";

interface Run {
  readonly id: number;
  readonly attempt: number;
  readonly number: number;
  readonly status: unknown;
  readonly conclusion: unknown;
}

/**
 * A completed delivery run, or one that ended without deploying because a later push
 * to the delivered branch superseded its commit.
 */
type RemoteObservation =
  | (RemoteDeploymentReceipt & {
      readonly failure?: string;
      /** The job that failed; `deployment` is the protected job. */
      readonly failedPhase?: Phase;
    })
  | {
      readonly attempt: number;
      readonly jobId: number;
      readonly runId: number;
      readonly state: "superseded";
    };

/** GitHub limits the requests; the observer asks again after `seconds`. */
export class GitHubLimit extends Error {
  readonly seconds: number;

  constructor(seconds: number) {
    super("GitHub limits the requests");
    this.seconds = seconds;
  }
}

interface ObserverState {
  retryAt: number;
  secondaryDelay: number;
  success?: {
    readonly sha: string;
    readonly observation: RemoteObservation;
  };
}

const observerStates = new WeakMap<BusContext, ObserverState>();

function observerState(context: BusContext): ObserverState {
  const state = observerStates.get(context) ?? { retryAt: 0, secondaryDelay: 60 };
  observerStates.set(context, state);
  return state;
}

function responseParts(stdout: string) {
  const envelope = /^(HTTP\/\S+ (\d{3})[^\r\n]*\r?\n(?:[^\r\n]+\r?\n)*)\r?\n/u.exec(stdout);
  const headers = new Map<string, string>();
  if (envelope === null) {
    return { body: stdout, headers, status: undefined };
  }
  for (const line of envelope[0].split(/\r?\n/u)) {
    const colon = line.indexOf(":");
    if (colon > 0) {
      headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
    }
  }
  return { body: stdout.slice(envelope[0].length), headers, status: Number(envelope[2]) };
}

function retryDeadline(
  state: ObserverState,
  now: number,
  response: ReturnType<typeof responseParts>,
  stderr: string,
): number {
  const { headers, status } = response;
  const exhausted = headers.get("x-ratelimit-remaining") === "0";
  const reset = Number(headers.get("x-ratelimit-reset"));
  const retryAfter = Number(headers.get("retry-after"));
  const limited =
    status === 429 ||
    (status === 403 && (exhausted || retryAfter > 0)) ||
    /rate limit exceeded|exceeded a secondary rate limit/iu.test(stderr);
  const primary = exhausted && Number.isSafeInteger(reset) && reset >= now ? reset + 1 : 0;
  const hinted =
    limited && Number.isSafeInteger(retryAfter) && retryAfter >= 0 ? now + retryAfter : 0;
  if (!limited) {
    state.secondaryDelay = 60;
    return primary;
  }
  if (primary > now || hinted > now) {
    return Math.max(primary, hinted);
  }
  const next = now + state.secondaryDelay;
  state.secondaryDelay = Math.min(state.secondaryDelay * 2, 900);
  return next;
}

async function list(
  context: BusContext,
  state: ObserverState,
  path: string,
  field: "workflow_runs" | "jobs",
): Promise<Record<string, unknown>[]> {
  const result = assertNotInterrupted(
    "observe GitHub deployment",
    await context.exec({
      args: ["api", "--hostname", "github.com", "--method", "GET", "--include", path],
      command: "gh",
      timeoutMs: 25_000,
    }),
  );
  const response = responseParts(result.stdout);
  const now = context.clock.now();
  state.retryAt = retryDeadline(state, now, response, result.stderr);
  if (result.status !== 0) {
    if (state.retryAt > now) {
      throw new GitHubLimit(state.retryAt - now);
    }
    throw new Error(`gh exited ${String(result.status)}`);
  }
  const data: unknown = JSON.parse(response.body);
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
  readonly steps: unknown;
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
  return { conclusion: job.conclusion, id: job.id, steps: job.steps };
}

/** The conclusion of the protected job's deploy step; throws when GitHub does not list it once. */
function deployStep(job: Job): unknown {
  const steps = Array.isArray(job.steps) ? job.steps.filter(isRecord) : [];
  const matching = steps.filter((step) => step.name === DEPLOY_STEP);
  const step = matching[0];
  if (matching.length !== 1 || step?.status !== "completed") {
    throw new Error(`incomplete or ambiguous GitHub deployment step: ${DEPLOY_STEP}`);
  }
  return step.conclusion;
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
    // The protected job skips its deploy step, and succeeds, once a later push supersedes it.
    const step = deployStep(deploy);
    if (step === "success") {
      return { ...binding, jobId: deploy.id, state: "success" };
    }
    if (step === "skipped") {
      return { ...binding, jobId: deploy.id, state: "superseded" };
    }
    throw new Error(`unexpected GitHub deployment step conclusion: ${String(step)}`);
  }
  // The build ends without building, and the protected job is skipped, once a later push
  // supersedes the commit before its build.
  if (
    run.conclusion === "success" &&
    admission?.conclusion === "success" &&
    build?.conclusion === "success" &&
    deploy?.conclusion === "skipped"
  ) {
    return { ...binding, jobId: build.id, state: "superseded" };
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
        failedPhase: phase,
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

/** The outcome of the deployment of `sha`, or undefined while it has none or GitHub limits the requests. */
export async function observeRemoteDeployment(
  context: BusContext,
  sha: string,
  previous?: RemoteDeploymentReceipt,
): Promise<RemoteObservation | undefined> {
  const { github } = context.config.git;
  if (!SHA_PATTERN.test(sha) || !/^[a-z0-9-]+\/(?!\.{1,2}$)[a-z0-9_.-]+$/iu.test(github)) {
    throw new Error("invalid GitHub deployment repository or source SHA");
  }
  if (observerState(context).retryAt > context.clock.now()) {
    return undefined;
  }
  const observation = await observeOnce(context, sha, previous);
  context.repeats.end("deployment", "observing the deployment");
  return observation;
}

/** Read the newest run of `sha`, and its jobs once it has completed. */
async function observeOnce(
  context: BusContext,
  sha: string,
  previous?: RemoteDeploymentReceipt,
): Promise<RemoteObservation | undefined> {
  const state = observerState(context);
  const { github, main } = context.config.git;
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
      state,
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
  if (run.status !== "completed") {
    return undefined;
  }
  const cached = state.success;
  if (
    cached?.sha === sha &&
    cached.observation.runId === run.id &&
    cached.observation.attempt === run.attempt &&
    run.conclusion === "success"
  ) {
    return cached.observation;
  }
  if (state.retryAt > context.clock.now()) {
    return undefined;
  }
  const jobs = await list(
    context,
    state,
    `${actions}/runs/${run.id}/attempts/${run.attempt}/jobs?per_page=100`,
    "jobs",
  );
  const observation = completedDeployment(jobs, run, sha);
  if (observation?.state === "success") {
    state.success = { observation, sha };
  }
  return observation;
}
