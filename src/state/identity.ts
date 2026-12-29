// runner.json: the runner record, its self-attested identity and the loaded package. Only the
// runner writes it, while it holds runner.lock, and binds its token into runner.lock so a reader
// can attest it.
import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fsyncSync, openSync, writeSync } from "node:fs";

import { writeDurable } from "../lib/durable.ts";
import { fileSha256, readText } from "../lib/files.ts";
import { isoSeconds, isRecord, positiveInteger } from "../lib/values.ts";
import type { BusPaths } from "./paths.ts";

/**
 * The version of what a running runner and the commands exchange through files: runner.json,
 * runner.lock, delivery-control.json, the delivery requests and the CI recheck request. An
 * incompatible change to any of them is a new number. In every protocol, `runner stop` can read
 * `pid`, `protocol`, `token` and `version` of runner.json and the token in runner.lock.
 */
export const RUNNER_PROTOCOL = 1;

interface IdentityInput {
  /** The loaded bundle. */
  readonly cliPath: string;
  readonly cliSha256?: string | null;
  readonly pid: number;
  readonly version: string;
  readonly sourceCommit: string | null;
  /** The project's delivery-kit.json, or null for the workspace runner. */
  readonly config: string | null;
  /** The workspace runner's `--notify` addresses; null for a project runner. */
  readonly notify?: readonly string[] | null;
  readonly toolRoot: string;
  /** Epoch milliseconds; injectable for tests. */
  readonly startedMs?: number;
}

/** Write runner.json, then bind its token into runner.lock. */
export function recordIdentity(paths: BusPaths, input: IdentityInput): Record<string, unknown> {
  const token = `${input.pid}:${randomUUID()}`;
  // Keys in sorted order, as runner.json has always listed them.
  const identity = {
    cli_path: input.cliPath,
    cli_sha256: input.cliSha256 ?? null,
    config: input.config,
    config_sha256: input.config === null ? null : fileSha256(input.config),
    notify: input.notify ?? null,
    pid: input.pid,
    protocol: RUNNER_PROTOCOL,
    schema: 2,
    source_commit: input.sourceCommit,
    started_at: isoSeconds(input.startedMs ?? Date.now()),
    state_dir: paths.dir,
    token,
    tool_root: input.toolRoot,
    version: input.version,
  };
  // Clear the previous token in place first. A failed record write must not attest the old PID.
  const fd = openSync(paths.runnerLock, constants.O_WRONLY | constants.O_TRUNC);
  try {
    writeDurable(paths.runnerJson, `${JSON.stringify(identity, null, 2)}\n`, { mode: 0o644 });
    writeSync(fd, `${token}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return identity;
}

/**
 * The runner record: null when it does not exist, "unreadable"
 * when it exists but cannot be read or is not a JSON object.
 */
export function readIdentity(paths: BusPaths): Record<string, unknown> | "unreadable" | null {
  if (!existsSync(paths.runnerJson)) {
    return null;
  }
  try {
    const text = readText(paths.runnerJson);
    if (text === undefined) {
      return "unreadable";
    }
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : "unreadable";
  } catch {
    return "unreadable";
  }
}

/** The protocol of a runner record, 1 for a release that recorded none; null when it is invalid. */
export function recordedProtocol({ protocol = 1 }: Record<string, unknown>): number | null {
  return positiveInteger(protocol) ? protocol : null;
}

/** The `--notify` addresses a runner record lists, or null when it lists none. */
export function recordedNotify(identity: Record<string, unknown>): string[] | null {
  const { notify } = identity;
  return Array.isArray(notify) && notify.every((address) => typeof address === "string")
    ? (notify as string[])
    : null;
}
