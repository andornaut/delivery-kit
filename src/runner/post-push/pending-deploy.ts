import { existsSync } from "node:fs";

import { readText } from "../../lib/files.ts";
import type { BusPaths } from "../../state/paths.ts";
import {
  type CiDeploy,
  parsePending,
  parsePrepared,
  type PendingDeploy,
  type PreparedDeploy,
  preparedFile,
} from "../../status/deployment-receipts.ts";

export {
  type CiDeploy,
  DIGEST,
  type GatedWorktree,
  type PendingDeploy,
  type PreparedDeploy,
  preparedFile,
  type SealedDeploy,
} from "../../status/deployment-receipts.ts";

export function readPrepared(paths: BusPaths): PreparedDeploy | undefined {
  const file = preparedFile(paths);
  const text = readText(file);
  if (text === undefined && existsSync(file)) {
    throw new Error("unreadable prepared deployment record");
  }
  return text === undefined ? undefined : parsePrepared(text);
}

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
