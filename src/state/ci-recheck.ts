// The `delivery recheck` request, ci/recheck.json: the command records a pending request for the
// last push, and the app runner, the only writer of CI state, records its outcome. Writers hold
// ci/recheck.lock.
import { join } from "node:path";

import { writeDurable } from "../lib/durable.ts";
import { ensureDir, readText } from "../lib/files.ts";
import { sortedJson } from "../lib/json.ts";
import { holdLockAsync } from "../lib/lock.ts";
import { isRecord, SHA_PATTERN } from "../lib/values.ts";
import type { BusPaths } from "./paths.ts";

const RECHECK_STATES: ReadonlySet<unknown> = new Set(["pending", "success", "unchanged"]);

export interface RecheckRecord {
  readonly schema: 1;
  readonly sha: string;
  readonly state: "pending" | "success" | "unchanged";
  /** Why the recorded CI result is unchanged. */
  readonly reason?: string;
}

function recheckFile(paths: BusPaths): string {
  return join(paths.ciDir, "recheck.json");
}

/** The request, or undefined when it is absent or invalid. */
export function readRecheck(paths: BusPaths): RecheckRecord | undefined {
  let value: unknown;
  try {
    value = JSON.parse(readText(recheckFile(paths)) ?? "");
  } catch {
    return undefined;
  }
  if (
    !isRecord(value) ||
    value.schema !== 1 ||
    typeof value.sha !== "string" ||
    !SHA_PATTERN.test(value.sha) ||
    !RECHECK_STATES.has(value.state) ||
    (value.reason !== undefined && typeof value.reason !== "string")
  ) {
    return undefined;
  }
  return {
    schema: 1,
    sha: value.sha,
    state: value.state as RecheckRecord["state"],
    ...(value.reason === undefined ? {} : { reason: value.reason }),
  };
}

/** Durably replace the request; returns its JSON line. */
export function writeRecheck(paths: BusPaths, record: RecheckRecord): string {
  const text = `${sortedJson(record)}\n`;
  writeDurable(recheckFile(paths), text, { mode: 0o644 });
  return text;
}

/** Run `fn` holding ci/recheck.lock. */
export async function withRecheckLock<T>(paths: BusPaths, fn: () => T): Promise<T> {
  ensureDir(paths.ciDir);
  const lock = await holdLockAsync(join(paths.ciDir, "recheck.lock"));
  try {
    return fn();
  } finally {
    lock.release();
  }
}
