// Read complete listings for the watched commit. Supersession considers only the first
// page of newer workflow runs on the delivered branch.
import { firstLine } from "../../lib/coordination.ts";
import { assertNotInterrupted } from "../../lib/exec.ts";
import { isRecord, SHA_PATTERN } from "../../lib/values.ts";
import type { BusContext } from "../context.ts";
import type { PushRun } from "./ci-runs.ts";

/** GitHub refused a workflow query for lack of authentication. */
export class GitHubAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitHubAuthError";
  }
}

/** `gh` exits 4 when a command needs authentication. */
const GH_AUTH_REQUIRED = 4;

const PAGE_SIZE = 100;
/** A listing longer than this many pages fails the query instead of deciding on part of it. */
const MAX_PAGES = 10;

/** Where the watch reads workflow runs, jobs and commit ancestry; tests replace it. */
export interface CiSource {
  /** Every workflow run GitHub lists for `sha`, unfiltered. */
  readonly runs: (context: BusContext, sha: string) => Promise<Record<string, unknown>[]>;
  /** Every job of one run attempt. */
  readonly jobs: (context: BusContext, run: PushRun) => Promise<Record<string, unknown>[]>;
  /** The newest push runs of one workflow on the delivered branch: GitHub's first page. */
  readonly branchRuns: (
    context: BusContext,
    workflowId: number,
  ) => Promise<Record<string, unknown>[]>;
  /** Whether `ancestor` is an ancestor of the different commit `descendant`. */
  readonly descends: (
    context: BusContext,
    ancestor: string,
    descendant: string,
  ) => Promise<boolean>;
}

/** One GitHub REST response from the existing gh login. */
async function githubGet(context: BusContext, path: string): Promise<unknown> {
  const result = await context.exec({
    args: ["api", "--hostname", "github.com", "--method", "GET", path],
    command: "gh",
    timeoutMs: 25_000,
  });
  if (result.status === GH_AUTH_REQUIRED || /HTTP 401/.test(result.stderr)) {
    throw new GitHubAuthError("the GitHub CLI is not authenticated; check gh auth status");
  }
  if (result.status !== 0) {
    const http = /HTTP (\d{3})/u.exec(result.stderr)?.[1];
    const status = `exit ${String(result.status)}${http === undefined ? "" : `, HTTP ${http}`}`;
    // Without an HTTP status, the first stderr line is the only cause.
    const cause = http === undefined ? firstLine(result.stderr) : "";
    throw new Error(
      `GitHub CLI metadata query failed (${status})${cause === "" ? "" : `: ${cause}`}`,
    );
  }
  return JSON.parse(result.stdout) as unknown;
}

/**
 * Every row of a paginated GitHub listing. A listing whose pages disagree with its total, or
 * that is longer than MAX_PAGES pages, throws.
 */
export async function listAll(
  get: (path: string) => Promise<unknown>,
  path: string,
  field: "jobs" | "workflow_runs",
): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  const separator = path.includes("?") ? "&" : "?";
  let expectedTotal: number | undefined;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    // Pages are read in order; each depends on the previous total.
    // eslint-disable-next-line no-await-in-loop
    const data = await get(`${path}${separator}per_page=${PAGE_SIZE}&page=${page}`);
    const items = isRecord(data) ? data[field] : undefined;
    const total = isRecord(data) ? data.total_count : undefined;
    if (
      !Array.isArray(items) ||
      !items.every(isRecord) ||
      typeof total !== "number" ||
      !Number.isSafeInteger(total) ||
      total < 0
    ) {
      throw new Error(`malformed GitHub ${field} listing`);
    }
    if (total > MAX_PAGES * PAGE_SIZE) {
      throw new Error(`GitHub lists ${total} ${field}, more than ${MAX_PAGES * PAGE_SIZE}`);
    }
    expectedTotal ??= total;
    if (total !== expectedTotal || items.length !== Math.min(PAGE_SIZE, total - rows.length)) {
      throw new Error(`incomplete GitHub ${field} listing`);
    }
    rows.push(...items);
    if (rows.length === total) {
      return rows;
    }
  }
  throw new Error(`GitHub ${field} listing exceeds ${MAX_PAGES} pages`);
}

/**
 * Whether `ancestor` is an ancestor of `descendant`: from Git in the project checkout, or from the
 * GitHub comparison when the checkout does not have both commits.
 */
export async function commitDescends(
  context: BusContext,
  get: (path: string) => Promise<unknown>,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  if (!SHA_PATTERN.test(ancestor) || !SHA_PATTERN.test(descendant)) {
    throw new Error("invalid commit for the ancestry check");
  }
  const local = assertNotInterrupted(
    "git merge-base",
    await context.exec({
      args: ["-C", context.project.repo, "merge-base", "--is-ancestor", ancestor, descendant],
      command: "git",
    }),
  );
  // Status 1 means both commits are known here and `ancestor` is not an ancestor; any other
  // failure, such as an unknown commit, leaves the answer to GitHub.
  if (local.status === 0 || local.status === 1) {
    return local.status === 0;
  }
  const comparison = await get(
    `repos/${context.config.git.github}/compare/${ancestor}...${descendant}?per_page=1`,
  );
  if (!isRecord(comparison) || typeof comparison.status !== "string") {
    throw new Error("malformed GitHub comparison");
  }
  const base = comparison.merge_base_commit;
  return (
    comparison.status === "ahead" &&
    comparison.behind_by === 0 &&
    isRecord(base) &&
    base.sha === ancestor
  );
}

export const githubSource: CiSource = {
  branchRuns: async (context, workflowId) => {
    const { github, main } = context.config.git;
    const query = new URLSearchParams({ branch: main, event: "push", per_page: "100" });
    const data = await githubGet(
      context,
      `repos/${github}/actions/workflows/${workflowId}/runs?${query.toString()}`,
    );
    const rows = isRecord(data) ? data.workflow_runs : undefined;
    if (!Array.isArray(rows) || rows.length > PAGE_SIZE || !rows.every(isRecord)) {
      throw new Error("malformed GitHub workflow_runs listing");
    }
    return rows;
  },
  descends: (context, ancestor, descendant) =>
    commitDescends(context, (path) => githubGet(context, path), ancestor, descendant),
  jobs: (context, run) =>
    listAll(
      (path) => githubGet(context, path),
      `repos/${context.config.git.github}/actions/runs/${run.id}/attempts/${run.attempt}/jobs`,
      "jobs",
    ),
  runs: (context, sha) =>
    listAll(
      (path) => githubGet(context, path),
      `repos/${context.config.git.github}/actions/runs?event=push&head_sha=${sha}`,
      "workflow_runs",
    ),
};

/** The error of a failed query as events and logs name it. */
export function queryCause(error: unknown): string {
  return error instanceof Error ? `${error.name} ${error.message}` : String(error);
}
