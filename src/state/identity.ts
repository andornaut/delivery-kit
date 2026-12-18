// runner.json: the runner record, its self-attested identity and the loaded package. Only the
// runner writes it, while it holds runner.lock, and binds its token into runner.lock so a reader
// can attest it.
import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fsyncSync, openSync, rmSync, writeSync } from "node:fs";

import { writeDurable } from "../lib/durable.ts";
import { fileSha256, readText } from "../lib/files.ts";
import { isoSeconds } from "../lib/values.ts";
import type { BusPaths } from "./paths.ts";

interface IdentityInput {
  /** The loaded bundle. */
  readonly cliPath: string;
  readonly cliSha256?: string | null;
  readonly pid: number;
  readonly version: string;
  readonly sourceCommit: string | null;
  /** The app's delivery-kit.json, or null for the root runner. */
  readonly config: string | null;
  /** The root runner's `--notify` addresses; null for an app runner. */
  readonly notify?: readonly string[] | null;
  readonly toolRoot: string;
  /** Epoch nanoseconds; injectable for tests. */
  readonly startedNs?: bigint;
}

function nowNs(): bigint {
  return BigInt(Date.now()) * 1_000_000n;
}

/** Write runner.json, then bind its token into runner.lock. */
export function recordIdentity(paths: BusPaths, input: IdentityInput): Record<string, unknown> {
  const started = input.startedNs ?? nowNs();
  const token = `${input.pid}:${started}:${randomUUID()}`;
  const startedAt = isoSeconds(Number(started / 1_000_000n));
  const identity = {
    cli_path: input.cliPath,
    cli_sha256: input.cliSha256 ?? null,
    config: input.config,
    config_sha256: input.config === null ? null : fileSha256(input.config),
    notify: input.notify ?? null,
    pid: input.pid,
    schema: 2,
    source_commit: input.sourceCommit,
    started_at: startedAt,
    started_ns: "__STARTED_NS__",
    state_dir: paths.dir,
    token,
    tool_root: input.toolRoot,
    version: input.version,
  };
  // started_ns exceeds the exact integer range of a double, so it is spliced in as text.
  const text = JSON.stringify(sortKeys(identity), null, 2).replace(
    '"__STARTED_NS__"',
    String(started),
  );
  // CLEANUP (added 2026-12-17): remove once every root runs Delivery Kit 16. A stale 15.x
  // identity must not stand in for this record.
  rmSync(paths.legacyIdentity, { force: true });
  writeDurable(paths.runnerJson, `${text}\n`, { mode: 0o644 });
  // O_TRUNC keeps the lock inode, so the holder's lock stays valid while the token changes.
  const fd = openSync(paths.runnerLock, constants.O_WRONLY | constants.O_TRUNC);
  try {
    writeSync(fd, `${token}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return { ...identity, started_ns: started };
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

function parse(text: string | undefined): unknown {
  if (text === undefined) {
    throw new Error("unreadable");
  }
  return JSON.parse(text) as unknown;
}

/**
 * The runner record parsed with started_ns kept exact: null when it does not exist, "unreadable"
 * when it exists but cannot be read or is not a JSON object.
 */
export function readIdentity(paths: BusPaths): Record<string, unknown> | "unreadable" | null {
  const record = readRecord(paths.runnerJson);
  // CLEANUP (added 2026-12-17): remove once every root runs Delivery Kit 16. A 15.x runner wrote
  // its identity to runner.identity.json and a runner.json without a token.
  if (record !== null && record !== "unreadable" && !("token" in record)) {
    return existsSync(paths.legacyIdentity) ? readRecord(paths.legacyIdentity) : record;
  }
  return record;
}

/** The `--notify` addresses a runner record lists, or null when it lists none. */
export function recordedNotify(identity: Record<string, unknown>): string[] | null {
  const { notify } = identity;
  return Array.isArray(notify) && notify.every((address) => typeof address === "string")
    ? (notify as string[])
    : null;
}

function readRecord(file: string): Record<string, unknown> | "unreadable" | null {
  if (!existsSync(file)) {
    return null;
  }
  try {
    const text = readText(file);
    const value = parse(text?.replace(/"started_ns":\s*(\d+)/, '"started_ns": "$1"'));
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return "unreadable";
    }
    const identity = value as Record<string, unknown>;
    if (typeof identity.started_ns === "string") {
      identity.started_ns = BigInt(identity.started_ns);
    }
    return identity;
  } catch {
    return "unreadable";
  }
}
