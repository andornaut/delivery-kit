import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { errnoCode, readText } from "../lib/files.ts";
import { isRecord, SHA_PATTERN } from "../lib/values.ts";
import type { BusPaths } from "./paths.ts";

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

export interface RemoteDeploymentReceipt {
  readonly attempt: number;
  readonly jobId: number | null;
  readonly runId: number;
  readonly state: "waiting" | "failure" | "success";
}

export interface CiDeploy {
  readonly schema: 2;
  readonly sha: string;
  readonly attempt: string;
  readonly remote?: RemoteDeploymentReceipt;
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

function parseRemote(value: unknown): RemoteDeploymentReceipt {
  if (!isRecord(value)) {
    throw new Error("invalid remote deployment receipt");
  }
  const { attempt, jobId, runId, state } = value;
  if (
    !positiveInteger(attempt) ||
    !positiveInteger(runId) ||
    (jobId !== null && !positiveInteger(jobId)) ||
    (state !== "waiting" && state !== "failure" && state !== "success") ||
    (state === "success" && jobId === null) ||
    Object.keys(value).length !== 4
  ) {
    throw new Error("invalid remote deployment receipt");
  }
  return { attempt, jobId, runId, state };
}

export function parsePrepared(text: string): PreparedDeploy {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value)) {
    throw new Error("invalid deployment record");
  }
  const { attempt, digest, remote, schema, sha } = value;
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
  if (schema === 2 && Object.keys(value).length === (remote === undefined ? 3 : 4)) {
    return {
      attempt,
      ...(remote === undefined ? {} : { remote: parseRemote(remote) }),
      schema,
      sha,
    };
  }
  throw new Error("invalid deployment record");
}

export function parsePending(text: string, strict = false): PendingDeploy {
  if (text.startsWith("{")) {
    return parsePrepared(text);
  }
  const [sha = "", work = "", extra] = text.split("\n");
  if (
    !SHA_PATTERN.test(sha) ||
    !work.startsWith("/") ||
    (strict && (extra !== undefined || work.includes("\0")))
  ) {
    throw new Error("invalid legacy pending deployment record");
  }
  return { sha, work };
}

/** The prepared deployment record; undefined when absent, and throws when unreadable. */
export function readPrepared(paths: BusPaths): PreparedDeploy | undefined {
  const file = preparedFile(paths);
  const text = readText(file);
  if (text === undefined && existsSync(file)) {
    throw new Error("unreadable prepared deployment record");
  }
  return text === undefined ? undefined : parsePrepared(text);
}

/** The pending deployment record; undefined when absent or empty. */
export function readPending(paths: BusPaths): PendingDeploy | undefined {
  const text = readText(paths.deployPending)?.trimEnd();
  if (text === undefined || text === "") {
    return undefined;
  }
  return parsePending(text);
}

export function deployPendingExists(paths: BusPaths): boolean {
  return (readText(paths.deployPending)?.trim() ?? "") !== "";
}

export function isCiDeployment(pending: PendingDeploy | undefined): pending is CiDeploy {
  return pending !== undefined && "schema" in pending && pending.schema === 2;
}

type ReceiptInspection =
  | { readonly state: "absent" }
  | { readonly state: "valid"; readonly receipt: PendingDeploy }
  | { readonly state: "invalid" | "unreadable"; readonly reason: string };

/** Read-only inspection for supervision. Active runner readers retain their recovery semantics. */
export function inspectDeploymentReceipt(
  file: string,
  kind: "pending" | "prepared",
): ReceiptInspection {
  let text: Buffer;
  try {
    // Open the exact entry without following links or blocking on a FIFO.
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) {
        return { reason: "expected a regular file", state: "unreadable" };
      }
      text = readFileSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    const code = errnoCode(error);
    return code === "ENOENT"
      ? { state: "absent" }
      : { reason: code ?? "read failed", state: "unreadable" };
  }
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(text);
    const receipt =
      kind === "prepared" ? parsePrepared(decoded) : parsePending(decoded.trimEnd(), true);
    return { receipt, state: "valid" };
  } catch {
    return { reason: "expected a supported deployment receipt", state: "invalid" };
  }
}

/** Probe prepared first, since promotion renames it to pending. */
export function deploymentReceipts(paths: BusPaths): {
  readonly pending: boolean;
  readonly blockers: readonly string[];
} {
  const blockers: string[] = [];
  let pending = false;
  for (const [kind, file] of [
    ["prepared", preparedFile(paths)],
    ["pending", paths.deployPending],
  ] as const) {
    const receipt = inspectDeploymentReceipt(file, kind);
    if (receipt.state === "invalid" || receipt.state === "unreadable") {
      blockers.push(`deploy_${kind}_${receipt.state}: ${file} (${receipt.reason})`);
    } else if (kind === "pending") {
      pending = receipt.state === "valid";
    }
  }
  return { blockers, pending };
}
