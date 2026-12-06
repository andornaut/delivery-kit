import { createHash } from "node:crypto";
import { lstat, open, unlink } from "node:fs/promises";

import { SHA_PATTERN } from "@andornaut/coordination-kit/build/shared";

import { assertNotInterrupted, type ExecResult } from "../../lib/exec.ts";
import { isRecord } from "../../lib/values.ts";
import type { BusContext } from "../context.ts";

const WORKFLOW = "delivery-artifact.yml";
const WORKFLOW_PATH = `.github/workflows/${WORKFLOW}`;
const METADATA_TIMEOUT_MS = 25_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
/** Maximum compressed ZIP size. The stream is also capped at the advertised size. */
const MAX_ZIP_BYTES = 1024 ** 3;
const DIGEST = /^sha256:([a-f0-9]{64})$/iu;
const BARE_DIGEST = /^[a-f0-9]{64}$/u;

export interface CiArtifactPointer {
  readonly id: number;
  readonly runId: number;
  readonly attempt: number;
  readonly digest: string;
  readonly size: number;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function zipSize(value: unknown): value is number {
  return positiveInteger(value) && value <= MAX_ZIP_BYTES;
}

function actionsPath(context: BusContext): string {
  const { github } = context.config.git;
  if (!/^[a-z0-9-]+\/(?!\.{1,2}$)[a-z0-9_.-]+$/iu.test(github)) {
    throw new Error("invalid GitHub owner/repository for CI artifacts");
  }
  return `repos/${github}/actions`;
}

function apiArgs(path: string): string[] {
  // gh scopes its authentication to the API host when following the archive redirect.
  return ["api", "--hostname", "github.com", "--method", "GET", path];
}

function requireGitHubSuccess(operation: string, result: ExecResult): void {
  assertNotInterrupted(operation, result);
  if (result.status === 4 || /\bHTTP (?:401|403)\b/u.test(result.stderr)) {
    throw new Error(`${operation}: GitHub authentication or access refused`);
  }
  if (result.status !== 0) {
    // gh diagnostics can contain the signed archive redirect URL.
    throw new Error(`${operation}: GitHub CLI failed (${result.signal ?? String(result.status)})`);
  }
}

async function list(
  context: BusContext,
  path: string,
  field: "workflow_runs" | "artifacts",
): Promise<Record<string, unknown>[]> {
  const result = await context.exec({
    args: apiArgs(path),
    command: "gh",
    timeoutMs: METADATA_TIMEOUT_MS,
  });
  requireGitHubSuccess(`list CI artifact ${field}`, result);
  const body: unknown = JSON.parse(result.stdout);
  const rows = isRecord(body) ? body[field] : undefined;
  if (!isRecord(body) || !Array.isArray(rows) || !rows.every(isRecord)) {
    throw new Error(`invalid GitHub CI artifact ${field} response`);
  }
  // The queries request one bounded page. Fail closed if it cannot establish the whole cohort.
  if (body.total_count !== rows.length || rows.length > 100) {
    throw new Error(`incomplete GitHub CI artifact ${field} response`);
  }
  return rows;
}

function runRepository(value: unknown): { id: number; slug: string } {
  if (!isRecord(value) || !positiveInteger(value.id) || typeof value.full_name !== "string") {
    throw new Error("invalid CI artifact workflow run repository identity");
  }
  return { id: value.id, slug: value.full_name.toLowerCase() };
}

interface Run {
  readonly attempt: number;
  readonly id: number;
  readonly number: number;
  readonly repositoryId: number;
  readonly successful: boolean;
}

function newestRun(context: BusContext, runs: Record<string, unknown>[], sha: string): Run {
  const { github, main } = context.config.git;
  const slug = github.toLowerCase();
  let newest: Run | undefined;
  const seen = new Set<number>();
  for (const row of runs) {
    if (
      row.event !== "push" ||
      row.head_branch !== main ||
      row.head_sha !== sha ||
      (row.path !== WORKFLOW_PATH &&
        row.path !== `${WORKFLOW_PATH}@${main}` &&
        row.path !== `${WORKFLOW_PATH}@refs/heads/${main}`)
    ) {
      continue;
    }
    const repository = runRepository(row.repository);
    const head = runRepository(row.head_repository);
    if (repository.slug !== slug || head.slug !== slug) {
      continue;
    }
    if (
      head.id !== repository.id ||
      !positiveInteger(row.id) ||
      !positiveInteger(row.run_number) ||
      !positiveInteger(row.run_attempt) ||
      seen.has(row.run_number)
    ) {
      throw new Error("invalid or ambiguous exact CI artifact workflow run");
    }
    seen.add(row.run_number);
    if (newest === undefined || row.run_number > newest.number) {
      newest = {
        attempt: row.run_attempt,
        id: row.id,
        number: row.run_number,
        repositoryId: repository.id,
        successful: row.status === "completed" && row.conclusion === "success",
      };
    }
  }
  if (newest === undefined || !newest.successful) {
    throw new Error("newest exact CI artifact workflow run has not completed successfully");
  }
  return newest;
}

/** Resolve the only live artifact for the current attempt of the newest exact push run. */
export async function findCiArtifact(context: BusContext, sha: string): Promise<CiArtifactPointer> {
  if (!SHA_PATTERN.test(sha)) {
    throw new Error("invalid exact commit SHA for CI artifact");
  }
  const actions = actionsPath(context);
  const branch = context.config.git.main;
  const query = new URLSearchParams({ branch, event: "push", head_sha: sha, per_page: "100" });
  const runs = await list(
    context,
    `${actions}/workflows/${WORKFLOW}/runs?${query.toString()}`,
    "workflow_runs",
  );
  const run = newestRun(context, runs, sha);
  const name = `delivery-kit-deploy-${sha}-${run.attempt}`;
  const artifactQuery = new URLSearchParams({ name, per_page: "100" });
  const artifacts = await list(
    context,
    `${actions}/runs/${run.id}/artifacts?${artifactQuery.toString()}`,
    "artifacts",
  );
  const matches = artifacts.filter((row) => row.name === name && row.expired !== true);
  const artifact = matches[0];
  if (matches.length !== 1 || artifact === undefined) {
    throw new Error(`expected one unexpired CI artifact named ${name} for run ${run.id}`);
  }
  const digest =
    typeof artifact.digest === "string" ? DIGEST.exec(artifact.digest)?.[1] : undefined;
  const producer = artifact.workflow_run;
  if (
    artifact.expired !== false ||
    !positiveInteger(artifact.id) ||
    !zipSize(artifact.size_in_bytes) ||
    digest === undefined ||
    !isRecord(producer) ||
    producer.id !== run.id ||
    producer.repository_id !== run.repositoryId ||
    producer.head_repository_id !== run.repositoryId ||
    producer.head_branch !== branch ||
    producer.head_sha !== sha
  ) {
    throw new Error(`invalid CI artifact identity or ZIP metadata for run ${run.id}`);
  }
  return {
    attempt: run.attempt,
    digest: digest.toLowerCase(),
    id: artifact.id,
    runId: run.id,
    size: artifact.size_in_bytes,
  };
}

/** Download into a new file in caller-owned private scratch and verify the raw ZIP bytes. */
export async function downloadCiArtifact(
  context: BusContext,
  pointer: CiArtifactPointer,
  dest: string,
): Promise<void> {
  if (
    !positiveInteger(pointer.id) ||
    !positiveInteger(pointer.runId) ||
    !positiveInteger(pointer.attempt) ||
    !zipSize(pointer.size) ||
    !BARE_DIGEST.test(pointer.digest)
  ) {
    throw new Error("invalid CI artifact pointer");
  }
  const args = apiArgs(`${actionsPath(context)}/artifacts/${pointer.id}/zip`);
  const file = await open(dest, "wx+", 0o600);
  try {
    const identity = await file.stat();
    try {
      const result = await context.exec({
        args,
        binaryStdout: { file, maxBytes: pointer.size },
        command: "gh",
        timeoutMs: DOWNLOAD_TIMEOUT_MS,
      });
      requireGitHubSuccess("download CI artifact", result);
      if ((await file.stat()).size !== pointer.size) {
        throw new Error("CI artifact ZIP size differs from GitHub metadata");
      }
      const hash = createHash("sha256");
      for await (const chunk of file.createReadStream({ autoClose: false, start: 0 })) {
        hash.update(chunk);
      }
      if (hash.digest("hex") !== pointer.digest) {
        throw new Error("CI artifact ZIP SHA256 differs from GitHub metadata");
      }
    } catch (error) {
      const current = await lstat(dest).catch(() => undefined);
      if (current?.dev === identity.dev && current.ino === identity.ino) {
        await unlink(dest);
      }
      throw error;
    }
  } finally {
    await file.close();
  }
}
