import { existsSync } from "node:fs";
import { join } from "node:path";

import { SHA_PATTERN } from "@andornaut/coordination-kit/build/shared";

import { readText } from "../../lib/files.ts";
import { isRecord } from "../../lib/values.ts";
import type { BusPaths } from "../../state/paths.ts";
import type { CiArtifactPointer } from "./ci-artifact.ts";

export interface GatedWorktree {
  readonly sha: string;
  readonly work: string;
}

export interface SealedDeploy {
  readonly schema: 1;
  readonly sha: string;
  readonly digest: string;
  readonly attempt: string;
}

export interface CiDeploy {
  readonly schema: 2;
  readonly sha: string;
  readonly attempt: string;
  readonly artifact?: CiArtifactPointer;
}

export type PreparedDeploy = SealedDeploy | CiDeploy;
export type PendingDeploy = GatedWorktree | PreparedDeploy;

export const DIGEST = /^[0-9a-f]{64}$/u;

export function preparedFile(paths: BusPaths): string {
  return join(paths.deployDir, "prepared.json");
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function parsePointer(value: unknown): CiArtifactPointer {
  if (!isRecord(value)) {
    throw new Error("invalid CI deployment artifact binding");
  }
  const { attempt, digest, id, runId, size } = value;
  if (
    !positiveInteger(attempt) ||
    typeof digest !== "string" ||
    !DIGEST.test(digest) ||
    !positiveInteger(id) ||
    !positiveInteger(runId) ||
    !positiveInteger(size) ||
    size > 1024 ** 3 ||
    Object.keys(value).length !== 5
  ) {
    throw new Error("invalid CI deployment artifact binding");
  }
  return { attempt, digest, id, runId, size };
}

function parseRecord(text: string): PreparedDeploy {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value)) {
    throw new Error("invalid deployment record");
  }
  const { artifact, attempt, digest, schema, sha } = value;
  if (
    typeof sha !== "string" ||
    !SHA_PATTERN.test(sha) ||
    typeof attempt !== "string" ||
    attempt.length === 0
  ) {
    throw new Error("invalid deployment record");
  }
  if (
    schema === 1 &&
    typeof digest === "string" &&
    DIGEST.test(digest) &&
    Object.keys(value).length === 4
  ) {
    return { attempt, digest, schema, sha };
  }
  if (schema === 2 && Object.keys(value).length === (artifact === undefined ? 3 : 4)) {
    return {
      ...(artifact === undefined ? {} : { artifact: parsePointer(artifact) }),
      attempt,
      schema,
      sha,
    };
  }
  throw new Error("invalid deployment record");
}

export function readPrepared(paths: BusPaths): PreparedDeploy | undefined {
  const file = preparedFile(paths);
  const text = readText(file);
  if (text === undefined && existsSync(file)) {
    throw new Error("unreadable prepared deployment record");
  }
  return text === undefined ? undefined : parseRecord(text);
}

export function readPending(paths: BusPaths): PendingDeploy | undefined {
  const text = readText(paths.deployPending)?.trimEnd();
  if (text === undefined || text === "") {
    return undefined;
  }
  if (text.startsWith("{")) {
    return parseRecord(text);
  }
  const [sha = "", work = ""] = text.split("\n");
  if (!SHA_PATTERN.test(sha) || !work.startsWith("/")) {
    throw new Error("invalid legacy pending deployment record");
  }
  return { sha, work };
}

export function deployPendingExists(paths: BusPaths): boolean {
  return (readText(paths.deployPending)?.trim() ?? "") !== "";
}

export function isCiDeployment(pending: PendingDeploy | undefined): pending is CiDeploy {
  return pending !== undefined && "schema" in pending && pending.schema === 2;
}
