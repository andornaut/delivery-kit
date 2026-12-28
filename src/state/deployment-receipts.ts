import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { readText } from "../lib/files.ts";
import type { Problem } from "../lib/problems.ts";
import { errnoCode, isRecord, positiveInteger, SHA_PATTERN } from "../lib/values.ts";
import type { BusPaths } from "./paths.ts";

export interface GatedWorktree {
  readonly sha: string;
  readonly work: string;
}

export interface RemoteDeploymentReceipt {
  readonly attempt: number;
  readonly jobId: number;
  readonly runId: number;
  readonly state: "failure" | "success";
}

export interface CiDeploy {
  readonly schema: 2;
  readonly sha: string;
  readonly attempt: string;
  readonly remote?: RemoteDeploymentReceipt;
}

export function preparedFile(paths: BusPaths): string {
  return join(paths.deployDir, "prepared.json");
}

/** How a commit's deployment ended; each outcome keeps one record. */
type DeployOutcome = "abandoned" | "completed" | "skipped" | "superseded";

export function outcomeFile(paths: BusPaths, sha: string, outcome: DeployOutcome): string {
  return join(paths.deployDir, `${sha}.${outcome}`);
}

function parseRemote(value: unknown): RemoteDeploymentReceipt {
  if (!isRecord(value)) {
    throw new Error("invalid remote deployment receipt");
  }
  const { attempt, jobId, runId, state } = value;
  if (
    !positiveInteger(attempt) ||
    !positiveInteger(runId) ||
    !positiveInteger(jobId) ||
    (state !== "failure" && state !== "success") ||
    Object.keys(value).length !== 4
  ) {
    throw new Error("invalid remote deployment receipt");
  }
  return { attempt, jobId, runId, state };
}

/** Parse a prepared or pending deployment record. */
function parseDeploy(text: string): CiDeploy {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value)) {
    throw new Error("invalid deployment record");
  }
  const { attempt, remote, schema, sha } = value;
  if (
    typeof sha !== "string" ||
    !SHA_PATTERN.test(sha) ||
    typeof attempt !== "string" ||
    attempt.length === 0 ||
    schema !== 2 ||
    Object.keys(value).length !== (remote === undefined ? 3 : 4)
  ) {
    throw new Error("invalid deployment record");
  }
  return {
    attempt,
    ...(remote === undefined ? {} : { remote: parseRemote(remote) }),
    schema,
    sha,
  };
}

/** The prepared deployment record; undefined when absent, and throws when unreadable. */
export function readPrepared(paths: BusPaths): CiDeploy | undefined {
  const file = preparedFile(paths);
  const text = readText(file);
  if (text === undefined && existsSync(file)) {
    throw new Error("unreadable prepared deployment record");
  }
  return text === undefined ? undefined : parseDeploy(text);
}

/** The pending deployment record; undefined when absent or empty. */
export function readPending(paths: BusPaths): CiDeploy | undefined {
  const text = readText(paths.deployPending)?.trimEnd();
  if (text === undefined || text === "") {
    return undefined;
  }
  return parseDeploy(text);
}

export function deployPendingExists(paths: BusPaths): boolean {
  return (readText(paths.deployPending)?.trim() ?? "") !== "";
}

type ReceiptInspection =
  | { readonly state: "absent" }
  | { readonly state: "valid"; readonly receipt: CiDeploy }
  | { readonly state: "invalid" | "unreadable"; readonly reason: string };

/** Read-only inspection for supervision. Active runner readers retain their recovery semantics. */
export function inspectDeploymentReceipt(file: string): ReceiptInspection {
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
    return { receipt: parseDeploy(decoded), state: "valid" };
  } catch {
    return { reason: "expected a supported deployment receipt", state: "invalid" };
  }
}

/**
 * Whether a valid pending receipt awaits deployment, and an idle blocker and a problem for each
 * unreadable or invalid receipt. Probe prepared first, since promotion renames it to pending.
 */
export function deploymentReceipts(paths: BusPaths): {
  readonly pending: boolean;
  /** The hosted run in which the pending deployment failed; undefined while it has not. */
  readonly failed?: RemoteDeploymentReceipt;
  readonly blockers: readonly string[];
  readonly problems: readonly Problem[];
} {
  const blockers: string[] = [];
  const problems: Problem[] = [];
  let pending = false;
  let failed: RemoteDeploymentReceipt | undefined;
  for (const [kind, file] of [
    ["prepared", preparedFile(paths)],
    ["pending", paths.deployPending],
  ] as const) {
    const receipt = inspectDeploymentReceipt(file);
    if (receipt.state === "invalid" || receipt.state === "unreadable") {
      blockers.push(`deploy_${kind}_${receipt.state}: ${file} (${receipt.reason})`);
      problems.push({
        code: `deploy-receipt-${receipt.state}`,
        message: `the ${kind} deployment receipt is ${receipt.state} (${receipt.reason})`,
        path: file,
      });
    } else if (kind === "pending") {
      pending = receipt.state === "valid";
      if (receipt.state === "valid" && receipt.receipt.remote?.state === "failure") {
        failed = receipt.receipt.remote;
      }
    }
  }
  return { blockers, pending, problems, ...(failed === undefined ? {} : { failed }) };
}
